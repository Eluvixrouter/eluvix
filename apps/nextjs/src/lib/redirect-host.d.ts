export function extractHostFromHeader(hostHeader: string | undefined | null): string;
export function formatHostForUrl(host: string): string;
export function resolveSafeRedirectHost(opts?: {
  hostHeader?: string | null;
  bindHost?: string | null;
  nextAuthHost?: string | null;
}): string;
