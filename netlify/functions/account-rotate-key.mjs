import { jsonResponse, handleOptions } from '../lib/stripe-client.mjs';
import { getSessionFromRequest } from '../lib/auth.mjs';
import { rotateSubscriberKey } from '../lib/subscribers.mjs';

export default async function handler(req) {
  if (req.method === 'OPTIONS') return handleOptions(req);
  if (req.method !== 'POST') return jsonResponse(req, 405, { error: 'Method not allowed' });

  const session = getSessionFromRequest(req);
  if (!session?.email) {
    return jsonResponse(req, 401, { error: 'Not signed in' });
  }

  const res = await rotateSubscriberKey(session.email);
  if (!res.ok) {
    const code = res.reason === 'revoked' ? 403 : 404;
    return jsonResponse(req, code, { error: res.reason === 'revoked' ? 'Subscription is revoked.' : 'Subscriber not found.' });
  }

  return jsonResponse(req, 200, {
    ok: true,
    key: res.key,
    key_prefix: res.key_prefix,
    note: 'Your previous key has been revoked. Save this new key in your Grok Bot Vault now — it is shown only once.',
  });
}

export const config = { path: '/api/account/rotate-key' };
