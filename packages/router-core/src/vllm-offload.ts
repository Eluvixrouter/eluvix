/**
 * Browser-safe vLLM HBM + NVRAM Offloading helpers.
 *
 * Covers:
 *   1. HBM allocation (`--gpu-memory-utilization`)
 *   2. Tiered KV Cache Offloading:
 *      - Native vLLM v0.14+ / V1 `OffloadingConnector` + `TieringOffloadingSpec`
 *        (HBM -> Host RAM -> NVRAM/Storage)
 *      - `LMCacheConnectorV1` + `lmcache_config.yaml` (`LMCACHE_CONFIG_FILE`)
 *   3. Model Weight Offloading (when weights exceed HBM):
 *      - Zero-copy UVA offloading (`--cpu-offload-gb`) for NVRAM/CXL-as-RAM
 *      - Async layerwise prefetching (`--offload-backend prefetch`)
 *
 * IMPORTANT: Must contain ZERO `node:*` imports so browser/client bundles
 * (`VllmNode.tsx`, `compiler.ts`, `diagnostics.ts`) can import types and helpers safely.
 */

import {
  escapeShellArg,
  sanitizePositiveInt,
  sanitizeSafeIdentifier,
} from './shell-utils.js';

export type VllmKvOffloadConnector = 'none' | 'OffloadingConnector' | 'LMCacheConnectorV1';
export type VllmKvOffloadSpecName =
  | 'TieringOffloadingSpec'
  | 'CPUOffloadingSpec'
  | 'FSOffloadingSpec';
export type VllmKvEvictionPolicy = 'lru' | 'arc';
export type VllmKvRole = 'kv_both' | 'kv_producer' | 'kv_consumer';
export type VllmSecondaryTier = 'STORAGE' | 'NVRAM' | 'CXL';
export type VllmWeightOffloadMode = 'none' | 'uva' | 'prefetch';
export type VllmOffloadPresetId =
  | 'tiered-kv-nvme'
  | 'lmcache-nvme'
  | 'weight-uva-cxl'
  | 'weight-async-prefetch'
  | 'hybrid-kv-and-weights';

export interface VllmLmCacheConfig {
  localDiskPath?: string;
  maxLocalDiskGb?: number;
  maxLocalCpuGb?: number;
  chunkSize?: number;
  configFilePath?: string;
  saveDecodeCache?: boolean;
  useOdirect?: boolean;
}

export interface VllmKvOffloadConfig {
  enabled?: boolean;
  connector?: VllmKvOffloadConnector;
  specName?: VllmKvOffloadSpecName;
  evictionPolicy?: VllmKvEvictionPolicy;
  kvRole?: VllmKvRole;
  cpuBytesToUseGb?: number;
  blockSize?: number;
  gdsBackend?: 'gds' | 'posix';
  secondaryTiers?: VllmSecondaryTier[];
  fsReadThreads?: number;
  fsWriteThreads?: number;
  lmcache?: VllmLmCacheConfig;
}

export interface VllmWeightOffloadConfig {
  mode?: VllmWeightOffloadMode;
  cpuOffloadGb?: number;
  groupSize?: number;
  numInGroup?: number;
  prefetchStep?: number;
  offloadParams?: string[];
}

export interface VllmOffloadConfig {
  enabled?: boolean;
  gpuMemoryUtilization?: number;
  kvOffload?: VllmKvOffloadConfig;
  weightOffload?: VllmWeightOffloadConfig;
  nvramMountPath?: string;
  applyToCompose?: boolean;
}

export interface VllmOffloadPresetSpec {
  id: VllmOffloadPresetId;
  label: string;
  shortLabel: string;
  description: string;
  config: VllmOffloadConfig;
}

export const VLLM_OFFLOAD_PRESETS: Record<VllmOffloadPresetId, VllmOffloadPresetSpec> = {
  'tiered-kv-nvme': {
    id: 'tiered-kv-nvme',
    label: 'Tiered KV Cache (HBM -> RAM -> NVMe/Storage)',
    shortLabel: 'KV Tiering',
    description:
      'Native vLLM v0.14+ OffloadingConnector with TieringOffloadingSpec spilling evicted KV blocks via 32 GiB pinned host RAM to STORAGE/NVRAM.',
    config: {
      enabled: true,
      gpuMemoryUtilization: 0.9,
      kvOffload: {
        enabled: true,
        connector: 'OffloadingConnector',
        kvRole: 'kv_both',
        cpuBytesToUseGb: 32,
        secondaryTiers: ['STORAGE'],
      },
      weightOffload: {
        mode: 'none',
      },
      nvramMountPath: '/mnt/nvme/vllm-kv',
      applyToCompose: true,
    },
  },
  'lmcache-nvme': {
    id: 'lmcache-nvme',
    label: 'LMCache v1 NVMe / NVRAM Disk Offload',
    shortLabel: 'LMCache NVMe',
    description:
      'LMCacheConnectorV1 with generated lmcache_config.yaml (LMCACHE_CONFIG_FILE) for direct NVMe/NVRAM prefix cache persistence.',
    config: {
      enabled: true,
      gpuMemoryUtilization: 0.9,
      kvOffload: {
        enabled: true,
        connector: 'LMCacheConnectorV1',
        kvRole: 'kv_both',
        cpuBytesToUseGb: 16,
        lmcache: {
          localDiskPath: '/mnt/nvme/lmcache',
          maxLocalDiskGb: 100,
          maxLocalCpuGb: 16,
          chunkSize: 256,
          configFilePath: './lmcache_config.yaml',
          saveDecodeCache: false,
          useOdirect: true,
        },
      },
      weightOffload: {
        mode: 'none',
      },
      nvramMountPath: '/mnt/nvme/lmcache',
      applyToCompose: true,
    },
  },
  'weight-uva-cxl': {
    id: 'weight-uva-cxl',
    label: 'Weight Offload: Zero-Copy UVA / CXL Memory',
    shortLabel: 'UVA / CXL',
    description:
      'Spills oversized model weights into host RAM / byte-addressable CXL NVRAM via --cpu-offload-gb 32.',
    config: {
      enabled: true,
      gpuMemoryUtilization: 0.9,
      kvOffload: {
        enabled: false,
        connector: 'none',
      },
      weightOffload: {
        mode: 'uva',
        cpuOffloadGb: 32,
      },
      applyToCompose: true,
    },
  },
  'weight-async-prefetch': {
    id: 'weight-async-prefetch',
    label: 'Weight Offload: Async Layerwise Prefetch',
    shortLabel: 'Async Prefetch',
    description:
      'Streams model layers from host/NVRAM memory ahead of compute with --offload-backend prefetch.',
    config: {
      enabled: true,
      gpuMemoryUtilization: 0.9,
      kvOffload: {
        enabled: false,
        connector: 'none',
      },
      weightOffload: {
        mode: 'prefetch',
        groupSize: 4,
        numInGroup: 2,
        prefetchStep: 1,
      },
      applyToCompose: true,
    },
  },
  'hybrid-kv-and-weights': {
    id: 'hybrid-kv-and-weights',
    label: 'Hybrid: Tiered KV + UVA Weight Offload',
    shortLabel: 'Hybrid KV+UVA',
    description:
      'Combines TieringOffloadingSpec KV cache spill to NVRAM/Storage with Zero-Copy UVA weight offloading.',
    config: {
      enabled: true,
      gpuMemoryUtilization: 0.88,
      kvOffload: {
        enabled: true,
        connector: 'OffloadingConnector',
        kvRole: 'kv_both',
        cpuBytesToUseGb: 32,
        secondaryTiers: ['STORAGE'],
      },
      weightOffload: {
        mode: 'uva',
        cpuOffloadGb: 32,
      },
      nvramMountPath: '/mnt/nvme/vllm-kv',
      applyToCompose: true,
    },
  },
};

const VALID_KV_CONNECTORS = new Set<VllmKvOffloadConnector>([
  'none',
  'OffloadingConnector',
  'LMCacheConnectorV1',
]);
const VALID_KV_SPEC_NAMES = new Set<VllmKvOffloadSpecName>([
  'TieringOffloadingSpec',
  'CPUOffloadingSpec',
  'FSOffloadingSpec',
]);
const VALID_EVICTION_POLICIES = new Set<VllmKvEvictionPolicy>(['lru', 'arc']);
const VALID_KV_ROLES = new Set<VllmKvRole>(['kv_both', 'kv_producer', 'kv_consumer']);
const VALID_SECONDARY_TIERS = new Set<VllmSecondaryTier>(['STORAGE', 'NVRAM', 'CXL']);
const VALID_WEIGHT_MODES = new Set<VllmWeightOffloadMode>(['none', 'uva', 'prefetch']);
const SAFE_ABS_POSIX_PATH_RE = /^\/[a-zA-Z0-9._\/-]+$/;
const SAFE_DOCKER_IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]*$/;
const SAFE_PARAM_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;

const GIB_BYTES = 1024 * 1024 * 1024;

function stripControlChars(raw: unknown): string {
  return String(raw ?? '').replace(/[\x00-\x1f\x7f]/g, '');
}

function sanitizeImageRef(
  raw: unknown,
  fallback = 'vllm/vllm-openai:latest'
): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('..') || !SAFE_DOCKER_IMAGE_RE.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

export function isVllmOffloadActive(
  cfg?: VllmOffloadConfig | null
): cfg is VllmOffloadConfig {
  return Boolean(cfg && cfg.enabled === true);
}

/**
 * Computes SharedOffloadRegion page-alignment padding efficiency. On 64 KiB ARM64
 * kernels (`CONFIG_ARM64_64K_PAGES`), `CPUOffloadingSpec` (`perRankRegion = true`)
 * wastes `/dev/shm` capacity if a worker's KV block bytes drop below `65,536 B`.
 */
export function computeSharedOffloadPaddingEfficiency(params: {
  workerKvBytesPerToken: number;
  blockSize: number;
  worldSize?: number;
  pageSizeBytes?: number;
  perRankRegion?: boolean;
}): {
  rawChunkBytes: number;
  alignedChunkBytes: number;
  paddingEfficiency: number;
} {
  const worldSize = Math.max(1, Math.floor(params.worldSize ?? 1));
  const pageSize = Math.max(4096, Math.floor(params.pageSizeBytes ?? 65536));
  const roundUp = (x: number) => Math.ceil(x / pageSize) * pageSize;
  const rawWorker = Math.max(1, Math.floor(params.workerKvBytesPerToken * params.blockSize));
  const rawTotal = rawWorker * worldSize;
  const alignedChunkBytes = params.perRankRegion
    ? worldSize * roundUp(rawWorker)
    : roundUp(rawTotal);
  const paddingEfficiency = alignedChunkBytes > 0 ? Number((rawTotal / alignedChunkBytes).toFixed(4)) : 0;
  return {
    rawChunkBytes: rawTotal,
    alignedChunkBytes,
    paddingEfficiency,
  };
}

export function sanitizeGpuMemoryUtilization(
  raw: unknown,
  fallback = 0.9
): number {
  const num = typeof raw === 'number' ? raw : parseFloat(String(raw));
  if (!Number.isFinite(num) || num <= 0) {
    return fallback;
  }
  const clamped = Math.max(0.1, Math.min(0.98, num));
  return Number(clamped.toFixed(2));
}

export function sanitizePositiveFloat(
  raw: unknown,
  fallback: number,
  min = 0.5,
  max = 65536
): number {
  if (raw == null) return fallback;
  const num = typeof raw === 'number' ? raw : parseFloat(String(raw));
  if (!Number.isFinite(num) || num < min) {
    return fallback;
  }
  return Number(Math.min(max, num).toFixed(2));
}

/**
 * Validates and normalizes an absolute POSIX directory path for NVRAM/NVMe mounts.
 * Rejects control characters, `..` traversal segments, and shell/YAML metacharacters.
 */
export function sanitizeVllmStoragePath(
  raw: unknown,
  fallback: string
): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = stripControlChars(raw).trim();
  if (!cleaned) return fallback;
  const normalized = cleaned.replace(/\/+/g, '/');
  if (
    !SAFE_ABS_POSIX_PATH_RE.test(normalized) ||
    normalized.split('/').some((seg) => seg === '..')
  ) {
    return fallback;
  }
  return normalized.length > 1 && normalized.endsWith('/')
    ? normalized.slice(0, -1)
    : normalized;
}

export function sanitizeVllmConfigFilePath(
  raw: unknown,
  fallback = './lmcache_config.yaml'
): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = stripControlChars(raw).trim();
  if (!cleaned) return fallback;
  if (
    !/^(\.\/|\/)?[a-zA-Z0-9._\/-]+$/.test(cleaned) ||
    cleaned.split('/').some((seg) => seg === '..')
  ) {
    return fallback;
  }
  return cleaned;
}

export function sanitizeSecondaryTiers(raw: unknown): VllmSecondaryTier[] {
  if (!Array.isArray(raw)) return ['STORAGE'];
  const out: VllmSecondaryTier[] = [];
  for (const item of raw) {
    if (
      typeof item === 'string' &&
      VALID_SECONDARY_TIERS.has(item as VllmSecondaryTier) &&
      !out.includes(item as VllmSecondaryTier)
    ) {
      out.push(item as VllmSecondaryTier);
    }
  }
  return out.length > 0 ? out : ['STORAGE'];
}

function sanitizeKvConnector(
  raw: unknown,
  fallback: VllmKvOffloadConnector = 'none'
): VllmKvOffloadConnector {
  return typeof raw === 'string' && VALID_KV_CONNECTORS.has(raw as VllmKvOffloadConnector)
    ? (raw as VllmKvOffloadConnector)
    : fallback;
}

function sanitizeKvRole(
  raw: unknown,
  fallback: VllmKvRole = 'kv_both'
): VllmKvRole {
  return typeof raw === 'string' && VALID_KV_ROLES.has(raw as VllmKvRole)
    ? (raw as VllmKvRole)
    : fallback;
}

function sanitizeWeightMode(
  raw: unknown,
  fallback: VllmWeightOffloadMode = 'none'
): VllmWeightOffloadMode {
  return typeof raw === 'string' && VALID_WEIGHT_MODES.has(raw as VllmWeightOffloadMode)
    ? (raw as VllmWeightOffloadMode)
    : fallback;
}

function sanitizeKvSpecName(
  raw: unknown
): VllmKvOffloadSpecName | undefined {
  return typeof raw === 'string' && VALID_KV_SPEC_NAMES.has(raw as VllmKvOffloadSpecName)
    ? (raw as VllmKvOffloadSpecName)
    : undefined;
}

function sanitizeEvictionPolicy(
  raw: unknown,
  fallback: VllmKvEvictionPolicy = 'lru'
): VllmKvEvictionPolicy {
  return typeof raw === 'string' && VALID_EVICTION_POLICIES.has(raw as VllmKvEvictionPolicy)
    ? (raw as VllmKvEvictionPolicy)
    : fallback;
}

export function sanitizeOffloadParams(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = stripControlChars(item).trim();
    if (trimmed && !trimmed.includes('..') && SAFE_PARAM_SEGMENT_RE.test(trimmed) && !out.includes(trimmed)) {
      out.push(trimmed);
    }
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Normalizes and sanitizes a raw `VllmOffloadConfig` object.
 * Returns `undefined` when offloading is disabled/unset so compiler output omits
 * the `vllmOffload` key on standard topologies.
 */
export function normalizeVllmOffloadConfig(
  raw: unknown
): VllmOffloadConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const src = raw as VllmOffloadConfig;
  if (src.enabled !== true) {
    return undefined;
  }

  const kvRaw = (src.kvOffload && typeof src.kvOffload === 'object' ? src.kvOffload : {}) as VllmKvOffloadConfig;
  const kvConnector = sanitizeKvConnector(kvRaw.connector, kvRaw.enabled ? 'OffloadingConnector' : 'none');
  const kvEnabled = kvRaw.enabled === true && kvConnector !== 'none';
  const cpuBytesToUseGb = sanitizePositiveInt(kvRaw.cpuBytesToUseGb, kvConnector === 'LMCacheConnectorV1' ? 16 : 32, 1, 4096);
  const secondaryTiers = sanitizeSecondaryTiers(kvRaw.secondaryTiers);

  const lmcRaw = (kvRaw.lmcache && typeof kvRaw.lmcache === 'object' ? kvRaw.lmcache : {}) as VllmLmCacheConfig;
  const defaultNvramPath = kvConnector === 'LMCacheConnectorV1' ? '/mnt/nvme/lmcache' : '/mnt/nvme/vllm-kv';
  const nvramMountPath = sanitizeVllmStoragePath(
    src.nvramMountPath ?? lmcRaw.localDiskPath,
    defaultNvramPath
  );

  const lmcacheNormalized: VllmLmCacheConfig | undefined =
    kvEnabled && kvConnector === 'LMCacheConnectorV1'
      ? {
          localDiskPath: sanitizeVllmStoragePath(lmcRaw.localDiskPath ?? nvramMountPath, '/mnt/nvme/lmcache'),
          maxLocalDiskGb: sanitizePositiveInt(lmcRaw.maxLocalDiskGb, 100, 1, 65536),
          maxLocalCpuGb: sanitizePositiveInt(lmcRaw.maxLocalCpuGb ?? cpuBytesToUseGb, 16, 1, 4096),
          chunkSize: sanitizePositiveInt(lmcRaw.chunkSize, 256, 16, 4096),
          configFilePath: sanitizeVllmConfigFilePath(lmcRaw.configFilePath, './lmcache_config.yaml'),
          saveDecodeCache: lmcRaw.saveDecodeCache === true,
          useOdirect: lmcRaw.useOdirect !== false,
        }
      : undefined;

  const weightRaw = (src.weightOffload && typeof src.weightOffload === 'object' ? src.weightOffload : {}) as VllmWeightOffloadConfig;
  const weightMode = sanitizeWeightMode(weightRaw.mode, 'none');
  const groupSize = sanitizePositiveInt(weightRaw.groupSize, 4, 1, 256);
  const numInGroup = sanitizePositiveInt(weightRaw.numInGroup, Math.min(2, groupSize), 1, groupSize);
  const prefetchStep = sanitizePositiveInt(weightRaw.prefetchStep, 1, 1, 64);
  const offloadParams = sanitizeOffloadParams(weightRaw.offloadParams);

  const normalizedWeight: VllmWeightOffloadConfig =
    weightMode === 'uva'
      ? {
          mode: 'uva',
          cpuOffloadGb: sanitizePositiveInt(weightRaw.cpuOffloadGb, 32, 1, 4096),
          ...(offloadParams ? { offloadParams } : {}),
        }
      : weightMode === 'prefetch'
        ? {
            mode: 'prefetch',
            groupSize,
            numInGroup,
            prefetchStep,
            ...(offloadParams ? { offloadParams } : {}),
          }
        : { mode: 'none' };

  const specName = sanitizeKvSpecName(kvRaw.specName);
  const evictionPolicy = sanitizeEvictionPolicy(kvRaw.evictionPolicy, 'lru');
  const fsReadThreads = kvRaw.fsReadThreads !== undefined
    ? sanitizePositiveInt(kvRaw.fsReadThreads, 16, 1, 256)
    : undefined;
  const fsWriteThreads = kvRaw.fsWriteThreads !== undefined
    ? sanitizePositiveInt(kvRaw.fsWriteThreads, 16, 1, 256)
    : undefined;
  const blockSize = kvRaw.blockSize !== undefined
    ? sanitizePositiveInt(kvRaw.blockSize, 64, 16, 1024)
    : undefined;
  const gdsBackend =
    kvRaw.gdsBackend === 'gds' || kvRaw.gdsBackend === 'posix'
      ? kvRaw.gdsBackend
      : undefined;

  const normalizedKv: VllmKvOffloadConfig = kvEnabled
    ? {
        enabled: true,
        connector: kvConnector,
        kvRole: sanitizeKvRole(kvRaw.kvRole, 'kv_both'),
        cpuBytesToUseGb,
        ...(kvConnector === 'OffloadingConnector'
          ? {
              ...(specName ? { specName } : {}),
              ...(kvRaw.evictionPolicy ? { evictionPolicy } : {}),
              ...(blockSize !== undefined ? { blockSize } : {}),
              ...(gdsBackend !== undefined ? { gdsBackend } : {}),
              secondaryTiers,
              ...(fsReadThreads !== undefined ? { fsReadThreads } : {}),
              ...(fsWriteThreads !== undefined ? { fsWriteThreads } : {}),
            }
          : {}),
        ...(lmcacheNormalized ? { lmcache: lmcacheNormalized } : {}),
      }
    : {
        enabled: false,
        connector: 'none',
      };

  return {
    enabled: true,
    gpuMemoryUtilization: sanitizeGpuMemoryUtilization(src.gpuMemoryUtilization, 0.9),
    kvOffload: normalizedKv,
    weightOffload: normalizedWeight,
    ...(kvEnabled || src.nvramMountPath ? { nvramMountPath } : {}),
    applyToCompose: src.applyToCompose !== false,
  };
}

export function isLmCacheActive(cfg?: VllmOffloadConfig | null): boolean {
  return (
    isVllmOffloadActive(cfg) &&
    cfg.kvOffload?.enabled === true &&
    cfg.kvOffload?.connector === 'LMCacheConnectorV1'
  );
}

export function needsNvramStorageMount(cfg?: VllmOffloadConfig | null): boolean {
  if (!isVllmOffloadActive(cfg) || cfg.kvOffload?.enabled !== true) {
    return false;
  }
  if (cfg.kvOffload.connector === 'LMCacheConnectorV1') {
    return true;
  }
  if (cfg.kvOffload.connector === 'OffloadingConnector') {
    const specName = sanitizeKvSpecName(cfg.kvOffload.specName);
    if (specName === 'FSOffloadingSpec') return true;
    if (specName === 'CPUOffloadingSpec') return false;
    const tiers = sanitizeSecondaryTiers(cfg.kvOffload.secondaryTiers);
    return tiers.includes('STORAGE') || tiers.includes('NVRAM');
  }
  return false;
}

/**
 * Builds the `--kv-transfer-config` JSON object for native vLLM V1 `OffloadingConnector`
 * (`TieringOffloadingSpec` with `type: "fs"` secondary tier dicts, `CPUOffloadingSpec`,
 * or `FSOffloadingSpec` direct `cuFile` GDS) or `LMCacheConnectorV1`.
 */
export function buildVllmKvTransferConfig(
  cfg?: VllmOffloadConfig | null,
  options?: { containerMode?: boolean }
): Record<string, unknown> | null {
  if (!isVllmOffloadActive(cfg) || cfg.kvOffload?.enabled !== true) {
    return null;
  }
  const connector = sanitizeKvConnector(cfg.kvOffload.connector, 'none');
  if (connector === 'none') return null;
  const kvRole = sanitizeKvRole(cfg.kvOffload.kvRole, 'kv_both');

  if (connector === 'OffloadingConnector') {
    const cpuGb = sanitizePositiveInt(cfg.kvOffload.cpuBytesToUseGb, 32, 1, 4096);
    const evictionPolicy = sanitizeEvictionPolicy(cfg.kvOffload.evictionPolicy, 'lru');
    const secondaryTiers = sanitizeSecondaryTiers(cfg.kvOffload.secondaryTiers);
    const hasFsTier = secondaryTiers.includes('STORAGE') || secondaryTiers.includes('NVRAM');
    const explicitSpec = sanitizeKvSpecName(cfg.kvOffload.specName);
    const effectiveSpec: VllmKvOffloadSpecName =
      explicitSpec || (hasFsTier ? 'TieringOffloadingSpec' : 'CPUOffloadingSpec');
    const rootDir = options?.containerMode
      ? resolveOffloadContainerNvramPath(cfg)
      : resolveOffloadHostNvramPath(cfg);
    const blockSize =
      cfg.kvOffload.blockSize !== undefined
        ? sanitizePositiveInt(cfg.kvOffload.blockSize, 64, 16, 1024)
        : undefined;

    if (effectiveSpec === 'FSOffloadingSpec') {
      return {
        kv_connector: 'OffloadingConnector',
        kv_role: kvRole,
        kv_connector_extra_config: {
          spec_name: 'FSOffloadingSpec',
          fs_backend: cfg.kvOffload.gdsBackend === 'posix' ? 'posix' : 'gds',
          root_dir: rootDir,
          gds_max_io_threads: sanitizePositiveInt(cfg.kvOffload.fsReadThreads, 32, 1, 256),
          ...(blockSize !== undefined ? { block_size: blockSize } : {}),
        },
      };
    }

    if (effectiveSpec === 'CPUOffloadingSpec') {
      return {
        kv_connector: 'OffloadingConnector',
        kv_role: kvRole,
        kv_connector_extra_config: {
          spec_name: 'CPUOffloadingSpec',
          cpu_bytes_to_use: cpuGb * GIB_BYTES,
          ...(blockSize !== undefined ? { block_size: blockSize } : {}),
          eviction_policy: evictionPolicy,
        },
      };
    }

    const nReadThreads = sanitizePositiveInt(cfg.kvOffload.fsReadThreads, 16, 1, 256);
    const nWriteThreads = sanitizePositiveInt(cfg.kvOffload.fsWriteThreads, 16, 1, 256);
    return {
      kv_connector: 'OffloadingConnector',
      kv_role: kvRole,
      kv_connector_extra_config: {
        spec_name: 'TieringOffloadingSpec',
        cpu_bytes_to_use: cpuGb * GIB_BYTES,
        ...(blockSize !== undefined ? { block_size: blockSize } : {}),
        eviction_policy: evictionPolicy,
        secondary_tiers: hasFsTier
          ? [
              {
                type: 'fs',
                root_dir: rootDir,
                n_read_threads: nReadThreads,
                n_write_threads: nWriteThreads,
              },
            ]
          : [],
      },
    };
  }

  return {
    kv_connector: 'LMCacheConnectorV1',
    kv_role: kvRole,
  };
}

/**
 * Builds CLI arguments for `vllm serve` reflecting HBM utilization, tiered KV cache
 * offloading, and model weight offloading (UVA or async layerwise prefetch).
 */
export function buildVllmOffloadServeArgs(
  cfg?: VllmOffloadConfig | null,
  options?: { containerMode?: boolean }
): string[] {
  if (!isVllmOffloadActive(cfg)) {
    return [];
  }

  const args: string[] = [
    '--gpu-memory-utilization',
    sanitizeGpuMemoryUtilization(cfg.gpuMemoryUtilization, 0.9).toFixed(2),
  ];

  const kvTransfer = buildVllmKvTransferConfig(cfg, options);
  if (kvTransfer) {
    args.push('--kv-transfer-config', JSON.stringify(kvTransfer));
  }

  const w = cfg.weightOffload;
  const weightMode = sanitizeWeightMode(w?.mode, 'none');
  const offloadParams = sanitizeOffloadParams(w?.offloadParams);
  if (weightMode === 'uva') {
    const offloadGb = sanitizePositiveInt(w?.cpuOffloadGb, 32, 1, 4096);
    args.push('--cpu-offload-gb', String(offloadGb));
    if (offloadParams) {
      args.push('--cpu-offload-params', ...offloadParams);
    }
  } else if (weightMode === 'prefetch') {
    const groupSize = sanitizePositiveInt(w?.groupSize, 4, 1, 256);
    const numInGroup = sanitizePositiveInt(w?.numInGroup, Math.min(2, groupSize), 1, groupSize);
    const prefetchStep = sanitizePositiveInt(w?.prefetchStep, 1, 1, 64);
    args.push(
      '--offload-backend',
      'prefetch',
      '--offload-group-size',
      String(groupSize),
      '--offload-num-in-group',
      String(numInGroup),
      '--offload-prefetch-step',
      String(prefetchStep)
    );
    if (offloadParams) {
      args.push('--offload-params', ...offloadParams);
    }
  }

  return args;
}

const VALUE_TAKING_OFFLOAD_FLAGS = new Set([
  '--gpu-memory-utilization',
  '--kv-transfer-config',
  '--cpu-offload-gb',
  '--offload-backend',
  '--offload-group-size',
  '--offload-num-in-group',
  '--offload-prefetch-step',
]);
const VARIADIC_OFFLOAD_FLAGS = new Set([
  '--cpu-offload-params',
  '--offload-params',
]);

/**
 * Merges active offload CLI arguments onto an existing `vllm serve` argv list
 * (e.g., from `recipes.vllm.ai`), deduplicating colliding flags (`--flag val` and `--flag=val`).
 */
export function mergeVllmOffloadArgs(
  baseArgs: string[],
  cfg?: VllmOffloadConfig | null,
  options?: { containerMode?: boolean }
): string[] {
  if (!isVllmOffloadActive(cfg)) {
    return [...baseArgs];
  }

  const offloadArgs = buildVllmOffloadServeArgs(cfg, options);
  if (offloadArgs.length === 0) {
    return [...baseArgs];
  }

  const emittedFlags = new Set<string>();
  for (const tok of offloadArgs) {
    if (tok.startsWith('--')) {
      emittedFlags.add(tok.split('=')[0]);
    }
  }

  const filtered: string[] = [];
  for (let i = 0; i < baseArgs.length; i++) {
    const tok = baseArgs[i];
    const flagName = tok.startsWith('--') ? tok.split('=')[0] : '';
    if (flagName && emittedFlags.has(flagName)) {
      if (!tok.includes('=') && VARIADIC_OFFLOAD_FLAGS.has(flagName)) {
        while (i + 1 < baseArgs.length && !baseArgs[i + 1].startsWith('--')) {
          i += 1;
        }
      } else if (!tok.includes('=') && VALUE_TAKING_OFFLOAD_FLAGS.has(flagName) && i + 1 < baseArgs.length) {
        i += 1; // skip paired value
      }
      continue;
    }
    filtered.push(tok);
  }

  return [...filtered, ...offloadArgs];
}

/**
 * Generates sanitized `lmcache_config.yaml` content when `LMCacheConnectorV1`
 * is active, or `undefined` otherwise.
 */
export function generateLmCacheConfigYaml(
  cfg?: VllmOffloadConfig | null,
  options?: { containerMode?: boolean }
): string | undefined {
  if (!isLmCacheActive(cfg)) {
    return undefined;
  }

  const lmc = cfg!.kvOffload?.lmcache || {};
  const chunkSize = sanitizePositiveInt(lmc.chunkSize, 256, 16, 4096);
  const maxLocalCpuSize = sanitizePositiveInt(
    lmc.maxLocalCpuGb ?? cfg!.kvOffload?.cpuBytesToUseGb,
    16,
    1,
    4096
  );
  const maxLocalDiskSize = sanitizePositiveInt(lmc.maxLocalDiskGb, 100, 1, 65536);
  const saveDecodeCache = lmc.saveDecodeCache === true;
  const useOdirect = lmc.useOdirect !== false;
  const hostDiskPath = sanitizeVllmStoragePath(
    lmc.localDiskPath || cfg!.nvramMountPath,
    '/mnt/nvme/lmcache'
  );
  const effectiveDiskPath = options?.containerMode ? '/var/cache/lmcache' : hostDiskPath;
  const fileUri = `file://${effectiveDiskPath.replace(/\/+$/, '')}/`;

  const yamlLines = [
    '# Auto-generated by Eluvix — LMCache v1 NVMe / NVRAM Disk Offload Configuration',
    `chunk_size: ${chunkSize}`,
    'local_cpu: true',
    `max_local_cpu_size: ${maxLocalCpuSize}`,
    `local_disk: ${JSON.stringify(fileUri)}`,
    `max_local_disk_size: ${maxLocalDiskSize}`,
    `save_decode_cache: ${saveDecodeCache ? 'true' : 'false'}`,
  ];
  if (useOdirect) {
    yamlLines.push('extra_config:', '  use_odirect: true');
  }
  yamlLines.push('');
  return yamlLines.join('\n');
}

export function resolveOffloadHostNvramPath(cfg?: VllmOffloadConfig | null): string {
  if (isLmCacheActive(cfg)) {
    return sanitizeVllmStoragePath(
      cfg?.kvOffload?.lmcache?.localDiskPath || cfg?.nvramMountPath,
      '/mnt/nvme/lmcache'
    );
  }
  return sanitizeVllmStoragePath(cfg?.nvramMountPath, '/mnt/nvme/vllm-kv');
}

export function resolveOffloadContainerNvramPath(cfg?: VllmOffloadConfig | null): string {
  return isLmCacheActive(cfg) ? '/var/cache/lmcache' : '/var/cache/vllm-nvram';
}

/**
 * Generates a hardened standalone `vllm-offload.sh` launch manifest for a `vllmNode`
 * configured with HBM + NVRAM offloading.
 */
export function generateVllmOffloadLaunchScript(
  nodeId: string,
  label: string,
  model: string,
  cfg: VllmOffloadConfig,
  options?: {
    port?: number;
    tensorParallelSize?: number;
    kvCacheDtype?: string;
    gpuVendor?: 'nvidia' | 'amd' | 'cpu';
  }
): string {
  const safeId = sanitizeSafeIdentifier(nodeId || 'vllm-1', 'vllm-1');
  const safeLabel = stripControlChars(label || 'vLLM Engine');
  const cleanModel = stripControlChars(model || 'meta-llama/Llama-3.3-70B-Instruct').trim() || 'meta-llama/Llama-3.3-70B-Instruct';
  const port = sanitizePositiveInt(options?.port, 8000, 1, 65535);
  const vendor = options?.gpuVendor || 'nvidia';
  const image = vendor === 'amd' ? 'vllm/vllm-openai-rocm:latest' : 'vllm/vllm-openai:latest';
  const util = sanitizeGpuMemoryUtilization(cfg.gpuMemoryUtilization, 0.9).toFixed(2);
  const offloadArgs = buildVllmOffloadServeArgs(cfg, { containerMode: false });
  const containerOffloadArgs = buildVllmOffloadServeArgs(cfg, { containerMode: true });

  const tp =
    options?.tensorParallelSize && Number.isFinite(options.tensorParallelSize) && options.tensorParallelSize >= 1
      ? sanitizePositiveInt(options.tensorParallelSize, 1, 1, 64)
      : undefined;
  const kvDtype =
    options?.kvCacheDtype && options.kvCacheDtype !== 'auto'
      ? sanitizeSafeIdentifier(options.kvCacheDtype, 'fp8_e4m3')
      : undefined;

  const kvDesc =
    cfg.kvOffload?.enabled && cfg.kvOffload.connector !== 'none'
      ? cfg.kvOffload.connector === 'OffloadingConnector'
        ? `OffloadingConnector (TieringOffloadingSpec, cpu=${sanitizePositiveInt(cfg.kvOffload.cpuBytesToUseGb, 32, 1, 4096)}GiB, tiers=[${sanitizeSecondaryTiers(cfg.kvOffload.secondaryTiers).join(',')}])`
        : 'LMCacheConnectorV1 (NVMe Disk)'
      : 'Disabled';

  const weightMode = sanitizeWeightMode(cfg.weightOffload?.mode, 'none');
  const weightDesc =
    weightMode === 'uva'
      ? `Zero-Copy UVA (--cpu-offload-gb ${sanitizePositiveInt(cfg.weightOffload?.cpuOffloadGb, 32, 1, 4096)})`
      : weightMode === 'prefetch'
        ? `Async Prefetch (group=${sanitizePositiveInt(cfg.weightOffload?.groupSize, 4, 1, 256)}, num_in_group=${sanitizePositiveInt(cfg.weightOffload?.numInGroup, 2, 1, 256)}, step=${sanitizePositiveInt(cfg.weightOffload?.prefetchStep, 1, 1, 64)})`
        : 'Disabled (Weights Resident in HBM)';

  const lines: string[] = [
    '#!/usr/bin/env bash',
    '# ==============================================================================',
    `# Eluvix — vLLM HBM + NVRAM Offload Launch Manifest (${safeLabel} [${safeId}])`,
    `# Model:          ${cleanModel}`,
    `# HBM Utilization: --gpu-memory-utilization ${util}`,
    `# KV Offloading:  ${kvDesc}`,
    `# Weight Offload: ${weightDesc}`,
    '# ==============================================================================',
    'set -euo pipefail',
    '',
  ];

  const lmcacheActive = isLmCacheActive(cfg);
  const nvramMountNeeded = needsNvramStorageMount(cfg);
  const hostNvramPath = resolveOffloadHostNvramPath(cfg);
  const containerNvramPath = resolveOffloadContainerNvramPath(cfg);

  if (lmcacheActive) {
    const lmcacheYaml = generateLmCacheConfigYaml(cfg, { containerMode: false })!;
    const cfgFilePath = sanitizeVllmConfigFilePath(
      cfg.kvOffload?.lmcache?.configFilePath,
      './lmcache_config.yaml'
    );
    lines.push('# --- Write LMCache NVMe / NVRAM Config & Export Env ---');
    lines.push(`mkdir -p ${escapeShellArg(hostNvramPath, '/mnt/nvme/lmcache')}`);
    lines.push(`cat << 'EOF' > ${escapeShellArg(cfgFilePath, './lmcache_config.yaml')}`);
    lines.push(lmcacheYaml.trimEnd());
    lines.push('EOF');
    lines.push(`export LMCACHE_CONFIG_FILE=${escapeShellArg(cfgFilePath, './lmcache_config.yaml')}`);
    lines.push('');
  } else if (nvramMountNeeded) {
    lines.push('# --- Ensure Host NVRAM / NVMe Staging Directory Exists ---');
    lines.push(`mkdir -p ${escapeShellArg(hostNvramPath, '/mnt/nvme/vllm-kv')}`);
    lines.push('');
  }

  const commonArgs: string[] = [
    cleanModel,
    '--host',
    '0.0.0.0',
    '--port',
    String(port),
    ...(tp ? ['--tensor-parallel-size', String(tp)] : []),
    ...(kvDtype ? ['--kv-cache-dtype', kvDtype] : []),
    ...offloadArgs,
  ];

  lines.push('# --- Option A: Direct Bare-Metal vLLM Serve ---');
  lines.push(
    ['vllm', 'serve', ...commonArgs].map((a) => escapeShellArg(a, '')).join(' \\\n  ')
  );
  lines.push('');

  lines.push('# --- Option B: Hardened Docker Container (HBM + NVRAM Mount) ---');
  const dockerParts: string[] = [
    'docker run -d',
    `--name ${escapeShellArg(`eluvix-vllm-offload-${safeId}`, 'eluvix-vllm-offload')}`,
  ];
  if (vendor === 'nvidia') {
    dockerParts.push('--gpus all');
  } else if (vendor === 'amd') {
    dockerParts.push(
      '--device=/dev/kfd',
      '--device=/dev/dri',
      '--group-add video',
      '--security-opt seccomp=unconfined'
    );
  }
  dockerParts.push(
    '--ipc=host',
    `-p 127.0.0.1:${port}:8000`,
    '-v vllm_hf_cache:/root/.cache/huggingface'
  );
  if (nvramMountNeeded) {
    dockerParts.push(`-v ${escapeShellArg(`${hostNvramPath}:${containerNvramPath}`, '/mnt/nvme/vllm-kv:/var/cache/vllm-nvram')}`);
  }
  if (lmcacheActive) {
    const cfgFilePath = sanitizeVllmConfigFilePath(
      cfg.kvOffload?.lmcache?.configFilePath,
      './lmcache_config.yaml'
    );
    dockerParts.push(
      `-v ${escapeShellArg(`${cfgFilePath}:/config/lmcache_config.yaml:ro`, './lmcache_config.yaml:/config/lmcache_config.yaml:ro')}`,
      '-e LMCACHE_CONFIG_FILE=/config/lmcache_config.yaml'
    );
  }
  dockerParts.push('-e HF_TOKEN');
  dockerParts.push(escapeShellArg(image, 'vllm/vllm-openai:latest'));
  const containerArgs: string[] = [
    cleanModel,
    '--host',
    '0.0.0.0',
    '--port',
    '8000',
    ...(tp ? ['--tensor-parallel-size', String(tp)] : []),
    ...(kvDtype ? ['--kv-cache-dtype', kvDtype] : []),
    ...containerOffloadArgs,
  ];
  for (const arg of containerArgs) {
    dockerParts.push(escapeShellArg(arg, ''));
  }

  lines.push(dockerParts.join(' \\\n  '));
  lines.push('');
  return lines.join('\n');
}

/**
 * Generates a Docker Compose override YAML for `services.vllm` when HBM + NVRAM offloading
 * is active on a standalone `vllmNode` (without a `recipes.vllm.ai` recipe).
 */
export function generateVllmOffloadComposeOverrideYaml(
  model: string,
  cfg: VllmOffloadConfig,
  options?: {
    port?: number;
    gpuVendor?: 'nvidia' | 'amd' | 'cpu';
    tensorParallelSize?: number;
    kvCacheDtype?: string;
    dockerImage?: string;
  }
): string {
  const port = sanitizePositiveInt(options?.port, 8000, 1, 65535);
  const vendor = options?.gpuVendor || 'nvidia';
  const image = sanitizeImageRef(
    options?.dockerImage,
    vendor === 'amd' ? 'vllm/vllm-openai-rocm:latest' : 'vllm/vllm-openai:latest'
  );
  const cleanModel = stripControlChars(model || 'meta-llama/Llama-3.3-70B-Instruct').trim() || 'meta-llama/Llama-3.3-70B-Instruct';
  const containerOffloadArgs = buildVllmOffloadServeArgs(cfg, { containerMode: true });

  const tp =
    options?.tensorParallelSize && Number.isFinite(options.tensorParallelSize) && options.tensorParallelSize >= 1
      ? sanitizePositiveInt(options.tensorParallelSize, 1, 1, 64)
      : undefined;
  const kvDtype =
    options?.kvCacheDtype && options.kvCacheDtype !== 'auto'
      ? sanitizeSafeIdentifier(options.kvCacheDtype, 'fp8_e4m3')
      : undefined;

  const commandArgs: string[] = [
    cleanModel,
    '--host',
    '0.0.0.0',
    '--port',
    '8000',
    ...(tp ? ['--tensor-parallel-size', String(tp)] : []),
    ...(kvDtype ? ['--kv-cache-dtype', kvDtype] : []),
    ...containerOffloadArgs,
  ];

  const volumeLines = ['      - vllm_hf_cache:/root/.cache/huggingface'];
  const envLines = ['      HF_TOKEN: "${HF_TOKEN:-}"'];

  if (needsNvramStorageMount(cfg)) {
    const hostNvramPath = resolveOffloadHostNvramPath(cfg);
    const containerNvramPath = resolveOffloadContainerNvramPath(cfg);
    volumeLines.push(`      - ${JSON.stringify(`${hostNvramPath}:${containerNvramPath}`)}`);
  }
  if (isLmCacheActive(cfg)) {
    volumeLines.push('      - ./docker/runtime-config/lmcache_config.yaml:/config/lmcache_config.yaml:ro');
    envLines.push('      LMCACHE_CONFIG_FILE: "/config/lmcache_config.yaml"');
  }

  const lines: string[] = [
    `# Auto-generated by Eluvix vLLM HBM + NVRAM Offload (${cleanModel})`,
    'services:',
    '  vllm:',
    '    build: !reset null',
    `    image: ${JSON.stringify(image)}`,
    '    ipc: host',
    '    ports: !override',
    `      - "127.0.0.1:\${VLLM_PORT:-${port}}:8000"`,
    '    volumes:',
    ...volumeLines,
    '    environment:',
    ...envLines,
    '    command:',
    ...commandArgs.map((arg) => `      - ${JSON.stringify(arg)}`),
    '    healthcheck:',
    '      test: ["CMD", "python3", "-c", "import urllib.request; urllib.request.urlopen(\'http://127.0.0.1:8000/health\')"]',
    '      interval: 15s',
    '      timeout: 5s',
    '      retries: 20',
    '      start_period: 60s',
  ];

  if (vendor === 'nvidia') {
    lines.push(
      '    deploy:',
      '      resources:',
      '        reservations:',
      '          devices:',
      '            - driver: nvidia',
      '              count: all',
      '              capabilities: [gpu]'
    );
  } else if (vendor === 'amd') {
    lines.push(
      '    devices:',
      '      - /dev/kfd:/dev/kfd',
      '      - /dev/dri:/dev/dri',
      '    group_add:',
      '      - video',
      '    security_opt:',
      '      - seccomp:unconfined'
    );
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Estimates resident HBM VRAM reduction when model weight offloading (UVA / async prefetch)
 * or tiered KV cache offloading is active.
 */
export function estimateVllmOffloadVramAdjustment(
  baseWeightsGb: number,
  baseKvGb: number,
  cfg?: VllmOffloadConfig | null
): {
  weightsGb: number;
  kvCacheGb: number;
  totalGb: number;
  offloadedWeightsGb: number;
  offloadedKvGb: number;
} {
  const safeBaseWeights = Math.max(0, Number.isFinite(baseWeightsGb) ? baseWeightsGb : 0);
  const safeBaseKv = Math.max(0, Number.isFinite(baseKvGb) ? baseKvGb : 0);

  if (!isVllmOffloadActive(cfg)) {
    return {
      weightsGb: Number(safeBaseWeights.toFixed(2)),
      kvCacheGb: Number(safeBaseKv.toFixed(2)),
      totalGb: Number((safeBaseWeights + safeBaseKv).toFixed(2)),
      offloadedWeightsGb: 0,
      offloadedKvGb: 0,
    };
  }

  let residentWeights = safeBaseWeights;
  const residentFloor = Math.min(safeBaseWeights, Math.max(2, safeBaseWeights * 0.25));
  const weightMode = sanitizeWeightMode(cfg.weightOffload?.mode, 'none');

  if (weightMode === 'uva') {
    const cpuOffloadGb = sanitizePositiveInt(cfg.weightOffload?.cpuOffloadGb, 32, 1, 4096);
    residentWeights = Math.max(residentFloor, safeBaseWeights - cpuOffloadGb);
  } else if (weightMode === 'prefetch') {
    const groupSize = sanitizePositiveInt(cfg.weightOffload?.groupSize, 4, 1, 256);
    const numInGroup = sanitizePositiveInt(cfg.weightOffload?.numInGroup, Math.min(2, groupSize), 1, groupSize);
    const offloadFraction = Math.min(0.75, numInGroup / groupSize);
    residentWeights = Math.max(residentFloor, safeBaseWeights * (1 - offloadFraction));
  }

  let residentKv = safeBaseKv;
  if (
    cfg.kvOffload?.enabled === true &&
    (cfg.kvOffload.connector === 'OffloadingConnector' ||
      cfg.kvOffload.connector === 'LMCacheConnectorV1')
  ) {
    const kvFloor = Math.min(safeBaseKv, 0.5);
    residentKv = Math.max(kvFloor, safeBaseKv * 0.5);
  }

  const weightsGb = Number(residentWeights.toFixed(2));
  const kvCacheGb = Number(residentKv.toFixed(2));
  const offloadedWeightsGb = Number(Math.max(0, safeBaseWeights - weightsGb).toFixed(2));
  const offloadedKvGb = Number(Math.max(0, safeBaseKv - kvCacheGb).toFixed(2));

  return {
    weightsGb,
    kvCacheGb,
    totalGb: Number((weightsGb + kvCacheGb).toFixed(2)),
    offloadedWeightsGb,
    offloadedKvGb,
  };
}
