import crypto from 'node:crypto';
import { getJSON, setJSON, deleteKey } from './store.mjs';

const COOKIE_NAME = 'caneos_session';
const MAGIC_LINK_TTL_MS = 15 * 60 * 1000; // 15 minutes
const SESSION_TTL_SEC = 7 * 24 * 60 * 60; // 7 days

function getSessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  if (process.env.CANEOS_STORE_MODE === 'memory' || process.env.NODE_ENV === 'test') {
    return 'caneos-local-test-session-secret-only';
  }
  throw new Error('SESSION_SECRET environment variable is required');
}

function sha256(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

export async function createMagicLinkToken(email) {
  const normalized = String(email).trim().toLowerCase();
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = sha256(rawToken);
  const expiresAt = new Date(Date.now() + MAGIC_LINK_TTL_MS).toISOString();
  await setJSON('tokens', tokenHash, {
    email: normalized,
    expires_at: expiresAt,
    used: false,
    created_at: new Date().toISOString(),
  });
  return { rawToken, expiresAt };
}

export async function consumeMagicLinkToken(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return { ok: false, reason: 'missing_token' };
  const tokenHash = sha256(rawToken);
  const record = await getJSON('tokens', tokenHash);
  if (!record) return { ok: false, reason: 'invalid_token' };
  if (record.used) return { ok: false, reason: 'already_used' };
  if (new Date(record.expires_at).getTime() <= Date.now()) {
    await deleteKey('tokens', tokenHash);
    return { ok: false, reason: 'expired' };
  }
  // Mark consumed and delete for strict single-use
  await deleteKey('tokens', tokenHash);
  return { ok: true, email: record.email };
}

export function signSessionToken(email) {
  const secret = getSessionSecret();
  const payloadObj = {
    email: String(email).trim().toLowerCase(),
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SEC,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payloadB64, 'utf8').digest('base64url');
  return payloadB64 + '.' + sig;
}

export function verifySessionToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [payloadB64, sig] = token.split('.');
  if (!payloadB64 || !sig) return null;
  let secret;
  try {
    secret = getSessionSecret();
  } catch {
    return null;
  }
  const expected = crypto.createHmac('sha256', secret).update(payloadB64, 'utf8').digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!data.email || !data.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
    return data;
  } catch {
    return null;
  }
}

export function parseCookieHeader(cookieHeader = '') {
  const out = {};
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function getSessionFromRequest(req) {
  const cookieHeader = req.headers.get('cookie') || '';
  const cookies = parseCookieHeader(cookieHeader);
  return verifySessionToken(cookies[COOKIE_NAME]);
}

export function buildSessionCookie(token, isHttps = true) {
  const parts = [
    COOKIE_NAME + '=' + encodeURIComponent(token),
    'HttpOnly',
    'Path=/',
    'Max-Age=' + SESSION_TTL_SEC,
    isHttps ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

export function buildLogoutCookie(isHttps = true) {
  const parts = [
    COOKIE_NAME + '=',
    'HttpOnly',
    'Path=/',
    'Max-Age=0',
    isHttps ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}
