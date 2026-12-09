import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Edge, Node } from '@xyflow/react';
import { compileGraph } from '../orchestration/compiler';
import { decompileConfigToGraph } from '../orchestration/decompiler';
import { analyzeGraphDiagnostics } from '../orchestration/diagnostics';
import { getSemanticBaseRank } from '../orchestration/auto-layout';
import { diffRouterConfigs } from '../config-diff';
import { ConfigValidationError, sanitizeLoadedConfig, validateConfig } from '../router';

describe('Next.js ZTAgent Zero-Trust Node (`ztAgentNode`) Integration', () => {
  let prevXdgConfig: string | undefined;
  let prevXdgData: string | undefined;
  let tempDir: string;

  beforeEach(() => {
    prevXdgConfig = process.env.XDG_CONFIG_HOME;
    prevXdgData = process.env.XDG_DATA_HOME;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-nextjs-ztagent-test-'));
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
    process.env.XDG_DATA_HOME = path.join(tempDir, 'data');
    fs.mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true });
    fs.mkdirSync(process.env.XDG_DATA_HOME, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdgConfig;
    if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdgData;
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  it('compiles and round-trip decompiles ztAgentNode while preserving default-graph output when absent', () => {
    const baseNodes: Node[] = [
      { id: 'input-1', type: 'inputNode', position: { x: 50, y: 200 }, data: { label: 'Input' } },
      { id: 'switchyard-1', type: 'switchyardNode', position: { x: 400, y: 200 }, data: { strategy: 'cost-complexity' } },
      { id: 'ollama-1', type: 'ollamaNode', position: { x: 750, y: 200 }, data: { label: 'Ollama', endpoint: 'http://127.0.0.1:11434', priority: 25, selectedModel: 'qwen2.5:7b' } },
    ];
    const baseEdges: Edge[] = [
      { id: 'e-1', source: 'input-1', target: 'switchyard-1' },
      { id: 'e-2', source: 'switchyard-1', target: 'ollama-1' },
    ];

    const withoutZt = compileGraph(baseNodes, baseEdges);
    expect(withoutZt.rawRouterConfig.ztAgent).toBeUndefined();

    const ztNode: Node = {
      id: 'ztagent-1',
      type: 'ztAgentNode',
      position: { x: 220, y: 200 },
      data: {
        enabled: true,
        mode: 'enforced',
        signatureScan: true,
        containment: {
          enabled: true,
          maxBlocksPer24h: 5,
          autoContainOnCritical: true,
          webhookUrl: 'http://127.0.0.1:9999/hooks/revoke',
        },
        opa: { enabled: true, url: 'http://127.0.0.1:8181/v1/data/ztagent/allow', failClosed: true },
        sidecar: { enabled: true, endpoint: 'http://127.0.0.1:8090' },
      },
    };
    expect(getSemanticBaseRank(ztNode, [])).toBe(1);

    const withZt = compileGraph(
      [...baseNodes, ztNode],
      [{ id: 'e-zt', source: 'input-1', target: 'ztagent-1' }, ...baseEdges]
    );
    expect(withZt.rawRouterConfig.ztAgent).toBeDefined();
    expect(withZt.rawRouterConfig.ztAgent.enabled).toBe(true);
    expect(withZt.rawRouterConfig.ztAgent.mode).toBe('enforced');
    expect(withZt.rawRouterConfig.ztAgent.containment.maxBlocksPer24h).toBe(5);
    expect(withZt.rawRouterConfig.ztAgent.opa.enabled).toBe(true);
    expect(withZt.rawRouterConfig.ztAgent.sidecar.enabled).toBe(true);
    expect(() => validateConfig(withZt.rawRouterConfig)).not.toThrow();

    const decompiled = decompileConfigToGraph(withZt.rawRouterConfig);
    const restored = decompiled.nodes.find((n) => n.type === 'ztAgentNode');
    expect(restored).toBeDefined();
    expect((restored?.data as any)?.mode).toBe('enforced');
    expect((restored?.data as any)?.containment?.maxBlocksPer24h).toBe(5);

    const diff = diffRouterConfigs(withoutZt.rawRouterConfig, withZt.rawRouterConfig);
    expect(diff.isEmpty).toBe(false);
    expect(diff.ztAgentChanged).toBe(true);
  });

  it('validates ztAgent modes and emits diagnostics for invalid OPA or sidecar URLs', () => {
    expect(() =>
      validateConfig({
        upstreams: [{ id: 'u1', name: 'U1', type: 'ollama', endpoint: 'http://127.0.0.1:11434', priority: 10, models: ['*'] }],
        ztAgent: { enabled: true, mode: 'bogus-mode' },
      })
    ).toThrowError(ConfigValidationError);

    const sanitized = sanitizeLoadedConfig({
      upstreams: [{ id: 'u1', name: 'U1', type: 'ollama', endpoint: 'http://127.0.0.1:11434', priority: 10, models: ['*'] }],
      ztAgent: { enabled: true, mode: 'bogus-mode' },
    });
    expect(sanitized.config.ztAgent?.mode).toBe('enforced');

    const { diagnostics } = analyzeGraphDiagnostics(
      [
        {
          id: 'zt-bad',
          type: 'ztAgentNode',
          position: { x: 0, y: 0 },
          data: {
            enabled: true,
            mode: 'enforced',
            opa: { enabled: true, url: 'ftp://bad' },
            sidecar: { enabled: true, endpoint: 'not-a-url' },
          },
        },
      ],
      []
    );
    expect(diagnostics.filter((d) => d.code === 'ZTAGENT_INVALID_URL')).toHaveLength(2);
  });
});
