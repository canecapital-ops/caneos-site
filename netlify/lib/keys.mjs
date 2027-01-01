import crypto from 'node:crypto';

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const KEY_REGEX = /^cos_(test|live)_[0-9A-Za-z]{32}$/;

/**
 * Generates a subscriber key: cos_test_ or cos_live_ + 32 unbiased base62 chars.
 */
export function generateSubscriberKey(mode = 'test') {
  const prefix = mode === 'live' ? 'cos_live_' : 'cos_test_';
  const chars = [];
  // Rejection sampling: 248 is largest multiple of 62 <= 256 (62 * 4 = 248)
  while (chars.length < 32) {
    const buf = crypto.randomBytes(48);
    for (let i = 0; i < buf.length && chars.length < 32; i++) {
      if (buf[i] < 248) {
        chars.push(BASE62[buf[i] % 62]);
      }
    }
  }
  return prefix + chars.join('');
}

export function hashKey(key) {
  return crypto.createHash('sha256').update(String(key), 'utf8').digest('hex');
}

export function isValidKeyFormat(key) {
  return typeof key === 'string' && KEY_REGEX.test(key);
}

export function keyPrefix(key) {
  if (typeof key !== 'string') return 'cos_••••';
  const m = key.match(/^(cos_(?:test|live)_)/);
  return m ? m[1] + '••••••••••••••••' : 'cos_••••';
}

/**
 * Evaluates whether a stored subscriber record is currently active.
 * - revoked: immediately invalid
 * - active: valid if paid_through is absent or in the future
 * - canceled / past_due / unpaid: valid only until paid_through (period end)
 */
export function isKeyActive(record, now = new Date()) {
  if (!record || !record.key_sha256) return false;
  if (record.status === 'revoked') return false;
  const allowedStatuses = new Set(['active', 'canceled', 'past_due', 'unpaid']);
  if (!allowedStatuses.has(record.status)) return false;
  if (!record.paid_through) return record.status === 'active';
  const expiry = new Date(record.paid_through);
  if (Number.isNaN(expiry.getTime())) return false;
  return expiry.getTime() > now.getTime();
}
