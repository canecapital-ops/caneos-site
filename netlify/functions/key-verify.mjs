import crypto from 'node:crypto';
import { getJSON } from '../lib/store.mjs';
import { parseUpdatePublicKey, verifyRequestSignature } from '../lib/request-signature.mjs';

const HASH_RE = /^[0-9a-f]{64}$/;

// Far-future paid_through stored on comp records; comp validity never depends on it.
export const COMP_PAID_THROUGH = '9999-12-31T00:00:00.000Z';

export function evaluateKey(rec, now = Date.now()) {
  if (!rec) return { valid: false, status: 'unknown' };
  // Complimentary family access: full Executive library, never expires, no Stripe billing.
  // Only an explicit revocation (status 'revoked', set only if Alan removes the person) ends it.
  if (rec.comp === true) {
    const revoked = rec.status === 'revoked';
    return {
      valid: !revoked,
      plan: rec.tier || 'executive',
      access: 'full',
      status: revoked ? 'revoked' : 'active',
      // The update server rejects a null paid_through, so report the stored far-future date.
      paid_through: rec.paid_through || COMP_PAID_THROUGH,
      addons: Array.isArray(rec.addons) ? rec.addons : [],
    };
  }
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

// Bound unauthenticated body reads. Normal verification bodies are under 4,096 characters.
async function readSignedBody(req) {
  if (!req.body) return Buffer.alloc(0);
  const reader = req.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 65536) {
        await reader.cancel();
        return null;
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  } catch {
    return null;
  }
}

export default async function handler(req, context) {
  if (req.method !== 'POST') return respond(405, { error: 'Method not allowed' }, { Allow: 'POST' });

  const ip = context?.ip || req.headers.get('x-nf-client-connection-ip') || 'unknown';
  const secret = process.env.CANEOS_KEY_VERIFY_SECRET || '';
  const auth = req.headers.get('authorization') || '';
  const a = crypto.createHash('sha256').update(auth).digest();
  const b = crypto.createHash('sha256').update('Bearer ' + secret).digest();
  const bearerOk = crypto.timingSafeEqual(a, b) && Boolean(secret);
  let ok = bearerOk;
  let signedBody = null;
  if (!ok && process.env.CANEOS_UPDATE_PUBLIC_KEY) {
    const timestamp = req.headers.get('x-caneos-timestamp');
    const signature = req.headers.get('x-caneos-request-signature');
    if (timestamp && signature) {
      const publicKey = parseUpdatePublicKey(process.env.CANEOS_UPDATE_PUBLIC_KEY);
      if (publicKey) {
        signedBody = await readSignedBody(req);
        if (signedBody !== null) ok = verifyRequestSignature(publicKey, timestamp, signature, signedBody);
      }
    }
  }
  if (!ok) {
    const retry = limited('bad:' + ip, 30);
    if (retry) return tooMany(retry);
    return respond(401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
  }
  const retry = limited('ok:' + ip, 1200);
  if (retry) return tooMany(retry);

  let body;
  try {
    const raw = bearerOk ? await req.text() : new TextDecoder('utf-8').decode(signedBody);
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
