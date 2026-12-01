import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isLocalComposeEndpoint,
  getComposeServicesForConfig,
  getRequiredServicesForConfig,
} from '@/lib/docker-catalog';
import {
  DEFAULT_SGLANG_MODEL,
  sanitizeSglangModelPath,
  generateSglangComposeOverrideYaml,
} from '@/lib/orchestration/sglang-compose';
import { orchestratorManager } from '@/lib/orchestration/manager';
import { type CommandExecutionResult } from '@/lib/orchestration/executor';
import { decompileConfigToGraph } from '@/lib/orchestration/decompiler';

function okCmd(command: string, args: string[], stdout = ''): CommandExecutionResult {
  return { command, args, exitCode: 0, stdout, stderr: '', success: true, durationMs: 5 };
}

describe('docker-catalog local endpoint filtering', () => {
  it('distinguishes local/compose endpoints from bare-metal/LAN endpoints', () => {
    expect(isLocalComposeEndpoint(undefined)).toBe(true);
    expect(isLocalComposeEndpoint('')).toBe(true);
    expect(isLocalComposeEndpoint('http://localhost:8000')).toBe(true);
    expect(isLocalComposeEndpoint('http://127.0.0.1:30000/v1')).toBe(true);
    expect(isLocalComposeEndpoint('http://[::1]:11434')).toBe(true);
    expect(isLocalComposeEndpoint('http://vllm:8000')).toBe(true);
    expect(isLocalComposeEndpoint('http://sglang:30000')).toBe(true);

    expect(isLocalComposeEndpoint('http://10.64.206.1:8000')).toBe(false);
    expect(isLocalComposeEndpoint('http://192.168.1.50:30000')).toBe(false);
    expect(isLocalComposeEndpoint('https://gpu.athena.lan:30000')).toBe(false);
  });

  it('skips local vllm/sglang compose containers when upstreams point to LAN or remote servers', () => {
    const remoteCfg = {
      strategy: 'cost-complexity',
      upstreams: [
        { id: 'vllm-remote', name: 'Remote vLLM', type: 'vllm', endpoint: 'http://10.64.206.1:8000', models: ['Qwen/Qwen3-27B'] },
        { id: 'sglang-remote', name: 'Remote SGLang', type: 'sglang', endpoint: 'http://192.168.1.50:30000', models: ['deepseek-ai/DeepSeek-R1'] },
      ],
    } as any;

    expect(getRequiredServicesForConfig(remoteCfg)).toEqual(['switchyard']);
    expect(getComposeServicesForConfig(remoteCfg)).toEqual(['switchyard']);

    const localCfg = {
      strategy: 'cost-complexity',
      upstreams: [
        { id: 'vllm-local', name: 'Local vLLM', type: 'vllm', endpoint: 'http://127.0.0.1:8000', models: ['qwen'] },
        { id: 'sglang-local', name: 'Local SGLang', type: 'sglang', endpoint: 'http://localhost:30000', models: ['Qwen/Qwen2.5-0.5B-Instruct'] },
      ],
    } as any;

    expect(getComposeServicesForConfig(localCfg)).toEqual(['vllm', 'sglang']);
  });
});

describe('generateSglangComposeOverrideYaml', () => {
  it('emits sglang.launch_server with ipc:host, HF_TOKEN, NVIDIA GPU reservation, and clamps TP to host GPU count', () => {
    const res = generateSglangComposeOverrideYaml(
      {
        id: 'sglang-nvfp4-1',
        models: ['deepseek-ai/DeepSeek-R1-NVFP4'],
        disaggregation: { tensorParallelSize: 4 },
      },
      { port: 30000, gpuVendor: 'nvidia', gpuCount: 1 }
    );

    expect(res.modelPath).toBe('deepseek-ai/DeepSeek-R1-NVFP4');
    expect(res.requestedTp).toBe(4);
    expect(res.effectiveTp).toBe(1);
    expect(res.tpClamped).toBe(true);
    expect(res.yaml).toContain('ipc: host');
    expect(res.yaml).toContain('HF_TOKEN: "${HF_TOKEN:-}"');
    expect(res.yaml).toContain('"python3"');
    expect(res.yaml).toContain('"sglang.launch_server"');
    expect(res.yaml).toContain('"deepseek-ai/DeepSeek-R1-NVFP4"');
    expect(res.yaml).toContain('"--tp"\n      - "1"');
    expect(res.yaml).toContain('driver: nvidia');
  });

  it('sanitizes wildcards and unsafe model paths and omits GPU reservation on cpu/amd hosts', () => {
    expect(sanitizeSglangModelPath('*')).toBe(DEFAULT_SGLANG_MODEL);
    expect(sanitizeSglangModelPath('auto')).toBe(DEFAULT_SGLANG_MODEL);
    expect(sanitizeSglangModelPath('bad;rm -rf /')).toBe(DEFAULT_SGLANG_MODEL);
    expect(sanitizeSglangModelPath('../escape')).toBe(DEFAULT_SGLANG_MODEL);
    expect(sanitizeSglangModelPath('-flag')).toBe(DEFAULT_SGLANG_MODEL);

    const res = generateSglangComposeOverrideYaml(
      { models: ['*', 'auto', 'meta-llama/Llama-3.1-8B-Instruct'] },
      { port: 30001, gpuVendor: 'cpu' }
    );
    expect(res.modelPath).toBe('meta-llama/Llama-3.1-8B-Instruct');
    expect(res.yaml).toContain('"127.0.0.1:${SGLANG_PORT:-30001}:30000"');
    expect(res.yaml).not.toContain('driver: nvidia');
  });
});

describe('OrchestrationManager SGLang compose handling & crash inspection', () => {
  const origRuntimeDir = process.env.ELUVIX_RUNTIME_CONFIG_DIR;
  const origXdgConfig = process.env.XDG_CONFIG_HOME;
  const origXdgData = process.env.XDG_DATA_HOME;
  let tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    process.env.XDG_CONFIG_HOME = makeTempDir('eluvix-sglang-cfg-');
    process.env.XDG_DATA_HOME = makeTempDir('eluvix-sglang-data-');
    process.env.ELUVIX_RUNTIME_CONFIG_DIR = makeTempDir('eluvix-sglang-rt-');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (origRuntimeDir === undefined) delete process.env.ELUVIX_RUNTIME_CONFIG_DIR;
    else process.env.ELUVIX_RUNTIME_CONFIG_DIR = origRuntimeDir;
    if (origXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = origXdgConfig;
    if (origXdgData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = origXdgData;
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tempDirs = [];
  });

  it('writes docker-compose.sglang.yml with clamped TP on single-GPU NVIDIA, uses 600s timeout, and reports container crash logs', async () => {
    const commands: Array<{ cmd: string; args: string[]; timeoutMs?: number }> = [];
    vi.spyOn(orchestratorManager, 'runCommand').mockImplementation(async (cmd, args, opts) => {
      commands.push({ cmd, args, timeoutMs: opts?.timeoutMs });
      if (cmd === 'docker' && args[0] === 'info') return okCmd(cmd, args, '29.10.1');
      if (cmd === 'bash' && args.includes('detect')) {
        return okCmd(cmd, args, '{"vendor":"nvidia","model":"NVIDIA GH200","gpuCount":1}');
      }
      if (cmd === 'docker' && args[0] === 'ps') return okCmd(cmd, args, '');
      if (cmd === 'docker' && args.includes('up')) return okCmd(cmd, args, 'Container eluvix-sglang Started');
      if (cmd === 'docker' && args[0] === 'inspect') return okCmd(cmd, args, 'restarting|3|0');
      if (cmd === 'docker' && args[0] === 'logs') return okCmd(cmd, args, 'CUDA error: out of memory');
      return okCmd(cmd, args);
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ status: 'ok' }), { status: 200 })
    );

    const cfg = {
      strategy: 'cost-complexity',
      upstreams: [
        {
          id: 'sglang-1',
          name: 'SGLang Local',
          type: 'sglang',
          endpoint: 'http://localhost:30000',
          models: ['deepseek-ai/DeepSeek-R1-NVFP4'],
          disaggregation: { tensorParallelSize: 4 },
        },
      ],
    };

    const res = await orchestratorManager.deploy({
      tier: 'compose',
      compiledConfigs: { rawRouterConfig: cfg, eluvixJson: JSON.stringify(cfg) },
    });

    const overridePath = path.join(process.env.ELUVIX_RUNTIME_CONFIG_DIR!, 'docker-compose.sglang.yml');
    expect(fs.existsSync(overridePath)).toBe(true);
    const yaml = fs.readFileSync(overridePath, 'utf-8');
    expect(yaml).toContain('"--tp"\n      - "1"');
    expect(res.logs.some((l) => l.includes('Clamped SGLang tensor parallel size from TP=4 to TP=1'))).toBe(true);

    const composeUp = commands.find((c) => c.cmd === 'docker' && c.args.includes('up'));
    expect(composeUp).toBeDefined();
    expect(composeUp!.args).toContain('-f');
    expect(composeUp!.args).toContain(overridePath);
    expect(composeUp!.args).toContain('sglang');
    expect(composeUp!.timeoutMs).toBe(600000);

    expect(res.success).toBe(false);
    expect(res.message).toContain('sglang');
    expect(res.logs.some((l) => l.includes('restarting') && l.includes('restarts=3'))).toBe(true);
    expect(res.logs.some((l) => l.includes('CUDA error: out of memory'))).toBe(true);
  });

  it('skips CUDA-only sglang from compose target services on non-NVIDIA hosts with a warning', async () => {
    const commands: Array<{ cmd: string; args: string[] }> = [];
    vi.spyOn(orchestratorManager, 'runCommand').mockImplementation(async (cmd, args) => {
      commands.push({ cmd, args });
      if (cmd === 'docker' && args[0] === 'info') return okCmd(cmd, args, '29.10.1');
      if (cmd === 'bash' && args.includes('detect')) return okCmd(cmd, args, '{"vendor":"cpu","model":"CPU","gpuCount":0}');
      if (cmd === 'docker' && args[0] === 'ps') return okCmd(cmd, args, '');
      if (cmd === 'docker' && args.includes('up')) return okCmd(cmd, args, 'ok');
      return okCmd(cmd, args);
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ status: 'ok' }), { status: 200 })
    );

    const cfg = {
      strategy: 'cost-complexity',
      upstreams: [
        {
          id: 'sglang-1',
          name: 'SGLang Local',
          type: 'sglang',
          endpoint: 'http://localhost:30000',
          models: ['Qwen/Qwen2.5-0.5B-Instruct'],
        },
      ],
    };

    const res = await orchestratorManager.deploy({
      tier: 'docker',
      compiledConfigs: { rawRouterConfig: cfg, eluvixJson: JSON.stringify(cfg) },
    });

    expect(res.success).toBe(true);
    const composeUp = commands.find((c) => c.cmd === 'docker' && c.args.includes('up'));
    expect(composeUp).toBeDefined();
    expect(composeUp!.args).not.toContain('sglang');
    expect(res.logs.some((l) => l.includes('Skipping CUDA-only sglang container'))).toBe(true);
  });
});

describe('SemanticCacheNode handles & decompiler alignment', () => {
  it('defines miss sourceHandle before hit sourceHandle in SemanticCacheNode.tsx', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../components/routing-editor/nodes/SemanticCacheNode.tsx'),
      'utf8'
    );
    const missIdx = src.indexOf('id="miss"');
    const hitIdx = src.indexOf('id="hit"');
    expect(missIdx).toBeGreaterThan(-1);
    expect(hitIdx).toBeGreaterThan(missIdx);
  });

  it('decompileConfigToGraph sets sourceHandle: "miss" on the outgoing semantic-cache edge', () => {
    const graph = decompileConfigToGraph({
      strategy: 'cost-complexity',
      cache: { enabled: true, mode: 'semantic', similarityThreshold: 0.9, ttlSeconds: 3600 },
      upstreams: [
        { id: 'ollama-1', name: 'Ollama', type: 'ollama', endpoint: 'http://127.0.0.1:11434', priority: 10, models: ['smollm'] },
      ],
    } as any);

    const cacheToSwitchyard = graph.edges.find(
      (e) => e.source === 'semantic-cache-1' && e.target === 'switchyard-1'
    );
    expect(cacheToSwitchyard).toBeDefined();
    expect(cacheToSwitchyard?.sourceHandle).toBe('miss');
  });
});
