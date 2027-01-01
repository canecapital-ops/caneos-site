// Plan changes without proration.
// Source of truth: /workspace/playbook/launch-spec.md section 1.4 and /workspace/playbook/DECISIONS.md
// "Upgrades are charged at the full new price right away. Downgrades take effect at the end of the paid period."
// Every change uses proration_behavior = none. No credits, no partial charges, no refunds.
import { PLANS, ADDONS, tierFromLookupKey, addonFromLookupKey } from './plans.mjs';

export const TIER_RANK = { individual: 1, family: 2, entrepreneur: 3, executive: 4 };

export function intervalOfPrice(price) {
  const i = price?.recurring?.interval;
  if (i === 'year') return 'yearly';
  if (i === 'month') return 'monthly';
  const lk = price?.lookup_key || '';
  if (lk.includes('yearly')) return 'yearly';
  if (lk.includes('monthly')) return 'monthly';
  return null;
}

export function itemTier(item) {
  return tierFromLookupKey(item?.price?.lookup_key) || item?.price?.metadata?.caneos_tier || null;
}

export function itemAddon(item) {
  return addonFromLookupKey(item?.price?.lookup_key) || item?.price?.metadata?.caneos_addon || null;
}

/** Split subscription items into the base plan item and add-on items. */
export function splitItems(subscription) {
  const items = subscription?.items?.data || [];
  let base = null;
  const addons = [];
  for (const item of items) {
    const tier = itemTier(item);
    if (tier && PLANS[tier] && !base) base = { item, tier, interval: intervalOfPrice(item.price) };
    else {
      const addon = itemAddon(item);
      if (addon) addons.push({ item, addon, quantity: item.quantity || 1, interval: intervalOfPrice(item.price) });
    }
  }
  return { base, addons };
}

export function periodEnd(subscription) {
  return subscription?.current_period_end || subscription?.items?.data?.[0]?.current_period_end || null;
}

export function periodStart(subscription) {
  return subscription?.current_period_start || subscription?.items?.data?.[0]?.current_period_start || null;
}

/**
 * Classify a base-plan change.
 * Returns 'same' | 'upgrade' | 'downgrade'.
 * Upgrade: higher tier, or monthly -> annual on the same or a higher tier.
 * Downgrade: lower tier, or annual -> monthly.
 */
export function classifyPlanChange(current, target) {
  if (!TIER_RANK[current.tier] || !TIER_RANK[target.tier]) return null;
  if (current.tier === target.tier && current.interval === target.interval) return 'same';
  if (TIER_RANK[target.tier] < TIER_RANK[current.tier]) return 'downgrade';
  if (current.interval === 'yearly' && target.interval === 'monthly') return 'downgrade';
  return 'upgrade';
}

export function planPriceCents(tier, interval) {
  const p = PLANS[tier];
  if (!p) return null;
  return interval === 'yearly' ? p.yearlyCents : p.monthlyCents;
}

export function addonPriceCents(addonId, interval) {
  const a = ADDONS[addonId];
  if (!a) return null;
  return interval === 'yearly' ? a.yearlyCents : a.monthlyCents;
}

/** Upgrade targets available from the current plan (paid subscriptions). */
export function upgradeOptions(current) {
  const out = [];
  for (const tier of Object.keys(PLANS)) {
    for (const interval of ['monthly', 'yearly']) {
      if (classifyPlanChange(current, { tier, interval }) === 'upgrade') out.push({ tier, interval });
    }
  }
  return out;
}

export function addMonthsUtc(unixSec, months) {
  const d = new Date(unixSec * 1000);
  const day = d.getUTCDate();
  const r = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()));
  const lastDay = new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth() + 1, 0)).getUTCDate();
  r.setUTCDate(Math.min(day, lastDay));
  return Math.floor(r.getTime() / 1000);
}

/** Expected renewal date (unix seconds) after an upgrade that restarts the billing period at nowSec. */
export function renewalAfterUpgrade(nowSec, interval) {
  return addMonthsUtc(nowSec, interval === 'yearly' ? 12 : 1);
}

export function formatUsd(cents) {
  return '$' + (Number(cents || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
