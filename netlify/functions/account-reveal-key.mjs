import { jsonResponse, handleOptions } from '../lib/stripe-client.mjs';
import { getSessionFromRequest } from '../lib/auth.mjs';
import { consumePendingReveal } from '../lib/subscribers.mjs';

export default async function handler(req) {
  if (req.method === 'OPTIONS') return handleOptions(req);
  if (req.method !== 'POST') return jsonResponse(req, 405, { error: 'Method not allowed' });

  const session = getSessionFromRequest(req);
  if (!session?.email) {
    return jsonResponse(req, 401, { error: 'Not signed in' });
  }

  const plainKey = await consumePendingReveal(session.email);
  if (!plainKey) {
    return jsonResponse(req, 409, {
      error: 'Your subscriber key was already revealed once and is no longer stored in plain text. Use Rotate key to issue a new key.',
    });
  }

  return jsonResponse(req, 200, {
    ok: true,
    key: plainKey,
    note: 'Save this key in your Grok Bot Vault now. It will not be shown again.',
  });
}

export const config = { path: '/api/account/reveal-key' };
