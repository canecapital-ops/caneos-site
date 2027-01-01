import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isCompRecord, compKeyRecord, compSubscriberRecord, compEmailFor, COMP_PEOPLE, COMP_TIER } from '../netlify/lib/comp.mjs';
import { isMonitoringRecord, isInternalRecord, countStoredSubscribers } from '../netlify/lib/monitoring.mjs';
import { evaluateKey } from '../netlify/functions/key-verify.mjs';
import { generateSubscriberKey, hashKey, keyPrefix } from '../netlify/lib/keys.mjs';

process.env.CANEOS_STORE_MODE = 'memory';
process.env.EMAIL_PROVIDER = 'test';

const FAR_FUTURE = Date.parse('2099-01-01T00:00:00Z');

test('comp key records are full Executive, active, never expire, and are not monitoring', () => {
  const key = generateSubscriberKey('live');
  const rec = compKeyRecord({ key_sha256: hashKey(key), name: 'kane' });
  assert.equal(rec.tier, 'executive');
  assert.equal(COMP_TIER, 'executive');
  assert.equal(rec.access, 'full');
  assert.equal(rec.comp, true);
  assert.equal(rec.paid_through, '9999-12-31T00:00:00.000Z');
  assert.equal(rec.customer_ref, 'comp_kane');
  assert.equal(isCompRecord(rec), true);
  assert.equal(isMonitoringRecord(rec), false);
  assert.equal(isInternalRecord(rec), true);
  const v = evaluateKey(rec);
  assert.equal(v.valid, true);
  assert.equal(v.access, 'full');
  assert.equal(v.status, 'active');
  assert.equal(v.plan, 'executive');
  // Still valid decades later, and even if a stale paid_through were present.
  assert.equal(evaluateKey(rec, FAR_FUTURE).valid, true);
  assert.equal(evaluateKey({ ...rec, paid_through: '2020-01-01T00:00:00Z' }, FAR_FUTURE).valid, true);
  // Only explicit revocation ends comp access.
  assert.equal(evaluateKey({ ...rec, status: 'revoked' }).valid, false);
  // Non-comp behavior unchanged.
  assert.equal(evaluateKey({ key_sha256: 'x', status: 'active', paid_through: null }).valid, false);
});

test('counts exclude comp records alongside monitoring records', () => {
  const subscribers = [
    { key: 'email:monitoring_a@monitoring.caneos.invalid', value: { email: 'monitoring_a@monitoring.caneos.invalid', monitoring: true, status: 'active' } },
    { key: 'email:' + compEmailFor('kane'), value: compSubscriberRecord({ key_sha256: 'k', key_prefix: 'cos_live_', name: 'kane' }) },
    { key: 'email:real@example.com', value: { email: 'real@example.com', customer_id: 'cus_real', status: 'active', key_sha256: 'r' } },
  ];
  const keys = [
    { key: 'm', value: { key_sha256: 'm', customer_ref: 'monitoring_active_full', monitoring: true } },
    { key: 'k', value: compKeyRecord({ key_sha256: 'k', name: 'kane' }) },
    { key: 'r', value: { key_sha256: 'r', customer_ref: 'cus_real', status: 'active' } },
  ];
  const c = countStoredSubscribers({ subscribers, keys });
  assert.equal(c.subscribers, 1);
  assert.equal(c.active_subscribers, 1);
  assert.equal(c.keys, 1);
});

test('billing writes, webhooks and rotation cannot change or revoke a comp record', async () => {
  const store = await import('../netlify/lib/store.mjs');
  const { saveSubscriber, rotateSubscriberKey, handleStripeEvent, getSubscriberByEmail } = await import('../netlify/lib/subscribers.mjs');
  store.clearMemoryStores();
  const name = 'kane';
  const email = compEmailFor(name);
  const key = generateSubscriberKey('live');
  const sha = hashKey(key);
  await saveSubscriber(compSubscriberRecord({ key_sha256: sha, key_prefix: keyPrefix(key), name }));
  const stored = await store.getJSON('keys', sha);
  assert.equal(stored.comp, true);
  assert.equal(stored.monitoring, undefined);
  assert.equal(stored.access, 'full');

  // Simulated renewal / dunning / cancellation / revocation writes.
  for (const change of [
    { status: 'past_due' },
    { status: 'canceled', paid_through: '2026-01-01T00:00:00Z' },
    { status: 'revoked', revoked_reason: 'charge.dispute.created' },
    { status: 'active', access: 'core', paid_through: '2026-01-01T00:00:00Z', stripe_status: 'trialing' },
  ]) {
    await saveSubscriber({ ...(await getSubscriberByEmail(email)), comp: undefined, ...change });
    const after = await getSubscriberByEmail(email);
    assert.equal(after.status, 'active', 'subscriber status unchanged by ' + JSON.stringify(change));
    assert.equal(after.comp, true);
    assert.equal(evaluateKey(await store.getJSON('keys', sha)).valid, true);
  }

  // Stripe events that would normally drive dunning, cancellation or revocation, matched by email.
  const events = [
    { id: 'evt_c1', type: 'invoice.payment_failed', data: { object: { customer: 'cus_x', customer_email: email } } },
    { id: 'evt_c2', type: 'customer.subscription.deleted', data: { object: { customer: 'cus_x', metadata: { customer_email: email } } } },
    { id: 'evt_c3', type: 'customer.subscription.updated', data: { object: { id: 'sub_x', customer: 'cus_x', status: 'past_due', metadata: { customer_email: email }, items: { data: [] } } } },
    { id: 'evt_c4', type: 'charge.refunded', data: { object: { customer: 'cus_x' } } },
    { id: 'evt_c5', type: 'checkout.session.completed', livemode: true, data: { object: { mode: 'subscription', customer: 'cus_x', subscription: 'sub_x', customer_details: { email, address: { country: 'US' } }, metadata: { caneos_tier: 'individual' } } } },
  ];
  for (const e of events) await handleStripeEvent(e);
  const sub = await getSubscriberByEmail(email);
  assert.equal(sub.status, 'active');
  assert.equal(sub.customer_id, null);
  assert.equal(evaluateKey(await store.getJSON('keys', sha)).valid, true);
  assert.equal((await store.getJSON('keys', sha)).comp, true);

  const rot = await rotateSubscriberKey(email, { mode: 'live' });
  assert.equal(rot.ok, false);
  assert.equal(rot.reason, 'comp');
  assert.ok(await store.getJSON('keys', sha));
  store.clearMemoryStores();
});

test('go-live cleanup keeps comp records and still removes test records', async () => {
  const source = fs.readFileSync(new URL('../scripts/go-live-flip.mjs', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('async function planCleanup()'), source.indexOf('const liveCustomerCache ='));
  const decode = k => k.startsWith('encoded:') ? Buffer.from(k.slice(8), 'hex').toString() : k;
  const enc = k => k.includes(':') ? 'encoded:' + Buffer.from(k).toString('hex') : k;
  const data = {
    subscribers: [
      ...COMP_PEOPLE.map(n => ({ key: enc('email:' + compEmailFor(n)), value: compSubscriberRecord({ key_sha256: 'c_' + n, key_prefix: 'cos_live_', name: n }) })),
      { key: enc('email:old@example.com'), value: { email: 'old@example.com', customer_id: 'cus_sandbox', test_seed: true } },
    ],
    keys: [
      ...COMP_PEOPLE.map(n => ({ key: 'c_' + n, value: compKeyRecord({ key_sha256: 'c_' + n, name: n }) })),
      { key: 'mon', value: { key_sha256: 'mon', customer_ref: 'monitoring_active_full', monitoring: true } },
      { key: 'old', value: { key_sha256: 'old', customer_ref: 'cus_sandbox', test_seed: true } },
      { key: 'orphan', value: { key_sha256: 'orphan', test_seed: true } },
    ],
    pending_reveal: [],
  };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const fn = new AsyncFunction('listAll', 'decodeBlobKey', 'isLiveCustomer', 'isInternalRecord', code + '\nreturn planCleanup();');
  const plan = await fn(async n => data[n], decode, async id => false, isInternalRecord);
  assert.deepEqual(plan.remove.map(r => r.store + ':' + decode(r.key)).sort(), ['keys:old', 'keys:orphan', 'subscribers:email:old@example.com']);
  for (const n of COMP_PEOPLE) assert.ok(plan.keep.some(r => r.store === 'keys' && r.key === 'c_' + n), n + ' comp key kept');
});
