import { jsonResponse, handleOptions } from '../lib/stripe-client.mjs';
import { consumeMagicLinkToken, signSessionToken, buildSessionCookie } from '../lib/auth.mjs';

export default async function handler(req) {
  if (req.method === 'OPTIONS') return handleOptions(req);
  if (req.method !== 'POST') return jsonResponse(req, 405, { error: 'Method not allowed' });

  let body;
  try {
    body = await req.json();
  } catch {
    return jsonResponse(req, 400, { error: 'Invalid JSON body' });
  }

  const token = String(body.token || '').trim();
  const res = await consumeMagicLinkToken(token);
  if (!res.ok) {
    return jsonResponse(req, 401, {
      error: res.reason === 'expired'
        ? 'That sign-in link has expired. Request a new link below.'
        : 'That sign-in link is invalid or has already been used. Request a new link below.',
      reason: res.reason,
    });
  }

  const sessionToken = signSessionToken(res.email);
  const isHttps = !req.url.startsWith('http://localhost') && !req.url.startsWith('http://127.0.0.1');
  const cookie = buildSessionCookie(sessionToken, isHttps);

  return jsonResponse(
    req,
    200,
    { ok: true, email: res.email },
    { 'Set-Cookie': cookie }
  );
}

export const config = { path: '/api/auth/verify-link' };
