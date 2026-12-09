/**
 * Live edge heat for the Eluvix Visual Node Routing Editor.
 *
 * When live telemetry is on, the canvas polls `/api/v1/observability`
 * (see `useCanvasTelemetry`) and learns, per upstream, how many requests
 * it served recently. This module turns that per-upstream activity into a
 * "wire getting hot" glow on the edges feeding the busy node:
 *
 *   cold (level 0) -> warm red -> orange -> amber/yellow -> bright white
 *
 * Levels are RELATIVE to the poll window (last 100 request logs, ~8s
 * cadence), not absolute throughput: a lone upstream taking every request
 * in a quiet window reads as hot. Age decay cools a wire back to cold
 * within about a minute of its last sighting.
 *
 * Honest limitation: the 8s poll + last-100-logs window makes the glow
 * approximate — an edge lights because its upstream was busy recently,
 * not because a specific request just crossed it. True per-request
 * hop-by-hop flow would need the hop trace streamed to the canvas.
 *
 * Pure functions only, zero `node:*` imports: this module is imported by
 * client-rendered code (RoutingEditor), so it must stay browser-safe
 * (repo AGENTS.md §4.1). It never mutates its inputs — in particular it
 * never mutates stored `edges` state, which gets saved and compiled.
 */
import type { CSSProperties } from 'react';
import type { NodeLiveTelemetry } from './NodeHealthIndicator';

/** A wire with no sighting newer than this is cold, whatever its volume was. */
export const HEAT_STALE_MS = 60_000;
/** Past this age a wire has started cooling: one heat level is shed. */
export const HEAT_COOL_MS = 30_000;

/** Minimal structural shape of a React Flow node, for heat matching. */
export interface HeatGraphNode {
  id: string;
  type?: string | null;
}

/** Minimal structural shape of a React Flow edge, for heat styling. */
export interface HeatGraphEdge {
  id: string;
  source: string;
  target: string;
  style?: CSSProperties;
  animated?: boolean;
}

export type HeatLevel = 0 | 1 | 2 | 3 | 4;

/**
 * Heat thresholds (documented so the ramp can be retuned in one place).
 *
 * Base level comes from request volume in the poll window:
 *   >= 20 requests -> 4 (white-hot)   >= 10 -> 3   >= 4 -> 2   >= 1 -> 1
 * Hit share can raise the level when the upstream actually saw traffic
 * (requests >= 4, so a single request in a one-log window cannot spike
 * the wire to white-hot on share alone):
 *   >= 50% share -> 4   >= 25% -> 3   >= 10% -> 2
 *
 * Age decay (only when `lastSeenAt` is a finite epoch-ms timestamp;
 * records without one are treated as fresh):
 *   age > 60s -> 0 (cold)   age > 30s -> level - 1 (cooling)
 */
export function heatLevelForTelemetry(
  t: NodeLiveTelemetry | undefined,
  nowMs: number
): HeatLevel {
  if (!t || !t.requests || t.requests <= 0) return 0;

  let level: number =
    t.requests >= 20 ? 4 : t.requests >= 10 ? 3 : t.requests >= 4 ? 2 : 1;

  if (t.requests >= 4) {
    const shareLevel =
      t.hitSharePct >= 50 ? 4 : t.hitSharePct >= 25 ? 3 : t.hitSharePct >= 10 ? 2 : 0;
    level = Math.max(level, shareLevel);
  }

  const lastSeen = t.lastSeenAt;
  if (typeof lastSeen === 'number' && Number.isFinite(lastSeen)) {
    const ageMs = nowMs - lastSeen;
    if (ageMs > HEAT_STALE_MS) return 0;
    if (ageMs > HEAT_COOL_MS) level = Math.max(0, level - 1);
  }

  return level as HeatLevel;
}

/** Wire-heating ramp: warm red -> orange -> amber/yellow -> bright white. */
export const HEAT_RAMP: Record<Exclude<HeatLevel, 0>, {
  stroke: string;
  strokeWidth: number;
  glowPx: number;
}> = {
  1: { stroke: '#ef4444', strokeWidth: 2.5, glowPx: 4 },
  2: { stroke: '#f97316', strokeWidth: 3.5, glowPx: 8 },
  3: { stroke: '#fbbf24', strokeWidth: 4.5, glowPx: 12 },
  4: { stroke: '#ffffff', strokeWidth: 6, glowPx: 16 },
};

/**
 * Style override for one heat level, layered over the edge's existing
 * style. Level 0 returns the base style untouched. The edge's `animated`
 * flag is never changed here — heat is a color/width/glow effect only,
 * so a marching-dash edge keeps marching and a still edge stays still.
 */
export function heatEdgeStyle(level: HeatLevel, baseStyle?: CSSProperties): CSSProperties {
  if (level === 0) return baseStyle || {};
  const ramp = HEAT_RAMP[level];
  return {
    ...(baseStyle || {}),
    stroke: ramp.stroke,
    strokeWidth: ramp.strokeWidth,
    // Glow via a drop-shadow on the SVG path; React Flow applies the
    // edge `style` to the path element, where CSS filters work.
    filter: `drop-shadow(0 0 ${ramp.glowPx}px ${ramp.stroke})`,
  };
}

/**
 * Shared telemetry matcher, extracted from RoutingEditor's node sync so
 * nodes and edges match upstream telemetry the same way: exact node id
 * first, then a case-insensitive id match, then a type-name prefix match
 * (e.g. upstream id `ollama-1` matches a node of type `ollamaNode`).
 */
export function matchTelemetryForNode(
  node: HeatGraphNode,
  byUpstreamId: Record<string, NodeLiveTelemetry>
): NodeLiveTelemetry | undefined {
  const exact = byUpstreamId[node.id];
  if (exact) return exact;
  const prefixKey = Object.keys(byUpstreamId).find(
    (k) =>
      k.toLowerCase() === node.id.toLowerCase() ||
      (node.type &&
        k.toLowerCase().includes(node.type.replace(/Node$/i, '').toLowerCase()))
  );
  return prefixKey ? byUpstreamId[prefixKey] : undefined;
}

/**
 * Applies the heat overlay to a copy of the edge list. Pure: returns the
 * input array unchanged when `enabled` is false, and returns each cold
 * edge object untouched (same reference) so React Flow does not re-render
 * edges that did not change.
 *
 * Heating rule: an edge takes the full heat level of its TARGET node's
 * matched telemetry. Edges feeding a node that leads into a hot node get
 * one level less (one-hop-back propagation, so the wire leading into the
 * hot segment glows too). Propagation is a single reverse-adjacency pass
 * — no full path tracing, and cycles are harmless because levels are
 * computed once from the static node map before any edge is styled.
 *
 * Compose UNDER the simulation overlay: callers apply heat first, then
 * `applySimulationOverlayToEdges`, so an open route simulation always
 * wins over heat.
 */
export function applyHeatOverlayToEdges<E extends HeatGraphEdge, N extends HeatGraphNode>(
  displayEdges: E[],
  nodes: N[],
  byUpstreamId: Record<string, NodeLiveTelemetry>,
  nowMs: number,
  enabled: boolean
): E[] {
  if (!enabled) return displayEdges;

  const nodeLevel = new Map<string, HeatLevel>();
  for (const node of nodes) {
    nodeLevel.set(node.id, heatLevelForTelemetry(matchTelemetryForNode(node, byUpstreamId), nowMs));
  }
  if (Array.from(nodeLevel.values()).every((level) => level === 0)) {
    return displayEdges;
  }

  const outgoing = new Map<string, string[]>();
  for (const edge of displayEdges) {
    const targets = outgoing.get(edge.source) || [];
    targets.push(edge.target);
    outgoing.set(edge.source, targets);
  }

  return displayEdges.map((edge) => {
    const direct = nodeLevel.get(edge.target) || 0;
    let level = direct;
    // One hop back: the wire into a node that feeds a hot node glows
    // one level cooler than the hottest node it can reach in one hop.
    for (const nextTarget of outgoing.get(edge.target) || []) {
      const nextLevel = nodeLevel.get(nextTarget) || 0;
      if (nextLevel > 0) level = Math.max(level, nextLevel - 1);
    }
    if (level === 0) return edge;
    return { ...edge, style: heatEdgeStyle(level as HeatLevel, edge.style) };
  });
}
