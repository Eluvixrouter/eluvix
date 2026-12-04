import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { validateLoopbackUrl } from './headers.js';

// H5: opencode binary allowlist. A configured binary is honoured only if it
// is an absolute path in this list; anything else (bare name, relative path,
// or an absolute path outside the list) falls back to 'opencode' resolved
// via the operator's PATH (never via a config-supplied PATH — see
// sanitizeChildEnv in execute.ts, which strips PATH from config env).
// Standard install locations only; add a path here deliberately, never
// from config, if opencode is installed elsewhere.
export const OPENCODE_BINARY_ALLOWLIST: readonly string[] = [
  '/usr/local/bin/opencode',
  '/usr/bin/opencode',
  '/opt/homebrew/bin/opencode',
  ...(process.env.HOME ? [path.join(process.env.HOME, '.local/bin/opencode')] : []),
];

export function resolveOpencodeBinary(configured?: string): string {
  const value = String(configured || 'opencode').trim();
  if (!value) return 'opencode';
  if (path.isAbsolute(value)) {
    return OPENCODE_BINARY_ALLOWLIST.includes(path.normalize(value)) ? path.normalize(value) : 'opencode';
  }
  // Bare name (including the default 'opencode'): only the plain binary
  // name is honoured, resolved via the operator's PATH; any other bare
  // name falls back to 'opencode' rather than executing an arbitrary name.
  return 'opencode';
}

// H5 (defence in depth at the spawn site): strip loader/env keys that must
// never reach the child from config env. OPENCODE_* is intentionally NOT
// stripped here — the adapter itself sets OPENCODE_CONFIG_CONTENT /
// OPENCODE_DISABLE_PROJECT_CONFIG after sanitising config env in execute.ts.
const SPAWN_DANGEROUS_ENV_KEYS = ['LD_PRELOAD', 'LD_LIBRARY_PATH', 'NODE_OPTIONS'];
function sanitizeSpawnEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    if (SPAWN_DANGEROUS_ENV_KEYS.includes(k) || k.startsWith('DYLD_')) continue;
    out[k] = v;
  }
  return out;
}

export async function findFreeLoopbackPort(): Promise<number> {
  // L9 (port race — NOT FIXED, see spawnOpenCodeServer below): this binds
  // a port and releases it before the child rebinds it, so a local process
  // that wins the race can impersonate the server. No per-run token
  // mechanism is supportable here: the stock `opencode serve` invocation
  // in this repo has no auth/token flag (checked at HEAD 012316a; do not
  // invent one), and holding the socket open across spawn would make the
  // child's own bind fail with EADDRINUSE. Mitigation needs an opencode
  // serve auth flag or a reverse-proxy in front of the server.
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export function buildOpenCodeConfigContent(opts: {
  eluvixBaseUrl: string;
  eluvixApiKey: string;
  model: string;
  paperclipHeaders: Record<string, string>;
  egressPolicy?: string;
  runtimeMcp?: { url?: string; token?: string };
  stepTiering?: boolean;
  approvalPolicy?: string;
  autoApproveTools?: string;
}): string {
  const headers: Record<string, string> = {
    ...opts.paperclipHeaders,
  };
  if (opts.egressPolicy && opts.egressPolicy !== 'inherit') {
    headers['x-eluvix-egress'] = opts.egressPolicy;
  }
  if (opts.stepTiering !== undefined) {
    headers['x-eluvix-step-tiering'] = opts.stepTiering ? '1' : '0';
  }
  if (opts.approvalPolicy) {
    headers['x-eluvix-approval-policy'] = opts.approvalPolicy;
  }

  const normalizedModel = opts.model.trim() || 'eluvix/auto';
  const modelKey = normalizedModel.startsWith('eluvix/')
    ? normalizedModel.slice('eluvix/'.length)
    : normalizedModel;

  const modelsMap: Record<string, { name: string }> = {
    auto: { name: 'eluvix/auto' },
    'fast-local': { name: 'eluvix/fast-local' },
    'code-specialist': { name: 'eluvix/code-specialist' },
    'heavy-reasoning': { name: 'eluvix/heavy-reasoning' },
    'frontier-verified': { name: 'eluvix/frontier-verified' },
    [modelKey]: { name: normalizedModel },
  };

  const allowList = String(opts.autoApproveTools || '')
    .split(/[\n,]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  let permission: Record<string, string> | undefined;
  if (opts.approvalPolicy === 'deny-all') {
    permission = { edit: 'deny', bash: 'deny', webfetch: 'deny' };
  } else if (opts.approvalPolicy === 'allowlist') {
    permission = {
      edit: allowList.includes('edit') || allowList.includes('write_file') ? 'allow' : 'ask',
      bash: allowList.includes('bash') || allowList.includes('run_command') ? 'allow' : 'ask',
      webfetch: allowList.includes('webfetch') ? 'allow' : 'ask',
    };
  } else if (opts.approvalPolicy === 'auto-approve-readonly') {
    permission = {
      edit: 'ask',
      bash: 'ask',
      read: 'allow',
    };
  }

  const configObj: Record<string, unknown> = {
    $schema: 'https://opencode.ai/config.json',
    provider: {
      eluvix: {
        npm: '@ai-sdk/openai-compatible',
        name: 'Eluvix Switchyard',
        options: {
          baseURL: `${opts.eluvixBaseUrl.replace(/\/$/, '')}/v1`,
          apiKey: opts.eluvixApiKey,
          headers,
        },
        models: modelsMap,
      },
    },
    model: `eluvix/${modelKey}`,
    ...(opts.stepTiering !== false ? { small_model: 'eluvix/fast-local' } : {}),
    ...(permission ? { permission } : {}),
  };

  if (opts.runtimeMcp?.url) {
    // H4 (runtimeMcp.url): same loopback-only rule as eluvixBaseUrl /
    // PAPERCLIP_API_URL. The URL carries an Authorization Bearer token into
    // the OpenCode config, so a non-loopback URL would exfiltrate it to an
    // attacker MCP server. Fail closed (throw) before the config is built.
    const checked = validateLoopbackUrl(opts.runtimeMcp.url);
    if (!checked.ok) {
      throw new Error(`runtimeMcp.url is not a loopback URL: ${checked.reason}`);
    }
    configObj.mcp = {
      paperclip: {
        type: 'remote',
        url: checked.url,
        ...(opts.runtimeMcp.token
          ? { headers: { Authorization: `Bearer ${opts.runtimeMcp.token}` } }
          : {}),
      },
    };
  }

  return JSON.stringify(configObj);
}

export interface SpawnedOpenCodeServer {
  baseUrl: string;
  port: number;
  proc: ChildProcess;
  stop: () => Promise<void>;
}

export async function spawnOpenCodeServer(opts: {
  binary: string;
  cwd: string;
  env: Record<string, string | undefined>;
  signal?: AbortSignal;
  onLog: (stream: 'stdout' | 'stderr', chunk: string) => void | Promise<void>;
}): Promise<SpawnedOpenCodeServer> {
  const port = await findFreeLoopbackPort();
  const baseUrl = `http://127.0.0.1:${port}`;

  // H5: binary is re-resolved against the allowlist here as well as in the
  // caller, so a raw configured value can never reach spawn unchecked.
  const proc = spawn(
    resolveOpencodeBinary(opts.binary),
    ['serve', '--hostname', '127.0.0.1', '--port', String(port)],
    {
      cwd: opts.cwd,
      env: sanitizeSpawnEnv(opts.env) as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    }
  );

  proc.stdout?.on('data', (d) => {
    void opts.onLog('stdout', String(d));
  });
  proc.stderr?.on('data', (d) => {
    void opts.onLog('stderr', String(d));
  });

  const stop = async () => {
    if (proc.killed || proc.exitCode !== null) return;
    proc.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          if (proc.exitCode === null) proc.kill('SIGKILL');
        } catch {}
        resolve();
      }, 3000);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };

  if (opts.signal) {
    if (opts.signal.aborted) {
      await stop();
      throw new Error('Execution aborted');
    }
    opts.signal.addEventListener('abort', () => {
      void stop();
    });
  }

  // Poll readiness on /global/health or /session
  const deadline = Date.now() + 15_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`opencode serve exited prematurely with code ${proc.exitCode}`);
    }
    try {
      const res = await fetch(`${baseUrl}/session`);
      if (res.ok || res.status === 404) {
        ready = true;
        break;
      }
    } catch {
      // keep polling
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  if (!ready) {
    await stop();
    throw new Error(`Timed out waiting for opencode serve on ${baseUrl}`);
  }

  return { baseUrl, port, proc, stop };
}
