import crypto from 'node:crypto';
import { getJSON, setJSON, deleteKey, listKeys } from './store.mjs';

/**
 * Playbook Admin Push Contract (single signer + client module).
 *
 * Upsert: POST {BASE}/v1/admin/keys
 *   Body: { key_sha256, tier, access, status, paid_through, customer_ref, addons }
 * Revoke: DELETE {BASE}/v1/admin/keys/<key_sha256>
 *   Body: "" (empty)
 * Headers:
 *   X-CaneOS-Timestamp: <unix seconds>
 *   X-CaneOS-Admin-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<rawBody>">
 */

export function signAdminRequest(timestamp, rawBody, secret) {
  const payload = String(timestamp) + '.' + String(rawBody ?? '');
  const hex = crypto.createHmac('sha256', String(secret)).update(payload, 'utf8').digest('hex');
  return 'sha256=' + hex;
}

export function verifyAdminSignature(timestamp, rawBody, signatureHeader, secret, maxSkewSec = 300) {
  if (!timestamp || !signatureHeader || !secret) return { ok: false, reason: 'missing_fields' };
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return { ok: false, reason: 'invalid_timestamp' };
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - ts) > maxSkewSec) return { ok: false, reason: 'timestamp_skew' };
  const expected = signAdminRequest(ts, rawBody ?? '', secret);
  const a = Buffer.from(String(signatureHeader), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'signature_mismatch' };
  }
  return { ok: true };
}

// The update server now verifies keys through POST /api/key/verify.
// Legacy admin pushes and their outbox are disabled unless explicitly enabled.
export function legacyPushEnabled() {
  return process.env.CANEOS_LEGACY_PUSH_ENABLED === 'true';
}

function getConfig(opts = {}) {
  const base = (opts.baseUrl ?? process.env.CANEOS_UPDATE_BASE ?? '').replace(/\/+$/, '');
  const secret = opts.adminSecret ?? process.env.CANEOS_ADMIN_SECRET ?? '';
  return { base, secret };
}

async function sendSignedRequest({ method, urlPath, bodyObj, base, secret, fetchImpl = fetch, retries = 3 }) {
  const rawBody = bodyObj !== undefined ? JSON.stringify(bodyObj) : '';
  const url = base + urlPath;
  let lastError = null;

  for (let attempt = 1; attempt <= retries; attempt++) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = signAdminRequest(timestamp, rawBody, secret);
    const headers = {
      'X-CaneOS-Timestamp': timestamp,
      'X-CaneOS-Admin-Signature': signature,
    };
    if (bodyObj !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    try {
      const res = await fetchImpl(url, {
        method,
        headers,
        body: bodyObj !== undefined ? rawBody : undefined,
      });
      if (res.ok) {
        const text = await res.text();
        return { delivered: true, status: res.status, body: text };
      }
      const errText = await res.text().catch(() => '');
      lastError = new Error('HTTP ' + res.status + ': ' + errText.slice(0, 200));
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        break; // don't retry client errors
      }
    } catch (err) {
      lastError = err;
    }
    if (attempt < retries) {
      await new Promise((r) => setTimeout(r, 100 * attempt));
    }
  }
  return { delivered: false, error: lastError?.message || 'push_failed' };
}

async function enqueueOutbox(entry) {
  const id = Date.now() + '-' + crypto.randomBytes(6).toString('hex');
  await setJSON('outbox', id, {
    id,
    created_at: new Date().toISOString(),
    attempts: 0,
    ...entry,
  });
  return id;
}

export async function upsertKey(payload, opts = {}) {
  if (!legacyPushEnabled()) return { delivered: false, queued: false, disabled: true, reason: 'legacy_push_disabled' };
  const body = {
    key_sha256: payload.key_sha256,
    tier: payload.tier,
    access: payload.access, // 'core' | 'full'
    status: payload.status, // 'active' | 'past_due' | 'canceled' | 'revoked'
    paid_through: payload.paid_through, // ISO 8601
    customer_ref: payload.customer_ref, // Stripe customer id
    addons: Array.isArray(payload.addons) ? payload.addons : [],
  };

  const { base, secret } = getConfig(opts);
  if (!base || !secret) {
    const outboxId = await enqueueOutbox({ op: 'upsert', body });
    return { delivered: false, queued: true, outbox_id: outboxId, reason: 'update_server_not_configured' };
  }

  const res = await sendSignedRequest({
    method: 'POST',
    urlPath: '/v1/admin/keys',
    bodyObj: body,
    base,
    secret,
    fetchImpl: opts.fetchImpl || fetch,
    retries: opts.retries ?? 3,
  });

  if (!res.delivered) {
    const outboxId = await enqueueOutbox({ op: 'upsert', body, last_error: res.error });
    return { delivered: false, queued: true, outbox_id: outboxId, error: res.error };
  }
  return res;
}

export async function revokeKey(keySha256, opts = {}) {
  if (!legacyPushEnabled()) return { delivered: false, queued: false, disabled: true, reason: 'legacy_push_disabled' };
  const { base, secret } = getConfig(opts);
  if (!base || !secret) {
    const outboxId = await enqueueOutbox({ op: 'revoke', key_sha256: keySha256 });
    return { delivered: false, queued: true, outbox_id: outboxId, reason: 'update_server_not_configured' };
  }

  const res = await sendSignedRequest({
    method: 'DELETE',
    urlPath: '/v1/admin/keys/' + encodeURIComponent(keySha256),
    bodyObj: undefined,
    base,
    secret,
    fetchImpl: opts.fetchImpl || fetch,
    retries: opts.retries ?? 3,
  });

  if (!res.delivered) {
    const outboxId = await enqueueOutbox({ op: 'revoke', key_sha256: keySha256, last_error: res.error });
    return { delivered: false, queued: true, outbox_id: outboxId, error: res.error };
  }
  return res;
}

export async function flushOutbox(opts = {}) {
  if (!legacyPushEnabled()) return { delivered: false, queued: false, disabled: true, reason: 'legacy_push_disabled' };
  const { base, secret } = getConfig(opts);
  if (!base || !secret) {
    return { flushed: 0, remaining: (await listKeys('outbox')).length, reason: 'update_server_not_configured' };
  }
  const keys = (await listKeys('outbox')).sort();
  let flushed = 0;
  let failed = 0;
  for (const k of keys) {
    const item = await getJSON('outbox', k);
    if (!item) continue;
    const res = item.op === 'revoke'
      ? await sendSignedRequest({
          method: 'DELETE',
          urlPath: '/v1/admin/keys/' + encodeURIComponent(item.key_sha256),
          bodyObj: undefined,
          base,
          secret,
          fetchImpl: opts.fetchImpl || fetch,
          retries: 2,
        })
      : await sendSignedRequest({
          method: 'POST',
          urlPath: '/v1/admin/keys',
          bodyObj: item.body,
          base,
          secret,
          fetchImpl: opts.fetchImpl || fetch,
          retries: 2,
        });
    if (res.delivered) {
      await deleteKey('outbox', k);
      flushed++;
    } else {
      item.attempts = (item.attempts || 0) + 1;
      item.last_error = res.error;
      await setJSON('outbox', k, item);
      failed++;
    }
  }
  return { flushed, failed, remaining: failed };
}
