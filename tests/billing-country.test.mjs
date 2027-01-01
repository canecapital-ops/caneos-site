import test from 'node:test';
import assert from 'node:assert/strict';
process.env.CANEOS_STORE_MODE = 'memory';
process.env.EMAIL_PROVIDER = 'test';
process.env.NODE_ENV = 'test';
const { handleStripeEvent, getSubscriberByEmail } = await import('../netlify/lib/subscribers.mjs');
const { clearMemoryStores, listKeys, encodeBlobKey } = await import('../netlify/lib/store.mjs');

let n = 0;
function checkout(country, livemode = false) {
  n++;
  return {
    id: 'evt_country_' + n,
    type: 'checkout.session.completed',
    livemode,
    data: { object: {
      mode: 'subscription',
      customer: 'cus_country_' + n,
      subscription: 'sub_country_' + n,
      customer_details: { email: 'country' + n + '@example.com', ...(country ? { address: { country } } : {}) },
      metadata: { caneos_tier: 'individual' },
    } },
  };
}

test('supported billing countries issue keys', async () => {
  clearMemoryStores();
  for (const [country, live] of [['US', false], ['CA', false], ['GB', false], ['AU', false], ['NZ', false], ['US', true]]) {
    const e = checkout(country, live);
    await handleStripeEvent(e, { requireBillingCountry: true });
    assert.ok((await getSubscriberByEmail(e.data.object.customer_details.email))?.key_sha256);
  }
});

test('unsupported countries and live GB cancel without issuing a key; later events are ignored', async () => {
  clearMemoryStores();
  const canceled = [];
  const stripe = { subscriptions: { cancel: async (id) => { canceled.push(id); }, retrieve: async () => ({ status: 'canceled' }) } };
  for (const [country, live] of [['DE', false], [null, false], ['GB', true]]) {
    const e = checkout(country, live);
    const r = await handleStripeEvent(e, { requireBillingCountry: true, stripe });
    assert.equal(r.reason, 'unsupported_billing_country');
    assert.equal(await getSubscriberByEmail(e.data.object.customer_details.email), null);
    const later = await handleStripeEvent({
      id: e.id + '_later', type: 'customer.subscription.updated', livemode: live,
      data: { object: { id: e.data.object.subscription, customer: e.data.object.customer, status: 'trialing',
        metadata: { customer_email: e.data.object.customer_details.email } } },
    });
    assert.equal(later.reason, 'unsupported_billing_country');
  }
  assert.equal(canceled.length, 3);
  assert.deepEqual(await listKeys('keys'), []);
});

test('Netlify Blob keys preserve ordinary addresses and escape unsafe characters', () => {
  assert.equal(encodeBlobKey('email:alanknit@cane.capital'), 'email:alanknit@cane.capital');
  for (const k of ['email:alanknit+caneos-e2e@cane.capital', 'email:a%b?c#d@example.com', 'email:é@example.com']) {
    const encoded = encodeBlobKey(k);
    assert.equal(encoded.includes('+'), false);
    assert.match(encoded, /^[A-Za-z0-9_.:@-]+$/);
    assert.equal(Buffer.from(encoded.slice(8), 'hex').toString('utf8'), k);
  }
});
