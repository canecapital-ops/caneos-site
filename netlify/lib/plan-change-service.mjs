// Stripe operations for plan changes without proration (launch-spec 1.4).
import { PLANS, ADDONS, lookupKeyForPlan, lookupKeyForAddon } from './plans.mjs';
import {
  splitItems, periodEnd, classifyPlanChange, upgradeOptions, formatUsd,
} from './plan-change.mjs';

export class PlanChangeError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code || null;
  }
}

const idOf = (v) => (typeof v === 'string' ? v : v?.id) || null;
const iso = (sec) => (sec ? new Date(Number(sec) * 1000).toISOString() : null);

async function priceByLookup(stripe, lookupKey) {
  const list = await stripe.prices.list({ lookup_keys: [lookupKey], active: true, limit: 1 });
  const p = list.data[0];
  if (!p) throw new PlanChangeError(500, 'Stripe price not found for ' + lookupKey);
  return p;
}

export async function loadSubscription(stripe, subscriptionId) {
  return stripe.subscriptions.retrieve(subscriptionId, { expand: ['latest_invoice', 'schedule'] });
}

function assertChangeable(sub) {
  if (!sub || ['canceled', 'incomplete', 'incomplete_expired'].includes(sub.status)) {
    throw new PlanChangeError(409, 'This subscription is not active.', 'not_active');
  }
  if (sub.cancel_at_period_end) {
    throw new PlanChangeError(409, 'Your plan is set to end. Renew it in Manage billing before changing plans.', 'canceling');
  }
  if (sub.pending_update) {
    throw new PlanChangeError(409, 'A previous plan change is waiting for payment. Update your card in Manage billing.', 'pending_update');
  }
}

function currentState(sub) {
  const { base, addons } = splitItems(sub);
  if (!base) throw new PlanChangeError(409, 'Could not identify the current plan.', 'no_base_plan');
  return { base, addons, tier: base.tier, interval: base.interval, trialing: sub.status === 'trialing' };
}

/** Build the item list for a target plan, keeping compatible add-ons on the same interval. */
async function targetItems(stripe, cur, target) {
  const price = await priceByLookup(stripe, lookupKeyForPlan(target.tier, target.interval));
  const items = [{ id: cur.base.item.id, price: price.id, quantity: 1 }];
  const kept = [];
  const dropped = [];
  for (const a of cur.addons) {
    const def = ADDONS[a.addon];
    if (def && def.allowedTiers.includes(target.tier)) {
      if (a.interval !== target.interval) {
        const ap = await priceByLookup(stripe, lookupKeyForAddon(a.addon, target.interval));
        items.push({ id: a.item.id, price: ap.id, quantity: a.quantity });
      }
      kept.push({ id: a.addon, quantity: a.quantity });
    } else {
      items.push({ id: a.item.id, deleted: true });
      dropped.push({ id: a.addon, quantity: a.quantity });
    }
  }
  return { items, price, kept, dropped };
}

function phaseItemsFromSubscription(sub) {
  return (sub.items?.data || []).map((i) => ({ price: i.price.id, quantity: i.quantity || 1 }));
}

async function phaseItemsForTarget(stripe, cur, target) {
  const price = await priceByLookup(stripe, lookupKeyForPlan(target.tier, target.interval));
  const items = [{ price: price.id, quantity: 1 }];
  for (const a of cur.addons) {
    const def = ADDONS[a.addon];
    if (def && def.allowedTiers.includes(target.tier)) {
      const ap = a.interval === target.interval ? a.item.price : await priceByLookup(stripe, lookupKeyForAddon(a.addon, target.interval));
      items.push({ price: ap.id, quantity: a.quantity });
    }
  }
  return items;
}

function scheduleIdOf(sub) {
  return idOf(sub.schedule);
}

async function scheduledChangeInfo(stripe, sub) {
  const sid = scheduleIdOf(sub);
  if (!sid) return null;
  const sched = typeof sub.schedule === 'object' && sub.schedule?.phases ? sub.schedule : await stripe.subscriptionSchedules.retrieve(sid);
  if (!['active', 'not_started'].includes(sched.status)) return null;
  const now = Math.floor(Date.now() / 1000);
  const next = (sched.phases || []).find((p) => p.start_date > now - 5 && p.start_date >= (sched.current_phase?.end_date || 0));
  if (!next) return null;
  let tier = null; let interval = null; const addons = [];
  for (const it of next.items || []) {
    const priceId = idOf(it.price);
    const price = await stripe.prices.retrieve(priceId);
    const t = price.lookup_key && Object.values(PLANS).find((p) => p.lookupKeys.monthly === price.lookup_key || p.lookupKeys.yearly === price.lookup_key);
    if (t) { tier = t.tier; interval = price.recurring?.interval === 'year' ? 'yearly' : 'monthly'; }
    const a = price.lookup_key && Object.values(ADDONS).find((x) => x.lookupKeys.monthly === price.lookup_key || x.lookupKeys.yearly === price.lookup_key);
    if (a) addons.push({ id: a.id, quantity: it.quantity || 1 });
  }
  return {
    schedule_id: sched.id,
    tier,
    plan_name: tier ? PLANS[tier].name : null,
    interval,
    addons,
    effective_at: iso(next.start_date),
  };
}

function taxOf(invoice) {
  if (!invoice) return 0;
  if (typeof invoice.tax === 'number') return invoice.tax;
  const taxes = invoice.total_taxes || [];
  return taxes.reduce((s, t) => s + Number(t.amount || 0), 0);
}

function lineSummary(invoice) {
  return (invoice?.lines?.data || []).map((l) => ({
    description: l.description,
    amount: l.amount,
    proration: Boolean(l.proration ?? l.parent?.subscription_item_details?.proration ?? l.parent?.invoice_item_details?.proration),
  }));
}

/** Options the account page can offer. */
export async function listPlanOptions(stripe, subscriptionId) {
  const sub = await loadSubscription(stripe, subscriptionId);
  const cur = currentState(sub);
  const scheduled = await scheduledChangeInfo(stripe, sub);
  const upgrades = upgradeOptions({ tier: cur.tier, interval: cur.interval }).map((o) => ({
    ...o,
    plan_name: PLANS[o.tier].name,
    price_cents: o.interval === 'yearly' ? PLANS[o.tier].yearlyCents : PLANS[o.tier].monthlyCents,
    price_display: formatUsd(o.interval === 'yearly' ? PLANS[o.tier].yearlyCents : PLANS[o.tier].monthlyCents),
  }));
  const addonOffers = [];
  for (const def of Object.values(ADDONS)) {
    if (!def.allowedTiers.includes(cur.tier)) continue;
    const existing = cur.addons.find((a) => a.addon === def.id);
    if (def.id === 'family_addon' && existing) continue;
    const cents = cur.interval === 'yearly' ? def.yearlyCents : def.monthlyCents;
    addonOffers.push({ addon: def.id, name: def.name, current_quantity: existing?.quantity || 0, unit_price_cents: cents, unit_price_display: formatUsd(cents), interval: cur.interval });
  }
  return {
    status: sub.status,
    trialing: cur.trialing,
    current: { tier: cur.tier, interval: cur.interval, plan_name: PLANS[cur.tier].name, period_end: iso(periodEnd(sub)), trial_end: iso(sub.trial_end) },
    cancel_at_period_end: Boolean(sub.cancel_at_period_end),
    upgrades,
    addons: addonOffers,
    scheduled_change: scheduled,
  };
}

/**
 * Preview a change. request: { tier, interval } or { addon, quantity }.
 */
export async function previewPlanChange(stripe, subscriptionId, request) {
  const sub = await loadSubscription(stripe, subscriptionId);
  assertChangeable(sub);
  const cur = currentState(sub);
  const nowSec = Math.floor(Date.now() / 1000);

  if (request.addon) return previewAddon(stripe, sub, cur, request);

  const target = { tier: String(request.tier || '').toLowerCase(), interval: String(request.interval || cur.interval).toLowerCase() };
  if (!PLANS[target.tier]) throw new PlanChangeError(400, 'Invalid tier.');
  if (!['monthly', 'yearly'].includes(target.interval)) throw new PlanChangeError(400, 'Invalid interval.');
  const kind = classifyPlanChange({ tier: cur.tier, interval: cur.interval }, target);
  if (kind === 'same') throw new PlanChangeError(400, 'You are already on this plan.', 'same_plan');

  if (cur.trialing) {
    return {
      kind: 'trial_change',
      change: kind,
      current: { tier: cur.tier, interval: cur.interval, plan_name: PLANS[cur.tier].name },
      target: { ...target, plan_name: PLANS[target.tier].name },
      charge_now_cents: 0,
      charge_now_display: formatUsd(0),
      tax_cents: 0,
      effective: 'immediately',
      trial_end: iso(sub.trial_end),
      first_charge_cents: target.interval === 'yearly' ? PLANS[target.tier].yearlyCents : PLANS[target.tier].monthlyCents,
      summary: 'Your plan changes to ' + PLANS[target.tier].name + ' now. Nothing is charged today. Your first charge at the end of your trial uses the new plan.',
    };
  }

  if (kind === 'upgrade') {
    const t = await targetItems(stripe, cur, target);
    const preview = await stripe.invoices.createPreview({
      customer: idOf(sub.customer),
      subscription: sub.id,
      subscription_details: {
        items: t.items,
        proration_behavior: 'none',
        billing_cycle_anchor: 'now',
      },
    });
    const lines = lineSummary(preview);
    return {
      kind: 'upgrade',
      current: { tier: cur.tier, interval: cur.interval, plan_name: PLANS[cur.tier].name },
      target: { ...target, plan_name: PLANS[target.tier].name },
      charge_now_cents: preview.amount_due,
      charge_now_display: formatUsd(preview.amount_due),
      subtotal_cents: preview.subtotal,
      tax_cents: taxOf(preview),
      currency: preview.currency,
      lines,
      has_credit_line: lines.some((l) => l.amount < 0),
      effective: 'immediately',
      new_renewal_date: iso(preview.lines?.data?.map((l) => l.period?.end).filter(Boolean).sort((a, b) => b - a)[0]),
      kept_addons: t.kept,
      dropped_addons: t.dropped,
      summary: 'You pay ' + formatUsd(preview.amount_due) + ' now for ' + PLANS[target.tier].name + '. Your billing period restarts today. There is no credit for unused time on your current plan.',
    };
  }

  // downgrade
  if (scheduleIdOf(sub)) throw new PlanChangeError(409, 'A change is already scheduled. Cancel it before scheduling another.', 'already_scheduled');
  const end = periodEnd(sub);
  return {
    kind: 'downgrade',
    current: { tier: cur.tier, interval: cur.interval, plan_name: PLANS[cur.tier].name },
    target: { ...target, plan_name: PLANS[target.tier].name },
    charge_now_cents: 0,
    charge_now_display: formatUsd(0),
    tax_cents: 0,
    effective: 'period_end',
    effective_at: iso(end),
    summary: 'Your plan changes to ' + PLANS[target.tier].name + ' at the end of the period you paid for. Nothing is charged now.',
  };
}

async function previewAddon(stripe, sub, cur, request) {
  const addonId = String(request.addon);
  const def = ADDONS[addonId];
  if (!def) throw new PlanChangeError(400, 'Invalid add-on.');
  if (!def.allowedTiers.includes(cur.tier)) throw new PlanChangeError(400, def.name + ' is not available on ' + PLANS[cur.tier].name + '.');
  const qty = Math.max(1, Math.min(50, Number(request.quantity || 1)));
  if (addonId === 'family_addon' && cur.addons.some((a) => a.addon === addonId)) throw new PlanChangeError(400, 'The Family add-on is already on your plan.', 'already_added');
  const unit = cur.interval === 'yearly' ? def.yearlyCents : def.monthlyCents;
  const charge = cur.trialing ? 0 : unit * qty;
  return {
    kind: cur.trialing ? 'trial_change' : 'addon',
    change: 'add_addon',
    addon: addonId,
    quantity: qty,
    interval: cur.interval,
    charge_now_cents: charge,
    charge_now_display: formatUsd(charge),
    effective: 'immediately',
    next_renewal_date: iso(cur.trialing ? sub.trial_end : periodEnd(sub)),
    summary: cur.trialing
      ? def.name + ' is added now. Nothing is charged today; it is included in your first charge at the end of your trial.'
      : 'You pay ' + formatUsd(charge) + ' now for ' + def.name + (qty > 1 ? ' x' + qty : '') + '. It then renews with your plan.',
  };
}

async function releaseScheduleIfAny(stripe, sub) {
  const sid = scheduleIdOf(sub);
  if (!sid) return;
  try { await stripe.subscriptionSchedules.release(sid); } catch (err) {
    const s = await stripe.subscriptionSchedules.retrieve(sid);
    if (['active', 'not_started'].includes(s.status)) throw err;
  }
}

/** Apply a change. Same request shape as preview. */
export async function applyPlanChange(stripe, subscriptionId, request) {
  const preview = await previewPlanChange(stripe, subscriptionId, request);
  let sub = await loadSubscription(stripe, subscriptionId);
  const cur = currentState(sub);

  if (request.addon) return applyAddon(stripe, sub, cur, preview);

  const target = preview.target;

  if (preview.kind === 'trial_change') {
    const t = await targetItems(stripe, cur, target);
    await releaseScheduleIfAny(stripe, sub);
    const updated = await stripe.subscriptions.update(sub.id, {
      items: t.items,
      proration_behavior: 'none',
      trial_end: sub.trial_end,
    });
    return { applied: true, kind: 'trial_change', change: preview.change, status: updated.status, trial_end: iso(updated.trial_end), charged_cents: 0, preview };
  }

  if (preview.kind === 'upgrade') {
    const t = await targetItems(stripe, cur, target);
    await releaseScheduleIfAny(stripe, sub);
    let updated;
    try {
      updated = await stripe.subscriptions.update(sub.id, {
        items: t.items,
        proration_behavior: 'none',
        billing_cycle_anchor: 'now',
        payment_behavior: 'pending_if_incomplete',
        expand: ['latest_invoice'],
      });
    } catch (err) {
      if (err?.type === 'StripeCardError' || err?.code === 'card_declined') {
        const after = await loadSubscription(stripe, sub.id);
        const now = currentState(after);
        return { applied: false, kind: 'upgrade', reason: 'payment_failed', error: err.message, current: { tier: now.tier, interval: now.interval }, preview };
      }
      throw err;
    }
    const after = currentState(updated);
    const invoice = typeof updated.latest_invoice === 'object' ? updated.latest_invoice : null;
    const applied = !updated.pending_update && after.tier === target.tier && after.interval === target.interval;
    if (!applied && updated.pending_update) {
      // Payment did not succeed: discard the pending upgrade so the plan stays unchanged.
      try { await stripe.invoices.voidInvoice(idOf(updated.latest_invoice)); } catch { /* invoice may already be void or need no action */ }
    }
    const finalSub = applied ? updated : await loadSubscription(stripe, sub.id);
    const fin = currentState(finalSub);
    return {
      applied,
      kind: 'upgrade',
      reason: applied ? null : 'payment_failed',
      current: { tier: fin.tier, interval: fin.interval, plan_name: PLANS[fin.tier].name },
      invoice: invoice ? { id: invoice.id, status: invoice.status, amount_due: invoice.amount_due, amount_paid: invoice.amount_paid, lines: lineSummary(invoice) } : null,
      new_renewal_date: applied ? iso(periodEnd(finalSub)) : null,
      period_start: applied ? iso(finalSub.current_period_start || finalSub.items?.data?.[0]?.current_period_start) : null,
      preview,
    };
  }

  // downgrade: schedule at period end
  if (scheduleIdOf(sub)) throw new PlanChangeError(409, 'A change is already scheduled. Cancel it before scheduling another.', 'already_scheduled');
  const created = await stripe.subscriptionSchedules.create({ from_subscription: sub.id });
  const phase1 = created.phases[0];
  const end = periodEnd(sub);
  const nextItems = await phaseItemsForTarget(stripe, cur, target);
  const sched = await stripe.subscriptionSchedules.update(created.id, {
    end_behavior: 'release',
    proration_behavior: 'none',
    phases: [
      {
        items: phaseItemsFromSubscription(sub),
        start_date: phase1.start_date,
        end_date: end,
        proration_behavior: 'none',
      },
      {
        items: nextItems,
        proration_behavior: 'none',
      },
    ],
  });
  return {
    applied: true,
    kind: 'downgrade',
    scheduled: true,
    schedule_id: sched.id,
    effective_at: iso(end),
    charged_cents: 0,
    target,
    preview,
  };
}

async function applyAddon(stripe, sub, cur, preview) {
  const def = ADDONS[preview.addon];
  const price = await priceByLookup(stripe, lookupKeyForAddon(def.id, cur.interval));
  const existing = cur.addons.find((a) => a.addon === def.id);
  const qty = preview.quantity;
  const itemUpdate = existing
    ? { id: existing.item.id, quantity: existing.quantity + qty }
    : { price: price.id, quantity: qty };
  const before = existing ? existing.quantity : 0;

  await stripe.subscriptions.update(sub.id, { items: [itemUpdate], proration_behavior: 'none' });

  if (cur.trialing) {
    return { applied: true, kind: 'trial_change', change: 'add_addon', charged_cents: 0, trial_end: iso(sub.trial_end), preview };
  }

  // One-off invoice for the added item at full price.
  let invoice;
  try {
    const draft = await stripe.invoices.create({
      customer: idOf(sub.customer),
      auto_advance: false,
      collection_method: 'charge_automatically',
      pending_invoice_items_behavior: 'exclude',
      automatic_tax: { enabled: Boolean(sub.automatic_tax?.enabled) },
      description: def.name + (qty > 1 ? ' x' + qty : ''),
      metadata: { caneos_change: 'add_addon', caneos_addon: def.id },
    });
    await stripe.invoiceItems.create({
      customer: idOf(sub.customer),
      invoice: draft.id,
      amount: price.unit_amount * qty,
      currency: price.currency,
      tax_behavior: 'exclusive',
      tax_code: 'txcd_10103001', // Software as a Service (SaaS), same as the products
      description: def.name + (qty > 1 ? ' x' + qty : '') + ' (full price)',
      metadata: { caneos_addon: def.id, caneos_price: price.id },
    });
    invoice = await stripe.invoices.finalizeInvoice(draft.id, { auto_advance: false });
    if (invoice.status === 'open') invoice = await stripe.invoices.pay(invoice.id);
  } catch (err) {
    invoice = invoice || null;
    if (invoice?.id && invoice.status === 'open') { try { await stripe.invoices.voidInvoice(invoice.id); } catch {} }
    else if (invoice?.id && invoice.status === 'draft') { try { await stripe.invoices.del(invoice.id); } catch {} }
    await revertAddon(stripe, sub.id, price.id, existing?.item.id, before);
    if (err?.type === 'StripeCardError' || err?.code === 'card_declined' || err?.code === 'invoice_payment_intent_requires_action') {
      return { applied: false, kind: 'addon', reason: 'payment_failed', error: err.message, preview };
    }
    throw err;
  }
  if (invoice.status !== 'paid') {
    try { await stripe.invoices.voidInvoice(invoice.id); } catch {}
    await revertAddon(stripe, sub.id, price.id, existing?.item.id, before);
    return { applied: false, kind: 'addon', reason: 'payment_failed', invoice: { id: invoice.id, status: invoice.status }, preview };
  }
  return {
    applied: true,
    kind: 'addon',
    invoice: { id: invoice.id, status: invoice.status, amount_due: invoice.amount_due, amount_paid: invoice.amount_paid, lines: lineSummary(invoice) },
    preview,
  };
}

async function revertAddon(stripe, subscriptionId, priceId, existingItemId, beforeQty) {
  const sub = await stripe.subscriptions.retrieve(subscriptionId);
  const item = (sub.items?.data || []).find((i) => (existingItemId ? i.id === existingItemId : i.price.id === priceId));
  if (!item) return;
  const change = beforeQty > 0 ? { id: item.id, quantity: beforeQty } : { id: item.id, deleted: true };
  await stripe.subscriptions.update(subscriptionId, { items: [change], proration_behavior: 'none' });
}

export async function cancelScheduledChange(stripe, subscriptionId) {
  const sub = await loadSubscription(stripe, subscriptionId);
  const sid = scheduleIdOf(sub);
  if (!sid) throw new PlanChangeError(409, 'No scheduled change to cancel.', 'no_schedule');
  await stripe.subscriptionSchedules.release(sid);
  return { canceled: true, schedule_id: sid };
}
