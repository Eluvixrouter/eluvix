import { NextResponse } from 'next/server';
import {
  containIdentity,
  getZtAgentSummary,
  listContainedIdentities,
  probeZtAgentSidecar,
} from '@eluvix/router-core/ztagent';
import { getConfig } from '@/lib/router';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const caller = await resolveCallerIdentity(req);
  if (!caller.ok) {
    return NextResponse.json(
      {
        error: {
          message: caller.reason === 'insufficient-scope' ? 'Forbidden scope.' : 'Unauthorized.',
          type: 'authentication_error',
          code: caller.reason,
        },
      },
      { status: caller.reason === 'insufficient-scope' ? 403 : 401 }
    );
  }

  const config = getConfig();
  const ztAgent = config.ztAgent;
  const summary = getZtAgentSummary();
  const identities =
    caller.role === 'admin' || caller.role === 'readonly'
      ? listContainedIdentities()
      : listContainedIdentities().filter((item) => item.subject === caller.userId);

  const sidecarStatus = ztAgent?.sidecar?.enabled
    ? await probeZtAgentSidecar(ztAgent.sidecar)
    : null;

  return NextResponse.json({
    enabled: Boolean(ztAgent?.enabled),
    config: ztAgent || null,
    summary,
    identities,
    ...(sidecarStatus ? { sidecarStatus } : {}),
  });
}

export async function POST(req: Request) {
  const caller = await resolveCallerIdentity(req, { requiredScope: 'admin:config' });
  if (!caller.ok) {
    const status = caller.reason === 'insufficient-scope' ? 403 : 401;
    return NextResponse.json(
      {
        error: {
          message:
            status === 403
              ? 'API key lacks required "admin:config" scope.'
              : `Authentication failed (${caller.reason}).`,
          type: 'authentication_error',
          code: caller.reason,
        },
      },
      { status }
    );
  }
  if (caller.role !== 'admin') {
    return NextResponse.json(
      {
        error: {
          message: 'Forbidden: admin role required to manage ZTAgent containment.',
          type: 'insufficient_role',
          code: 'forbidden_non_admin',
        },
      },
      { status: 403 }
    );
  }

  let body: any = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { error: { message: 'Invalid JSON request body.', code: 'invalid_json' } },
      { status: 400 }
    );
  }

  const action = String(body?.action || '').trim();
  const config = getConfig();

  if (action === 'probe-sidecar') {
    const endpoint = typeof body?.endpoint === 'string' ? body.endpoint.trim() : config.ztAgent?.sidecar?.endpoint;
    const apiKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : config.ztAgent?.sidecar?.apiKey;
    const result = await probeZtAgentSidecar({
      enabled: true,
      endpoint,
      apiKey,
      timeoutMs: Number(body?.timeoutMs) || config.ztAgent?.sidecar?.timeoutMs || 2000,
    });
    return NextResponse.json(result, { status: result.reachable ? 200 : 502 });
  }

  if (action === 'contain') {
    const subject = typeof body?.subject === 'string' ? body.subject.trim() : '';
    const reason =
      typeof body?.reason === 'string' && body.reason.trim()
        ? body.reason.trim()
        : 'Manually contained by administrator';
    if (!subject) {
      return NextResponse.json(
        { error: { message: '"subject" is required to contain an identity.', code: 'invalid_subject' } },
        { status: 400 }
      );
    }
    const record = await containIdentity({
      subject,
      reason,
      triggerType: 'manual',
      actorId: caller.userId,
      config: config.ztAgent,
    });
    return NextResponse.json({ success: true, contained: record }, { status: 201 });
  }

  return NextResponse.json(
    {
      error: {
        message: 'Unsupported action. Expected "contain" or "probe-sidecar".',
        code: 'unsupported_action',
      },
    },
    { status: 400 }
  );
}
