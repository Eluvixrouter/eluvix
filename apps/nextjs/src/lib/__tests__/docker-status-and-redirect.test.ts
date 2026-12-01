import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  subscribeDockerStatus,
  refreshDockerStatus,
  resetDockerStatusCache,
  stopDockerStatusPolling,
  type DockerStatusResponse,
} from '@/hooks/useDockerStatus';
import {
  extractHostFromHeader,
  formatHostForUrl,
  resolveSafeRedirectHost,
} from '../redirect-host.mjs';

describe('useDockerStatus poll deduplication', () => {
  afterEach(() => {
    stopDockerStatusPolling();
    resetDockerStatusCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('notifies subscribers only when serialized Docker status payload changes', async () => {
    resetDockerStatusCache();
    const payloads = [
      {
        installed: true,
        running: true,
        services: [{ name: 'vllm', container: 'eluvix-vllm', port: 8000, running: true, status: 'Up' }],
      },
      {
        installed: true,
        running: true,
        services: [{ name: 'vllm', container: 'eluvix-vllm', port: 8000, running: true, status: 'Up' }],
      },
      {
        installed: true,
        running: true,
        services: [{ name: 'vllm', container: 'eluvix-vllm', port: 8000, running: false, status: 'Exited' }],
      },
    ];
    let callIdx = 0;
    const fetchMock = vi.fn(async () => ({
      json: async () => payloads[Math.min(callIdx++, payloads.length - 1)],
    }));
    vi.stubGlobal('fetch', fetchMock as any);

    const received: Array<DockerStatusResponse | null> = [];
    const unsubscribe = subscribeDockerStatus((status) => {
      received.push(status);
    });

    try {
      await refreshDockerStatus();
      expect(received).toHaveLength(1);
      expect(received[0]?.containers).toEqual(['eluvix-vllm']);

      // Identical second payload must not re-notify subscribers.
      await refreshDockerStatus();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(received).toHaveLength(1);

      // Changed third payload notifies subscribers again with updated state.
      await refreshDockerStatus();
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(received).toHaveLength(2);
      expect(received[1]?.containers).toEqual([]);
    } finally {
      unsubscribe();
    }
  });

  it('coalesces overlapping in-flight refreshDockerStatus calls into a single fetch', async () => {
    resetDockerStatusCache();
    let resolveFetch!: (value: any) => void;
    const pendingFetch = new Promise((resolve) => {
      resolveFetch = resolve;
    });
    const fetchMock = vi.fn(() => pendingFetch);
    vi.stubGlobal('fetch', fetchMock as any);

    const received: Array<DockerStatusResponse | null> = [];
    const unsubscribe = subscribeDockerStatus((status) => {
      received.push(status);
    });

    try {
      const p1 = refreshDockerStatus();
      const p2 = refreshDockerStatus();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      resolveFetch({ json: async () => ({ installed: true, running: false, services: [] }) });
      await Promise.all([p1, p2]);
      expect(received).toHaveLength(1);
      expect(received[0]?.dockerAvailable).toBe(false);
    } finally {
      unsubscribe();
    }
  });
});

describe('resolveSafeRedirectHost', () => {
  it('extracts and formats hostnames cleanly across IPv4, hostnames, and IPv6', () => {
    expect(extractHostFromHeader('eluvix.athena:3588')).toBe('eluvix.athena');
    expect(extractHostFromHeader('[::1]:3588')).toBe('::1');
    expect(extractHostFromHeader('LOCALHOST:3588')).toBe('localhost');
    expect(formatHostForUrl('::1')).toBe('[::1]');
    expect(formatHostForUrl('[::1]')).toBe('[::1]');
    expect(formatHostForUrl('eluvix.athena')).toBe('eluvix.athena');
  });

  it('preserves configured NEXTAUTH_URL hostname when different from BIND_HOST', () => {
    expect(
      resolveSafeRedirectHost({
        hostHeader: 'eluvix.athena:3588',
        bindHost: '10.64.206.1',
        nextAuthHost: 'eluvix.athena',
      })
    ).toBe('eluvix.athena');

    expect(
      resolveSafeRedirectHost({
        hostHeader: '10.64.206.1:3588',
        bindHost: '10.64.206.1',
        nextAuthHost: 'eluvix.athena',
      })
    ).toBe('10.64.206.1');
  });

  it('maps localhost to nextAuthHost (or bindHost if unset)', () => {
    expect(
      resolveSafeRedirectHost({
        hostHeader: 'localhost:3588',
        bindHost: '10.64.206.1',
        nextAuthHost: 'eluvix.athena',
      })
    ).toBe('eluvix.athena');

    expect(
      resolveSafeRedirectHost({
        hostHeader: 'localhost:3588',
        bindHost: '127.0.0.1',
        nextAuthHost: null,
      })
    ).toBe('127.0.0.1');
  });

  it('preserves 127.0.0.1, eluvix.local, and IPv6 [::1]', () => {
    expect(
      resolveSafeRedirectHost({
        hostHeader: '127.0.0.1:3588',
        bindHost: '10.64.206.1',
        nextAuthHost: 'eluvix.athena',
      })
    ).toBe('127.0.0.1');

    expect(
      resolveSafeRedirectHost({
        hostHeader: 'eluvix.local:3588',
        bindHost: '10.64.206.1',
        nextAuthHost: 'eluvix.athena',
      })
    ).toBe('eluvix.local');

    expect(
      resolveSafeRedirectHost({
        hostHeader: '[::1]:3588',
        bindHost: '::1',
        nextAuthHost: null,
      })
    ).toBe('[::1]');
  });

  it('falls back to trusted default host for unrecognized Host headers and avoids localhost fallback', () => {
    expect(
      resolveSafeRedirectHost({
        hostHeader: 'evil.example.com:3588',
        bindHost: '10.64.206.1',
        nextAuthHost: 'eluvix.athena',
      })
    ).toBe('eluvix.athena');

    expect(
      resolveSafeRedirectHost({
        hostHeader: 'evil.example.com:3588',
        bindHost: '10.64.206.1',
        nextAuthHost: 'localhost',
      })
    ).toBe('10.64.206.1');

    expect(
      resolveSafeRedirectHost({
        hostHeader: 'localhost:3588',
        bindHost: '127.0.0.1',
        nextAuthHost: 'localhost',
      })
    ).toBe('127.0.0.1');
  });
});
