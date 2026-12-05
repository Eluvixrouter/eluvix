import { NextResponse } from 'next/server';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  // Defense in depth: the middleware already 401s unauthenticated API
  // callers and blocks forged elx_ tokens for this path, but this handler
  // previously had no auth at all and must not disclose key names/paths
  // to a caller with no valid identity if the middleware is ever bypassed.
  const identity = await resolveCallerIdentity(req);
  if (!identity.ok) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return NextResponse.json({
    secrets: [
      { key: 'OPENAI_API_KEY', path: 'secrets/openai' },
      { key: 'BILLAMA_API_KEY', path: 'secrets/billama' }
    ]
  });
}
