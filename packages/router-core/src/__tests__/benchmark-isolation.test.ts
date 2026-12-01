import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Eluvix, RouterConfig, UpstreamConfig } from '../index.js';
import type { ContextProvider, RecallResult } from '../context/types.js';

vi.mock('../db.js', () => ({
  logRequest: vi.fn(),
  getRequestLogs: vi.fn().mockReturnValue([]),
}));

const originalFetch = globalThis.fetch;
let tmpRoot: string;
let prevXdgConfig: string | undefined;
let prevXdgData: string | undefined;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-bench-iso-'));
  prevXdgConfig = process.env.XDG_CONFIG_HOME;
  prevXdgData = process.env.XDG_DATA_HOME;
  process.env.XDG_CONFIG_HOME = path.join(tmpRoot, 'config');
  process.env.XDG_DATA_HOME = path.join(tmpRoot, 'data');
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = prevXdgConfig;
  if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = prevXdgData;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const UPSTREAM: UpstreamConfig = {
  id: 'only-upstream',
  name: 'Only Upstream',
  type: 'openai-compatible',
  endpoint: 'http://localhost:9999',
  priority: 10,
  models: ['test-model'],
};

function cachingConfig(extra: Partial<RouterConfig> = {}): RouterConfig {
  return {
    strategy: 'cost-complexity',
    modelGateway: { caching: { enabled: true, ttlSeconds: 3600 } },
    upstreams: [UPSTREAM],
    ...extra,
  };
}

function countingFetch() {
  let count = 0;
  const fn = vi.fn().mockImplementation(async () => {
    count++;
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: `reply-${count}` } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  });
  return { fn, getCount: () => count };
}

describe('Benchmark isolation flags (bypassCache & skipMemory)', () => {
  it('bypassCache skips existing cache hits, emits X-Eluvix-Cache: BYPASS, and does not populate cache', async () => {
    const { fn, getCount } = countingFetch();
    globalThis.fetch = fn;
    const router = new Eluvix(cachingConfig());
    const messages = [{ role: 'user', content: 'write fib in python' }];

    // Bypass on cold cache: hits upstream once, emits BYPASS, does NOT store in cache
    const bypassed1 = await router.routeChatCompletion(
      { model: 'test-model', messages },
      { bypassCache: true }
    );
    expect(bypassed1.status).toBe(200);
    expect(bypassed1.headers.get('x-eluvix-cache')).toBe('BYPASS');
    expect(getCount()).toBe(1);

    // Normal call should NOT find a cached response from the bypassed run
    const normalMiss = await router.routeChatCompletion({ model: 'test-model', messages });
    expect(normalMiss.headers.get('X-Eluvix-Cache')).toBeNull();
    expect(getCount()).toBe(2);

    // Repeat normal call hits cache normally
    const normalHit = await router.routeChatCompletion({ model: 'test-model', messages });
    expect(normalHit.headers.get('X-Eluvix-Cache')).toBe('HIT');
    expect(getCount()).toBe(2);

    // Bypass on warm cache ignores existing HIT and hits upstream again
    const bypassed2 = await router.routeChatCompletion(
      { model: 'test-model', messages },
      { bypassCache: true }
    );
    expect(bypassed2.headers.get('x-eluvix-cache')).toBe('BYPASS');
    expect(getCount()).toBe(3);
  });

  it('skipMemory disables both memory recall and memory write-back while normal calls invoke both', async () => {
    const { fn } = countingFetch();
    globalThis.fetch = fn;
    const router = new Eluvix({
      strategy: 'cost-complexity',
      upstreams: [UPSTREAM],
      memory: { enabled: true, provider: 'builtin', writeBack: true },
    });

    const recall = vi.fn().mockResolvedValue({
      blocks: [{ text: 'Remembered fact', score: 1.0 }],
      tokenEstimate: 5,
      provider: 'builtin',
      latencyMs: 1,
    } satisfies RecallResult);
    const remember = vi.fn().mockResolvedValue(undefined);
    const mockProvider: ContextProvider = {
      id: 'mock',
      recall,
      remember,
      health: vi.fn().mockResolvedValue(true),
    };
    (router as any).contextProvider = mockProvider;

    const messages = [{ role: 'user', content: 'solve exercise' }];
    await router.routeChatCompletion(
      { model: 'test-model', messages },
      { skipMemory: true }
    );
    expect(recall).not.toHaveBeenCalled();
    expect(remember).not.toHaveBeenCalled();

    await router.routeChatCompletion({ model: 'test-model', messages });
    expect(recall).toHaveBeenCalledTimes(1);
    expect(remember).toHaveBeenCalledTimes(1);
  });
});
