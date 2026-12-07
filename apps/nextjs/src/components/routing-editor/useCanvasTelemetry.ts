import { useState, useEffect, useCallback } from 'react';
import type { NodeLiveTelemetry } from './NodeHealthIndicator';

export interface CanvasTelemetrySnapshot {
  byUpstreamId: Record<string, NodeLiveTelemetry>;
  totalRequests: number;
  lastUpdated: number | null;
}

export interface ObservabilityLogEntry {
  upstream_id?: string;
  duration_ms?: number;
  status?: number;
  timestamp?: string;
}

/**
 * Pure snapshot builder for `/api/v1/observability` request logs, kept
 * separate from the hook so it is unit-testable without React.
 *
 * Per upstream it records request count, average/p95 latency, hit share
 * over the whole window, and `lastSeenAt`: the newest parseable log
 * `timestamp` for that upstream (epoch ms), falling back to the poll
 * time (`nowMs`) when a log has no timestamp or it does not parse.
 * `lastSeenAt` drives edge-heat age decay in `edge-heat.ts`.
 */
export function buildTelemetrySnapshot(
  logs: ObservabilityLogEntry[],
  nowMs: number
): CanvasTelemetrySnapshot {
  const total = logs.length;
  if (total === 0) {
    return { byUpstreamId: {}, totalRequests: 0, lastUpdated: nowMs };
  }

  const grouped = new Map<string, { durations: number[]; lastSeenAt: number }>();
  for (const l of logs) {
    const upId = String(l.upstream_id || '').trim();
    if (!upId) continue;
    const entry = grouped.get(upId) || { durations: [], lastSeenAt: Number.NaN };
    entry.durations.push(Number(l.duration_ms || 0));
    const parsed = typeof l.timestamp === 'string' ? Date.parse(l.timestamp) : Number.NaN;
    if (Number.isFinite(parsed) && (!Number.isFinite(entry.lastSeenAt) || parsed > entry.lastSeenAt)) {
      entry.lastSeenAt = parsed;
    }
    grouped.set(upId, entry);
  }

  const byUpstreamId: Record<string, NodeLiveTelemetry> = {};
  for (const [upId, { durations, lastSeenAt }] of Array.from(grouped.entries())) {
    const sorted = [...durations].sort((a, b) => a - b);
    const sum = sorted.reduce((acc, v) => acc + v, 0);
    const avgLatencyMs = Math.round(sum / sorted.length);
    const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
    const p95LatencyMs = Math.round(sorted[p95Idx] || avgLatencyMs);
    const hitSharePct = Math.round((sorted.length / total) * 100);

    byUpstreamId[upId] = {
      requests: sorted.length,
      avgLatencyMs,
      p95LatencyMs,
      hitSharePct,
      activeRecently: true,
      lastSeenAt: Number.isFinite(lastSeenAt) ? lastSeenAt : nowMs,
    };
  }

  return {
    byUpstreamId,
    totalRequests: total,
    lastUpdated: nowMs,
  };
}

export function useCanvasTelemetry(enabled: boolean, pollIntervalMs = 8000) {
  const [snapshot, setSnapshot] = useState<CanvasTelemetrySnapshot>({
    byUpstreamId: {},
    totalRequests: 0,
    lastUpdated: null,
  });

  const refresh = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/observability?limit=100');
      if (!res.ok) return;
      const json = await res.json();
      if (!json?.success || !json?.data) return;

      const logs: ObservabilityLogEntry[] = Array.isArray(json.data.logs) ? json.data.logs : [];
      setSnapshot(buildTelemetrySnapshot(logs, Date.now()));
    } catch {
      // Fail silently on telemetry poll
    }
  }, []);

  // Initial refresh, kicked off from a timer callback rather than
  // synchronously in the effect body (react-hooks/set-state-in-effect);
  // the first snapshot still lands before the next paint.
  useEffect(() => {
    if (!enabled) return;
    const timer = setTimeout(() => {
      refresh();
    }, 0);
    const interval = setInterval(refresh, pollIntervalMs);
    return () => {
      clearTimeout(timer);
      clearInterval(interval);
    };
  }, [enabled, pollIntervalMs, refresh]);

  return { snapshot, refresh };
}
