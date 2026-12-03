import { NextResponse } from 'next/server';
import {
  detectGpuHardware,
  type GpuInfo,
  fetchVllmRecipeMetadata,
  generateLmCacheConfigYaml,
  generateVllmRecipeComposeOverrideYaml,
  generateVllmRecipeLaunchScript,
  isLmCacheActive,
  mapGpuInfoToVllmRecipeHardware,
  normalizeVllmOffloadConfig,
  resolveVllmRecipe,
  sanitizeVllmRecipeSlug,
  toVllmRecipeConfig,
  validateVllmRecipeHfId,
  type VllmRecipeHub,
} from '@eluvix/router-core';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const caller = await resolveCallerIdentity(req);
  if (!caller.ok) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }

  let body: Record<string, any>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON request body' }, { status: 400 });
  }

  let validHfId: string;
  try {
    validHfId = validateVllmRecipeHfId(body?.hfId);
  } catch (err) {
    return NextResponse.json({ success: false, error: (err as Error).message }, { status: 400 });
  }

  let detectedGpu: GpuInfo;
  try {
    detectedGpu = await detectGpuHardware();
  } catch {
    detectedGpu = { vendor: 'CPU', model: 'CPU', count: 0, vramTotalGb: 0, vramFreeGb: 0 };
  }
  const hardwareMapping = mapGpuInfoToVllmRecipeHardware(detectedGpu);

  let effectiveHardware: string;
  try {
    if (!body.hardware || body.hardware === 'auto') {
      effectiveHardware = hardwareMapping.hardware;
    } else {
      effectiveHardware = sanitizeVllmRecipeSlug(String(body.hardware), 'hardware');
    }
  } catch (err) {
    return NextResponse.json({ success: false, error: (err as Error).message }, { status: 400 });
  }

  let strategy: string | undefined;
  let variant: string | undefined;
  let preset: string | undefined;
  let features: string[] | undefined;
  let hub: VllmRecipeHub | undefined;

  try {
    if (body.strategy) strategy = sanitizeVllmRecipeSlug(String(body.strategy), 'strategy');
    if (body.variant) variant = sanitizeVllmRecipeSlug(String(body.variant), 'variant');
    if (body.preset) preset = sanitizeVllmRecipeSlug(String(body.preset), 'preset');
    if (Array.isArray(body.features)) {
      features = body.features.map((f: unknown) => sanitizeVllmRecipeSlug(String(f), 'feature'));
    }
    if (body.hub) {
      if (body.hub !== 'huggingface' && body.hub !== 'modelscope') {
        throw new Error(`Invalid hub "${String(body.hub)}". Expected "huggingface" or "modelscope".`);
      }
      hub = body.hub;
    }
  } catch (err) {
    return NextResponse.json({ success: false, error: (err as Error).message }, { status: 400 });
  }

  try {
    const [metadata, resolved] = await Promise.all([
      fetchVllmRecipeMetadata(validHfId).catch(() => null),
      resolveVllmRecipe(validHfId, {
        hardware: effectiveHardware,
        strategy,
        variant,
        features,
        preset,
        hub,
      }),
    ]);

    const extraArgs = Array.isArray(body.extraArgs)
      ? body.extraArgs.map((a: unknown) => String(a))
      : undefined;

    const recipe = toVllmRecipeConfig(resolved, metadata, {
      applyToCompose: body.applyToCompose !== false,
      extraArgs,
    });

    const parsedPort =
      typeof body.port === 'number' && Number.isInteger(body.port) && body.port >= 1 && body.port <= 65535
        ? body.port
        : 8000;

    const gpuVendor: 'nvidia' | 'amd' | 'cpu' | undefined =
      detectedGpu.vendor === 'NVIDIA'
        ? 'nvidia'
        : detectedGpu.vendor === 'AMD'
          ? 'amd'
          : detectedGpu.vendor === 'CPU'
            ? 'cpu'
            : undefined;

    const offload = normalizeVllmOffloadConfig(body.offload);

    const launchScript = generateVllmRecipeLaunchScript(
      'vllm',
      metadata?.title || validHfId,
      recipe,
      { port: parsedPort, gpuVendor, ...(offload ? { offload } : {}) }
    );
    const composeOverrideYaml = generateVllmRecipeComposeOverrideYaml(recipe, {
      port: parsedPort,
      gpuVendor,
      ...(offload ? { offload } : {}),
    });
    const lmcacheConfigYaml =
      offload && isLmCacheActive(offload)
        ? generateLmCacheConfigYaml(offload, { containerMode: false })
        : undefined;

    return NextResponse.json({
      success: true,
      recipe,
      resolved,
      metadata,
      launchScript,
      composeOverrideYaml,
      ...(lmcacheConfigYaml ? { lmcacheConfigYaml } : {}),
      detectedGpu,
      hardwareMapping,
    });
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to resolve vLLM recipe.',
      },
      { status: 502 }
    );
  }
}
