import crypto from 'node:crypto';
import { getDb } from './db.js';
import { recordAuditEvent } from './audit.js';
import { validateUpstreamHttpEndpoint } from './ssrf-guard.js';
import {
  DEFAULT_ZTAGENT_CONFIG,
  normalizeZtAgentConfig,
  scanDestructiveActionSignatures,
  scanToolOutputSecrets,
  type ZtAgentConfig,
  type ZtAgentContainedIdentity,
  type ZtAgentDestructiveMatch,
  type ZtAgentEvaluationResult,
  type ZtAgentOpaConfig,
  type ZtAgentSidecarConfig,
  type ZtAgentSummary,
} from './ztagent-types.js';

export * from './ztagent-types.js';

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

function extractTextFromMessagesAndTools(messages?: any[], tools?: any[]): string {
  const parts: string[] = [];
  if (Array.isArray(messages)) {
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue;
      if (typeof msg.content === 'string') {
        parts.push(msg.content);
      } else if (Array.isArray(msg.content)) {
        for (const p of msg.content) {
          if (p && typeof p === 'object' && typeof p.text === 'string') {
            parts.push(p.text);
          }
        }
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          const name = tc?.function?.name || tc?.name || '';
          const args =
            typeof tc?.function?.arguments === 'string'
              ? tc.function.arguments
              : JSON.stringify(tc?.function?.arguments ?? tc?.arguments ?? '');
          parts.push(`${name} ${args}`);
        }
      }
    }
  }
  if (Array.isArray(tools) && tools.length > 0) {
    parts.push(JSON.stringify(tools));
  }
  return parts.join('\n');
}

/**
 * Checks whether a caller identity (`subject`) is currently contained in SQLite.
 * Automatically evicts expired containment entries.
 */
export function isIdentityContained(subject: string): ZtAgentContainedIdentity | null {
  const clean = subject.trim();
  if (!clean) return null;
  const db = getDb();
  const row = db
    .prepare(
      `SELECT subject, reason, event_id, trigger_type, contained_at, expires_at, metadata_json
       FROM ztagent_contained_identities WHERE subject = ?`
    )
    .get(clean) as
    | {
        subject: string;
        reason: string;
        event_id: string;
        trigger_type: ZtAgentContainedIdentity['triggerType'];
        contained_at: string;
        expires_at: string | null;
        metadata_json: string;
      }
    | undefined;
  if (!row) return null;

  if (row.expires_at) {
    const expMs = Date.parse(row.expires_at);
    if (Number.isFinite(expMs) && Date.now() >= expMs) {
      db.prepare('DELETE FROM ztagent_contained_identities WHERE subject = ?').run(clean);
      return null;
    }
  }

  let metadata: Record<string, unknown> = {};
  try {
    metadata = JSON.parse(row.metadata_json || '{}');
  } catch {
    metadata = {};
  }

  return {
    subject: row.subject,
    reason: row.reason,
    eventId: row.event_id,
    triggerType: row.trigger_type,
    containedAt: row.contained_at,
    expiresAt: row.expires_at,
    metadata,
  };
}

/**
 * Lists all currently contained subjects (newest first), filtering expired entries.
 */
export function listContainedIdentities(): ZtAgentContainedIdentity[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT subject, reason, event_id, trigger_type, contained_at, expires_at, metadata_json
       FROM ztagent_contained_identities ORDER BY contained_at DESC`
    )
    .all() as Array<{
    subject: string;
    reason: string;
    event_id: string;
    trigger_type: ZtAgentContainedIdentity['triggerType'];
    contained_at: string;
    expires_at: string | null;
    metadata_json: string;
  }>;

  const now = Date.now();
  const active: ZtAgentContainedIdentity[] = [];
  for (const row of rows) {
    if (row.expires_at) {
      const expMs = Date.parse(row.expires_at);
      if (Number.isFinite(expMs) && now >= expMs) {
        db.prepare('DELETE FROM ztagent_contained_identities WHERE subject = ?').run(row.subject);
        continue;
      }
    }
    let metadata: Record<string, unknown> = {};
    try {
      metadata = JSON.parse(row.metadata_json || '{}');
    } catch {
      metadata = {};
    }
    active.push({
      subject: row.subject,
      reason: row.reason,
      eventId: row.event_id,
      triggerType: row.trigger_type,
      containedAt: row.contained_at,
      expiresAt: row.expires_at,
      metadata,
    });
  }
  return active;
}

/**
 * Removes a subject from the local containment blocklist and records an audit event.
 */
export function unblockContainedIdentity(subject: string, actorId = 'admin'): boolean {
  const clean = subject.trim();
  if (!clean) return false;
  const db = getDb();
  const result = db.prepare('DELETE FROM ztagent_contained_identities WHERE subject = ?').run(clean);
  const removed = Number(result?.changes || 0) > 0;
  if (removed) {
    recordAuditEvent({
      actorId,
      actorRole: 'admin',
      action: 'ztagent.identity.unblocked',
      resourceType: 'identity',
      resourceId: clean,
      details: { subject: clean },
    });
  }
  return removed;
}

/**
 * Records an anomaly/block event for 24h threshold tracking and returns the recent count.
 */
export function recordZtAgentAnomaly(
  subject: string,
  category: string,
  details: Record<string, unknown> = {}
): number {
  const clean = subject.trim() || 'default';
  const db = getDb();
  const now = Date.now();
  db.prepare(
    `INSERT INTO ztagent_anomaly_events (subject, category, timestamp_ms, details_json)
     VALUES (?, ?, ?, ?)`
  ).run(clean, category, now, JSON.stringify(details));
  return countRecentAnomalies(clean, TWENTY_FOUR_HOURS_MS);
}

export function countRecentAnomalies(
  subject: string,
  windowMs = TWENTY_FOUR_HOURS_MS
): number {
  const clean = subject.trim() || 'default';
  const db = getDb();
  const cutoff = Date.now() - windowMs;
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM ztagent_anomaly_events WHERE subject = ? AND timestamp_ms >= ?`
    )
    .get(clean, cutoff) as { cnt?: number } | undefined;
  return Number(row?.cnt || 0);
}

export function getZtAgentSummary(): ZtAgentSummary {
  const db = getDb();
  const cutoff = Date.now() - TWENTY_FOUR_HOURS_MS;
  const row = db
    .prepare(`SELECT COUNT(*) AS cnt FROM ztagent_anomaly_events WHERE timestamp_ms >= ?`)
    .get(cutoff) as { cnt?: number } | undefined;
  const containedIdentities = listContainedIdentities();
  return {
    containedCount: containedIdentities.length,
    anomaliesLast24h: Number(row?.cnt || 0),
    containedIdentities,
  };
}

/**
 * Dispatches an optional SOAR / IdP revocation webhook after local containment is persisted.
 * SSRF-validated; webhook failure never weakens local containment.
 */
export async function dispatchContainmentWebhook(
  config: ZtAgentConfig,
  record: ZtAgentContainedIdentity,
  hops = 0
): Promise<{ sent: boolean; status?: number; error?: string }> {
  const webhookUrl = config.containment?.webhookUrl?.trim();
  if (!webhookUrl) return { sent: false };

  const ssrf = await validateUpstreamHttpEndpoint(webhookUrl, { allowLoopbackAndLan: true });
  if (!ssrf.ok) {
    return { sent: false, error: `SSRF blocked containment webhook: ${ssrf.reason}` };
  }

  const payload = JSON.stringify({
    event: 'ztagent.identity.contained',
    eventId: record.eventId,
    subject: record.subject,
    reason: record.reason,
    triggerType: record.triggerType,
    containedAt: record.containedAt,
    metadata: record.metadata || {},
  });

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-eluvix-hops': String(hops + 1),
  };
  if (config.containment.webhookSecret) {
    const sig = crypto
      .createHmac('sha256', config.containment.webhookSecret)
      .update(payload, 'utf8')
      .digest('hex');
    headers['x-eluvix-signature'] = `sha256=${sig}`;
  }

  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers,
      body: payload,
      redirect: 'manual',
      signal: AbortSignal.timeout(3000),
    });
    return { sent: res.ok, status: res.status };
  } catch (err: any) {
    return { sent: false, error: err?.message || 'webhook dispatch failed' };
  }
}

/**
 * Fail-closed local identity containment: persists the subject block in SQLite and writes a
 * tamper-evident audit entry synchronously, then dispatches any configured revocation webhook.
 */
export async function containIdentity(params: {
  subject: string;
  reason: string;
  triggerType: ZtAgentContainedIdentity['triggerType'];
  actorId?: string;
  expiresAt?: string | null;
  metadata?: Record<string, unknown>;
  config?: ZtAgentConfig;
  hops?: number;
}): Promise<ZtAgentContainedIdentity> {
  const clean = params.subject.trim() || 'default';
  const eventId = `zt_${crypto.randomBytes(8).toString('hex')}`;
  const containedAt = new Date().toISOString();
  const metadata = params.metadata || {};

  const db = getDb();
  db.prepare(
    `INSERT INTO ztagent_contained_identities (
      subject, reason, event_id, trigger_type, contained_at, expires_at, metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(subject) DO UPDATE SET
      reason = excluded.reason,
      event_id = excluded.event_id,
      trigger_type = excluded.trigger_type,
      contained_at = excluded.contained_at,
      expires_at = excluded.expires_at,
      metadata_json = excluded.metadata_json`
  ).run(
    clean,
    params.reason,
    eventId,
    params.triggerType,
    containedAt,
    params.expiresAt ?? null,
    JSON.stringify(metadata)
  );

  recordAuditEvent({
    actorId: params.actorId || clean,
    actorRole: 'agent',
    action: 'ztagent.identity.contained',
    resourceType: 'identity',
    resourceId: clean,
    details: {
      eventId,
      triggerType: params.triggerType,
      reason: params.reason,
      metadata,
    },
  });

  const record: ZtAgentContainedIdentity = {
    subject: clean,
    reason: params.reason,
    eventId,
    triggerType: params.triggerType,
    containedAt,
    expiresAt: params.expiresAt ?? null,
    metadata,
  };

  if (params.config?.containment?.webhookUrl) {
    await dispatchContainmentWebhook(params.config, record, params.hops ?? 0);
  }

  return record;
}

/**
 * Evaluates an external OPA Data API decision URL (`POST <url>` with `{ input }`).
 */
export async function evaluateOpaPolicy(
  opa: ZtAgentOpaConfig | undefined,
  input: Record<string, unknown>,
  hops = 0
): Promise<{ allowed: boolean; evaluated: boolean; reason?: string }> {
  if (!opa?.enabled || !opa.url) {
    return { allowed: true, evaluated: false };
  }

  const ssrf = await validateUpstreamHttpEndpoint(opa.url, { allowLoopbackAndLan: true });
  if (!ssrf.ok) {
    return {
      allowed: !opa.failClosed,
      evaluated: false,
      reason: `SSRF blocked OPA URL: ${ssrf.reason}`,
    };
  }

  try {
    const timeoutMs = Math.max(100, Math.min(30000, Number(opa.timeoutMs || 1500)));
    const res = await fetch(opa.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-eluvix-hops': String(hops + 1),
      },
      body: JSON.stringify({ input }),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      return {
        allowed: !opa.failClosed,
        evaluated: true,
        reason: `OPA returned HTTP ${res.status}`,
      };
    }

    const body = (await res.json()) as { result?: boolean | { allow?: boolean; reason?: string } };
    if (typeof body?.result === 'boolean') {
      return {
        allowed: body.result,
        evaluated: true,
        reason: body.result ? undefined : 'Denied by OPA Rego policy',
      };
    }
    if (body?.result && typeof body.result === 'object' && typeof body.result.allow === 'boolean') {
      return {
        allowed: body.result.allow,
        evaluated: true,
        reason: body.result.allow
          ? undefined
          : body.result.reason || 'Denied by OPA Rego policy',
      };
    }

    return {
      allowed: !opa.failClosed,
      evaluated: true,
      reason: 'OPA returned unrecognized decision payload',
    };
  } catch (err: any) {
    return {
      allowed: !opa.failClosed,
      evaluated: false,
      reason: `OPA unreachable: ${err?.message || 'request failed'}`,
    };
  }
}

/**
 * Probes an optional ZTAgent Core FastAPI sidecar (`/health` + `/admin/api/summary`).
 */
export async function probeZtAgentSidecar(
  sidecar: ZtAgentSidecarConfig | undefined,
  hops = 0
): Promise<{
  reachable: boolean;
  endpoint?: string;
  healthStatus?: string;
  summary?: Record<string, unknown>;
  error?: string;
}> {
  if (!sidecar?.endpoint) {
    return { reachable: false, error: 'Missing ZTAgent sidecar endpoint' };
  }
  const base = sidecar.endpoint.trim().replace(/\/+$/, '');
  const ssrf = await validateUpstreamHttpEndpoint(base, { allowLoopbackAndLan: true });
  if (!ssrf.ok) {
    return { reachable: false, endpoint: base, error: `SSRF blocked: ${ssrf.reason}` };
  }

  const headers: Record<string, string> = {
    'x-eluvix-hops': String(hops + 1),
  };
  if (sidecar.apiKey) {
    headers.Authorization = `Bearer ${sidecar.apiKey}`;
  }
  const timeoutMs = Math.max(100, Math.min(30000, Number(sidecar.timeoutMs || 2000)));

  try {
    const healthRes = await fetch(`${base}/health`, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!healthRes.ok) {
      return {
        reachable: false,
        endpoint: base,
        error: `Health probe HTTP ${healthRes.status}`,
      };
    }
    let healthStatus = 'ok';
    try {
      const h = (await healthRes.json()) as { status?: string };
      if (h?.status) healthStatus = String(h.status);
    } catch {}

    let summary: Record<string, unknown> | undefined;
    try {
      const sumRes = await fetch(`${base}/admin/api/summary`, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (sumRes.ok) {
        summary = (await sumRes.json()) as Record<string, unknown>;
      }
    } catch {}

    return { reachable: true, endpoint: base, healthStatus, summary };
  } catch (err: any) {
    return {
      reachable: false,
      endpoint: base,
      error: err?.message || 'ZTAgent sidecar unreachable',
    };
  }
}

export async function unblockSidecarIdentity(
  sidecar: ZtAgentSidecarConfig | undefined,
  subject: string,
  hops = 0
): Promise<{ unblocked: boolean; error?: string }> {
  if (!sidecar?.enabled || !sidecar.endpoint) {
    return { unblocked: false };
  }
  const base = sidecar.endpoint.trim().replace(/\/+$/, '');
  const ssrf = await validateUpstreamHttpEndpoint(base, { allowLoopbackAndLan: true });
  if (!ssrf.ok) {
    return { unblocked: false, error: `SSRF blocked: ${ssrf.reason}` };
  }
  const headers: Record<string, string> = {
    'x-eluvix-hops': String(hops + 1),
  };
  if (sidecar.apiKey) {
    headers.Authorization = `Bearer ${sidecar.apiKey}`;
  }

  try {
    const res = await fetch(`${base}/admin/api/identities/${encodeURIComponent(subject)}`, {
      method: 'DELETE',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(Math.max(100, Math.min(30000, Number(sidecar.timeoutMs || 2000)))),
    });
    return { unblocked: res.ok };
  } catch (err: any) {
    return { unblocked: false, error: err?.message || 'sidecar unblock failed' };
  }
}

/**
 * Runs the full ZTAgent Zero-Trust pre-execution gate:
 *   1. Local identity containment blocklist check
 *   2. Destructive-command signature scan across prompts & tool calls
 *   3. 24h anomaly counter tracking & threshold containment
 *   4. Optional OPA Rego policy evaluation
 */
export async function evaluateZtAgentGate(params: {
  config?: ZtAgentConfig;
  subject: string;
  role?: string;
  model?: string;
  messages?: any[];
  tools?: any[];
  hops?: number;
}): Promise<ZtAgentEvaluationResult> {
  const cfg = normalizeZtAgentConfig(params.config || DEFAULT_ZTAGENT_CONFIG);
  const subject = (params.subject || 'default').trim() || 'default';
  const hops = params.hops ?? 0;

  if (!cfg.enabled) {
    return {
      allowed: true,
      mode: cfg.mode,
      decision: 'allow',
      contained: false,
      matchedRules: [],
    };
  }

  // 1. Check local containment blocklist first (fail-closed)
  const existing = isIdentityContained(subject);
  if (existing) {
    const observeOnly = cfg.mode === 'observe';
    return {
      allowed: observeOnly,
      mode: cfg.mode,
      decision: observeOnly ? 'warn' : 'contain',
      contained: true,
      reason: `Identity "${subject}" is contained: ${existing.reason}`,
      matchedRules: [],
      eventId: existing.eventId,
    };
  }

  // 2. Signature scan across prompts & tool calls
  let matchedRules: ZtAgentDestructiveMatch[] = [];
  if (cfg.signatureScan !== false) {
    const combined = extractTextFromMessagesAndTools(params.messages, params.tools);
    matchedRules = scanDestructiveActionSignatures(combined);
  }

  // 3. Optional OPA policy check
  let opaAllowed = true;
  let opaReason: string | undefined;
  if (cfg.opa?.enabled) {
    const opaRes = await evaluateOpaPolicy(
      cfg.opa,
      {
        subject,
        role: params.role || 'operator',
        model: params.model || 'auto',
        matchedRuleIds: matchedRules.map((m) => m.ruleId),
        hasTools: Array.isArray(params.tools) && params.tools.length > 0,
      },
      hops
    );
    opaAllowed = opaRes.allowed;
    opaReason = opaRes.reason;
  }

  const hasMatches = matchedRules.length > 0;
  const hasContainMatch = matchedRules.some((m) => m.severity === 'contain');

  if (!hasMatches && opaAllowed) {
    return {
      allowed: true,
      mode: cfg.mode,
      decision: 'allow',
      contained: false,
      matchedRules: [],
      opaAllowed: true,
    };
  }

  const reason = hasMatches
    ? matchedRules.map((m) => `${m.label} (${m.ruleId})`).join('; ')
    : opaReason || 'Denied by ZTAgent Zero-Trust policy';

  const anomaliesLast24h = recordZtAgentAnomaly(subject, hasMatches ? 'signature' : 'opa', {
    model: params.model,
    matchedRuleIds: matchedRules.map((m) => m.ruleId),
    opaAllowed,
  });

  if (cfg.mode === 'observe') {
    return {
      allowed: true,
      mode: cfg.mode,
      decision: 'warn',
      contained: false,
      reason,
      matchedRules,
      anomaliesLast24h,
      opaAllowed,
    };
  }

  const shouldContain =
    cfg.containment.enabled &&
    ((cfg.containment.autoContainOnCritical && hasContainMatch) ||
      anomaliesLast24h >= cfg.containment.maxBlocksPer24h);

  if (shouldContain) {
    const contained = await containIdentity({
      subject,
      reason,
      triggerType: hasContainMatch ? 'critical-signature' : 'anomaly-threshold',
      actorId: subject,
      metadata: {
        model: params.model,
        anomaliesLast24h,
        matchedRuleIds: matchedRules.map((m) => m.ruleId),
      },
      config: cfg,
      hops,
    });
    return {
      allowed: false,
      mode: cfg.mode,
      decision: 'contain',
      contained: true,
      reason,
      matchedRules,
      anomaliesLast24h,
      opaAllowed,
      eventId: contained.eventId,
    };
  }

  recordAuditEvent({
    actorId: subject,
    actorRole: params.role || 'agent',
    action: 'ztagent.request.blocked',
    resourceType: 'chat_request',
    resourceId: params.model || 'auto',
    details: { reason, anomaliesLast24h, matchedRuleIds: matchedRules.map((m) => m.ruleId) },
  });

  return {
    allowed: false,
    mode: cfg.mode,
    decision: 'block',
    contained: false,
    reason,
    matchedRules,
    anomaliesLast24h,
    opaAllowed,
  };
}

export { scanToolOutputSecrets };
