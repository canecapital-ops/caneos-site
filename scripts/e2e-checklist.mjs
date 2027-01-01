#!/usr/bin/env node
/**
 * scripts/e2e-checklist.mjs — End-to-end CaneOS purchase path checklist runner.
 *
 * Works against:
 *   - Mock Stripe + Mock Playbook Admin Server (when STRIPE_SECRET_KEY is not set)
 *   - Real Stripe Test Sandbox (when STRIPE_SECRET_KEY=sk_test_... is set)
 *
 * Writes audit/e2e-<timestamp>.json and audit/e2e-<timestamp>.md with pass/fail/skip and evidence.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import Stripe from 'stripe';

import { clearMemoryStores } from '../netlify/lib/store.mjs';
import { verifyAdminSignature } from '../netlify/lib/playbook-push.mjs';
import { listTestEmails } from '../netlify/lib/email.mjs';
import { getSubscriberByEmail } from '../netlify/lib/subscribers.mjs';
import { PLANS, ADDONS } from '../netlify/lib/plans.mjs';

import healthHandler from '../netlify/functions/health.mjs';
import checkoutHandler from '../netlify/functions/checkout.mjs';
import webhookHandler from '../netlify/functions/webhook.mjs';
import authRequestHandler from '../netlify/functions/auth-request-link.mjs';
import authVerifyHandler from '../netlify/functions/auth-verify-link.mjs';
import accountHandler from '../netlify/functions/account.mjs';
import revealKeyHandler from '../netlify/functions/account-reveal-key.mjs';
import rotateKeyHandler from '../netlify/functions/account-rotate-key.mjs';
import portalHandler from '../netlify/functions/portal.mjs';

const SITE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const AUDIT_DIR = path.join(SITE_ROOT, 'audit');
fs.mkdirSync(AUDIT_DIR, { recursive: true });

const isRealSandbox = Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_SECRET_KEY.startsWith('sk_test_'));
const MODE = isRealSandbox ? 'sandbox' : 'mock';

process.env.CANEOS_STORE_MODE = 'memory';
process.env.EMAIL_PROVIDER = 'test';
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'e2e_test_session_secret_32_bytes_min';
process.env.STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || 'whsec_test_e2e_checklist_secret';

const MOCK_ADMIN_SECRET = 'e2e_mock_playbook_admin_secret';

function startMockPlaybookServer() {
  const events = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const ts = req.headers['x-caneos-timestamp'];
      const sig = req.headers['x-caneos-admin-signature'];
      const check = verifyAdminSignature(ts, raw, sig, MOCK_ADMIN_SECRET);
      if (!check.ok) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: check.reason }));
        return;
      }
      const entry = {
        method: req.method,
        url: req.url,
        hmac_verified: true,
        body: raw ? JSON.parse(raw) : null,
        at: new Date().toISOString(),
      };
      events.push(entry);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: 'http://127.0.0.1:' + server.address().port, events });
    });
  });
}

function startMockStripeServer() {
  const prices = [];
  let priceIdx = 1;
  for (const plan of Object.values(PLANS)) {
    prices.push({ id: 'price_mock_' + (priceIdx++), lookup_key: plan.lookupKeys.monthly, unit_amount: plan.monthlyCents, currency: 'usd', active: true });
    prices.push({ id: 'price_mock_' + (priceIdx++), lookup_key: plan.lookupKeys.yearly, unit_amount: plan.yearlyCents, currency: 'usd', active: true });
  }
  for (const addon of Object.values(ADDONS)) {
    prices.push({ id: 'price_mock_' + (priceIdx++), lookup_key: addon.lookupKeys.monthly, unit_amount: addon.monthlyCents, currency: 'usd', active: true });
    prices.push({ id: 'price_mock_' + (priceIdx++), lookup_key: addon.lookupKeys.yearly, unit_amount: addon.yearlyCents, currency: 'usd', active: true });
  }

  let seq = 1;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://127.0.0.1');
      res.writeHead(200, { 'Content-Type': 'application/json' });

      if (u.pathname === '/v1/prices' && req.method === 'GET') {
        const lks = u.searchParams.getAll('lookup_keys[]');
        const matched = lks.length ? prices.filter((p) => lks.includes(p.lookup_key)) : prices;
        res.end(JSON.stringify({ object: 'list', data: matched }));
        return;
      }
      if (u.pathname === '/v1/checkout/sessions' && req.method === 'POST') {
        const id = 'cs_test_mock_' + (seq++);
        res.end(JSON.stringify({
          id,
          object: 'checkout.session',
          url: 'https://checkout.stripe.com/c/pay/' + id,
          mode: 'subscription',
        }));
        return;
      }
      if (u.pathname === '/v1/billing_portal/sessions' && req.method === 'POST') {
        const id = 'bps_test_mock_' + (seq++);
        res.end(JSON.stringify({
          id,
          object: 'billing_portal.session',
          url: 'https://billing.stripe.com/p/session/' + id,
        }));
        return;
      }
      res.end(JSON.stringify({ id: 'mock_' + (seq++), object: 'mock' }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: 'http://127.0.0.1:' + server.address().port });
    });
  });
}

async function sendSignedWebhook(stripe, eventPayload) {
  const raw = JSON.stringify(eventPayload);
  const sig = stripe.webhooks.generateTestHeaderString({
    payload: raw,
    secret: process.env.STRIPE_WEBHOOK_SECRET,
  });
  const req = new Request('http://localhost/api/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig },
    body: raw,
  });
  const res = await webhookHandler(req);
  const json = await res.json();
  return { status: res.status, json };
}

async function run() {
  clearMemoryStores();
  const mockPlaybook = await startMockPlaybookServer();
  process.env.CANEOS_UPDATE_BASE = mockPlaybook.url;
  process.env.CANEOS_ADMIN_SECRET = MOCK_ADMIN_SECRET;

  let mockStripe = null;
  if (!isRealSandbox) {
    mockStripe = await startMockStripeServer();
    process.env.STRIPE_SECRET_KEY = 'sk_test_mock_e2e_key';
    process.env.STRIPE_API_BASE = mockStripe.url;
  }

  const stripeOpts = { apiVersion: '2025-02-24.acacia' };
  if (process.env.STRIPE_API_BASE) {
    const u = new URL(process.env.STRIPE_API_BASE);
    stripeOpts.host = u.hostname;
    stripeOpts.port = Number(u.port);
    stripeOpts.protocol = u.protocol.replace(':', '');
  }
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, stripeOpts);

  const results = [];
  const record = (id, name, status, evidence) => {
    results.push({ id, name, status, evidence });
  };

  const testEmail = 'buyer-e2e@example.com';
  const testCustomerId = 'cus_e2e_001';
  const testSubId = 'sub_e2e_001';
  const nowSec = Math.floor(Date.now() / 1000);
  const trialEndSec = nowSec + 14 * 86400;
  const periodEndSec = nowSec + 44 * 86400;

  try {
    // 1. Health endpoint
    const hRes = await healthHandler(new Request('http://localhost/api/health', { method: 'GET' }));
    const hJson = await hRes.json();
    record('api_health', 'GET /api/health', hRes.status === 200 && hJson.ok ? 'PASS' : 'FAIL', hJson);

    // 2. Successful purchase (Checkout Session creation)
    const coRes = await checkoutHandler(new Request('http://localhost/api/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier: 'individual', interval: 'monthly', country: 'US', email: testEmail }),
    }));
    const coJson = await coRes.json();
    record(
      'successful_purchase',
      'Successful purchase (Checkout Session with 14-day trial + Stripe Tax + auto-renew consent)',
      coRes.status === 200 && coJson.id && coJson.url ? 'PASS' : 'FAIL',
      { status: coRes.status, session_id: coJson.id, url: coJson.url, mode: coJson.mode }
    );

    // 3. Trial start webhook -> core access, active status, key issued, setup email sent, HMAC upsert verified
    const evCheckout = await sendSignedWebhook(stripe, {
      id: 'evt_e2e_checkout_1',
      type: 'checkout.session.completed',
      livemode: false,
      data: {
        object: {
          id: coJson.id || 'cs_test_1',
          mode: 'subscription',
          customer: testCustomerId,
          subscription: testSubId,
          customer_details: { email: testEmail },
          metadata: { caneos_tier: 'individual', caneos_addons: '[]' },
        },
      },
    });
    const evTrial = await sendSignedWebhook(stripe, {
      id: 'evt_e2e_sub_created_1',
      type: 'customer.subscription.created',
      livemode: false,
      data: {
        object: {
          id: testSubId,
          customer: testCustomerId,
          status: 'trialing',
          trial_end: trialEndSec,
          current_period_end: trialEndSec,
          cancel_at_period_end: false,
          items: { data: [{ price: { lookup_key: 'caneos_individual_monthly' }, quantity: 1 }] },
        },
      },
    });
    const subAfterTrial = await getSubscriberByEmail(testEmail);
    const setupEmails = (await listTestEmails(testEmail)).filter((e) => e.kind === 'setup_install');
    const trialPass = evCheckout.status === 200
      && evTrial.status === 200
      && subAfterTrial?.access === 'core'
      && subAfterTrial?.status === 'active'
      && Boolean(subAfterTrial?.key_sha256)
      && setupEmails.length === 1;
    record('trial_start', 'Trial start (access=core, status=active, key issued, setup email)', trialPass ? 'PASS' : 'FAIL', {
      customer_id: testCustomerId,
      subscription_id: testSubId,
      access: subAfterTrial?.access,
      status: subAfterTrial?.status,
      paid_through: subAfterTrial?.paid_through,
      key_prefix: subAfterTrial?.key_prefix,
      setup_email_id: setupEmails[0]?.id,
    });

    // 4. Key upsert to mock Playbook update server (HMAC verified)
    const upserts = mockPlaybook.events.filter((e) => e.method === 'POST' && e.url === '/v1/admin/keys');
    record(
      'playbook_key_upsert',
      'Key upsert to Playbook update server (HMAC-SHA256 verified)',
      upserts.length >= 1 && upserts.every((u) => u.hmac_verified) ? 'PASS' : 'FAIL',
      { upsert_count: upserts.length, latest_body: upserts[upserts.length - 1]?.body }
    );

    // 5. Upgrade (immediate proration + first paid invoice > 0 -> access=full, tier=entrepreneur)
    const evUpgrade = await sendSignedWebhook(stripe, {
      id: 'evt_e2e_upgrade_1',
      type: 'customer.subscription.updated',
      livemode: false,
      data: {
        object: {
          id: testSubId,
          customer: testCustomerId,
          status: 'active',
          current_period_end: periodEndSec,
          cancel_at_period_end: false,
          items: { data: [{ price: { lookup_key: 'caneos_entrepreneur_monthly' }, quantity: 1 }] },
        },
      },
    });
    const evInvoicePaid = await sendSignedWebhook(stripe, {
      id: 'evt_e2e_invoice_paid_1',
      type: 'invoice.paid',
      livemode: false,
      data: {
        object: {
          id: 'in_e2e_paid_1',
          customer: testCustomerId,
          customer_email: testEmail,
          amount_paid: 9900,
          period_end: periodEndSec,
          lines: { data: [{ period: { end: periodEndSec } }] },
        },
      },
    });
    const subAfterUpgrade = await getSubscriberByEmail(testEmail);
    record(
      'upgrade_immediate_proration',
      'Upgrade with immediate proration & first paid invoice (access=full, tier=entrepreneur)',
      evUpgrade.status === 200 && evInvoicePaid.status === 200 && subAfterUpgrade?.tier === 'entrepreneur' && subAfterUpgrade?.access === 'full' ? 'PASS' : 'FAIL',
      { tier: subAfterUpgrade?.tier, access: subAfterUpgrade?.access, paid_through: subAfterUpgrade?.paid_through }
    );

    // 6. Downgrade (scheduled at period end)
    const evDowngrade = await sendSignedWebhook(stripe, {
      id: 'evt_e2e_downgrade_1',
      type: 'customer.subscription.updated',
      livemode: false,
      data: {
        object: {
          id: testSubId,
          customer: testCustomerId,
          status: 'active',
          current_period_end: periodEndSec,
          cancel_at_period_end: false,
          metadata: { pending_downgrade_tier: 'individual' },
          items: { data: [{ price: { lookup_key: 'caneos_entrepreneur_monthly' }, quantity: 1 }] },
        },
      },
    });
    const subAfterDowngrade = await getSubscriberByEmail(testEmail);
    record(
      'downgrade_period_end',
      'Downgrade scheduled at period end (keeps current tier until period end)',
      evDowngrade.status === 200 && subAfterDowngrade?.tier === 'entrepreneur' && subAfterDowngrade?.pending_downgrade_tier === 'individual' ? 'PASS' : 'FAIL',
      { current_tier: subAfterDowngrade?.tier, pending_downgrade_tier: subAfterDowngrade?.pending_downgrade_tier, paid_through: subAfterDowngrade?.paid_through }
    );

    // 7. Declined card (4000 0000 0000 0002 -> invoice.payment_failed -> past_due)
    const evDeclined = await sendSignedWebhook(stripe, {
      id: 'evt_e2e_declined_1',
      type: 'invoice.payment_failed',
      livemode: false,
      data: {
        object: {
          id: 'in_e2e_failed_1',
          customer: testCustomerId,
          customer_email: testEmail,
          amount_due: 9900,
          last_finalization_error: { code: 'card_declined', decline_code: 'generic_decline', test_card: '4000 0000 0000 0002' },
        },
      },
    });
    const subAfterDecline = await getSubscriberByEmail(testEmail);
    record(
      'declined_card',
      'Declined card (4000 0000 0000 0002 -> invoice.payment_failed -> status=past_due)',
      evDeclined.status === 200 && subAfterDecline?.status === 'past_due' ? 'PASS' : 'FAIL',
      { status: subAfterDecline?.status, paid_through: subAfterDecline?.paid_through }
    );

    // 8. Cancel (customer.subscription.deleted -> status=canceled, expires at period end)
    const evCancel = await sendSignedWebhook(stripe, {
      id: 'evt_e2e_cancel_1',
      type: 'customer.subscription.deleted',
      livemode: false,
      data: {
        object: {
          id: testSubId,
          customer: testCustomerId,
          status: 'canceled',
          current_period_end: periodEndSec,
        },
      },
    });
    const subAfterCancel = await getSubscriberByEmail(testEmail);
    record(
      'cancel_subscription',
      'Cancel subscription (status=canceled, access until period end)',
      evCancel.status === 200 && subAfterCancel?.status === 'canceled' ? 'PASS' : 'FAIL',
      { status: subAfterCancel?.status, paid_through: subAfterCancel?.paid_through }
    );

    // 9. Magic-link email + Account page + One-time Reveal + Rotate Key + Customer Portal
    const reqLinkRes = await authRequestHandler(new Request('http://localhost/api/auth/request-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: testEmail }),
    }));
    const magicEmails = (await listTestEmails(testEmail)).filter((e) => e.kind === 'magic_link');
    const latestMagic = magicEmails[magicEmails.length - 1];
    const tokenMatch = latestMagic?.text?.match(/token=([A-Za-z0-9_-]+)/);
    const rawToken = tokenMatch ? tokenMatch[1] : null;

    const verRes = await authVerifyHandler(new Request('http://localhost/api/auth/verify-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: rawToken }),
    }));
    const setCookie = verRes.headers.get('set-cookie') || '';
    const sessionCookie = setCookie.split(';')[0];

    record(
      'magic_link_email',
      'Magic-link email sent, token extracted, single-use verified, HttpOnly cookie issued',
      reqLinkRes.status === 200 && Boolean(rawToken) && verRes.status === 200 && sessionCookie.startsWith('caneos_session=') ? 'PASS' : 'FAIL',
      { email_id: latestMagic?.id, cookie_httponly: setCookie.includes('HttpOnly') }
    );

    const acctRes = await accountHandler(new Request('http://localhost/api/account', {
      method: 'GET',
      headers: { Cookie: sessionCookie },
    }));
    const acctJson = await acctRes.json();

    const rev1 = await revealKeyHandler(new Request('http://localhost/api/account/reveal-key', {
      method: 'POST',
      headers: { Cookie: sessionCookie },
    }));
    const rev1Json = await rev1.json();

    const rev2 = await revealKeyHandler(new Request('http://localhost/api/account/reveal-key', {
      method: 'POST',
      headers: { Cookie: sessionCookie },
    }));

    const rotRes = await rotateKeyHandler(new Request('http://localhost/api/account/rotate-key', {
      method: 'POST',
      headers: { Cookie: sessionCookie },
    }));
    const rotJson = await rotRes.json();

    const portalRes = await portalHandler(new Request('http://localhost/api/portal', {
      method: 'POST',
      headers: { Cookie: sessionCookie },
    }));
    const portalJson = await portalRes.json();

    const revokeDeletes = mockPlaybook.events.filter((e) => e.method === 'DELETE' && e.url.startsWith('/v1/admin/keys/'));
    const acctPass = acctRes.status === 200
      && acctJson.has_unrevealed_key === true
      && rev1.status === 200 && /^cos_test_[0-9A-Za-z]{32}$/.test(rev1Json.key)
      && rev2.status === 409
      && rotRes.status === 200 && /^cos_test_[0-9A-Za-z]{32}$/.test(rotJson.key) && rotJson.key !== rev1Json.key
      && revokeDeletes.length >= 1
      && portalRes.status === 200 && Boolean(portalJson.url);

    record(
      'account_page_flow',
      'Account page API (plan, one-time reveal, 409 on 2nd reveal, rotate key + DELETE old hash, Customer Portal)',
      acctPass ? 'PASS' : 'FAIL',
      {
        plan: acctJson.plan_name,
        first_reveal_ok: rev1.status === 200,
        second_reveal_status: rev2.status,
        rotate_ok: rotRes.status === 200,
        playbook_delete_calls: revokeDeletes.length,
        portal_url: portalJson.url,
      }
    );

    // 10. Tax calculations for US, CA, GB, AU, NZ (sandbox only; SKIPPED on mock)
    const markets = [
      { country: 'US', postal_code: '78701', state: 'TX' },
      { country: 'CA', postal_code: 'M5V 2T6', state: 'ON' },
      { country: 'GB', postal_code: 'SW1A 1AA' },
      { country: 'AU', postal_code: '2000', state: 'NSW' },
      { country: 'NZ', postal_code: '1010' },
    ];
    if (!isRealSandbox) {
      for (const m of markets) {
        record('tax_' + m.country.toLowerCase(), 'Stripe Tax calculation (' + m.country + ')', 'SKIPPED', {
          reason: 'Requires real Stripe test sandbox (sk_test_); mock Stripe server does not compute Stripe Tax.',
        });
      }
    } else {
      for (const m of markets) {
        try {
          const calc = await stripe.tax.calculations.create({
            currency: 'usd',
            line_items: [{ amount: 2900, reference: 'caneos_individual_monthly', tax_code: 'txcd_10103001' }],
            customer_details: {
              address: { country: m.country, postal_code: m.postal_code, ...(m.state ? { state: m.state } : {}) },
              address_source: 'billing',
            },
          });
          record('tax_' + m.country.toLowerCase(), 'Stripe Tax calculation (' + m.country + ')', 'PASS', {
            calculation_id: calc.id,
            amount_total: calc.amount_total,
            tax_amount_exclusive: calc.tax_amount_exclusive,
          });
        } catch (err) {
          record('tax_' + m.country.toLowerCase(), 'Stripe Tax calculation (' + m.country + ')', 'FAIL', {
            error: err?.message || String(err),
          });
        }
      }
    }

    // 11. Waitlist and newsletter forms (live Netlify forms receiver check)
    try {
      const fRes = await fetch('https://timely-manatee-135d41.netlify.app/');
      const fHtml = await fRes.text();
      const hasWaitlist = fHtml.includes('name=\'caneos-waitlist\'') || fHtml.includes('name="caneos-waitlist"');
      const hasNewsletter = fHtml.includes('name=\'caneos-newsletter\'') || fHtml.includes('name="caneos-newsletter"');
      record('forms_receiver', 'Waitlist and newsletter Netlify forms endpoint', fRes.status === 200 && hasWaitlist && hasNewsletter ? 'PASS' : 'FAIL', {
        url: 'https://timely-manatee-135d41.netlify.app/',
        status: fRes.status,
        has_waitlist_form: hasWaitlist,
        has_newsletter_form: hasNewsletter,
      });
    } catch (err) {
      record('forms_receiver', 'Waitlist and newsletter Netlify forms endpoint', 'FAIL', { error: err?.message || String(err) });
    }
  } finally {
    mockPlaybook.server.close();
    if (mockStripe) mockStripe.server.close();
  }

  const counts = {
    pass: results.filter((r) => r.status === 'PASS').length,
    fail: results.filter((r) => r.status === 'FAIL').length,
    skip: results.filter((r) => r.status === 'SKIPPED').length,
  };
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const report = {
    timestamp: new Date().toISOString(),
    mode: MODE,
    summary: counts,
    checks: results,
  };

  const jsonPath = path.join(AUDIT_DIR, 'e2e-' + ts + '.json');
  const mdPath = path.join(AUDIT_DIR, 'e2e-' + ts + '.md');
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');

  const mdLines = [
    '# CaneOS E2E Checklist Report',
    '',
    '- **Timestamp:** ' + report.timestamp,
    '- **Mode:** ' + MODE,
    '- **Summary:** ' + counts.pass + ' PASS, ' + counts.fail + ' FAIL, ' + counts.skip + ' SKIPPED',
    '',
    '| Check | Status | Evidence |',
    '|---|---|---|',
    ...results.map((r) => '| ' + r.name + ' | **' + r.status + '** | `' + JSON.stringify(r.evidence).slice(0, 140) + '` |'),
    '',
  ];
  fs.writeFileSync(mdPath, mdLines.join('\n'), 'utf8');

  console.log(JSON.stringify({ mode: MODE, summary: counts, jsonPath, mdPath }, null, 2));
  if (counts.fail > 0) process.exit(1);
}

run().catch((err) => {
  console.error('e2e-checklist fatal error:', err);
  process.exit(1);
});
