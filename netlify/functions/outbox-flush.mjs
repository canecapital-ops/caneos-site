import crypto from 'node:crypto';
import { jsonResponse } from '../lib/stripe-client.mjs';
import { flushOutbox, legacyPushEnabled } from '../lib/playbook-push.mjs';

export default async function handler(req) {
  if (req.method !== 'POST') return jsonResponse(req, 405, { error: 'Method not allowed' });

  if (!legacyPushEnabled()) return jsonResponse(req, 410, { error: 'Admin push is disabled. Use POST /api/key/verify.' });

  const secret = process.env.CANEOS_ADMIN_SECRET;
  if (!secret) {
    return jsonResponse(req, 503, { error: 'CANEOS_ADMIN_SECRET not configured' });
  }
  const auth = req.headers.get('authorization') || '';
  const expected = 'Bearer ' + secret;
  const a = Buffer.from(auth, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return jsonResponse(req, 401, { error: 'Unauthorized' });
  }

  const result = await flushOutbox();
  return jsonResponse(req, 200, { ok: true, ...result });
}

export const config = { path: '/api/outbox/flush' };
