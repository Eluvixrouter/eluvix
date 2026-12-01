import { NextResponse } from 'next/server';
import {
  detectGpuHardware,
  type GpuInfo,
  fetchVllmRecipeCatalog,
  fetchVllmRecipeMetadata,
  fetchVllmRecipeTaxonomy,
  mapGpuInfoToVllmRecipeHardware,
  searchVllmRecipeCatalog,
  validateVllmRecipeHfId,
} from '@eluvix/router-core';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const caller = await resolveCallerIdentity(req);
  if (!caller.ok) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const url = new URL(req.url);
    const hfIdParam = url.searchParams.get('hfId');

    if (hfIdParam && hfIdParam.trim()) {
      let validHfId: string;
      try {
        validHfId = validateVllmRecipeHfId(hfIdParam);
      } catch (err) {
        return NextResponse.json(
          { success: false, error: (err as Error).message },
          { status: 400 }
        );
      }

      const includeHardware = url.searchParams.get('includeHardware') !== '0';
      let detectedGpu: GpuInfo | null = null;
      let recommendedHardware = null;
      if (includeHardware) {
        try {
          detectedGpu = await detectGpuHardware();
        } catch {
          detectedGpu = { vendor: 'CPU', model: 'CPU', count: 0, vramTotalGb: 0, vramFreeGb: 0 };
        }
        recommendedHardware = mapGpuInfoToVllmRecipeHardware(detectedGpu);
      }

      const metadata = await fetchVllmRecipeMetadata(validHfId);
      return NextResponse.json({
        success: true,
        recipe: metadata,
        ...(includeHardware ? { detectedGpu, recommendedHardware } : {}),
      });
    }

    const q = url.searchParams.get('q') || undefined;
    const provider = url.searchParams.get('provider') || undefined;
    const rawLimit = parseInt(url.searchParams.get('limit') || '50', 10);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, rawLimit)) : 50;
    const includeTaxonomy = url.searchParams.get('includeTaxonomy') === '1';

    const catalog = await fetchVllmRecipeCatalog();
    const providers = Array.from(
      new Set(catalog.map((e) => e.provider).filter(Boolean))
    ).sort((a, b) => a.localeCompare(b));

    const allMatches = searchVllmRecipeCatalog(catalog, q, provider, catalog.length || 500);
    const models = allMatches.slice(0, limit);

    let taxonomy: Awaited<ReturnType<typeof fetchVllmRecipeTaxonomy>> | undefined;
    let detectedGpu: GpuInfo | undefined = undefined;
    let recommendedHardware = undefined;

    if (includeTaxonomy) {
      taxonomy = await fetchVllmRecipeTaxonomy();
      try {
        detectedGpu = await detectGpuHardware();
      } catch {
        detectedGpu = { vendor: 'CPU', model: 'CPU', count: 0, vramTotalGb: 0, vramFreeGb: 0 };
      }
      recommendedHardware = mapGpuInfoToVllmRecipeHardware(detectedGpu);
    }

    return NextResponse.json({
      success: true,
      total: catalog.length,
      filteredTotal: allMatches.length,
      models,
      providers,
      ...(taxonomy ? { taxonomy } : {}),
      ...(detectedGpu ? { detectedGpu, recommendedHardware } : {}),
    });
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to fetch vLLM recipes catalog.',
      },
      { status: 502 }
    );
  }
}
