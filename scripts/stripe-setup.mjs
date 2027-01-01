#!/usr/bin/env node
/**
 * scripts/stripe-setup.mjs — Idempotently creates CaneOS products, prices (Pricing v2),
 * and Stripe Customer Portal configuration.
 *
 * Safety: REFUSES to run unless STRIPE_SECRET_KEY starts with sk_test_
 * Live keys (sk_live_ or restricted rk_live_) run only when BOTH an explicit live flag
 * (--live, or the legacy --allow-live) AND an explicit live env confirmation
 * (CANEOS_ALLOW_LIVE=1, or the legacy CONFIRM_LIVE_STRIPE=YES) are set.
 */
import Stripe from 'stripe';
import { pathToFileURL } from 'node:url';
import { PLANS, ADDONS } from '../netlify/lib/plans.mjs';

export function isLiveKey(key) {
  return key.startsWith('sk_live_') || key.startsWith('rk_live_');
}

/**
 * Returns { ok, mode, reason }. Pure function so the guard can be unit-tested.
 */
export function checkStripeKeyAllowed(key, args = [], env = {}) {
  if (!key) return { ok: false, mode: null, reason: 'ERROR: STRIPE_SECRET_KEY is not set.' };
  if (key.startsWith('sk_test_')) return { ok: true, mode: 'test', reason: null };
  if (!isLiveKey(key)) {
    return { ok: false, mode: null, reason: 'ERROR: STRIPE_SECRET_KEY must start with sk_test_, sk_live_ or rk_live_.' };
  }
  const flag = args.includes('--live') || args.includes('--allow-live');
  const confirm = env.CANEOS_ALLOW_LIVE === '1' || env.CONFIRM_LIVE_STRIPE === 'YES';
  if (!flag || !confirm) {
    return {
      ok: false,
      mode: 'live',
      reason: 'REFUSED: STRIPE_SECRET_KEY is a LIVE key. Live mode requires BOTH --live and CANEOS_ALLOW_LIVE=1. This script refuses live keys by default.',
    };
  }
  return { ok: true, mode: 'live', reason: null };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
const args = process.argv.slice(2);
const key = process.env.STRIPE_SECRET_KEY || '';
const guard = checkStripeKeyAllowed(key, args, process.env);
if (invokedDirectly && !guard.ok) {
  console.error(guard.reason);
  process.exit(1);
}
if (invokedDirectly && guard.mode === 'live') {
  console.log('WARNING: Running in LIVE mode (explicit --live + CANEOS_ALLOW_LIVE=1).');
}

const opts = { apiVersion: '2025-02-24.acacia' };
if (process.env.STRIPE_API_BASE) {
  const u = new URL(process.env.STRIPE_API_BASE);
  opts.host = u.hostname;
  opts.port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
  opts.protocol = u.protocol.replace(':', '');
}
// Constructed lazily so importing this module for unit tests never needs a key.
let stripe = null;
function client() {
  if (!stripe) stripe = new Stripe(key, opts);
  return stripe;
}

async function ensureProduct({ slug, name, description, metadata }) {
  const existing = await client().products.list({ limit: 100 }).autoPagingToArray({ limit: 1000 });
  const match = existing.find((p) => p.metadata?.caneos_slug === slug && p.active)
    || existing.find((p) => p.metadata?.caneos_slug === slug);
  if (match) return { product: match, created: false };
  const product = await client().products.create({
    name,
    description,
    tax_code: 'txcd_10103001', // Software as a Service (SaaS) - business / personal
    metadata: { caneos_slug: slug, ...metadata },
  });
  return { product, created: true };
}

async function ensurePrice({ productId, lookupKey, unitAmount, interval, nickname, metadata }) {
  const existing = await client().prices.list({ lookup_keys: [lookupKey], limit: 5 });
  const match = existing.data.find((p) => p.lookup_key === lookupKey);
  if (match) {
    const problems = [];
    if (!match.active) problems.push('inactive');
    if (match.currency !== 'usd') problems.push('currency=' + match.currency);
    if (match.unit_amount !== unitAmount) problems.push('unit_amount=' + match.unit_amount);
    if (match.recurring?.interval !== interval) problems.push('interval=' + match.recurring?.interval);
    if (match.tax_behavior !== 'exclusive') problems.push('tax_behavior=' + match.tax_behavior);
    if (match.product !== productId) problems.push('product=' + match.product);
    if (problems.length) throw new Error('Existing price for ' + lookupKey + ' (' + match.id + ') does not match Pricing v2: ' + problems.join(', ') + '. Not duplicating; fix manually.');
    return { price: match, created: false };
  }
  const price = await client().prices.create({
    product: productId,
    currency: 'usd',
    unit_amount: unitAmount,
    recurring: { interval },
    tax_behavior: 'exclusive',
    lookup_key: lookupKey,
    nickname,
    metadata: { lookup_key: lookupKey, ...metadata },
  });
  return { price, created: true };
}

async function main() {
  const mode = guard.mode;
  const summary = { mode, products: {}, prices: {}, portal_configuration_id: null };

  const portalProducts = [];

  for (const plan of Object.values(PLANS)) {
    const { product, created } = await ensureProduct({
      slug: 'plan_' + plan.tier,
      name: plan.name,
      description: plan.name + ' (' + plan.seats + ') — 14-day free trial (core version), full library on first payment, monthly updates. Save with annual billing.',
      metadata: { caneos_kind: 'plan', caneos_tier: plan.tier },
    });
    summary.products[plan.tier] = { id: product.id, created };

    const monthly = await ensurePrice({
      productId: product.id,
      lookupKey: plan.lookupKeys.monthly,
      unitAmount: plan.monthlyCents,
      interval: 'month',
      nickname: plan.name + ' Monthly (USD)',
      metadata: { caneos_tier: plan.tier, caneos_interval: 'monthly' },
    });
    const yearly = await ensurePrice({
      productId: product.id,
      lookupKey: plan.lookupKeys.yearly,
      unitAmount: plan.yearlyCents,
      interval: 'year',
      nickname: plan.name + ' Annual (USD — Save with annual billing)',
      metadata: { caneos_tier: plan.tier, caneos_interval: 'yearly' },
    });

    summary.prices[plan.lookupKeys.monthly] = { id: monthly.price.id, unit_amount: plan.monthlyCents, created: monthly.created };
    summary.prices[plan.lookupKeys.yearly] = { id: yearly.price.id, unit_amount: plan.yearlyCents, created: yearly.created };
    portalProducts.push({ product: product.id, prices: [monthly.price.id, yearly.price.id] });
  }

  for (const addon of Object.values(ADDONS)) {
    const { product, created } = await ensureProduct({
      slug: 'addon_' + addon.id,
      name: addon.name,
      description: addon.name + ' — Save with annual billing.',
      metadata: { caneos_kind: 'addon', caneos_addon: addon.id },
    });
    summary.products[addon.id] = { id: product.id, created };

    const monthly = await ensurePrice({
      productId: product.id,
      lookupKey: addon.lookupKeys.monthly,
      unitAmount: addon.monthlyCents,
      interval: 'month',
      nickname: addon.name + ' Monthly (USD)',
      metadata: { caneos_addon: addon.id, caneos_interval: 'monthly' },
    });
    const yearly = await ensurePrice({
      productId: product.id,
      lookupKey: addon.lookupKeys.yearly,
      unitAmount: addon.yearlyCents,
      interval: 'year',
      nickname: addon.name + ' Annual (USD — Save with annual billing)',
      metadata: { caneos_addon: addon.id, caneos_interval: 'yearly' },
    });

    summary.prices[addon.lookupKeys.monthly] = { id: monthly.price.id, unit_amount: addon.monthlyCents, created: monthly.created };
    summary.prices[addon.lookupKeys.yearly] = { id: yearly.price.id, unit_amount: addon.yearlyCents, created: yearly.created };
  }

  // Idempotently ensure Customer Portal configuration
  const existingPortals = await client().billingPortal.configurations.list({ active: true, limit: 20 });
  let portal = existingPortals.data.find((c) => c.metadata?.caneos_portal === 'v1');
  const portalClient = new Stripe(key, { ...opts, apiVersion: Stripe.API_VERSION });
  if (mode === 'live') {
    // LIVE portal follows /workspace/playbook/launch-spec.md sections 1.4 and 2.2 (Playbook audit, Jan 1 2027):
    // proration OFF; cancel at period end; plan switching limited to downgrades scheduled at period end.
    // The portal API cannot restrict plan switches to downgrades only (schedule_at_period_end only delays
    // downgrades; upgrades would still apply immediately), and it cannot restrict quantity changes to
    // decreases only. So plan switching AND quantity changes are OFF in the live portal. Upgrades and
    // seat/add-on additions go through our own account API.
    const livePortal = {
      business_profile: {
        headline: 'Manage your CaneOS plan',
        privacy_policy_url: 'https://www.os.cane.capital/privacy/',
        terms_of_service_url: 'https://www.os.cane.capital/terms/',
      },
      default_return_url: 'https://www.os.cane.capital/account/',
      features: {
        customer_update: {
          enabled: true,
          // Email is the sign-in identity; changes go through support.
          allowed_updates: ['name', 'address', 'tax_id'],
        },
        invoice_history: { enabled: true },
        payment_method_update: { enabled: true },
        subscription_cancel: {
          enabled: true,
          mode: 'at_period_end',
          proration_behavior: 'none',
          cancellation_reason: {
            enabled: true,
            options: ['too_expensive', 'missing_features', 'switched_service', 'unused', 'other'],
          },
        },
        subscription_update: {
          enabled: false,
          default_allowed_updates: [],
          proration_behavior: 'none',
        },
      },
      metadata: { caneos_portal: 'v1', caneos_portal_policy: 'live_no_plan_switching_v2' },
    };
    if (!portal) {
      portal = await portalClient.billingPortal.configurations.create(livePortal);
      summary.portal_created = true;
    } else {
      portal = await portalClient.billingPortal.configurations.update(portal.id, livePortal);
      summary.portal_created = false;
    }
    summary.portal_policy = 'live: plan switching off, quantity changes off, proration off, cancel at period end';
  } else {
  // SANDBOX portal matches the live policy above (Playbook audit blocker, Jan 1 2027):
  // proration OFF; plan switching OFF and quantity changes OFF, because the portal API cannot
  // limit switches to downgrades only. Upgrades, downgrades and seat/add-on changes go through
  // POST /api/plan-change. The portal keeps payment methods, invoices and cancel at period end.
  const testPortal = {
    business_profile: {
      headline: 'Manage your CaneOS plan',
      privacy_policy_url: 'https://www.os.cane.capital/privacy/',
      terms_of_service_url: 'https://www.os.cane.capital/terms/',
    },
    default_return_url: 'https://www.os.cane.capital/account/',
    features: {
      customer_update: {
        enabled: true,
        allowed_updates: ['name', 'address', 'tax_id'],
      },
      invoice_history: { enabled: true },
      payment_method_update: { enabled: true },
      subscription_cancel: {
        enabled: true,
        mode: 'at_period_end',
        proration_behavior: 'none',
        cancellation_reason: {
          enabled: true,
          options: ['too_expensive', 'missing_features', 'switched_service', 'unused', 'other'],
        },
      },
      subscription_update: {
        enabled: false,
        default_allowed_updates: [],
        proration_behavior: 'none',
      },
    },
    metadata: { caneos_portal: 'v1', caneos_portal_policy: 'no_plan_switching_v2' },
  };
  if (!portal) {
    portal = await portalClient.billingPortal.configurations.create(testPortal);
    summary.portal_created = true;
  } else {
    portal = await portalClient.billingPortal.configurations.update(portal.id, testPortal);
    summary.portal_created = false;
  }
  summary.portal_policy = 'test: plan switching off, quantity changes off, proration off, cancel at period end';
  }
  summary.portal_configuration_id = portal.id;

  console.log(JSON.stringify(summary, null, 2));
}

if (invokedDirectly) {
  main().catch((err) => {
    console.error('stripe-setup failed:', err?.message || err);
    process.exit(1);
  });
}
