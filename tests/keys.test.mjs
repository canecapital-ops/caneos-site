import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateSubscriberKey,
  hashKey,
  isValidKeyFormat,
  keyPrefix,
  isKeyActive,
} from '../netlify/lib/keys.mjs';
import verify, { evaluateKey } from '../netlify/functions/key-verify.mjs';
import { runVerifyScenarios } from './verify-scenarios.mjs';
import { handleStripeEvent, getSubscriberByEmail, rotateSubscriberKey } from '../netlify/lib/subscribers.mjs';
import { upsertKey, revokeKey, flushOutbox } from '../netlify/lib/playbook-push.mjs';
import { listKeys, getJSON } from '../netlify/lib/store.mjs';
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

test('verify endpoint covers every subscription state and authentication', async (t) => {
  clearMemoryStores();
  process.env.CANEOS_KEY_VERIFY_SECRET = 'unit-test-verify-secret';
  const results = await runVerifyScenarios();
  for (const r of results) {
    await t.test(r.name, () => assert.equal(r.pass, true, JSON.stringify(r.evidence)));
  }
  delete process.env.CANEOS_KEY_VERIFY_SECRET;
  const res = await verify(new Request('http://localhost/api/key/verify', { method: 'POST', headers: { Authorization: 'Bearer ' }, body: '{}' }));
  assert.equal(res.status, 401);
});

test('verify endpoint: lapsed keys and canceled keys before period end', () => {
  const base = { tier: 'individual', access: 'core', paid_through: '2027-02-01T00:00:00Z', addons: [] };
  const before = Date.parse('2027-01-01T00:00:00Z');
  const after = Date.parse('2027-02-01T00:00:00Z');
  assert.equal(evaluateKey({ ...base, status: 'active' }, after).status, 'lapsed');
  assert.equal(evaluateKey({ ...base, status: 'active' }, after).valid, false);
  assert.equal(evaluateKey({ ...base, status: 'canceled' }, before).valid, true);
  assert.equal(evaluateKey({ ...base, status: 'canceled' }, after).valid, false);
});

test('webhooks and rotation store state by hash without pushing to Playbook', async () => {
  clearMemoryStores();
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error('unexpected network call'); };
  try {
    const email = 'rotate@example.com';
    await handleStripeEvent({ id: 'evt_rotate_1', type: 'checkout.session.completed', livemode: false,
      data: { object: { mode: 'subscription', customer: 'cus_rotate', subscription: 'sub_rotate',
        customer_details: { email }, metadata: { caneos_tier: 'family', caneos_addons: '[]' } } } });
    const sub = await getSubscriberByEmail(email);
    const rec = await getJSON('keys', sub.key_sha256);
    assert.equal(rec.tier, 'family');
    assert.equal(rec.access, 'core');
    assert.equal(rec.status, 'active');
    assert.equal(rec.customer_ref, 'cus_rotate');
    assert.deepEqual(rec.addons, []);
    assert.ok(rec.paid_through);

    const rotated = await rotateSubscriberKey(email);
    assert.equal(await getJSON('keys', sub.key_sha256), null);
    assert.equal((await getJSON('keys', hashKey(rotated.key))).tier, 'family');

    assert.equal((await upsertKey({})).disabled, true);
    assert.equal((await revokeKey(sub.key_sha256)).disabled, true);
    assert.equal((await flushOutbox()).disabled, true);
    assert.deepEqual(await listKeys('outbox'), []);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = original;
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
