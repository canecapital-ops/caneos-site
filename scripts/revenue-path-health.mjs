#!/usr/bin/env node
// Daily CaneOS live revenue-path health check.
// Creates one unpaid live Checkout Session and immediately expires it. Never completes a payment.
// Usage: node scripts/revenue-path-health.mjs
// Exits 0 if all checks pass, 1 otherwise. Prints JSON; never prints secrets or Checkout URLs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hashKey, isValidKeyFormat } from '../netlify/lib/keys.mjs';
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

await check('homepage shows text-only explainer video', async () => {
  const r = await request(SITE + '/?monitor=' + Date.now(), { cache: 'no-store' });
  const html = await r.text();
  ensure(r.status === 200, 'HTTP ' + r.status);
  ensure(!html.includes('caneos-video-poster.webp') && !html.includes('caneos-explainer-final-'), 'homepage references old illustrated media');
  const section = html.match(/<section\b[^>]*id="video"[^>]*>([\s\S]*?)<\/section>/i);
  ensure(section, 'homepage video section missing');
  const body = section[1];
  ensure(/<h2\b[^>]*>\s*Learning CaneOS in 45 Seconds\s*<\/h2>/i.test(body), 'video section heading is incorrect');
  ensure(!body.includes('Video coming soon'), 'Video coming soon label is still present');
  const videos = (html.toLowerCase().match(/<video[ >]/g) || []).length;
  ensure(videos === 1, 'expected one video element, found ' + videos);
  const vs = body.indexOf('<video');
  const v = vs < 0 ? '' : body.slice(vs, body.indexOf('>', vs) + 1);
  for (const expected of ["id=\"caneos-explainer\"","controls","playsinline","preload=\"metadata\"","poster=\"/caneos-explainer-v2-poster-16x9.jpg\"","data-desktop=\"/caneos-explainer-v2-16x9.mp4\"","data-mobile=\"/caneos-explainer-v2-9x16.mp4\"","data-mobile-poster=\"/caneos-explainer-v2-poster-9x16.jpg\""]) ensure(v.includes(expected), 'video missing ' + expected);
  ensure(!v.includes('autoplay'), 'video autoplay is enabled');
  for (const [file, type] of [["caneos-explainer-v2-poster-16x9.jpg","image/jpeg"],["caneos-explainer-v2-poster-9x16.jpg","image/jpeg"],["caneos-explainer-v2-16x9.mp4","video/mp4"],["caneos-explainer-v2-9x16.mp4","video/mp4"]]) {
    const asset = await request(SITE + '/' + file, { method: 'HEAD' });
    ensure(asset.status === 200, file + ' HTTP ' + asset.status);
    ensure((asset.headers.get('content-type') || '').startsWith(type), file + ' has incorrect content type');
  }
  return 'text-only desktop and mobile videos and posters';
});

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


await check('monitoring keys and update server', async () => {
  const file = process.env.CANEOS_MONITORING_KEYS_FILE || '/home/box/shared/secrets/caneos-monitoring-keys.txt';
  const keys = Object.fromEntries(fs.readFileSync(file, 'utf8').trim().split('\n').map(line => {
    const i = line.indexOf('=');
    return [line.slice(0, i), line.slice(i + 1)];
  }));
  const secret = fs.readFileSync(process.env.CANEOS_KEY_VERIFY_SECRET_FILE || '/home/box/shared/secrets/caneos-key-verify-secret', 'utf8').trim();
  const results = {};
  for (const name of ['active_full', 'past_due']) {
    const key = keys[name];
    ensure(isValidKeyFormat(key) && key.startsWith('cos_live_'), 'missing or invalid ' + name + ' monitoring key');
    const headers = { Authorization: 'Bearer ' + secret };
    const r = await post('/key/verify', { key_sha256: hashKey(key) }, headers);
    ensure(r.status === 200, name + ' verification HTTP ' + r.status);
    const m = await request('https://caneos-updates.apps.grok.bot/v1/manifest', { headers: { Authorization: 'Bearer ' + key } });
    if (name === 'active_full') {
      ensure(r.body?.valid === true && r.body?.access === 'full' && r.body?.status === 'active', 'active monitoring key does not have valid full access');
      ensure(m.status === 200, 'active monitoring key update manifest HTTP ' + m.status);
      const manifest = await m.json();
      results[name] = { verify_http: r.status, valid: true, access: r.body.access, update_http: m.status, release: manifest.release };
    } else {
      ensure(r.body?.valid === false && r.body?.status === 'past_due', 'past-due monitoring key did not return invalid past_due');
      ensure(m.status === 403, 'past-due monitoring key update manifest HTTP ' + m.status + ', expected 403');
      results[name] = { verify_http: r.status, valid: false, status: r.body.status, update_http: m.status };
    }
  }
  return results;
});

await check('customer and revenue counts excluding monitoring', async () => {
  const { getStore } = await import('@netlify/blobs');
  const { countStoredSubscribers, summarizeCaneOSRevenue, isMonitoringRecord } = await import('../netlify/lib/monitoring.mjs');
  const { decodeBlobKey } = await import('../netlify/lib/store.mjs');
  let token = process.env.NETLIFY_AUTH_TOKEN;
  if (!token) {
    const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.config/netlify/config.json'), 'utf8'));
    token = cfg.users?.[cfg.userId]?.auth?.token;
  }
  ensure(token, 'Netlify authorization is missing');
  async function stored(name) {
    const s = getStore({ name: 'caneos-' + name, siteID: '9ce445b2-2a6c-4a4c-bb4c-06618d03d119', token, consistency: 'strong' });
    const { blobs } = await s.list();
    const out = [];
    for (const b of blobs) out.push({ key: decodeBlobKey(b.key), value: await s.get(b.key, { type: 'json' }) });
    return out;
  }
  async function allStripe(endpoint) {
    const out = [];
    let after = '';
    for (;;) {
      const page = await stripe(endpoint + (endpoint.includes('?') ? '&' : '?') + 'limit=100' + (after ? '&starting_after=' + encodeURIComponent(after) : ''));
      out.push(...page.data);
      if (!page.has_more) return out;
      ensure(page.data.length > 0, 'Stripe pagination returned an empty page');
      after = page.data[page.data.length - 1].id;
    }
  }
  const storedData = { subscribers: await stored('subscribers'), keys: await stored('keys') };
  const monitoring = Object.fromEntries(fs.readFileSync(process.env.CANEOS_MONITORING_KEYS_FILE || '/home/box/shared/secrets/caneos-monitoring-keys.txt', 'utf8').trim().split('\n').map(line => {
    const i = line.indexOf('='); return [line.slice(0, i), line.slice(i + 1)];
  }));
  for (const name of ['active_full', 'past_due']) {
    const rec = storedData.keys.find(r => r.key === hashKey(monitoring[name] || ''))?.value;
    ensure(rec?.monitoring === true && isMonitoringRecord(rec), name + ' stored key is not marked as monitoring');
  }
  const priceIds = Object.values(ids.prices).map(p => p.id);
  const subscriptions = await allStripe('subscriptions?status=all');
  const invoices = await allStripe('invoices?status=paid');
  return {
    stored: countStoredSubscribers(storedData),
    stripe: summarizeCaneOSRevenue({ subscriptions, invoices, priceIds }),
  };
});


// Support address monitoring only: DNS and live page reads; no email is sent.
await check('support email MX', async () => {
  const dns = await import('node:dns/promises');
  let records = [];
  let source = 'DNS';
  try {
    records = await dns.resolveMx('cane.capital');
  } catch {
    // Some local resolvers omit MX records; query public DNS over HTTPS below.
  }
  const errors = [];
  if (!records.length) {
    for (const endpoint of ['https://dns.google/resolve', 'https://cloudflare-dns.com/dns-query']) {
      try {
        const r = await json(endpoint + '?name=cane.capital&type=MX', { headers: { Accept: 'application/dns-json' } });
        ensure(r.status === 200 && r.body?.Status === 0, 'DNS query failed (HTTP ' + r.status + ')');
        records = (r.body.Answer || []).filter(a => a.type === 15).map(a => {
          const m = String(a.data).match(/^(\d+)\s+(\S+)$/);
          ensure(m, 'invalid MX record');
          return { priority: Number(m[1]), exchange: m[2] };
        });
        source = new URL(endpoint).hostname;
        break;
      } catch (e) {
        errors.push(new URL(endpoint).hostname + ': ' + (e?.message || String(e)));
      }
    }
  }
  ensure(records.length > 0, 'cane.capital has no resolvable MX records' + (errors.length ? ': ' + errors.join('; ') : ''));
  const exchanges = records.sort((a, b) => a.priority - b.priority).map(r => r.exchange.toLowerCase().replace(/\.$/, ''));
  const googleMx = ['smtp.google.com', 'aspmx.l.google.com', 'alt1.aspmx.l.google.com', 'alt2.aspmx.l.google.com', 'alt3.aspmx.l.google.com', 'alt4.aspmx.l.google.com'];
  ensure(exchanges.every(e => googleMx.includes(e)), 'cane.capital MX does not resolve exclusively to Google: ' + exchanges.join(', '));
  return { domain: 'cane.capital', exchanges, source };
});

await check('support email on site pages and footers', async () => {
  const exact = /(?:^|[^a-z0-9._%+-])support@cane\.capital(?=$|[^a-z0-9_.-]|\.(?![a-z0-9]))/i;
  const visible = html => html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(head|script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#64;|&#x40;|&commat;/gi, '@')
    .replace(/\s+/g, ' ');
  const routes = ['/', '/pricing/', '/account/', '/help/', '/contact/', '/about/', '/privacy/', '/refund/', '/terms/', '/thanks/'];
  const dedicated = new Set(['/account/', '/help/', '/contact/', '/privacy/', '/refund/', '/terms/']);
  await Promise.all(routes.map(async route => {
    const r = await request(SITE + route);
    const html = await r.text();
    ensure(r.status === 200, route + ' HTTP ' + r.status);
    const footers = [...html.matchAll(/<footer\b[^>]*>([\s\S]*?)<\/footer>/gi)].map(m => m[1]);
    ensure(footers.length > 0, route + ' footer missing');
    ensure(footers.some(f => exact.test(visible(f))), route + ' footer does not list support@cane.capital');
    ensure(exact.test(visible(html)), route + ' does not list support@cane.capital');
    if (dedicated.has(route)) {
      const content = html.replace(/<footer\b[^>]*>[\s\S]*?<\/footer>/gi, ' ');
      ensure(exact.test(visible(content)), route + ' content does not list support@cane.capital');
    }
  }));
  return { address: 'support@cane.capital', pages: routes };
});

await check('complimentary family keys excluded from counts', async () => {
  const file = process.env.CANEOS_COMP_KEYS_FILE || '/home/box/shared/secrets/caneos-comp-keys.txt';
  if (!fs.existsSync(file)) return 'no comp key file yet';
  const { getStore } = await import('@netlify/blobs');
  const { isInternalRecord } = await import('../netlify/lib/monitoring.mjs');
  const { isCompRecord } = await import('../netlify/lib/comp.mjs');
  let token = process.env.NETLIFY_AUTH_TOKEN;
  if (!token) {
    const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.config/netlify/config.json'), 'utf8'));
    token = cfg.users?.[cfg.userId]?.auth?.token;
  }
  ensure(token, 'Netlify authorization is missing');
  const store = getStore({ name: 'caneos-keys', siteID: '9ce445b2-2a6c-4a4c-bb4c-06618d03d119', token, consistency: 'strong' });
  const secret = fs.readFileSync(process.env.CANEOS_KEY_VERIFY_SECRET_FILE || '/home/box/shared/secrets/caneos-key-verify-secret', 'utf8').trim();
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').trim().split('\n')) {
    const i = line.indexOf('=');
    if (i <= 0) continue;
    const name = line.slice(0, i).trim();
    const key = line.slice(i + 1).trim();
    ensure(isValidKeyFormat(key) && key.startsWith('cos_live_'), 'missing or invalid comp key for ' + name);
    const rec = await store.get(hashKey(key), { type: 'json' });
    ensure(rec?.comp === true && isCompRecord(rec) && isInternalRecord(rec) && rec.monitoring !== true, name + ' comp key is not marked comp/internal');
    const r = await post('/key/verify', { key_sha256: hashKey(key) }, { Authorization: 'Bearer ' + secret });
    ensure(r.status === 200, name + ' comp verification HTTP ' + r.status);
    if (rec.status === 'revoked') {
      out[name] = { verify_http: r.status, valid: r.body?.valid, status: r.body?.status, note: 'revoked by Alan' };
      continue;
    }
    ensure(r.body?.valid === true && r.body?.access === 'full' && r.body?.status === 'active', name + ' comp key does not have valid full access');
    const m = await request('https://caneos-updates.apps.grok.bot/v1/manifest', { headers: { Authorization: 'Bearer ' + key } });
    ensure(m.status === 200, name + ' comp key update manifest HTTP ' + m.status);
    const manifest = await m.json();
    out[name] = { verify_http: r.status, valid: true, access: r.body.access, plan: r.body.plan, update_http: m.status, release: manifest.release };
  }
  return out;
});

const ok = results.every(r => r.ok);
console.log(JSON.stringify({ ok, mode: 'live', timestamp: new Date().toISOString(), results }, null, 2));
process.exit(ok ? 0 : 1);
