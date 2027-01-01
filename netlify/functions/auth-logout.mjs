import { jsonResponse, handleOptions } from '../lib/stripe-client.mjs';
import { buildLogoutCookie } from '../lib/auth.mjs';

export default async function handler(req) {
  if (req.method === 'OPTIONS') return handleOptions(req);
  if (req.method !== 'POST') return jsonResponse(req, 405, { error: 'Method not allowed' });

  const isHttps = !req.url.startsWith('http://localhost') && !req.url.startsWith('http://127.0.0.1');
  return jsonResponse(req, 200, { ok: true }, { 'Set-Cookie': buildLogoutCookie(isHttps) });
}

export const config = { path: '/api/auth/logout' };
