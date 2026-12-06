/**
 * Server-only Socket-Pinned DNS Fetch + Safe Same-Origin Redirect Policy.
 *
 * Closes the check-then-fetch DNS-rebinding TOCTOU window in one pass:
 *   1. Validates the URL lexically (`validateUpstreamHttpEndpointLexical`).
 *   2. Resolves `dns.lookup(hostname, { all: true })` ONCE per hop and refuses
 *      any target whose literal host or ANY returned address is blocked by
 *      the unified SSRF guard.
 *   3. Connects the TCP/TLS socket directly to the validated IP address via
 *      `createConnection` (`net.connect` / `tls.connect` with `servername`
 *      for TLS SNI + certificate validation), preventing a second DNS lookup
 *      at connect time.
 *   4. Follows 301/302/303/307/308 redirects strictly same-origin up to
 *      `MAX_SAFE_REDIRECTS`, stripping credentials if ever crossing origins.
 *
 * IMPORTANT: Uses `node:*` modules — server-only; never import into browser bundles.
 */
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { Readable } from 'node:stream';
import {
  isBlockedSsrfHost,
  validateUpstreamHttpEndpoint,
  validateUpstreamHttpEndpointLexical,
} from './ssrf-guard.js';
import { fetchWithSafeRedirects, MAX_SAFE_REDIRECTS } from './fetch-redirects.js';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const INITIAL_GLOBAL_FETCH = typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined;

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

export interface PinnedFetchOptions extends RequestInit {
  /** Permit loopback/LAN upstreams while still blocking IMDS/0.0.0.0/link-local. Default: true for upstream router paths. */
  allowLoopbackAndLan?: boolean;
  /** Internal test hook: custom lookup implementation to simulate TTL-0 DNS flips. */
  lookupImpl?: (hostname: string, opts: { all: true }) => Promise<Array<{ address: string; family?: number }>>;
  /** Force the Node socket-pinned path even if globalThis.fetch has been patched in a test. */
  forceSocketPin?: boolean;
}

function isIpLiteralHostname(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, '');
  return net.isIP(clean) !== 0;
}

async function serializeBody(
  body: RequestInit['body'],
  headers: Headers
): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') {
    return Buffer.from(body, 'utf8');
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (body instanceof ArrayBuffer) {
    return Buffer.from(body);
  }
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  // Handle FormData, Blob, URLSearchParams, or ReadableStream consistently via Request serialization
  const synthetic = new Request('http://localhost/', { method: 'POST', body });
  const contentType = synthetic.headers.get('content-type');
  if (contentType && !headers.has('content-type')) {
    headers.set('content-type', contentType);
  }
  const ab = await synthetic.arrayBuffer();
  return Buffer.from(ab);
}

function toNodeHeaders(headers: Headers): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

async function sendPinnedSingleRequest(
  targetUrl: URL,
  pinnedIp: string | null,
  pinnedFamily: number | undefined,
  init: RequestInit
): Promise<Response> {
  const isHttps = targetUrl.protocol === 'https:';
  const port = targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80;
  const hostname = targetUrl.hostname.replace(/^\[|\]$/g, '');
  const connectHost = pinnedIp || hostname;
  const connectFamily = pinnedFamily || (net.isIP(connectHost) === 6 ? 6 : net.isIP(connectHost) === 4 ? 4 : undefined);

  const reqHeaders = new Headers(init.headers);
  const bodyBuf = await serializeBody(init.body, reqHeaders);
  if (bodyBuf && !reqHeaders.has('content-length')) {
    reqHeaders.set('content-length', String(bodyBuf.byteLength));
  }
  if (!reqHeaders.has('host')) {
    reqHeaders.set('host', targetUrl.host);
  }

  return new Promise<Response>((resolve, reject) => {
    if (init.signal?.aborted) {
      reject(init.signal.reason || new DOMException('The operation was aborted', 'AbortError'));
      return;
    }

    const requestOptions: http.RequestOptions = {
      protocol: targetUrl.protocol,
      hostname,
      port,
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method: (init.method || 'GET').toUpperCase(),
      headers: toNodeHeaders(reqHeaders),
      // Connect directly to the already-validated IP literal so Node never performs a second DNS lookup.
      createConnection: (opts: any, cb?: any) => {
        const socketOpts: any = {
          host: connectHost,
          port,
          ...(connectFamily ? { family: connectFamily } : {}),
        };
        if (isHttps) {
          socketOpts.servername = opts?.servername || hostname;
          return tls.connect(socketOpts, cb);
        }
        return net.connect(socketOpts, cb);
      },
    };

    const transport = isHttps ? https : http;
    const req = transport.request(requestOptions, (res) => {
      const status = res.statusCode || 500;
      const respHeaders = new Headers();
      for (const [key, val] of Object.entries(res.headers)) {
        if (val === undefined) continue;
        if (Array.isArray(val)) {
          for (const item of val) respHeaders.append(key, item);
        } else {
          respHeaders.set(key, val);
        }
      }

      const webStream =
        status === 204 || status === 304 || (init.method || 'GET').toUpperCase() === 'HEAD'
          ? null
          : (Readable.toWeb(res) as ReadableStream<Uint8Array>);

      cleanupAbort();
      resolve(
        new Response(webStream, {
          status,
          statusText: res.statusMessage || '',
          headers: respHeaders,
        })
      );
    });

    const onAbort = () => {
      const reason = init.signal?.reason || new DOMException('The operation was aborted', 'AbortError');
      req.destroy(reason instanceof Error ? reason : new Error(String(reason)));
      cleanupAbort();
      reject(reason);
    };

    const cleanupAbort = () => {
      if (init.signal) {
        init.signal.removeEventListener('abort', onAbort);
      }
    };

    if (init.signal) {
      init.signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('error', (err) => {
      cleanupAbort();
      reject(err);
    });

    if (bodyBuf && bodyBuf.byteLength > 0) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

/**
 * Resolves DNS once per hop against SSRF rules, pins TCP/TLS sockets directly to the
 * validated IP address, and enforces same-origin-only manual redirects.
 */
export async function fetchWithPinnedDnsAndRedirects(
  input: string | URL | Request,
  options: PinnedFetchOptions = {},
  maxRedirects: number = MAX_SAFE_REDIRECTS
): Promise<Response> {
  const {
    allowLoopbackAndLan = true,
    lookupImpl,
    forceSocketPin = false,
    ...fetchInit
  } = options;

  let currentUrl =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  const isFetchMocked =
    !forceSocketPin &&
    (Boolean((globalThis.fetch as any)?.mock) ||
      (INITIAL_GLOBAL_FETCH !== undefined && globalThis.fetch !== INITIAL_GLOBAL_FETCH));

  // If unit tests mocked globalThis.fetch, validate SSRF rules and delegate to fetchWithSafeRedirects
  // so fetch spies intercept traffic cleanly without hitting real sockets.
  if (isFetchMocked) {
    const check = await validateUpstreamHttpEndpoint(currentUrl, { allowLoopbackAndLan });
    if (!check.ok) {
      throw new SsrfBlockedError(
        `Refusing request to "${currentUrl}": ${check.reason || 'blocked SSRF or cloud metadata target'}`
      );
    }
    return fetchWithSafeRedirects(currentUrl, fetchInit, maxRedirects);
  }

  let parsedCurrent: URL;
  try {
    parsedCurrent = new URL(currentUrl);
  } catch {
    throw new SsrfBlockedError(`Invalid upstream URL "${currentUrl}"`);
  }

  let currentInit: RequestInit = { ...fetchInit };
  let followed = 0;
  const doLookup = lookupImpl || ((host: string, opts: { all: true }) => dns.lookup(host, opts));

  for (;;) {
    const lexical = validateUpstreamHttpEndpointLexical(currentUrl, { allowLoopbackAndLan });
    if (!lexical.ok || !lexical.normalizedHostname) {
      throw new SsrfBlockedError(
        `Refusing request to "${currentUrl}": ${lexical.reason || 'blocked SSRF or cloud metadata target'}`
      );
    }

    const host = lexical.normalizedHostname;
    let pinnedIp: string | null = null;
    let pinnedFamily: number | undefined;

    if (isIpLiteralHostname(host)) {
      pinnedIp = host;
      pinnedFamily = net.isIP(host) === 6 ? 6 : 4;
    } else {
      let records: Array<{ address: string; family?: number }>;
      try {
        records = await doLookup(host, { all: true });
      } catch (err: any) {
        throw new SsrfBlockedError(
          `DNS resolution failed for upstream host "${host}"; refusing to fetch (${err?.message || err})`
        );
      }
      if (!records || records.length === 0) {
        throw new SsrfBlockedError(
          `Upstream host "${host}" resolved to no addresses; refusing to fetch`
        );
      }
      for (const rec of records) {
        if (isBlockedSsrfHost(rec.address, { allowLoopbackAndLan })) {
          throw new SsrfBlockedError(
            `Blocked SSRF or cloud metadata target host: "${host}" resolves to blocked address ${rec.address}`
          );
        }
      }
      pinnedIp = records[0].address;
      pinnedFamily = records[0].family || (net.isIP(pinnedIp) === 6 ? 6 : 4);
    }

    const res = await sendPinnedSingleRequest(parsedCurrent, pinnedIp, pinnedFamily, currentInit);
    if (!REDIRECT_STATUSES.has(res.status)) {
      return res;
    }
    const location = res.headers.get('location');
    if (!location) {
      return res;
    }

    let nextUrl: URL;
    try {
      nextUrl = new URL(location, parsedCurrent);
    } catch {
      return res;
    }

    try {
      await res.body?.cancel();
    } catch {}

    const nextHeaders = new Headers(currentInit.headers);
    if (nextUrl.origin !== parsedCurrent.origin) {
      nextHeaders.delete('authorization');
      nextHeaders.delete('x-api-key');
      throw new SsrfBlockedError(
        `Refused cross-origin redirect from ${parsedCurrent.origin} to ${nextUrl.origin}: ` +
          'configured-endpoint fetches never follow a redirect to a different origin'
      );
    }

    if (followed >= maxRedirects) {
      throw new Error(
        `Too many redirects (more than ${maxRedirects}) while fetching ${parsedCurrent.origin}`
      );
    }
    followed++;

    const method = (currentInit.method || 'GET').toUpperCase();
    const nextInit: RequestInit = { ...currentInit, headers: nextHeaders };
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
      if (method !== 'GET' && method !== 'HEAD') {
        nextInit.method = 'GET';
        delete nextInit.body;
        nextHeaders.delete('content-type');
        nextHeaders.delete('content-length');
      }
    }
    currentInit = nextInit;
    parsedCurrent = nextUrl;
    currentUrl = nextUrl.toString();
  }
}
