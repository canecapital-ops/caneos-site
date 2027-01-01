import { randomBytes } from 'node:crypto';
import { attributionFromBody } from '../lib/attribution.mjs';
import { createStripeClient, getStripeMode, jsonResponse, handleOptions } from '../lib/stripe-client.mjs';
import { ALLOWED_COUNTRIES, isBillingCountryAllowed, PLANS, ADDONS, TRIAL_PERIOD_DAYS, lookupKeyForPlan, lookupKeyForAddon } from '../lib/plans.mjs';

export default async function handler(req) {
  if (req.method === 'OPTIONS') return handleOptions(req);
  if (req.method !== 'POST') return jsonResponse(req, 405, { error: 'Method not allowed' });

  const stripeMode = getStripeMode();
  if (stripeMode === 'unconfigured') {
    return jsonResponse(req, 503, { error: 'Checkout is not configured yet.' });
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return jsonResponse(req, 400, { error: 'Invalid JSON body' });
  }

  const tier = String(body.tier || '').toLowerCase();
  const interval = String(body.interval || 'monthly').toLowerCase();
  const country = body.country ? String(body.country).toUpperCase() : null;
  const email = body.email ? String(body.email).trim().toLowerCase() : undefined;
  const addons = Array.isArray(body.addons) ? body.addons : [];

  if (!PLANS[tier]) {
    return jsonResponse(req, 400, { error: 'Invalid tier. Choose individual, family, entrepreneur, or executive.' });
  }
  if (interval !== 'monthly' && interval !== 'yearly') {
    return jsonResponse(req, 400, { error: 'Invalid interval. Choose monthly or yearly.' });
  }
  if (country && !ALLOWED_COUNTRIES.includes(country)) {
    return jsonResponse(req, 400, {
      error: 'CaneOS is currently available in the United States, Canada, Australia and New Zealand, with the United Kingdom coming soon.',
      allowed_countries: ALLOWED_COUNTRIES,
    });
  }

  if (country && !isBillingCountryAllowed(country, stripeMode === 'live')) {
    return jsonResponse(req, 400, {
      error: 'CaneOS is not yet available for billing addresses in the UK.',
      allowed_countries: ALLOWED_COUNTRIES.filter((c) => isBillingCountryAllowed(c, stripeMode === 'live')),
    });
  }

  const planLookupKey = lookupKeyForPlan(tier, interval);
  const lookupKeys = [planLookupKey];
  const addonSpecs = [];

  for (const a of addons) {
    const addonId = typeof a === 'string' ? a : a?.id;
    const quantity = Math.max(1, Math.min(50, Number(a?.quantity || 1)));
    const addonDef = ADDONS[addonId];
    if (!addonDef || !addonDef.allowedTiers.includes(tier)) {
      return jsonResponse(req, 400, { error: 'Addon ' + addonId + ' is not available for ' + tier });
    }
    const lk = lookupKeyForAddon(addonId, interval);
    lookupKeys.push(lk);
    addonSpecs.push({ id: addonId, lookupKey: lk, quantity });
  }

  try {
    const stripe = createStripeClient();
    const prices = await stripe.prices.list({ lookup_keys: lookupKeys, active: true, limit: 20 });
    const byLookup = new Map(prices.data.map((p) => [p.lookup_key, p]));

    const mainPrice = byLookup.get(planLookupKey);
    if (!mainPrice) {
      return jsonResponse(req, 500, { error: 'Stripe price not found for ' + planLookupKey + '. Run scripts/stripe-setup.mjs first.' });
    }

    const lineItems = [{ price: mainPrice.id, quantity: 1 }];
    for (const spec of addonSpecs) {
      const p = byLookup.get(spec.lookupKey);
      if (!p) {
        return jsonResponse(req, 500, { error: 'Stripe addon price not found for ' + spec.lookupKey });
      }
      lineItems.push({ price: p.id, quantity: spec.quantity });
    }

    const attribution = attributionFromBody(body);
    const attributionId = Object.keys(attribution).length ? 'attr_' + randomBytes(8).toString('hex') : undefined;
    if (attributionId) attribution.attribution_id = attributionId;

    const siteBase = (process.env.SITE_URL || 'https://www.os.cane.capital').replace(/\/+$/, '');
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      adaptive_pricing: { enabled: true },
      ...(attributionId ? { client_reference_id: attributionId } : {}),
      line_items: lineItems,
      customer_email: email,
      payment_method_collection: 'always',
      billing_address_collection: 'required',
      automatic_tax: { enabled: true },
      consent_collection: {
        terms_of_service: 'required',
      },
      custom_text: {
        terms_of_service_acceptance: {
          message: 'I am 18+ in the United States, Canada, Australia and New Zealand, with the United Kingdom coming soon, and I agree to the [Terms of Service](https://www.os.cane.capital/terms/) and [Refund Policy](https://www.os.cane.capital/refund/), including automatic renewal after my 14-day free trial unless I cancel online before the trial ends.',
        },
        submit: {
          message: '14-day free trial (core version). Card required up front; auto-renews at your plan rate in USD plus applicable VAT/GST unless canceled online with one click.',
        },
      },
      subscription_data: {
        trial_period_days: TRIAL_PERIOD_DAYS,
        metadata: {
          caneos_tier: tier,
          caneos_interval: interval,
          caneos_addons: JSON.stringify(addonSpecs.map((s) => ({ id: s.id, quantity: s.quantity }))),
          allowed_countries: ALLOWED_COUNTRIES.join(','),
          ...attribution,
        },
      },
      metadata: {
        caneos_tier: tier,
        caneos_interval: interval,
        caneos_addons: JSON.stringify(addonSpecs.map((s) => ({ id: s.id, quantity: s.quantity }))),
        ...attribution,
      },
      success_url: siteBase + '/account/?checkout=success&session_id={CHECKOUT_SESSION_ID}',
      cancel_url: siteBase + '/pricing/?checkout=canceled',
    });

    return jsonResponse(req, 200, {
      id: session.id,
      url: session.url,
      mode: stripeMode,
    });
  } catch (err) {
    return jsonResponse(req, 500, { error: err?.message || 'Failed to create Checkout Session' });
  }
}

export const config = { path: '/api/checkout' };
