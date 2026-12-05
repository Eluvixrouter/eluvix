/**
 * Outbound fetch policy for operator-configured endpoints (upstreams,
 * model detection, harness servers).
 *
 * Two rules live here:
 *
 * 1. Redirects are followed MANUALLY, same-origin only (audit M-8). The
 *    platform default follows redirects anywhere, which lets a configured
 *    — or compromised, or layout-imported — upstream answer 307 and
 *    bounce a chat POST, body included, to 169.254.169.254 or an internal
 *    API, with the internal response returned to the chat caller. The
 *    fetch spec strips `Authorization` on cross-origin redirects but NOT
 *    custom headers like `x-api-key`, so credentials could ride along.
 *    Here: cross-origin redirects are refused outright (so credentials
 *    and bodies never cross origins at all), same-origin redirects are
 *    followed up to a small bound, and the credential headers are
 *    explicitly deleted before any cross-origin hop would be built —
 *    defense in depth for a refusal that has already been decided.
 *
 * 2. Model detection refuses to probe cloud metadata / link-local
 *    targets (audit S-2, hardened by audit M8). The check delegates to
 *    the DNS-aware SSRF guard (`validateUpstreamHttpEndpoint` with the
 *    loopback/LAN carve-out), so it refuses every target the guard
 *    blocks — `169.254.0.0/16`, `100.100.100.200`, `fd00:ec2::254`,
 *    `metadata.google.internal`, `metadata.azure.com`, `0.0.0.0`,
 *    link-local/multicast — including hostnames that resolve to one.
 *    Loopback literals the operator typed are exempt — probing local
 *    model servers is the feature this path exists for.
 *
 *    Residual, stated plainly: this narrows but does NOT eliminate the
 *    DNS-rebinding TOCTOU. The name is resolved again by fetch at
 *    connect time, so a hostile resolver could answer the check with a
 *    benign address and the connection with a metadata one. Fully
 *    closing the race requires a custom dispatcher that pins the
 *    validated address at connect time (e.g. an undici Agent with a
 *    lookup hook); that is out of scope here and the residual is
 *    accepted — the endpoint is admin-configured, and LAN probing is
 *    the endpoint's purpose.
 */
import { validateUpstreamHttpEndpoint } from './ssrf-guard.js';

export { fetchWithSafeRedirects, MAX_SAFE_REDIRECTS } from './fetch-redirects.js';

/**
 * Maximum response body a memory provider (or the A2A adapter) will parse
 * as JSON (hunt-3 B-L6). Matches the repo's 10MB body cap
 * (`apps/desktop/src/main/server.ts: MAX_BODY_BYTES`). The body is read
 * incrementally and the parse is refused as soon as the cap is crossed,
 * so a compromised server returning a multi-hundred-MB body cannot OOM
 * the router process while recall sits on the chat hot path.
 */
export const MAX_PROVIDER_RESPONSE_BYTES = 10 * 1024 * 1024;

export async function readCappedJson(
  res: Response,
  maxBytes: number = MAX_PROVIDER_RESPONSE_BYTES
): Promise<any> {
  const body = res.body;
  if (!body || typeof (body as ReadableStream<Uint8Array>).getReader !== 'function') {
    // Non-streaming stub (e.g. a test double exposing only .json()).
    return await res.json();
  }
  const reader = (body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {}
          throw new Error(
            `Response body exceeds the ${maxBytes}-byte JSON parse cap; refusing to parse`
          );
        }
        chunks.push(value);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(merged));
}

/**
 * Incrementally reads a response body up to `maxBytes` and returns the raw
 * bytes. Refuses (throws) as soon as the cap is crossed, so a compromised
 * server returning a multi-hundred-MB body cannot OOM the router process.
 * Same streaming-cap pattern as `readCappedJson`, for non-JSON bodies
 * (e.g. ComfyUI media artifacts).
 */
export async function readCappedBytes(
  res: Response,
  maxBytes: number = MAX_PROVIDER_RESPONSE_BYTES
): Promise<Uint8Array> {
  const body = res.body;
  if (!body || typeof (body as ReadableStream<Uint8Array>).getReader !== 'function') {
    // Non-streaming stub (e.g. a test double exposing only .arrayBuffer()).
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error(
        `Response body exceeds the ${maxBytes}-byte cap; refusing to read further`
      );
    }
    return new Uint8Array(ab);
  }
  const reader = (body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {}
          throw new Error(
            `Response body exceeds the ${maxBytes}-byte cap; refusing to read further`
          );
        }
        chunks.push(value);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Incrementally reads a response body as text up to `maxBytes`, refusing
 * (throwing) as soon as the cap is crossed. For error / non-streaming
 * chat-path bodies that `readCappedJson` cannot serve (they are not
 * necessarily JSON). Same cap default as the JSON reader.
 */
export async function readCappedText(
  res: Response,
  maxBytes: number = MAX_PROVIDER_RESPONSE_BYTES
): Promise<string> {
  const body = res.body;
  if (!body || typeof (body as ReadableStream<Uint8Array>).getReader !== 'function') {
    // Non-streaming stub (e.g. a test double exposing only .text()).
    const text = await res.text();
    if (new TextEncoder().encode(text).length > maxBytes) {
      throw new Error(
        `Response body exceeds the ${maxBytes}-byte cap; refusing to read further`
      );
    }
    return text;
  }
  return new TextDecoder().decode(await readCappedBytes(res, maxBytes));
}


/**
 * Pre-fetch resolution check for the model-detection path (S-2 / audit M8).
 * Delegates to the DNS-aware `validateUpstreamHttpEndpoint` with the
 * loopback/LAN carve-out, so the probe refuses every target the SSRF
 * guard blocks — `169.254.0.0/16`, `100.100.100.200` (Alibaba IMDS),
 * `fd00:ec2::254` (EC2 IPv6 IMDS), `metadata.google.internal`,
 * `metadata.azure.com`, `0.0.0.0`, link-local/multicast — instead of the
 * hand-rolled subset (link-local + `metadata.google.internal` only) that
 * used to live here. Loopback literals the operator typed are still
 * exempt: probing local model servers is the feature this path exists
 * for. Non-HTTP(S) endpoints (e.g. `cli://`, `acp://`) make no HTTP
 * fetch here and are left alone, as before.
 *
 * Throws when the endpoint is blocked. DNS failures fail closed (the
 * validator refuses unresolvable hosts) — a probe target that cannot be
 * proven safe is not probed.
 */
export async function assertEndpointNotMetadata(endpoint: string): Promise<void> {
  if (typeof endpoint !== 'string' || !/^https?:\/\//i.test(endpoint.trim())) {
    return; // Non-URL / non-HTTP endpoints make no HTTP fetch here.
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint.trim());
  } catch {
    return;
  }
  if (!parsed.hostname) return;
  const check = await validateUpstreamHttpEndpoint(endpoint, {
    allowLoopbackAndLan: true,
  });
  if (!check.ok) {
    throw new Error(
      `Refusing to probe ${endpoint}: ${check.reason || 'blocked SSRF or cloud metadata target'}`
    );
  }
}
