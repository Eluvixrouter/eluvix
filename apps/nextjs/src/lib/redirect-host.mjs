/**
 * Pure Host-header validation and normalization helpers used by server.mjs
 * when constructing HTTPS / WSS redirect URLs.
 */

function normalizeHost(host) {
  if (!host || typeof host !== 'string') return '';
  const clean = host.trim().replace(/^\[|\]$/g, '').toLowerCase();
  return clean === '0.0.0.0' ? '' : clean;
}

/**
 * Extract the lowercased hostname (without port or IPv6 brackets) from an HTTP Host header.
 * @param {string | undefined | null} hostHeader
 * @returns {string}
 */
export function extractHostFromHeader(hostHeader) {
  if (!hostHeader || typeof hostHeader !== 'string') return '';
  const trimmed = hostHeader.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('[')) {
    const endIdx = trimmed.indexOf(']');
    return endIdx > 1 ? trimmed.slice(1, endIdx).toLowerCase() : '';
  }
  return trimmed.split(':')[0].toLowerCase();
}

/**
 * Wrap bare IPv6 literals in square brackets for URL construction.
 * @param {string} host
 * @returns {string}
 */
export function formatHostForUrl(host) {
  const clean = String(host || '').replace(/^\[|\]$/g, '');
  return clean.includes(':') ? `[${clean}]` : clean;
}

/**
 * Resolve a safe target hostname for HTTP -> HTTPS / WS -> WSS redirects.
 * Allows local loopback aliases as well as the bound host and configured NEXTAUTH_URL host,
 * while falling back to the canonical configured host for any unrecognized Host header.
 *
 * @param {{ hostHeader?: string | null, bindHost?: string | null, nextAuthHost?: string | null }} [opts]
 * @returns {string}
 */
export function resolveSafeRedirectHost({ hostHeader, bindHost, nextAuthHost } = {}) {
  const normalizedBind = normalizeHost(bindHost);
  const normalizedNextAuth = normalizeHost(nextAuthHost);
  const defaultHost =
    normalizedNextAuth && normalizedNextAuth !== 'localhost'
      ? normalizedNextAuth
      : normalizedBind || '127.0.0.1';

  const allowedHosts = new Set(['localhost', '127.0.0.1', '::1', 'eluvix.local']);
  if (normalizedBind) allowedHosts.add(normalizedBind);
  if (normalizedNextAuth) allowedHosts.add(normalizedNextAuth);

  const rawHost = extractHostFromHeader(hostHeader);
  const target = allowedHosts.has(rawHost)
    ? rawHost === 'localhost'
      ? defaultHost
      : rawHost
    : defaultHost;

  return formatHostForUrl(target);
}
