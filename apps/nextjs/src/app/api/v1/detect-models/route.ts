import { NextResponse } from 'next/server';
import {
  detectUpstreamModelDetails,
  inspectRamalamaCli,
  probeEndpointTlsFingerprint,
  UpstreamConfig,
} from '@eluvix/router-core';
import { getRouter, getConfig, saveConfig, redactConfigForApi } from '@/lib/router';
import { resolveCallerIdentity } from '@/lib/caller-identity';

import dns from 'node:dns/promises';

export const dynamic = 'force-dynamic';

function isMetadataHost(hostname: string): boolean {
  let host = hostname.toLowerCase().replace(/^\[|\]$/g, '').trim();
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice(7);
    const hexMatch = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (hexMatch) {
      const high = parseInt(hexMatch[1], 16);
      const low = parseInt(hexMatch[2], 16);
      host = `${(high >>> 8) & 255}.${high & 255}.${(low >>> 8) & 255}.${low & 255}`;
    } else {
      host = mapped;
    }
  }
  return host === '169.254.169.254' || host.startsWith('169.254.') || host === 'metadata.google.internal' || host === 'metadata' || host === 'instance-data';
}

async function isMetadataEndpoint(hostname: string): Promise<boolean> {
  if (isMetadataHost(hostname)) return true;
  try {
    const records = await dns.lookup(hostname, { all: true });
    for (const rec of records) {
      if (isMetadataHost(rec.address)) return true;
    }
  } catch {}
  return false;
}

export async function POST(req: Request) {
  try {
    const caller = await resolveCallerIdentity(req);
    if (!caller.ok) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json();

    // If batch detect across all configured upstreams requested
    if (body.all) {
      const router = getRouter();
      const currentConfig = getConfig();
      const detectedMap = await router.detectAllModels(5000);

      // Persist any newly detected models into the active config
      let updatedAny = false;
      const updatedUpstreams = currentConfig.upstreams.map(u => {
        const found = detectedMap[u.id];
        if (found && found.length > 0) {
          updatedAny = true;
          return { ...u, models: found };
        }
        return u;
      });

      if (updatedAny) {
        saveConfig({ ...currentConfig, upstreams: updatedUpstreams });
      }

      const returnedConfig = getConfig();

      return NextResponse.json({
        success: true,
        detected: detectedMap,
        // Admins see the raw config; everyone else gets the redacted
        // shape (audit M-29: apiKeyConfigured flags, never the keys).
        // redactConfigForApi clones, so the live config is never mutated.
        config: caller.role === 'admin' ? returnedConfig : redactConfigForApi(returnedConfig)
      });
    }

    // Validate endpoint if provided directly (allow local/LAN LLM servers, cli://, and acp://, block cloud metadata)
    const rawEndpoint = String(body.endpoint || '');
    if (body.endpoint && !rawEndpoint.startsWith('cli://') && !rawEndpoint.startsWith('acp://')) {
      try {
        const u = new URL(body.endpoint);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          return NextResponse.json(
            { success: false, error: 'Only http and https endpoint protocols are supported' },
            { status: 400 }
          );
        }
        if (await isMetadataEndpoint(u.hostname)) {
          return NextResponse.json(
            { success: false, error: 'Access to cloud metadata addresses is blocked' },
            { status: 403 }
          );
        }
      } catch {
        return NextResponse.json(
          { success: false, error: 'Invalid endpoint URL provided' },
          { status: 400 }
        );
      }
    }

    // Single upstream detect: either by ID or by passed config object
    let targetUpstream: UpstreamConfig | undefined;
    if (body.id) {
      const currentConfig = getConfig();
      const saved = currentConfig.upstreams.find(u => u.id === body.id);
      if (saved) {
        if (body.type && body.type !== saved.type && caller.role !== 'admin') {
          return NextResponse.json(
            { success: false, error: 'Forbidden: only admin can change upstream type during detection' },
            { status: 403 }
          );
        }
        const endpointChanged = Boolean(body.endpoint && body.endpoint.trim() !== saved.endpoint.trim());
        if (endpointChanged && caller.role !== 'admin') {
          return NextResponse.json(
            { success: false, error: 'Forbidden: only admin can probe alternate endpoints for saved upstreams' },
            { status: 403 }
          );
        }
        targetUpstream = {
          ...saved,
          endpoint: body.endpoint || saved.endpoint,
          type: saved.type,
          harness: body.harness || saved.harness,
          ...(body.eluvixPeer || saved.eluvixPeer
            ? { eluvixPeer: { ...(saved.eluvixPeer || {}), ...(body.eluvixPeer || {}) } }
            : {}),
          // Never send a stored API key to a newly changed endpoint host
          apiKey: endpointChanged ? body.apiKey : (body.apiKey || saved.apiKey)
        };
      }
    }

    if (!targetUpstream && body.endpoint) {
      targetUpstream = {
        id: body.id || 'custom-detect',
        name: body.name || 'Custom Node',
        type: body.type || (rawEndpoint.startsWith('acp://') ? 'harness' : 'openai-compatible'),
        endpoint: body.endpoint,
        apiKey: body.apiKey,
        priority: 1,
        models: [],
        ...(body.harness ? { harness: body.harness } : {}),
        ...(body.eluvixPeer ? { eluvixPeer: body.eluvixPeer } : {})
      };
    }

    if (!targetUpstream) {
      return NextResponse.json(
        { success: false, error: 'Please specify an upstream ID or endpoint URL to detect models from.' },
        { status: 400 }
      );
    }

    let tlsCertificate: Awaited<ReturnType<typeof probeEndpointTlsFingerprint>> | undefined;
    let tlsProbeError: string | undefined;
    if (
      body.probeTls === true &&
      typeof targetUpstream.endpoint === 'string' &&
      /^https:\/\//i.test(targetUpstream.endpoint.trim())
    ) {
      if (caller.role !== 'admin') {
        return NextResponse.json(
          { success: false, error: 'Forbidden: only admin can probe remote TLS certificates' },
          { status: 403 }
        );
      }
      try {
        tlsCertificate = await probeEndpointTlsFingerprint(targetUpstream.endpoint.trim(), {
          timeoutMs: 4000,
          allowLoopbackAndLan: true,
        });
        if (tlsCertificate?.fingerprintSha256 && targetUpstream.type === 'eluvix') {
          targetUpstream = {
            ...targetUpstream,
            eluvixPeer: {
              ...(targetUpstream.eluvixPeer || {}),
              tlsFingerprintSha256: tlsCertificate.fingerprintSha256,
            },
          };
        }
      } catch (err: any) {
        tlsProbeError = err?.message || 'Failed to probe remote TLS certificate';
      }
    }

    const discovery = await detectUpstreamModelDetails(targetUpstream, 5000);

    if (discovery.models.length === 0 && targetUpstream.type === 'ramalama') {
      const cliResult = await inspectRamalamaCli({ timeoutMs: 3500 });
      if (cliResult.installed && cliResult.models.length > 0) {
        const cliModels = cliResult.models.map((m) => m.name);
        const cliDetails = cliResult.models.map((m) => ({
          id: m.name,
          name: m.name,
          size:
            typeof m.size === 'number'
              ? `${(m.size / (1024 * 1024 * 1024)).toFixed(1)} GB`
              : m.size,
          recipe: 'ramalama-oci',
          labels: ['OCI Store'],
        }));
        return NextResponse.json({
          success: true,
          id: targetUpstream.id,
          endpoint: targetUpstream.endpoint,
          models: cliModels,
          details: cliDetails,
          count: cliModels.length,
          offlineCached: true,
          cliVersion: cliResult.version,
          containers: cliResult.containers,
          message: `Discovered ${cliModels.length} locally pulled OCI model(s) via ramalama CLI.`,
        });
      }
    }

    return NextResponse.json({
      success: true,
      id: targetUpstream.id,
      endpoint: targetUpstream.endpoint,
      models: discovery.models,
      details: discovery.details,
      count: discovery.models.length,
      ...(tlsCertificate ? { tlsCertificate } : {}),
      ...(tlsProbeError ? { tlsProbeError } : {}),
      message: discovery.models.length > 0
        ? `Successfully detected ${discovery.models.length} model(s).`
        : `No models detected at ${targetUpstream.endpoint}. Make sure the server is running.`
    });
  } catch (error) {
    const err = error as Error;
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
