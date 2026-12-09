import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Edge, Node } from '@xyflow/react';
import { compileGraph } from '../orchestration/compiler';
import { decompileConfigToGraph } from '../orchestration/decompiler';
import { analyzeGraphDiagnostics, applyDiagnosticFix } from '../orchestration/diagnostics';
import { diffRouterConfigs } from '../config-diff';
import { ConfigValidationError, validateConfig } from '../router';

describe('Next.js Remote Eluvix GPU Peer (`eluvixPeerNode`) Integration', () => {
  let prevXdgConfig: string | undefined;
  let prevXdgData: string | undefined;
  let tempDir: string;

  beforeEach(() => {
    prevXdgConfig = process.env.XDG_CONFIG_HOME;
    prevXdgData = process.env.XDG_DATA_HOME;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-nextjs-peer-test-'));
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

  it('compiles and round-trip decompiles eluvixPeerNode with 0 GB local VRAM usage on CPU-only hosts', () => {
    const shaPin = 'a1b2c3d4'.repeat(8);
    const nodes: Node[] = [
      {
        id: 'input-1',
        type: 'inputNode',
        position: { x: 50, y: 200 },
        data: { label: 'Axonwall Client Input' },
      },
      {
        id: 'switchyard-1',
        type: 'switchyardNode',
        position: { x: 350, y: 200 },
        data: { strategy: 'cost-complexity', egressPolicy: 'local-only' },
      },
      {
        id: 'gpu-peer-1',
        type: 'eluvixPeerNode',
        position: { x: 750, y: 200 },
        data: {
          label: 'GPU Machine Eluvix (:3588)',
          endpoint: 'https://10.0.0.50:3588',
          apiKey: 'elx_gpu_peer_token',
          priority: 25,
          visionCapable: true,
          models: ['Qwen/Qwen3-32B-FP8', 'llama3.3:70b'],
          selectedModel: '*',
          eluvixPeer: {
            authMode: 'api-key',
            tlsFingerprintSha256: shaPin,
            allowSelfSignedLan: true,
            sovereignLocal: true,
            excludeVirtualAliases: true,
            forwardModalities: {
              chat: true,
              embeddings: true,
              images: true,
              audio: true,
              rerank: true,
            },
          },
        },
      },
    ];
    const edges: Edge[] = [
      { id: 'e1', source: 'input-1', target: 'switchyard-1' },
      { id: 'e2', source: 'switchyard-1', target: 'gpu-peer-1' },
    ];

    const compiled = compileGraph(nodes, edges);
    const peerUpstream = compiled.rawRouterConfig.upstreams.find((u: any) => u.id === 'gpu-peer-1');
    expect(peerUpstream).toBeDefined();
    expect(peerUpstream.type).toBe('eluvix');
    expect(peerUpstream.endpoint).toBe('https://10.0.0.50:3588');
    expect(peerUpstream.apiKey).toBe('elx_gpu_peer_token');
    expect(peerUpstream.eluvixPeer.tlsFingerprintSha256).toBe(shaPin);
    expect(peerUpstream.models).toEqual(['Qwen/Qwen3-32B-FP8', 'llama3.3:70b']);
    expect(compiled.bifrostYaml).toContain('type: eluvix');

    // Validate config passes router.ts schema verification
    expect(() => validateConfig(compiled.rawRouterConfig)).not.toThrow();

    // Diagnostics confirm 0 GB local VRAM consumed on CPU-only Axonwall host
    const diagReport = analyzeGraphDiagnostics(nodes, edges, 0);
    expect(diagReport.estimatedTotalVramGb).toBe(0);
    expect(diagReport.diagnostics.some((d) => d.code === 'VRAM_OVERCOMMIT')).toBe(false);

    // Round-trip decompile preserves eluvixPeerNode and TLS fingerprint pin
    const decompiled = decompileConfigToGraph(compiled.rawRouterConfig);
    const restoredNode = decompiled.nodes.find((n) => n.id === 'gpu-peer-1');
    expect(restoredNode?.type).toBe('eluvixPeerNode');
    expect((restoredNode?.data as any)?.eluvixPeer?.tlsFingerprintSha256).toBe(shaPin);
  });

  it('detects ELUVIX_PEER_SELF_LOOP, repairs unconnected peers, validates pins, and diffs eluvixPeer', () => {
    const nodes: Node[] = [
      { id: 'input-1', type: 'inputNode', position: { x: 0, y: 0 }, data: {} },
      { id: 'switchyard-1', type: 'switchyardNode', position: { x: 250, y: 0 }, data: {} },
      {
        id: 'self-peer',
        type: 'eluvixPeerNode',
        position: { x: 550, y: 0 },
        data: { label: 'Accidental Self Loop', endpoint: 'https://127.0.0.1:3588' },
      },
    ];
    const edges: Edge[] = [{ id: 'e1', source: 'input-1', target: 'switchyard-1' }];

    const report = analyzeGraphDiagnostics(nodes, edges);
    expect(report.diagnostics.some((d) => d.code === 'ELUVIX_PEER_SELF_LOOP')).toBe(true);
    const unconnected = report.diagnostics.find((d) => d.code === 'UNCONNECTED_ENGINE');
    expect(unconnected).toBeDefined();

    const healed = applyDiagnosticFix(nodes, edges, unconnected!);
    expect(healed.edges.some((e) => e.target === 'self-peer')).toBe(true);

    // Invalid SHA-256 fingerprint pin is rejected by validateConfig
    expect(() =>
      validateConfig({
        upstreams: [
          {
            id: 'bad-pin-peer',
            name: 'Bad Pin',
            type: 'eluvix',
            endpoint: 'https://10.0.0.50:3588',
            priority: 20,
            models: ['*'],
            eluvixPeer: { tlsFingerprintSha256: 'not-a-valid-sha256' },
          },
        ],
      })
    ).toThrow(ConfigValidationError);

    // Config diff surfaces eluvixPeer changes
    const baseCfg = {
      upstreams: [
        {
          id: 'p1',
          name: 'Peer',
          type: 'eluvix' as const,
          endpoint: 'https://10.0.0.50:3588',
          priority: 23,
          models: ['*'],
          eluvixPeer: { tlsFingerprintSha256: 'a'.repeat(64) },
        },
      ],
    };
    const nextCfg = {
      upstreams: [
        {
          ...baseCfg.upstreams[0],
          eluvixPeer: { tlsFingerprintSha256: 'b'.repeat(64) },
        },
      ],
    };
    const diff = diffRouterConfigs(baseCfg, nextCfg);
    expect(diff.changed[0]?.fields).toContain('eluvixPeer');
  });
});
