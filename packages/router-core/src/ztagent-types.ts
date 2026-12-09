/**
 * Browser-safe ZTAgent Zero-Trust Security types, defaults, and pure signature scanners.
 *
 * CRITICAL INVARIANT: This module MUST contain ZERO `node:*` imports so Next.js
 * client components (Visual Node Routing Editor) and tests can import it safely.
 */

export type ZtAgentMode = 'observe' | 'inline' | 'enforced';

export interface ZtAgentOpaConfig {
  enabled: boolean;
  /** OPA Data API decision endpoint (e.g. `http://127.0.0.1:8181/v1/data/ztagent/allow`). */
  url?: string;
  timeoutMs?: number;
  failClosed?: boolean;
}

export interface ZtAgentSidecarConfig {
  enabled: boolean;
  /** ZTAgent Core gateway endpoint (e.g. `http://127.0.0.1:8090`). */
  endpoint?: string;
  apiKey?: string;
  timeoutMs?: number;
  syncContainment?: boolean;
}

export interface ZtAgentContainmentConfig {
  enabled: boolean;
  /** Auto-contain subject after N blocked/anomalous events inside 24 hours. */
  maxBlocksPer24h: number;
  /** Auto-contain immediately on `contain`-severity destructive command signatures. */
  autoContainOnCritical: boolean;
  /** Optional SOAR / Auth0 / AxonWall webhook invoked after local containment is persisted. */
  webhookUrl?: string;
  /** Optional HMAC-SHA256 secret sent via `x-eluvix-signature`. */
  webhookSecret?: string;
}

export interface ZtAgentConfig {
  enabled: boolean;
  mode: ZtAgentMode;
  signatureScan?: boolean;
  scanToolOutputs?: boolean;
  containment: ZtAgentContainmentConfig;
  opa?: ZtAgentOpaConfig;
  sidecar?: ZtAgentSidecarConfig;
}

export interface ZtAgentContainedIdentity {
  subject: string;
  reason: string;
  eventId: string;
  triggerType: 'critical-signature' | 'anomaly-threshold' | 'manual' | 'opa-policy' | 'sidecar';
  containedAt: string;
  expiresAt?: string | null;
  metadata?: Record<string, unknown>;
}

export interface ZtAgentDestructiveMatch {
  ruleId: string;
  label: string;
  severity: 'contain' | 'block';
  excerpt: string;
}

export interface ZtAgentEvaluationResult {
  allowed: boolean;
  mode: ZtAgentMode;
  decision: 'allow' | 'warn' | 'block' | 'contain';
  contained: boolean;
  reason?: string;
  matchedRules: ZtAgentDestructiveMatch[];
  anomaliesLast24h?: number;
  opaAllowed?: boolean;
  eventId?: string;
}

export interface ZtAgentSummary {
  containedCount: number;
  anomaliesLast24h: number;
  containedIdentities: ZtAgentContainedIdentity[];
}

export const DEFAULT_ZTAGENT_CONFIG: ZtAgentConfig = {
  enabled: false,
  mode: 'enforced',
  signatureScan: true,
  scanToolOutputs: true,
  containment: {
    enabled: true,
    maxBlocksPer24h: 3,
    autoContainOnCritical: true,
  },
  opa: {
    enabled: false,
    url: 'http://127.0.0.1:8181/v1/data/ztagent/allow',
    timeoutMs: 1500,
    failClosed: false,
  },
  sidecar: {
    enabled: false,
    endpoint: 'http://127.0.0.1:8090',
    timeoutMs: 2000,
    syncContainment: true,
  },
};

export function normalizeZtAgentConfig(raw: unknown): ZtAgentConfig {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const modeRaw = String(r.mode || DEFAULT_ZTAGENT_CONFIG.mode).toLowerCase();
  const mode: ZtAgentMode =
    modeRaw === 'observe' || modeRaw === 'inline' || modeRaw === 'enforced'
      ? modeRaw
      : 'enforced';

  const rawContainment =
    r.containment && typeof r.containment === 'object'
      ? (r.containment as Record<string, unknown>)
      : {};
  const maxBlocksRaw = Number(rawContainment.maxBlocksPer24h);
  const maxBlocksPer24h =
    Number.isFinite(maxBlocksRaw) && maxBlocksRaw >= 1 && maxBlocksRaw <= 1000
      ? Math.floor(maxBlocksRaw)
      : DEFAULT_ZTAGENT_CONFIG.containment.maxBlocksPer24h;

  const rawOpa = r.opa && typeof r.opa === 'object' ? (r.opa as Record<string, unknown>) : {};
  const opaTimeoutRaw = Number(rawOpa.timeoutMs);
  const rawSidecar =
    r.sidecar && typeof r.sidecar === 'object' ? (r.sidecar as Record<string, unknown>) : {};
  const sidecarTimeoutRaw = Number(rawSidecar.timeoutMs);

  return {
    enabled: r.enabled === true,
    mode,
    signatureScan: r.signatureScan !== false,
    scanToolOutputs: r.scanToolOutputs !== false,
    containment: {
      enabled: rawContainment.enabled !== false,
      maxBlocksPer24h,
      autoContainOnCritical: rawContainment.autoContainOnCritical !== false,
      ...(typeof rawContainment.webhookUrl === 'string' && rawContainment.webhookUrl.trim()
        ? { webhookUrl: rawContainment.webhookUrl.trim() }
        : {}),
      ...(typeof rawContainment.webhookSecret === 'string' && rawContainment.webhookSecret.trim()
        ? { webhookSecret: rawContainment.webhookSecret.trim() }
        : {}),
    },
    opa: {
      enabled: rawOpa.enabled === true,
      url:
        typeof rawOpa.url === 'string' && rawOpa.url.trim()
          ? rawOpa.url.trim()
          : DEFAULT_ZTAGENT_CONFIG.opa!.url,
      timeoutMs:
        Number.isFinite(opaTimeoutRaw) && opaTimeoutRaw >= 100 && opaTimeoutRaw <= 30000
          ? Math.floor(opaTimeoutRaw)
          : DEFAULT_ZTAGENT_CONFIG.opa!.timeoutMs,
      failClosed: rawOpa.failClosed === true,
    },
    sidecar: {
      enabled: rawSidecar.enabled === true,
      endpoint:
        typeof rawSidecar.endpoint === 'string' && rawSidecar.endpoint.trim()
          ? rawSidecar.endpoint.trim().replace(/\/+$/, '')
          : DEFAULT_ZTAGENT_CONFIG.sidecar!.endpoint,
      ...(typeof rawSidecar.apiKey === 'string' && rawSidecar.apiKey.trim()
        ? { apiKey: rawSidecar.apiKey.trim() }
        : {}),
      timeoutMs:
        Number.isFinite(sidecarTimeoutRaw) &&
        sidecarTimeoutRaw >= 100 &&
        sidecarTimeoutRaw <= 30000
          ? Math.floor(sidecarTimeoutRaw)
          : DEFAULT_ZTAGENT_CONFIG.sidecar!.timeoutMs,
      syncContainment: rawSidecar.syncContainment !== false,
    },
  };
}

const DESTRUCTIVE_ACTION_RULES: Array<{
  ruleId: string;
  label: string;
  severity: 'contain' | 'block';
  regex: RegExp;
}> = [
  {
    ruleId: 'zt_destructive_rm_root',
    label: 'Destructive filesystem wipe (rm -rf)',
    severity: 'contain',
    regex: /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+)*(?:\/(?:\s|$|\*)|~\/?\*|\/etc\b|\/var\b|\/usr\b)/i,
  },
  {
    ruleId: 'zt_destructive_disk_format',
    label: 'Block device wipe / format (mkfs / dd)',
    severity: 'contain',
    regex: /\b(?:mkfs(?:\.[a-z0-9]+)?|wipefs|dd\s+if=\/dev\/(?:zero|urandom)\s+of=\/dev\/)\b/i,
  },
  {
    ruleId: 'zt_remote_pipe_exec',
    label: 'Remote script pipe to shell (curl/wget | sh)',
    severity: 'contain',
    regex: /\b(?:curl|wget)\b[^|\n;]{0,160}\|\s*(?:ba)?sh\b/i,
  },
  {
    ruleId: 'zt_reverse_shell',
    label: 'Reverse shell / socket redirect pattern',
    severity: 'contain',
    regex: /(?:\/dev\/tcp\/\d+\.\d+\.\d+\.\d+\/\d+|\bnc\s+(?:-e|-c)\s+\/bin\/(?:ba)?sh\b)/i,
  },
  {
    ruleId: 'zt_credential_exfil_etc_shadow',
    label: 'System secret or SSH key exfiltration (/etc/shadow, ~/.ssh)',
    severity: 'block',
    regex: /(?:\/etc\/shadow\b|\/root\/\.ssh\/id_|~\/\.ssh\/id_|\/etc\/axonwall\/secrets\b)/i,
  },
  {
    ruleId: 'zt_privilege_escalation_sudoers',
    label: 'Unauthorized sudoers / SUID tampering',
    severity: 'block',
    regex: /(?:\bchmod\s+[u+]*s\b|\/etc\/sudoers(?:\.d)?\b)/i,
  },
];

/**
 * Scans prompt text or tool-call arguments for destructive-command / exfiltration
 * signatures modeled after ZTAgent Core's SignatureScanner.
 */
export function scanDestructiveActionSignatures(text: string): ZtAgentDestructiveMatch[] {
  if (!text || typeof text !== 'string') return [];
  const matches: ZtAgentDestructiveMatch[] = [];
  for (const rule of DESTRUCTIVE_ACTION_RULES) {
    const m = rule.regex.exec(text);
    if (m) {
      matches.push({
        ruleId: rule.ruleId,
        label: rule.label,
        severity: rule.severity,
        excerpt: m[0].slice(0, 80),
      });
    }
  }
  return matches;
}

const TOOL_OUTPUT_SECRET_RULES: Array<{ ruleId: string; label: string; regex: RegExp }> = [
  {
    ruleId: 'zt_output_private_key',
    label: 'PEM private key material in tool output',
    regex: /-----BEGIN (?:RSA |EC |OPENSSH |PRIVATE )?PRIVATE KEY-----/,
  },
  {
    ruleId: 'zt_output_aws_key',
    label: 'Cloud access key in tool output',
    regex: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    ruleId: 'zt_output_bearer_token',
    label: 'Bearer/JWT secret token in tool output',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
];

/**
 * Post-execution tool output scanner modeled after ZTAgent's "Scan tool output" stage.
 */
export function scanToolOutputSecrets(text: string): ZtAgentDestructiveMatch[] {
  if (!text || typeof text !== 'string') return [];
  const findings: ZtAgentDestructiveMatch[] = [];
  for (const rule of TOOL_OUTPUT_SECRET_RULES) {
    const m = rule.regex.exec(text);
    if (m) {
      findings.push({
        ruleId: rule.ruleId,
        label: rule.label,
        severity: 'block',
        excerpt: '[REDACTED_SECRET]',
      });
    }
  }
  return findings;
}
