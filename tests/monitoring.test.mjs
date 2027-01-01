
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isMonitoringRecord, isInternalRecord, countStoredSubscribers, summarizeCaneOSRevenue } from '../netlify/lib/monitoring.mjs';

process.env.CANEOS_STORE_MODE = 'memory';
process.env.EMAIL_PROVIDER = 'test';

test('counts, revenue and first conversion exclude monitoring records', () => {
  const subscribers = [
    { key: 'email:mon@monitoring.caneos.invalid', value: { email: 'mon@monitoring.caneos.invalid', customer_id: 'monitoring_active', status: 'active', monitoring: true, key_sha256: 'm' } },
    { key: 'cust:monitoring_active', value: { email: 'mon@monitoring.caneos.invalid', monitoring: true } },
    { key: 'email:real@example.com', value: { email: 'real@example.com', customer_id: 'cus_real', status: 'active', key_sha256: 'r' } },
  ];
  const keys = [
    { key: 'm', value: { key_sha256: 'm', customer_ref: 'monitoring_active' } },
    { key: 'r', value: { key_sha256: 'r', customer_ref: 'cus_real' } },
  ];
  assert.equal(countStoredSubscribers({ subscribers: subscribers.slice(0, 2), keys: keys.slice(0, 1) }).subscribers, 0);
  const counts = countStoredSubscribers({ subscribers, keys });
  assert.equal(counts.subscribers, 1);
  assert.equal(counts.keys, 1);
  assert.equal(counts.excluded_monitoring_subscribers, 1);

  const sub = (id, customer, extra = {}) => ({ id, customer, items: { data: [{ price: { id: 'price_cane' } }] }, ...extra });
  const inv = (id, subscription, customer, created, amount = 2900) => ({ id, subscription, customer, created, amount_paid: amount, currency: 'usd' });
  const monitoringSub = sub('sub_mon', 'cus_anything', { metadata: { caneos_monitoring: 'true' } });
  const monitoringInv = inv('in_mon', 'sub_mon', 'cus_anything', 1, 9900);
  const empty = summarizeCaneOSRevenue({ subscriptions: [monitoringSub], invoices: [monitoringInv], priceIds: ['price_cane'] });
  assert.equal(empty.customers, 0);
  assert.equal(empty.first_conversion, null);
  assert.deepEqual(empty.paid_revenue_minor, {});
  const real = summarizeCaneOSRevenue({
    subscriptions: [monitoringSub, sub('sub_real', 'cus_real')],
    invoices: [monitoringInv, inv('in_real', 'sub_real', 'cus_real', 2), inv('in_other', 'sub_other', 'cus_other', 1, 50000)],
    priceIds: ['price_cane'],
  });
  assert.equal(real.customers, 1);
  assert.equal(real.subscriptions, 1);
  assert.deepEqual(real.paid_revenue_minor, { usd: 2900 });
  assert.equal(real.first_conversion.invoice, 'in_real');
});

test('subscriber saves preserve monitoring labels through rotation', async () => {
  const store = await import('../netlify/lib/store.mjs');
  const { saveSubscriber, rotateSubscriberKey } = await import('../netlify/lib/subscribers.mjs');
  store.clearMemoryStores();
  const email = 'persist@monitoring.caneos.invalid';
  await saveSubscriber({ email, customer_id: 'monitoring_test', monitoring: true, tier: 'individual', access: 'full', status: 'active', key_sha256: 'initial', paid_through: '2036-12-31T00:00:00Z' });
  assert.equal((await store.getJSON('keys', 'initial')).monitoring, true);
  const rotated = await rotateSubscriberKey(email, { mode: 'live' });
  assert.equal((await store.getJSON('keys', rotated.key_sha256)).monitoring, true);
  assert.equal((await store.getJSON('subscribers', 'cust:monitoring_test')).monitoring, true);
  await saveSubscriber({ email: 'normal@example.com', customer_id: 'cus_normal', status: 'active', key_sha256: 'normal' });
  assert.equal((await store.getJSON('keys', 'normal')).monitoring, undefined);
  store.clearMemoryStores();
});

test('go-live cleanup keeps monitoring records and removes test records', async () => {
  const source = fs.readFileSync(new URL('../scripts/go-live-flip.mjs', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('async function planCleanup()'), source.indexOf('const liveCustomerCache ='));
  const decode = k => k.startsWith('encoded:') ? Buffer.from(k.slice(8), 'hex').toString() : k;
  const enc = k => k.includes(':') ? 'encoded:' + Buffer.from(k).toString('hex') : k;
  const data = {
    subscribers: [
      { key: enc('email:mon@monitoring.caneos.invalid'), value: { email: 'mon@monitoring.caneos.invalid', customer_id: 'monitoring_active', monitoring: true, test_seed: true } },
      { key: enc('cust:monitoring_active'), value: { email: 'mon@monitoring.caneos.invalid' } },
      { key: enc('email:old@example.com'), value: { email: 'old@example.com', customer_id: 'cus_sandbox', test_seed: true } },
      { key: enc('cust:cus_sandbox'), value: { email: 'old@example.com' } },
      { key: enc('email:live@example.com'), value: { email: 'live@example.com', customer_id: 'cus_live' } },
    ],
    keys: [
      { key: 'mon', value: { key_sha256: 'mon', customer_ref: 'monitoring_active' } },
      { key: 'old', value: { key_sha256: 'old', customer_ref: 'cus_sandbox', test_seed: true } },
      { key: 'live', value: { key_sha256: 'live', customer_ref: 'cus_live' } },
    ],
    pending_reveal: [
      { key: enc('email:mon@monitoring.caneos.invalid'), value: { key: 'placeholder' } },
      { key: enc('email:old@example.com'), value: { key: 'placeholder' } },
    ],
  };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const fn = new AsyncFunction('listAll', 'decodeBlobKey', 'isLiveCustomer', 'isInternalRecord', code + '\nreturn planCleanup();');
  const plan = await fn(async n => data[n], decode, async id => id === 'cus_live', isInternalRecord);
  assert.deepEqual(plan.remove.map(r => r.store + ':' + decode(r.key)).sort(), [
    'keys:old', 'pending_reveal:email:old@example.com', 'subscribers:cust:cus_sandbox', 'subscribers:email:old@example.com',
  ]);
  assert.equal(plan.keep.length, 6);
});
