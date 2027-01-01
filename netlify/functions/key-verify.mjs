import crypto from 'node:crypto';
import { getJSON } from '../lib/store.mjs';

const HASH_RE = /^[0-9a-f]{64}$/;

export function evaluateKey(rec, now = Date.now()) {
  if (!rec) return { valid: false, status: 'unknown' };
  const end = rec.paid_through ? Date.parse(rec.paid_through) : NaN;
  const within = Number.isFinite(end) && end > now;
  const status = rec.status || 'unknown';
  // Published policy: a canceled subscription keeps access until its period ends.
  const valid = within && ['active', 'trialing', 'canceled'].includes(status);
  const body = {
    valid,
    plan: rec.tier || null,
    access: rec.access || 'core',
    status: !valid && ['active', 'trialing'].includes(status) ? 'lapsed' : status,
    paid_through: rec.paid_through || null,
    addons: Array.isArray(rec.addons) ? rec.addons : [],
  };
  if (!valid) body.last_paid_through = rec.paid_through || null;
  return body;
}

function respond(status, body, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': status === 200 ? 'private, max-age=300' : 'no-store',
      ...extra,
    },
  });
}

// Cheap per-instance fixed-window limiter. The update server is one trusted caller.
const windows = new Map();
export function clearVerifyRateLimits() { windows.clear(); }

function limited(id, max) {
  const now = Date.now();
  let w = windows.get(id);
  if (!w || now >= w.reset) {
    if (windows.size > 5000) {
      for (const [k, v] of windows) if (now >= v.reset) windows.delete(k);
      if (windows.size > 5000) windows.clear();
    }
    w = { count: 0, reset: now + 60000 };
    windows.set(id, w);
  }
  w.count++;
  return w.count > max ? Math.max(1, Math.ceil((w.reset - now) / 1000)) : 0;
}

function tooMany(retry) {
  return respond(429, { error: 'Too many requests' }, { 'Retry-After': String(retry) });
}

export default async function handler(req, context) {
  if (req.method !== 'POST') return respond(405, { error: 'Method not allowed' }, { Allow: 'POST' });

  const ip = context?.ip || req.headers.get('x-nf-client-connection-ip') || 'unknown';
  const secret = process.env.CANEOS_KEY_VERIFY_SECRET || '';
  const auth = req.headers.get('authorization') || '';
  const a = crypto.createHash('sha256').update(auth).digest();
  const b = crypto.createHash('sha256').update('Bearer ' + secret).digest();
  const ok = crypto.timingSafeEqual(a, b) && Boolean(secret);
  if (!ok) {
    const retry = limited('bad:' + ip, 30);
    if (retry) return tooMany(retry);
    return respond(401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
  }
  const retry = limited('ok:' + ip, 1200);
  if (retry) return tooMany(retry);

  let body;
  try {
    const raw = await req.text();
    if (raw.length > 4096) return respond(400, { error: 'Invalid request body' });
    body = JSON.parse(raw);
  } catch {
    return respond(400, { error: 'Invalid JSON body' });
  }
  const hash = body?.key_sha256;
  if (typeof hash !== 'string' || !HASH_RE.test(hash)) {
    return respond(400, { error: 'key_sha256 must be 64 lowercase hex characters' });
  }
  try {
    return respond(200, evaluateKey(await getJSON('keys', hash)));
  } catch {
    return respond(503, { error: 'Key storage unavailable' });
  }
}

export const config = { path: '/api/key/verify' };
