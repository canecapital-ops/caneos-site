import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  generateSubscriberKey,
  hashKey,
  isValidKeyFormat,
  keyPrefix,
  isKeyActive,
} from '../netlify/lib/keys.mjs';
import {
  signAdminRequest,
  verifyAdminSignature,
  upsertKey,
  revokeKey,
  flushOutbox,
} from '../netlify/lib/playbook-push.mjs';
import {
  createMagicLinkToken,
  consumeMagicLinkToken,
  signSessionToken,
  verifySessionToken,
} from '../netlify/lib/auth.mjs';
import { clearMemoryStores } from '../netlify/lib/store.mjs';

process.env.CANEOS_STORE_MODE = 'memory';
process.env.NODE_ENV = 'test';

test('subscriber key generation format and hashing', () => {
  const testKey = generateSubscriberKey('test');
  const liveKey = generateSubscriberKey('live');
  assert.match(testKey, /^cos_test_[0-9A-Za-z]{32}$/);
  assert.match(liveKey, /^cos_live_[0-9A-Za-z]{32}$/);
  assert.equal(isValidKeyFormat(testKey), true);
  assert.equal(isValidKeyFormat(liveKey), true);
  assert.equal(isValidKeyFormat('cos_test_short'), false);
  assert.notEqual(testKey, generateSubscriberKey('test'));

  const sha = hashKey(testKey);
  assert.match(sha, /^[0-9a-f]{64}$/);
  assert.equal(keyPrefix(testKey).startsWith('cos_test_'), true);
  assert.equal(keyPrefix(testKey).includes(testKey.slice(-8)), false);
});

test('key expiry and status logic', () => {
  const future = new Date(Date.now() + 86400_000).toISOString();
  const past = new Date(Date.now() - 86400_000).toISOString();
  const sha = hashKey(generateSubscriberKey('test'));

  assert.equal(isKeyActive({ key_sha256: sha, status: 'active', paid_through: future }), true);
  assert.equal(isKeyActive({ key_sha256: sha, status: 'canceled', paid_through: future }), true);
  assert.equal(isKeyActive({ key_sha256: sha, status: 'canceled', paid_through: past }), false);
  assert.equal(isKeyActive({ key_sha256: sha, status: 'past_due', paid_through: future }), true);
  assert.equal(isKeyActive({ key_sha256: sha, status: 'past_due', paid_through: past }), false);
  assert.equal(isKeyActive({ key_sha256: sha, status: 'revoked', paid_through: future }), false);
});

test('Playbook HMAC signing and verification', () => {
  const secret = 'test_admin_secret_123';
  const ts = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({ key_sha256: 'abc', tier: 'individual' });

  const sig = signAdminRequest(ts, body, secret);
  assert.equal(sig.startsWith('sha256='), true);
  assert.equal(verifyAdminSignature(ts, body, sig, secret).ok, true);
  assert.equal(verifyAdminSignature(ts, body + 'x', sig, secret).ok, false);
  assert.equal(verifyAdminSignature(ts - 1000, body, sig, secret, 300).ok, false);

  // DELETE empty body
  const delSig = signAdminRequest(ts, '', secret);
  assert.equal(verifyAdminSignature(ts, '', delSig, secret).ok, true);
});

test('Playbook outbox queueing and flush against local mock server', async () => {
  clearMemoryStores();
  delete process.env.CANEOS_UPDATE_BASE;
  delete process.env.CANEOS_ADMIN_SECRET;

  const sha = hashKey(generateSubscriberKey('test'));
  const queued = await upsertKey({
    key_sha256: sha,
    tier: 'entrepreneur',
    access: 'core',
    status: 'active',
    paid_through: new Date(Date.now() + 86400_000).toISOString(),
    customer_ref: 'cus_test_outbox',
    addons: [],
  });
  assert.equal(queued.queued, true);
  assert.equal(queued.delivered, false);

  // Start mock Playbook admin server
  const received = [];
  const secret = 'playbook_test_secret';
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const ts = req.headers['x-caneos-timestamp'];
      const sig = req.headers['x-caneos-admin-signature'];
      const v = verifyAdminSignature(ts, raw, sig, secret);
      if (!v.ok) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: v.reason }));
        return;
      }
      received.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const baseUrl = 'http://127.0.0.1:' + port;

  try {
    const flushed = await flushOutbox({ baseUrl, adminSecret: secret });
    assert.equal(flushed.flushed, 1);
    assert.equal(flushed.remaining, 0);
    assert.equal(received.length, 1);
    assert.equal(received[0].method, 'POST');
    assert.equal(received[0].url, '/v1/admin/keys');
    assert.equal(received[0].body.key_sha256, sha);

    const rev = await revokeKey(sha, { baseUrl, adminSecret: secret });
    assert.equal(rev.delivered, true);
    assert.equal(received.length, 2);
    assert.equal(received[1].method, 'DELETE');
    assert.equal(received[1].url, '/v1/admin/keys/' + sha);
  } finally {
    server.close();
  }
});

test('magic-link single-use token and session cookie signing', async () => {
  clearMemoryStores();
  const { rawToken } = await createMagicLinkToken('TestUser@Example.com');
  const first = await consumeMagicLinkToken(rawToken);
  assert.equal(first.ok, true);
  assert.equal(first.email, 'testuser@example.com');

  const second = await consumeMagicLinkToken(rawToken);
  assert.equal(second.ok, false);

  const session = signSessionToken('testuser@example.com');
  const verified = verifySessionToken(session);
  assert.equal(verified.email, 'testuser@example.com');
  assert.equal(verifySessionToken(session + 'tampered'), null);
});
