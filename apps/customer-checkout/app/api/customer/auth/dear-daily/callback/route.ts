import { NextRequest, NextResponse } from 'next/server';

const COOKIE = 'araf_dd_oauth';

function failure(req: NextRequest, error: string) {
  const res = NextResponse.redirect(new URL(`/account?error=${error}`, req.url));
  res.cookies.delete(COOKIE);
  return res;
}

export async function GET(req: NextRequest) {
  const code = req.nextUrl.searchParams.get('code') ?? '';
  const state = req.nextUrl.searchParams.get('state') ?? '';
  const raw = req.cookies.get(COOKIE)?.value;
  let tx: { state?: string; nonce?: string; returnTo?: string } | null = null;

  try {
    tx = raw ? JSON.parse(raw) : null;
  } catch {
    tx = null;
  }

  if (!code || !state || !tx?.state || !tx?.nonce || tx.state !== state) {
    return failure(req, 'dd_auth_failed');
  }

  const apiBase = process.env.ARAF_API_URL?.replace(/\/+$/, '');
  const callbackUrl = process.env.ARAF_DD_HANDOFF_CALLBACK_URL;
  const clientId = process.env.ARAF_DD_HANDOFF_CLIENT_ID;

  // Fail closed: never send an authentication exchange to localhost or an implicit host.
  if (!apiBase || !callbackUrl || !clientId) {
    return failure(req, 'dd_sso_not_configured');
  }

  let r: Response;
  try {
    r = await fetch(`${apiBase}/api/customer/auth/dear-daily/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code,
        state,
        nonce: tx.nonce,
        redirect_uri: callbackUrl,
        client_id: clientId,
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return failure(req, 'dd_auth_failed');
  }

  const data = (await r.json().catch(() => ({}))) as {
    return_to?: string;
    error?: { code?: string };
    csrf_token?: string;
  };

  if (!r.ok) {
    const err = data.error?.code;
    return failure(req, err === 'ACCOUNT_LINK_REQUIRED' || err === 'CONFLICT' ? 'link_required' : 'dd_auth_failed');
  }

  if (typeof data.csrf_token !== 'string' || data.csrf_token.length < 20 || data.csrf_token.length > 512) {
    return failure(req, 'dd_auth_failed');
  }

  const returnTo =
    typeof data.return_to === 'string' && data.return_to.startsWith('/') && !data.return_to.startsWith('//')
      ? data.return_to
      : '/account';

  const out = NextResponse.redirect(new URL(returnTo, req.url));
  // This is an anti-CSRF value, not an authentication credential. It must be readable by the API client
  // so it can send the matching x-csrf-token header for authenticated POST/PUT/PATCH/DELETE requests.
  out.cookies.set('araf_customer_csrf', data.csrf_token, {
    httpOnly: false,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: 12 * 60 * 60,
  });
  out.cookies.delete(COOKIE);
  // Forward the API's session cookie LAST: NextResponse.cookies.set/delete rewrite the whole set-cookie header from
  // their own list, so a raw header appended before them is silently dropped (the customer came back signed out).
  const headersWithGetSetCookie = r.headers as Headers & { getSetCookie?: () => string[] };
  const setCookies = headersWithGetSetCookie.getSetCookie?.() ?? [];
  for (const cookie of setCookies) out.headers.append('set-cookie', cookie);
  return out;
}
