#!/usr/bin/env node
/**
 * scripts/stripe-setup.mjs — Idempotently creates CaneOS products, prices (Pricing v2),
 * and Stripe Customer Portal configuration.
 *
 * Safety: REFUSES to run unless STRIPE_SECRET_KEY starts with sk_test_
 * (unless BOTH --allow-live and CONFIRM_LIVE_STRIPE=YES are explicitly set for go-live).
 */
import Stripe from 'stripe';
import { PLANS, ADDONS } from '../netlify/lib/plans.mjs';

const args = process.argv.slice(2);
const allowLive = args.includes('--allow-live') && process.env.CONFIRM_LIVE_STRIPE === 'YES';

const key = process.env.STRIPE_SECRET_KEY || '';
if (!key) {
  console.error('ERROR: STRIPE_SECRET_KEY is not set.');
  process.exit(1);
}
if (!key.startsWith('sk_test_')) {
  if (!allowLive) {
    console.error('REFUSED: STRIPE_SECRET_KEY does not start with sk_test_. This script refuses non-test keys by default.');
    process.exit(1);
  }
  if (!key.startsWith('sk_live_')) {
    console.error('ERROR: STRIPE_SECRET_KEY must start with sk_test_ or sk_live_.');
    process.exit(1);
  }
  console.log('WARNING: Running in LIVE mode (--allow-live + CONFIRM_LIVE_STRIPE=YES).');
}

const opts = { apiVersion: '2025-02-24.acacia' };
if (process.env.STRIPE_API_BASE) {
  const u = new URL(process.env.STRIPE_API_BASE);
  opts.host = u.hostname;
  opts.port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
  opts.protocol = u.protocol.replace(':', '');
}
const stripe = new Stripe(key, opts);

async function ensureProduct({ slug, name, description, metadata }) {
  const existing = await stripe.products.list({ active: true, limit: 100 });
  const match = existing.data.find((p) => p.metadata?.caneos_slug === slug);
  if (match) return { product: match, created: false };
  const product = await stripe.products.create({
    name,
    description,
    tax_code: 'txcd_10103001', // Software as a Service (SaaS) - business / personal
    metadata: { caneos_slug: slug, ...metadata },
  });
  return { product, created: true };
}

async function ensurePrice({ productId, lookupKey, unitAmount, interval, nickname, metadata }) {
  const existing = await stripe.prices.list({ lookup_keys: [lookupKey], active: true, limit: 5 });
  const match = existing.data.find((p) => p.lookup_key === lookupKey);
  if (match) return { price: match, created: false };
  const price = await stripe.prices.create({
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
  const mode = key.startsWith('sk_live_') ? 'live' : 'test';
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
  const existingPortals = await stripe.billingPortal.configurations.list({ active: true, limit: 20 });
  let portal = existingPortals.data.find((c) => c.metadata?.caneos_portal === 'v1');
  if (!portal) {
    portal = await stripe.billingPortal.configurations.create({
      business_profile: {
        headline: 'Manage your CaneOS subscription',
        privacy_policy_url: 'https://www.os.cane.capital/privacy/',
        terms_of_service_url: 'https://www.os.cane.capital/terms/',
      },
      features: {
        customer_update: {
          enabled: true,
          allowed_updates: ['email', 'address', 'tax_id'],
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
          enabled: true,
          default_allowed_updates: ['price', 'quantity'],
          proration_behavior: 'always_invoice',
          products: portalProducts,
        },
      },
      metadata: { caneos_portal: 'v1' },
    });
  }
  // Apply to both new and existing configurations. This setting uses a newer Stripe API version.
  const portalClient = new Stripe(key, { ...opts, apiVersion: Stripe.API_VERSION });
  await portalClient.billingPortal.configurations.update(portal.id, {
    features: {
      subscription_update: {
        proration_behavior: 'always_invoice',
        schedule_at_period_end: { conditions: [{ type: 'decreasing_item_amount' }] },
      },
    },
  });
  summary.portal_configuration_id = portal.id;

  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error('stripe-setup failed:', err?.message || err);
  process.exit(1);
});
