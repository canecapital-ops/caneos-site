
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.CANEOS_STORE_MODE = 'memory';
process.env.EMAIL_PROVIDER = 'test';

test('live Checkout enables Adaptive Pricing and preserves trials and country rules', async () => {
  const saved = { key: process.env.STRIPE_SECRET_KEY, base: process.env.STRIPE_API_BASE };
  const created = [];
  let requests = 0;
  const server = http.createServer(async (req, res) => {
    requests++;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://localhost');
    let body;
    if (url.pathname === '/v1/prices') {
      body = { object: 'list', data: [{ id: 'price_unit', lookup_key: url.searchParams.get('lookup_keys[0]') }], has_more: false };
    } else if (url.pathname === '/v1/checkout/sessions' && req.method === 'POST') {
      created.push(new URLSearchParams(raw));
      body = { id: 'cs_live_unit', object: 'checkout.session', url: 'https://checkout.stripe.com/unit' };
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unexpected request' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  try {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    process.env.STRIPE_SECRET_KEY = 'rk_live_unit_test_placeholder';
    process.env.STRIPE_API_BASE = 'http://127.0.0.1:' + server.address().port;
    const { default: handler } = await import('../netlify/functions/checkout.mjs');
    const call = country => handler(new Request('https://www.os.cane.capital/api/checkout', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier: 'individual', interval: 'monthly', country }),
    }));
    for (const country of ['CA', 'AU', 'NZ', 'US']) {
      const r = await call(country);
      assert.equal(r.status, 200, await r.text());
    }
    assert.equal(created.length, 4);
    for (const body of created) {
      assert.equal(body.get('mode'), 'subscription');
      assert.equal(body.get('adaptive_pricing[enabled]'), 'true');
      assert.equal(body.get('subscription_data[trial_period_days]'), '14');
      assert.equal(body.get('payment_method_collection'), 'always');
      assert.equal(body.get('line_items[0][price]'), 'price_unit');
      assert.equal([...body.keys()].some(k => k.includes('currency') || k.includes('price_data')), false);
    }
    const before = requests;
    assert.equal((await call('GB')).status, 400);
    assert.equal(requests, before);
  } finally {
    if (saved.key === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = saved.key;
    if (saved.base === undefined) delete process.env.STRIPE_API_BASE; else process.env.STRIPE_API_BASE = saved.base;
    await new Promise(r => server.close(r));
  }
});
