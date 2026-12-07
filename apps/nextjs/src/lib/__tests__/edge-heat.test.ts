import { describe, it, expect } from 'vitest';
import type { Edge, Node } from '@xyflow/react';
import {
  HEAT_COOL_MS,
  HEAT_STALE_MS,
  applyHeatOverlayToEdges,
  heatEdgeStyle,
  heatLevelForTelemetry,
  matchTelemetryForNode,
} from '@/components/routing-editor/edge-heat';
import { buildTelemetrySnapshot } from '@/components/routing-editor/useCanvasTelemetry';
import {
  applySimulationOverlayToEdges,
  type SimulatedExplanation,
} from '@/components/routing-editor/RouteSimulatorDrawer';
import type { NodeLiveTelemetry } from '@/components/routing-editor/NodeHealthIndicator';

const NOW = 1_800_000_000_000;

function telemetry(over: Partial<NodeLiveTelemetry> = {}): NodeLiveTelemetry {
  return {
    requests: 1,
    avgLatencyMs: 10,
    hitSharePct: 5,
    lastSeenAt: NOW,
    ...over,
  };
}

function node(id: string, type?: string): Node {
  return { id, type: type || 'modelGatewayNode', position: { x: 0, y: 0 }, data: {} };
}

function edge(id: string, source: string, target: string, style?: Record<string, unknown>): Edge {
  return { id, source, target, style: style as Edge['style'] };
}

describe('edge heat — heatLevelForTelemetry thresholds', () => {
  it('returns 0 with no telemetry or zero requests', () => {
    expect(heatLevelForTelemetry(undefined, NOW)).toBe(0);
    expect(heatLevelForTelemetry(telemetry({ requests: 0 }), NOW)).toBe(0);
  });

  it('ramps 1/2/3/4 on request volume in the window', () => {
    expect(heatLevelForTelemetry(telemetry({ requests: 1, hitSharePct: 1 }), NOW)).toBe(1);
    expect(heatLevelForTelemetry(telemetry({ requests: 3, hitSharePct: 1 }), NOW)).toBe(1);
    expect(heatLevelForTelemetry(telemetry({ requests: 4, hitSharePct: 1 }), NOW)).toBe(2);
    expect(heatLevelForTelemetry(telemetry({ requests: 9, hitSharePct: 1 }), NOW)).toBe(2);
    expect(heatLevelForTelemetry(telemetry({ requests: 10, hitSharePct: 1 }), NOW)).toBe(3);
    expect(heatLevelForTelemetry(telemetry({ requests: 19, hitSharePct: 1 }), NOW)).toBe(3);
    expect(heatLevelForTelemetry(telemetry({ requests: 20, hitSharePct: 1 }), NOW)).toBe(4);
    expect(heatLevelForTelemetry(telemetry({ requests: 100, hitSharePct: 1 }), NOW)).toBe(4);
  });

  it('lets hit share raise the level only when the upstream actually saw traffic', () => {
    // 5 requests at 100% share: dominant wire in a quiet window -> 4.
    expect(heatLevelForTelemetry(telemetry({ requests: 5, hitSharePct: 100 }), NOW)).toBe(4);
    // 5 requests at 30% share -> 3.
    expect(heatLevelForTelemetry(telemetry({ requests: 5, hitSharePct: 30 }), NOW)).toBe(3);
    // 2 requests at 100% share: share alone cannot spike a near-idle wire.
    expect(heatLevelForTelemetry(telemetry({ requests: 2, hitSharePct: 100 }), NOW)).toBe(1);
  });

  it('decays with age: one level shed past 30s, cold past 60s', () => {
    const hot = telemetry({ requests: 25, hitSharePct: 90, lastSeenAt: NOW });
    expect(heatLevelForTelemetry(hot, NOW)).toBe(4);
    expect(heatLevelForTelemetry(hot, NOW + HEAT_COOL_MS)).toBe(4);
    expect(heatLevelForTelemetry(hot, NOW + HEAT_COOL_MS + 1)).toBe(3);
    expect(heatLevelForTelemetry(hot, NOW + HEAT_STALE_MS)).toBe(3);
    expect(heatLevelForTelemetry(hot, NOW + HEAT_STALE_MS + 1)).toBe(0);
  });

  it('treats records without lastSeenAt as fresh (no decay)', () => {
    const noStamp = telemetry({ requests: 25, hitSharePct: 90 });
    delete (noStamp as Partial<NodeLiveTelemetry>).lastSeenAt;
    expect(heatLevelForTelemetry(noStamp, NOW + HEAT_STALE_MS + 10_000)).toBe(4);
  });
});

describe('edge heat — heatEdgeStyle ramp', () => {
  it('heats warm red -> orange -> amber -> bright white with growing width and glow', () => {
    expect(heatEdgeStyle(1)).toMatchObject({
      stroke: '#ef4444',
      strokeWidth: 2.5,
      filter: 'drop-shadow(0 0 4px #ef4444)',
    });
    expect(heatEdgeStyle(2)).toMatchObject({
      stroke: '#f97316',
      strokeWidth: 3.5,
      filter: 'drop-shadow(0 0 8px #f97316)',
    });
    expect(heatEdgeStyle(3)).toMatchObject({
      stroke: '#fbbf24',
      strokeWidth: 4.5,
      filter: 'drop-shadow(0 0 12px #fbbf24)',
    });
    expect(heatEdgeStyle(4)).toMatchObject({
      stroke: '#ffffff',
      strokeWidth: 6,
      filter: 'drop-shadow(0 0 16px #ffffff)',
    });
  });

  it('level 0 returns the base style untouched', () => {
    const base = { stroke: '#3b82f6', strokeWidth: 2 };
    expect(heatEdgeStyle(0, base)).toEqual(base);
    expect(heatEdgeStyle(0)).toEqual({});
  });

  it('preserves unrelated base style props (e.g. dash pattern)', () => {
    expect(heatEdgeStyle(2, { strokeDasharray: '6 4', opacity: 0.9 })).toMatchObject({
      strokeDasharray: '6 4',
      opacity: 0.9,
      stroke: '#f97316',
    });
  });
});

describe('edge heat — matchTelemetryForNode', () => {
  const byUp = {
    'ollama-1': telemetry({ requests: 5 }),
    'vllm-remote': telemetry({ requests: 7 }),
  };

  it('matches an exact node id first', () => {
    expect(matchTelemetryForNode(node('ollama-1'), byUp)?.requests).toBe(5);
  });

  it('matches case-insensitively on id', () => {
    expect(matchTelemetryForNode(node('OLLAMA-1'), byUp)?.requests).toBe(5);
  });

  it('matches by type-name prefix when the id differs', () => {
    // Upstream id 'vllm-remote' contains the node type stem 'vllm'.
    expect(matchTelemetryForNode(node('some-other-id', 'vllmNode'), byUp)?.requests).toBe(7);
  });

  it('returns undefined when nothing matches', () => {
    expect(matchTelemetryForNode(node('nope', 'claudeNode'), byUp)).toBeUndefined();
  });
});

describe('edge heat — buildTelemetrySnapshot lastSeenAt', () => {
  it('records the newest parseable log timestamp per upstream', () => {
    const snap = buildTelemetrySnapshot(
      [
        { upstream_id: 'ollama-1', duration_ms: 10, timestamp: new Date(NOW - 9000).toISOString() },
        { upstream_id: 'ollama-1', duration_ms: 20, timestamp: new Date(NOW - 2000).toISOString() },
        { upstream_id: 'vllm-1', duration_ms: 30, timestamp: new Date(NOW - 5000).toISOString() },
      ],
      NOW
    );
    expect(snap.byUpstreamId['ollama-1'].lastSeenAt).toBe(NOW - 2000);
    expect(snap.byUpstreamId['vllm-1'].lastSeenAt).toBe(NOW - 5000);
    expect(snap.byUpstreamId['ollama-1'].requests).toBe(2);
    expect(snap.totalRequests).toBe(3);
  });

  it('falls back to the poll time when timestamps are missing or unparseable', () => {
    const snap = buildTelemetrySnapshot(
      [
        { upstream_id: 'ollama-1', duration_ms: 10 },
        { upstream_id: 'ollama-1', duration_ms: 20, timestamp: 'not-a-date' },
      ],
      NOW
    );
    expect(snap.byUpstreamId['ollama-1'].lastSeenAt).toBe(NOW);
  });

  it('returns an empty snapshot for an empty window', () => {
    expect(buildTelemetrySnapshot([], NOW)).toEqual({
      byUpstreamId: {},
      totalRequests: 0,
      lastUpdated: NOW,
    });
  });
});

describe('edge heat — applyHeatOverlayToEdges', () => {
  const nodes = [
    node('input-1', 'inputNode'),
    node('guard-1', 'privacyGuardNode'),
    node('ollama-1', 'ollamaNode'),
    node('cold-1', 'vllmNode'),
  ];
  const edges = [
    edge('e-in-guard', 'input-1', 'guard-1'),
    edge('e-guard-ollama', 'guard-1', 'ollama-1'),
    edge('e-in-cold', 'input-1', 'cold-1', { stroke: '#3b82f6' }),
  ];

  it('returns the input array unchanged when telemetry is off', () => {
    const byUp = { 'ollama-1': telemetry({ requests: 25 }) };
    expect(applyHeatOverlayToEdges(edges, nodes, byUp, NOW, false)).toBe(edges);
  });

  it('returns the input array unchanged when no upstream is hot', () => {
    expect(applyHeatOverlayToEdges(edges, nodes, {}, NOW, true)).toBe(edges);
    const cold = { 'ollama-1': telemetry({ requests: 0 }) };
    expect(applyHeatOverlayToEdges(edges, nodes, cold, NOW, true)).toBe(edges);
  });

  it('returns edges unchanged for an unknown upstream id', () => {
    const byUp = { 'somebody-else': telemetry({ requests: 25 }) };
    const out = applyHeatOverlayToEdges(edges, nodes, byUp, NOW, true);
    expect(out).toBe(edges);
  });

  it('heats the edge into a hot node at full level and leaves cold edges untouched', () => {
    const byUp = { 'ollama-1': telemetry({ requests: 25, hitSharePct: 90 }) };
    const out = applyHeatOverlayToEdges(edges, nodes, byUp, NOW, true);
    // Negative control: the edge into the cold vLLM node keeps its base
    // style and is the very same object (no churn for React Flow).
    expect(out[2]).toBe(edges[2]);
    expect(out[2].style).toEqual({ stroke: '#3b82f6' });
    // Hot edge: bright white at level 4.
    expect(out[1]).not.toBe(edges[1]);
    expect(out[1].style).toMatchObject({ stroke: '#ffffff', strokeWidth: 6 });
    expect((out[1].style as Record<string, unknown>).filter).toBe(
      'drop-shadow(0 0 16px #ffffff)'
    );
  });

  it('heats the wire one hop back at one level lower', () => {
    const byUp = { 'ollama-1': telemetry({ requests: 25, hitSharePct: 90 }) };
    const out = applyHeatOverlayToEdges(edges, nodes, byUp, NOW, true);
    // input -> guard feeds the hot guard -> ollama wire, so it glows at 3.
    expect(out[0].style).toMatchObject({ stroke: '#fbbf24', strokeWidth: 4.5 });
  });

  it('does not propagate heat two hops back', () => {
    const chain = [
      node('input-1', 'inputNode'),
      node('a-1', 'privacyGuardNode'),
      node('b-1', 'semanticGuardNode'),
      node('ollama-1', 'ollamaNode'),
    ];
    const chainEdges = [
      edge('e1', 'input-1', 'a-1'),
      edge('e2', 'a-1', 'b-1'),
      edge('e3', 'b-1', 'ollama-1'),
    ];
    const byUp = { 'ollama-1': telemetry({ requests: 25, hitSharePct: 90 }) };
    const out = applyHeatOverlayToEdges(chainEdges, chain, byUp, NOW, true);
    expect(out[2].style).toMatchObject({ stroke: '#ffffff' }); // level 4
    expect(out[1].style).toMatchObject({ stroke: '#fbbf24' }); // level 3
    expect(out[0]).toBe(chainEdges[0]); // two hops back stays cold
  });

  it('never overrides the animated flag', () => {
    const animatedEdges = [
      { ...edge('e1', 'input-1', 'ollama-1'), animated: true },
      { ...edge('e2', 'input-1', 'cold-1'), animated: false },
    ];
    const byUp = { 'ollama-1': telemetry({ requests: 25, hitSharePct: 90 }) };
    const out = applyHeatOverlayToEdges(animatedEdges, nodes, byUp, NOW, true);
    expect(out[0].animated).toBe(true);
    expect(out[1].animated).toBe(false);
    expect(out[1]).toBe(animatedEdges[1]);
  });

  it('never mutates the stored edges or their style objects', () => {
    const byUp = { 'ollama-1': telemetry({ requests: 25, hitSharePct: 90 }) };
    const before = JSON.stringify(edges);
    applyHeatOverlayToEdges(edges, nodes, byUp, NOW, true);
    expect(JSON.stringify(edges)).toBe(before);
  });

  it('lets the simulation overlay win over heat (heat first, simulation second)', () => {
    const simNodes = [node('input-1', 'inputNode'), node('switchyard-1', 'switchyardNode'), node('ollama-1', 'ollamaNode')];
    const simEdges = [edge('e-in-sw', 'input-1', 'switchyard-1'), edge('e-sw-ol', 'switchyard-1', 'ollama-1')];
    const byUp = { 'ollama-1': telemetry({ requests: 25, hitSharePct: 90 }) };
    const heated = applyHeatOverlayToEdges(simEdges, simNodes, byUp, NOW, true);
    expect(heated[1].style).toMatchObject({ stroke: '#ffffff' });

    const explanation: SimulatedExplanation = {
      model: 'test',
      strategy: 'test',
      complexity: { score: 1, label: 'low', tokenEstimate: 10, hasImages: false, hasTools: false },
      steps: [],
      rankedUpstreams: [{ id: 'ollama-1', name: 'ollama', type: 'ollama' }],
      chosenUpstreamId: 'ollama-1',
    };
    const composed = applySimulationOverlayToEdges(heated, simNodes, explanation);
    // The chosen hop is emerald, not heat-white: simulation wins.
    expect(composed[1].style).toMatchObject({ stroke: '#10b981', strokeWidth: 5.5 });
    expect(composed[1].animated).toBe(true);
    expect(composed[0].style).toMatchObject({ stroke: '#10b981' });
  });
});
