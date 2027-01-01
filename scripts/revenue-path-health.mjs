#!/usr/bin/env node
// Daily CaneOS live revenue-path health check.
// Creates one unpaid live Checkout Session and immediately expires it. Never completes a payment.
// Usage: node scripts/revenue-path-health.mjs
// Exits 0 if all checks pass, 1 otherwise. Prints JSON; never prints secrets or Checkout URLs.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { isBillingCountryAllowed } from '../netlify/lib/plans.mjs';

const API = 'https://timely-manatee-135d41.netlify.app/api';
const SITE = 'https://www.os.cane.capital';
const ids = JSON.parse(fs.readFileSync(process.env.CANEOS_LIVE_IDS_FILE || '/home/box/shared/secrets/caneos-live-ids.json', 'utf8'));
const liveKey = process.env.STRIPE_LIVE_SECRET_KEY || '';
const results = [];

async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, ...(detail === undefined ? {} : { detail }) });
  } catch (e) {
    results.push({ name, ok: false, error: e?.message || String(e) });
  }
}
function ensure(cond, msg) { if (!cond) throw new Error(msg); }
const request = (url, opts = {}) => fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(20000), ...opts });
async function json(url, opts) {
  const r = await request(url, opts);
  let body = null;
  try { body = await r.json(); } catch {}
  return { status: r.status, body };
}
const post = (path, body, headers = {}) => json(API + path, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Origin: SITE, ...headers },
  body: JSON.stringify(body),
});
async function stripe(path, method = 'GET') {
  ensure(/^(sk|rk)_live_/.test(liveKey), 'STRIPE_LIVE_SECRET_KEY is missing or not live');
  const r = await json('https://api.stripe.com/v1/' + path, { method, headers: { Authorization: 'Bearer ' + liveKey } });
  ensure(r.status >= 200 && r.status < 300, 'Stripe ' + path + ' HTTP ' + r.status + (r.body?.error?.message ? ': ' + r.body.error.message : ''));
  return r.body;
}

for (const route of ['/', '/pricing/', '/account/', '/help/']) {
  await check('page ' + route, async () => {
    const r = await request(SITE + route);
    const html = await r.text();
    ensure(r.status === 200, 'HTTP ' + r.status);
    if (route === '/' || route === '/pricing/') {
      ensure(html.includes('Start your free trial'), 'live purchase button missing');
      const trialButtons = [...html.matchAll(/<button\b[^>]*data-waitlist-pick[^>]*>([\s\S]*?)<\/button>/g)];
      if (route === '/pricing/') {
        ensure(trialButtons.length === 4 && trialButtons.every(m => m[1].trim() === 'Start your free trial'), 'pricing plan buttons are not live');
        ensure(/<section\b[^>]*id="waitlist"[^>]*\bhidden\b/.test(html), 'waitlist section is not hidden');
      }
    }
    return 'HTTP 200';
  });
}

await check('API health is live', async () => {
  const r = await json(API + '/health');
  ensure(r.status === 200 && r.body?.ok === true, 'health HTTP ' + r.status);
  ensure(r.body.stripe_mode === 'live', 'stripe_mode=' + r.body.stripe_mode);
  ensure(r.body.blobs_ok && r.body.key_verify_configured, 'storage or key verification not configured');
  return { stripe_mode: r.body.stripe_mode };
});

await check('live Stripe prices', async () => {
  // Stripe accepts at most 10 lookup keys per request.
  const keys = Object.keys(ids.prices || {});
  let count = 0;
  for (let i = 0; i < keys.length; i += 10) {
    const p = new URLSearchParams({ active: 'true', limit: '10' });
    for (const k of keys.slice(i, i + 10)) p.append('lookup_keys[]', k);
    const list = await stripe('prices?' + p);
    for (const price of list.data) {
      const expected = ids.prices[price.lookup_key];
      ensure(price.livemode && price.id === expected.id && price.unit_amount === expected.unit_amount && price.currency === 'usd' && price.tax_behavior === 'exclusive', 'price mismatch for ' + price.lookup_key);
      count++;
    }
  }
  ensure(count === 12 && count === keys.length, 'active live prices: ' + count);
  return { active_prices: count };
});

await check('live Stripe webhook and portal', async () => {
  const w = await stripe('webhook_endpoints/' + ids.webhook_endpoint_id);
  ensure(w.livemode && w.status === 'enabled' && w.url === API + '/webhook', 'live webhook disabled or mismatched');
  const p = await stripe('billing_portal/configurations/' + ids.portal_configuration_id);
  ensure(p.livemode && p.active, 'live portal inactive');
  ensure(p.features?.subscription_cancel?.mode === 'at_period_end', 'portal cancellation is not at period end');
  return { webhook: w.id, portal: p.id };
});

await check('webhook endpoint', async () => {
  const r = await post('/webhook', {});
  ensure(r.status === 400, 'unsigned webhook HTTP ' + r.status);
  return 'unsigned request rejected with 400';
});

await check('key verification', async () => {
  const secret = fs.readFileSync(process.env.CANEOS_KEY_VERIFY_SECRET_FILE || '/home/box/shared/secrets/caneos-key-verify-secret', 'utf8').trim();
  const hash = crypto.createHash('sha256').update(crypto.randomBytes(32)).digest('hex');
  const denied = await post('/key/verify', { key_sha256: hash });
  ensure(denied.status === 401, 'unauthenticated key verification HTTP ' + denied.status);
  const r = await post('/key/verify', { key_sha256: hash }, { Authorization: 'Bearer ' + secret });
  ensure(r.status === 200 && r.body?.valid === false && r.body?.status === 'unknown', 'authenticated key verification HTTP ' + r.status);
  return 'authenticated unknown key returned invalid; unauthenticated request rejected';
});

await check('billing countries', async () => {
  ensure(['US', 'CA', 'AU', 'NZ'].every(c => isBillingCountryAllowed(c, true)), 'a supported country is blocked');
  ensure(!isBillingCountryAllowed('GB', true), 'GB is not blocked in source');
  for (const country of ['GB', 'DE']) {
    const r = await post('/checkout', { tier: 'individual', interval: 'monthly', country });
    if (typeof r.body?.id === 'string' && r.body.id.startsWith('cs_live_')) await stripe('checkout/sessions/' + r.body.id + '/expire', 'POST');
    ensure(r.status === 400, country + ' checkout HTTP ' + r.status);
  }
  return 'US/CA/AU/NZ allowed; GB and DE rejected';
});

await check('live Checkout Session creation and expiration', async () => {
  ensure(/^(sk|rk)_live_/.test(liveKey), 'STRIPE_LIVE_SECRET_KEY is missing or not live');
  const r = await post('/checkout', { tier: 'individual', interval: 'monthly', country: 'US' });
  const id = r.body?.id;
  try {
    ensure(r.status === 200 && typeof id === 'string' && id.startsWith('cs_live_'), 'checkout HTTP ' + r.status + (r.body?.error ? ': ' + r.body.error : ''));
    ensure(r.body.mode === 'live' && typeof r.body.url === 'string' && r.body.url.startsWith('https://checkout.stripe.com/'), 'checkout did not return a live Stripe Checkout URL');
  } finally {
    if (typeof id === 'string' && id.startsWith('cs_live_')) {
      const x = await stripe('checkout/sessions/' + id + '/expire', 'POST');
      ensure(x.status === 'expired', 'could not expire checkout session ' + id);
    }
  }
  return { session: id, status: 'expired', charged: false };
});

const ok = results.every(r => r.ok);
console.log(JSON.stringify({ ok, mode: 'live', timestamp: new Date().toISOString(), results }, null, 2));
process.exit(ok ? 0 : 1);
