import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import vm from 'node:vm';

process.env.CANEOS_STORE_MODE = 'memory';
process.env.EMAIL_PROVIDER = 'test';
process.env.NODE_ENV = 'test';

const source = fs.readFileSync(new URL('../public/attribution.js', import.meta.url), 'utf8');
const { validateAttribution, attributionFromBody } = await import('../netlify/lib/attribution.mjs');
const { handleStripeEvent, getSubscriberByEmail } = await import('../netlify/lib/subscribers.mjs');
const { clearMemoryStores } = await import('../netlify/lib/store.mjs');
const { default: checkout } = await import('../netlify/functions/checkout.mjs');

const DAY = 86400000;
function browser({ localBlocked = false } = {}) {
  const state = { local: new Map(), session: new Map(), cookies: '', cookieWrites: [] };
  function open(url) {
    const document = {
      get cookie() { return state.cookies; },
      set cookie(v) {
        state.cookieWrites.push(v);
        state.cookies = v.split(';')[0];
      },
    };
    const localStorage = {
      getItem(k) { if (localBlocked) throw new Error('blocked'); return state.local.has(k) ? state.local.get(k) : null; },
      setItem(k, v) { if (localBlocked) throw new Error('blocked'); state.local.set(k, v); },
    };
    const sessionStorage = {
      getItem(k) { return state.session.has(k) ? state.session.get(k) : null; },
      setItem(k, v) { state.session.set(k, v); },
    };
    const window = { localStorage, sessionStorage, document, location: new URL(url, 'https://www.os.cane.capital'), URLSearchParams };
    vm.runInNewContext(source, { window, URLSearchParams });
    return window.CaneOSAttribution;
  }
  return { state, open };
}
const json = (v) => JSON.parse(JSON.stringify(v));

test('captures and sanitizes first-touch attribution from the landing URL', () => {
  const b = browser();
  const api = b.open('/');
  const t = Date.now();
  const a = json(api.capture({ ...{ location: new URL('https://www.os.cane.capital/help/?utm_source=x&utm_medium=social&utm_campaign=caneos_launch&utm_content=' + encodeURIComponent('<b>post 1</b>' + 'a'.repeat(120)) + '&utm_term=ai_tools') }, localStorage: { getItem: () => null, setItem() {} } }, t));
  assert.equal(a.utm_source, 'x');
  assert.equal(a.utm_medium, 'social');
  assert.equal(a.utm_campaign, 'caneos_launch');
  assert.equal(a.utm_term, 'ai_tools');
  assert.equal(a.utm_content.length, 100);
  assert.match(a.utm_content, /^[A-Za-z0-9_.-]+$/);
  assert.equal(a.landing_path, '/help/');
  assert.equal(a.first_touch_at, new Date(t).toISOString());
});

test('keeps first touch across pages until 30 days expire', () => {
  const b = browser();
  const first = json(b.open('/?utm_source=facebook&utm_medium=social&utm_campaign=caneos_launch&utm_content=post_1').get());
  assert.equal(first.utm_source, 'facebook');
  assert.equal(first.utm_term, undefined);
  assert.equal(b.state.cookieWrites.length, 0);
  assert.deepEqual(json(b.open('/pricing/?utm_source=instagram&utm_campaign=other').get()), first);

  // Simulate time passing by moving the stored first-touch timestamp backward.
  const age = (days) => {
    const k = 'caneos_attribution_v1';
    const v = JSON.parse(b.state.local.get(k));
    v.first_touch_at = new Date(Date.now() - days * DAY).toISOString();
    b.state.local.set(k, JSON.stringify(v));
    // A new browser session starts after days pass, so session-scoped ads attribution is gone.
    if (days >= 30) b.state.session.clear();
  };
  age(29);
  assert.equal(b.open('/pricing/?utm_source=x').get().utm_source, 'facebook');
  age(30.001);
  const next = b.open('/pricing/?utm_source=x&utm_campaign=caneos_launch').get();
  assert.equal(next.utm_source, 'x');
  assert.equal(next.landing_path, '/pricing/');
});

test('falls back to a 30-day first-party cookie when localStorage is unavailable', () => {
  const b = browser({ localBlocked: true });
  const a = b.open('/about/?utm_source=instagram&utm_campaign=caneos_launch').get();
  assert.equal(a.utm_source, 'instagram');
  assert.match(b.state.cookieWrites[0], /Max-Age=259\d{4}/);
  assert.match(b.state.cookieWrites[0], /Path=\/; SameSite=Lax; Secure/);
  const later = b.open('/pricing/?utm_source=x').get();
  assert.equal(later.utm_source, 'instagram');
  assert.equal(later.landing_path, '/about/');
});

test('direct visits do not store attribution and later campaign visits still count', () => {
  const b = browser();
  assert.equal(b.open('/').get(), null);
  assert.equal(b.open('/?utm_source=%3C%3E').get(), null);
  assert.equal(b.state.local.size, 0);
  assert.equal(b.open('/?utm_source=x').get().utm_source, 'x');
});

test('server validation rejects invalid, oversized, and expired attribution', () => {
  const now = Date.now();
  const good = {
    utm_source: 'x', utm_medium: 'social', utm_campaign: 'caneos_launch', utm_content: 'test', utm_term: 'ai',
    landing_path: '/', first_touch_at: new Date(now).toISOString(),
  };
  assert.deepEqual(validateAttribution({ ...good, caneos_tier: 'executive' }, { now }), good);
  assert.deepEqual(validateAttribution({
    utm_source: '<script>', utm_medium: 'a'.repeat(101), utm_campaign: 'caneos_launch',
    utm_content: { x: 1 }, landing_path: '//evil.example', first_touch_at: 'yesterday',
  }, { now }), { utm_campaign: 'caneos_launch' });
  assert.deepEqual(validateAttribution({ ...good, first_touch_at: new Date(now - 31 * DAY).toISOString() }, { now }), {});
  assert.deepEqual(validateAttribution({ ...good, first_touch_at: new Date(now + 2 * DAY).toISOString() }, { now }), {});
  for (const v of [null, 'x', [], 3]) assert.deepEqual(validateAttribution(v), {});
  assert.deepEqual(attributionFromBody({ utm_source: 'x' }), { utm_source: 'x' });
});

let server;
let created = [];
before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET' && req.url.startsWith('/v1/prices')) {
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'price_test', lookup_key: 'caneos_individual_monthly' }], has_more: false }));
      } else if (req.method === 'POST' && req.url === '/v1/checkout/sessions') {
        created.push(Object.fromEntries(new URLSearchParams(raw)));
        res.end(JSON.stringify({ id: 'cs_test_mock', url: 'https://checkout.stripe.com/c/test' }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: { message: 'not found' } }));
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.STRIPE_SECRET_KEY = 'sk_test_placeholder';
  process.env.STRIPE_API_BASE = 'http://127.0.0.1:' + server.address().port;
});
after(() => new Promise((r) => server.close(r)));
beforeEach(() => { created = []; });

test('checkout sends validated attribution to session and subscription metadata', async () => {
  const a = {
    utm_source: 'x', utm_medium: 'social', utm_campaign: 'caneos_launch', utm_content: 'test', utm_term: 'ai',
    landing_path: '/', first_touch_at: new Date().toISOString(),
  };
  const post = (body) => checkout(new Request('https://example.com/api/checkout', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));
  const res = await post({ tier: 'individual', interval: 'monthly', attribution: { ...a, caneos_tier: 'executive' } });
  assert.equal(res.status, 200);
  const p = created[0];
  for (const [k, v] of Object.entries(a)) {
    assert.equal(p['metadata[' + k + ']'], v);
    assert.equal(p['subscription_data[metadata][' + k + ']'], v);
  }
  assert.equal(p['metadata[caneos_tier]'], 'individual');
  assert.match(p.client_reference_id, /^attr_[a-f0-9]{16}$/);

  assert.equal((await post({ tier: 'individual', interval: 'monthly' })).status, 200);
  assert.equal(created[1].client_reference_id, undefined);
  assert.equal(created[1]['metadata[utm_source]'], undefined);
});

test('webhook copies attribution onto the subscriber and preserves the first touch', async () => {
  clearMemoryStores();
  const a = {
    utm_source: 'x', utm_medium: 'social', utm_campaign: 'caneos_launch', utm_content: 'test',
    landing_path: '/pricing/', first_touch_at: new Date().toISOString(), attribution_id: 'attr_0123456789abcdef',
  };
  await handleStripeEvent({
    id: 'evt_attr_1', type: 'customer.subscription.created', livemode: false,
    data: { object: { id: 'sub_attr', customer: 'cus_attr', status: 'trialing', items: { data: [] },
      metadata: { ...a, customer_email: 'attr@example.com' } } },
  });
  assert.deepEqual((await getSubscriberByEmail('attr@example.com')).attribution, a);
  await handleStripeEvent({
    id: 'evt_attr_2', type: 'checkout.session.completed', livemode: false,
    data: { object: { mode: 'subscription', customer: 'cus_attr', subscription: 'sub_attr',
      customer_details: { email: 'attr@example.com', address: { country: 'US' } },
      metadata: { caneos_tier: 'individual', utm_source: 'facebook' } } },
  });
  assert.deepEqual((await getSubscriberByEmail('attr@example.com')).attribution, a);

  await handleStripeEvent({
    id: 'evt_attr_3', type: 'checkout.session.completed', livemode: false,
    data: { object: { mode: 'subscription', customer: 'cus_attr2', subscription: 'sub_attr2',
      customer_details: { email: 'attr2@example.com', address: { country: 'US' } },
      metadata: { caneos_tier: 'individual', ...a } } },
  });
  assert.deepEqual((await getSubscriberByEmail('attr2@example.com')).attribution, a);
});
