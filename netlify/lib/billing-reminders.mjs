import crypto from 'node:crypto';
import { getJSON, setJSON } from './store.mjs';
import { isInternalRecord } from './monitoring.mjs';
import { sendEmail } from './email.mjs';
import { createStripeClient, getStripeMode } from './stripe-client.mjs';
import { PLANS, ADDONS, tierFromLookupKey } from './plans.mjs';
import { periodEnd, splitItems } from './plan-change.mjs';

const STORE = 'billing-reminders';
const DAY = 86400;
export const TRIAL_REMINDER_DAYS = 7;
export const ANNUAL_REMINDER_DAYS = 30;
const ACCOUNT = 'https://www.os.cane.capital/account/';
const idOf = (v) => (typeof v === 'string' ? v : v?.id) || null;
const norm = (v) => String(v || '').trim().toLowerCase();
const skip = (reason) => ({ sent: false, reason });

function escapeHtml(v) {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function isExcludedBillingRecord(record, key = '') {
  if (isInternalRecord(record, key)) return true;
  if (!record || typeof record !== 'object') return false;
  const m = record.metadata || {};
  return record.internal === true || record.test_seed === true
    || m.caneos_comp === 'true' || m.comp === 'true' || m.monitoring === 'true';
}

function formatDate(sec) {
  return new Intl.DateTimeFormat('en-US', {
    month: 'long', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short',
  }).format(new Date(sec * 1000));
}

function money(amount, currency) {
  const code = String(currency || 'usd').toUpperCase();
  const fmt = new Intl.NumberFormat('en-US', {
    style: 'currency', currency: code, currencyDisplay: 'symbol',
  });
  const digits = fmt.resolvedOptions().maximumFractionDigits;
  const value = new Intl.NumberFormat('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
    .format(Number(amount) / (10 ** digits));
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: code, currencyDisplay: 'narrowSymbol' })
    .formatToParts(0).find(p => p.type === 'currency').value + value + ' ' + code;
}

function frequency(interval, count = 1) {
  if (!count || count === 1) return 'per ' + interval;
  return 'every ' + count + ' ' + interval + 's';
}

export function renderBillingEmail({ kind, planName, date, amount, currency, interval = 'month', intervalCount = 1, nextRetry = null, invoiceUrl = null, upgrade = false, addon = false }) {
  const price = money(amount, currency);
  const every = frequency(interval, intervalCount);
  const rows = [['Plan', planName]];
  let subject, heading, intro, paragraphs, cta = 'Manage or Cancel My Plan';
  let url = ACCOUNT;
  const cancel = 'You can cancel anytime online with one click from your CaneOS account page.';

  if (kind === 'trial_ending') {
    subject = 'Your CaneOS free trial ends on ' + new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(date * 1000));
    heading = 'Your free trial is ending soon';
    intro = 'This is an advance reminder that your 14-day CaneOS free trial is ending soon.';
    rows.push(['Trial ends', formatDate(date)], ['First charge', price + ' ' + every + ', plus applicable taxes']);
    paragraphs = [
      'Unless you cancel before your trial ends, your plan will renew automatically ' + (interval === 'year' && intervalCount === 1 ? 'each year' : interval === 'month' && intervalCount === 1 ? 'each month' : every.replace(/^per /, 'every ')) + ' in advance until you cancel.',
      cancel + ' If you cancel during your trial, you will not be charged.',
      'Your first paid charge unlocks the full library for your plan.',
    ];
  } else if (kind === 'annual_renewal') {
    const renewalDate = new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(date * 1000));
    subject = (interval === 'year' ? 'Your CaneOS annual plan renews on ' : 'Your CaneOS plan changes on ') + renewalDate;
    heading = interval === 'year' ? 'Your annual plan renews soon' : 'Your subscription renews soon';
    intro = 'This is an advance reminder about the upcoming renewal of your CaneOS subscription.';
    rows.push(['Renewal date', formatDate(date)], ['Renewal charge', price + ' ' + every + ', plus applicable taxes']);
    paragraphs = [
      'Unless you cancel, your plan will renew automatically in advance until you cancel.',
      cancel + ' If you cancel, access continues through the end of the paid period and does not renew.',
    ];
  } else if (kind === 'payment_failed') {
    subject = 'Action needed: your CaneOS payment failed';
    heading = 'We could not process your payment';
    intro = upgrade
      ? 'A payment for your CaneOS plan upgrade failed.'
      : addon ? 'A payment for your CaneOS add-on failed.' : 'We could not collect a payment for your CaneOS subscription.';
    rows.push(['Amount due', price]);
    paragraphs = [];
    if (nextRetry) {
      rows.push(['Next payment attempt', formatDate(nextRetry)]);
      paragraphs.push('Stripe will retry the payment automatically. Please update your payment method before the next attempt.');
    } else {
      paragraphs.push('Please review your billing details and update your payment method to complete the payment.');
    }
    cta = 'Update Payment Method';
    if (typeof invoiceUrl === 'string' && /^https:\/\/invoice\.stripe\.com\//.test(invoiceUrl)) url = invoiceUrl;
  } else {
    throw new Error('Unknown billing email kind: ' + kind);
  }

  if (kind !== 'trial_ending' && kind !== 'annual_renewal') {
    paragraphs.push(cancel);
  }
  if (kind !== 'payment_failed' && String(currency || 'usd').toLowerCase() !== 'usd') {
    paragraphs.push('The amount in your local currency may change with exchange rates and Stripe conversion fees.');
  } else if (kind !== 'payment_failed') {
    paragraphs.push('If you pay in a local currency through Stripe, your converted amount may change with exchange rates and includes Stripe conversion fees.');
  }

  const text = [
    heading, '', intro, '',
    ...rows.map(([k, v]) => k + ': ' + v), '',
    ...paragraphs.flatMap(p => [p, '']),
    cta + ': ' + url,
    ...(url !== ACCOUNT ? ['Manage or Cancel Your Plan: ' + ACCOUNT] : []),
    '',
    'Terms of Service: https://www.os.cane.capital/terms/',
    'Support: support@cane.capital',
    'Cane Capital LLC — www.os.cane.capital',
  ].join('\n');

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:24px 12px;background:#F4F8FC;font-family:Inter,Arial,sans-serif;color:#0F172A;">
<div style="max-width:560px;margin:0 auto;background:#FFFFFF;border:1px solid #E2E8F0;border-top:3px solid #0066CC;border-radius:4px;padding:28px 20px;">
<p style="margin:0 0 8px;font-size:11px;line-height:16px;letter-spacing:0.08em;text-transform:uppercase;color:#0066CC;font-weight:700;">CaneOS &middot; Billing</p>
<h1 style="margin:0 0 16px;font-size:24px;line-height:32px;color:#0F172A;">${escapeHtml(heading)}</h1>
<p style="margin:0 0 20px;font-size:15px;line-height:24px;color:#334155;">${escapeHtml(intro)}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;background:#F8FAFC;border:1px solid #E2E8F0;border-radius:4px;margin:0 0 20px;font-variant-numeric:tabular-nums lining-nums;">
${rows.map(([k,v]) => `<tr><td style="padding:12px;border-bottom:1px solid #E2E8F0;font-size:14px;line-height:20px;color:#334155;vertical-align:top;">${escapeHtml(k)}</td><td style="padding:12px;border-bottom:1px solid #E2E8F0;font-size:14px;line-height:20px;color:#0F172A;font-weight:600;text-align:right;vertical-align:top;font-variant-numeric:tabular-nums lining-nums;">${escapeHtml(v)}</td></tr>`).join('')}
</table>
${paragraphs.map(p => `<p style="margin:0 0 16px;font-size:15px;line-height:24px;color:#334155;">${escapeHtml(p)}</p>`).join('')}
<p style="margin:24px 0;"><a href="${escapeHtml(url)}" style="display:inline-block;background:#0066CC;color:#FFFFFF;text-decoration:none;font-weight:600;font-size:14px;line-height:20px;padding:12px 20px;border-radius:4px;">${escapeHtml(cta)}</a></p>
${url !== ACCOUNT ? `<p style="margin:0 0 16px;font-size:14px;line-height:20px;"><a href="${ACCOUNT}" style="color:#0066CC;">Manage or Cancel Your Plan</a></p>` : ''}
<div style="border-top:1px solid #0F172A;padding-top:16px;margin-top:24px;font-size:12px;line-height:20px;color:#334155;">
<a href="https://www.os.cane.capital/terms/" style="color:#0066CC;">Terms of Service</a> &middot; Support: <a href="mailto:support@cane.capital" style="color:#0066CC;">support@cane.capital</a><br>
Cane Capital LLC &mdash; www.os.cane.capital
</div>
</div></body></html>`;
  return { subject, text, html };
}

const inFlight = new Map();

async function deliverOnce({ key, to, kind, data, live }) {
  if (inFlight.has(key)) return inFlight.get(key);
  const task = (async () => {
    const prior = await getJSON(STORE, key);
    if (prior?.status === 'sent') return skip('already_sent');
    if (live && (process.env.EMAIL_PROVIDER || '').toLowerCase() !== 'resend') {
      throw new Error('Live billing reminders require EMAIL_PROVIDER=resend');
    }
    // Reuse the same payload after a failed attempt so Resend can deduplicate it.
    const message = prior?.message || { ...renderBillingEmail({ kind, ...data }) };
    const recipient = prior?.to || to;
    const digest = crypto.createHash('sha256').update(key).digest('hex');
    await setJSON(STORE, key, {
      status: 'pending', kind, to: recipient, message,
      created_at: prior?.created_at || new Date().toISOString(),
    });
    const result = await sendEmail({
      to: recipient, ...message, kind,
      idempotencyKey: 'caneos-billing-' + digest,
    });
    if (!result?.delivered) throw new Error('Billing reminder email was not accepted');
    await setJSON(STORE, key, {
      status: 'sent', kind, provider: result.provider, provider_id: result.id,
      to_sha256: crypto.createHash('sha256').update(recipient.toLowerCase()).digest('hex'),
      sent_at: new Date().toISOString(),
    });
    return { sent: true, kind, email_id: result.id };
  })();
  inFlight.set(key, task);
  try {
    return await task;
  } finally {
    inFlight.delete(key);
  }
}

function isCanePrice(price) {
  if (!price || typeof price !== 'object') return false;
  return String(price.lookup_key || '').startsWith('caneos_')
    || Boolean(PLANS[price.metadata?.caneos_tier])
    || Boolean(ADDONS[price.metadata?.caneos_addon]);
}

function isCaneSubscription(sub) {
  return Boolean(PLANS[sub?.metadata?.caneos_tier])
    || (sub?.items?.data || []).some(i => isCanePrice(i.price) || String(i.plan?.lookup_key || '').startsWith('caneos_'));
}

async function findSubscriber(customerId, emails) {
  const index = customerId ? await getJSON('subscribers', 'cust:' + customerId) : null;
  const byCustomer = index?.email ? await getJSON('subscribers', 'email:' + index.email) : null;
  const records = [];
  if (index) records.push({ record: index, key: 'cust:' + customerId });
  if (byCustomer) records.push({ record: byCustomer, key: 'email:' + byCustomer.email });
  let byEmail = null;
  for (const e of emails.map(norm).filter(Boolean)) {
    const r = await getJSON('subscribers', 'email:' + e);
    if (r) {
      records.push({ record: r, key: 'email:' + e });
      if (!byEmail) byEmail = r;
    }
  }
  for (const r of [byCustomer, byEmail]) {
    if (r?.key_sha256) {
      const k = await getJSON('keys', r.key_sha256);
      if (k) records.push({ record: k, key: r.key_sha256 });
    }
  }
  return { subscriber: byCustomer || byEmail, records };
}

function anyExcluded(objects, records = []) {
  return objects.some(o => o && typeof o === 'object' && isExcludedBillingRecord(o))
    || records.some(r => isExcludedBillingRecord(r.record, r.key));
}

async function emailExcluded(email) {
  if (!email) return false;
  const r = await getJSON('subscribers', 'email:' + email);
  return isExcludedBillingRecord({ email }, 'email:' + email) || (r && isExcludedBillingRecord(r));
}

function mismatch(live) {
  const mode = getStripeMode();
  return (mode === 'live' && live === false) || (mode === 'test' && live === true);
}

async function currentTime(stripe, sub, opts) {
  if (opts.now) return Math.floor(opts.now);
  if (sub.test_clock && !sub.livemode) {
    if (typeof sub.test_clock === 'object') return sub.test_clock.frozen_time;
    const clock = await stripe.testHelpers.testClocks.retrieve(sub.test_clock);
    return clock.frozen_time;
  }
  return Math.floor(Date.now() / 1000);
}

async function resolvePrice(stripe, value) {
  if (value && typeof value === 'object') return value;
  if (!value) throw new Error('Subscription price is missing');
  return stripe.prices.retrieve(value);
}

async function nextBilling(stripe, sub, when) {
  let items = sub.items?.data || [];
  const scheduleId = idOf(sub.schedule);
  if (scheduleId) {
    const schedule = typeof sub.schedule === 'object' && sub.schedule.phases
      ? sub.schedule
      : await stripe.subscriptionSchedules.retrieve(scheduleId);
    if (!['canceled', 'released', 'completed'].includes(schedule.status)) {
      const phases = schedule.phases || [];
      const phase = phases.find(p => p.start_date <= when && (!p.end_date || p.end_date > when));
      if (phase) {
        items = phase.items || [];
      } else if (schedule.end_behavior === 'cancel') {
        return { canceled: true };
      }
    }
  }
  const resolved = [];
  for (const item of items) {
    const price = await resolvePrice(stripe, item.price || item.plan);
    resolved.push({ price, quantity: item.quantity ?? 1 });
  }
  return { items: resolved };
}

export async function sendAdvanceReminder(sub, kind, opts = {}) {
  const stripe = opts.stripe || createStripeClient();
  const live = typeof sub.livemode === 'boolean' ? sub.livemode : getStripeMode() === 'live';
  if (mismatch(live)) return skip('mode_mismatch');
  if (isExcludedBillingRecord(sub) || (opts.eventObject && isExcludedBillingRecord(opts.eventObject))) return skip('excluded');

  const customerId = idOf(sub.customer);
  const local = await findSubscriber(customerId, [sub.metadata?.customer_email]);
  if (anyExcluded([typeof sub.customer === 'object' ? sub.customer : null], local.records)) return skip('excluded');
  const subscriber = local.subscriber;
  if (!subscriber && !isCaneSubscription(sub)) return skip('not_caneos');
  if (subscriber && !isCaneSubscription(sub) && subscriber.subscription_id !== sub.id) return skip('not_caneos');
  if (subscriber?.status === 'revoked') return skip('revoked');
  if (subscriber?.subscription_id && subscriber.subscription_id !== sub.id) return skip('different_subscription');
  if (await getJSON('events', 'rejected:' + sub.id)) return skip('unsupported_billing_country');

  if (kind === 'trial_ending') {
    if (sub.status !== 'trialing') return skip('not_trialing');
  } else {
    if (sub.status === 'trialing') return skip('covered_by_trial_reminder');
    if (!['active', 'past_due'].includes(sub.status)) return skip('inactive');
  }

  const now = await currentTime(stripe, sub, opts);
  const current = splitItems(sub);
  const baseItem = current.base || sub.items?.data?.[0];
  const when = kind === 'trial_ending'
    ? sub.trial_end
    : (baseItem?.current_period_end || periodEnd(sub));
  if (!when || when <= now) return skip('expired_or_missing_date');
  if (sub.cancel_at_period_end || (sub.cancel_at && sub.cancel_at <= when)) return skip('cancellation_scheduled');
  if (sub.pause_collection) return skip('paused');

  const days = kind === 'trial_ending' ? TRIAL_REMINDER_DAYS : ANNUAL_REMINDER_DAYS;
  if (opts.scheduled) {
    // The hourly job sends up to one hour early so customers get the full notice period.
    if (when - now > days * DAY + 3600) return skip('not_due');
  }

  const key = (live ? 'live:' : 'test:') + kind + ':' + sub.id + ':' + when;
  if ((await getJSON(STORE, key))?.status === 'sent') return skip('already_sent');

  const billing = await nextBilling(stripe, sub, when);
  if (billing.canceled) return skip('cancellation_scheduled');
  const items = billing.items;
  if (!items.length) throw new Error('Subscription has no billing items');
  const split = splitItems({ items });
  const main = split.base || items[0];
  const interval = main.price.recurring?.interval || main.price.interval;
  const intervalCount = main.price.recurring?.interval_count || main.price.interval_count || 1;
  const currentAnnual = (sub.items?.data || []).some(i => (i.price?.recurring?.interval || i.plan?.interval) === 'year');
  if (kind === 'annual_renewal' && interval !== 'year' && !currentAnnual) return skip('not_annual');

  let amount = 0;
  let currency = null;
  for (const item of items) {
    const p = item.price;
    const raw = p.unit_amount ?? (p.unit_amount_decimal != null ? Number(p.unit_amount_decimal) : null);
    if (raw == null || !Number.isFinite(Number(raw))) throw new Error('Subscription price has no fixed amount');
    if (currency && currency !== p.currency) throw new Error('Subscription prices use different currencies');
    currency = p.currency;
    amount += Number(raw) * item.quantity;
  }
  if (!interval) throw new Error('Subscription billing interval is missing');

  // Use Stripe's preview when discounts or a different billing currency affect the charge.
  if ((sub.discounts && sub.discounts.length) || sub.discount || (sub.currency && sub.currency !== currency)) {
    const preview = await stripe.invoices.createPreview({ subscription: sub.id });
    if (Number.isFinite(preview.amount_due)) {
      amount = preview.amount_due;
      currency = preview.currency;
    }
  }

  let customer = typeof sub.customer === 'object' ? sub.customer : null;
  if (!customer && customerId) customer = await stripe.customers.retrieve(customerId);
  if (customer?.deleted) return skip('customer_deleted');
  const email = norm(subscriber?.email || customer?.email || sub.metadata?.customer_email);
  if (anyExcluded([customer]) || await emailExcluded(email) || await emailExcluded(norm(customer?.email))) return skip('excluded');
  if (!email) throw new Error('No recipient for CaneOS billing reminder');

  const tier = tierFromLookupKey(main.price.lookup_key) || main.price.metadata?.caneos_tier || subscriber?.tier || sub.metadata?.caneos_tier;
  const planName = PLANS[tier]?.name || 'CaneOS';
  return deliverOnce({
    key, to: email, kind, live,
    data: { planName, date: when, amount, currency, interval, intervalCount },
  });
}

export async function sendFailedPaymentEmail(event, opts = {}) {
  const obj = event.data?.object || {};
  const live = typeof event.livemode === 'boolean' ? event.livemode : getStripeMode() === 'live';
  if (mismatch(live)) return skip('mode_mismatch');
  const customerId = idOf(obj.customer);
  const subId = idOf(obj.subscription) || idOf(obj.parent?.subscription_details?.subscription);
  const metadata = obj.subscription_details?.metadata || obj.parent?.subscription_details?.metadata || {};
  const local = await findSubscriber(customerId, [obj.customer_email, metadata.customer_email]);
  if (anyExcluded([
    obj,
    typeof obj.customer === 'object' ? obj.customer : null,
    { id: subId, metadata },
  ], local.records) || await emailExcluded(norm(obj.customer_email))) return skip('excluded');

  const subscriber = local.subscriber;
  if (!subscriber) return skip('no_subscriber');
  if (subscriber.status === 'revoked') return skip('revoked');
  if (!obj.id) return skip('missing_invoice');
  if (['paid', 'void', 'uncollectible'].includes(obj.status) || obj.paid === true) return skip('invoice_closed');
  const amount = Number(obj.amount_remaining ?? obj.amount_due ?? 0);
  if (amount <= 0) return skip('nothing_due');

  const isAddon = !subId || Boolean(obj.metadata?.caneos_addon);
  if (subId && subscriber.subscription_id && subscriber.subscription_id !== subId) {
    return skip('different_subscription');
  }
  const email = norm(subscriber.email);
  if (!email) return skip('no_recipient');

  // If Stripe already collected this invoice before a delayed webhook arrived, don't notify.
  if (opts.checkCurrent && (opts.stripe || process.env.STRIPE_SECRET_KEY)) {
    const stripe = opts.stripe || createStripeClient();
    const current = await stripe.invoices.retrieve(obj.id);
    if (current?.status && ['paid', 'void', 'uncollectible'].includes(current.status)) return skip('invoice_closed');
    if (customerId) {
      const customer = typeof obj.customer === 'object' ? obj.customer : await stripe.customers.retrieve(customerId);
      if (customer?.deleted) return skip('customer_deleted');
      if (isExcludedBillingRecord(customer) || await emailExcluded(norm(customer?.email))) return skip('excluded');
    }
    if (subId) {
      const currentSub = await stripe.subscriptions.retrieve(subId);
      if (isExcludedBillingRecord(currentSub)) return skip('excluded');
    }
  }

  const attempt = obj.attempt_count ?? 1;
  const key = (live ? 'live:' : 'test:') + 'payment_failed:' + obj.id + ':' + attempt;
  return deliverOnce({
    key, to: email, kind: 'payment_failed', live,
    data: {
      planName: ADDONS[obj.metadata?.caneos_addon]?.name || PLANS[subscriber.tier]?.name || 'CaneOS',
      amount,
      currency: obj.currency || 'usd',
      nextRetry: obj.auto_advance === false ? null : (obj.next_payment_attempt || null),
      invoiceUrl: obj.hosted_invoice_url || null,
      upgrade: obj.billing_reason === 'subscription_update',
      addon: isAddon,
    },
  });
}

export async function handleAdvanceReminderEvent(event, opts = {}) {
  const obj = event.data?.object || {};
  const kind = event.type === 'customer.subscription.trial_will_end' ? 'trial_ending' : 'annual_renewal';
  if (typeof event.livemode === 'boolean' && mismatch(event.livemode)) return skip('mode_mismatch');
  const metadata = obj.subscription_details?.metadata || obj.parent?.subscription_details?.metadata || {};
  const subId = kind === 'trial_ending'
    ? obj.id
    : idOf(obj.subscription) || idOf(obj.parent?.subscription_details?.subscription)
      || (obj.lines?.data || []).map(l => idOf(l.subscription) || idOf(l.parent?.subscription_item_details?.subscription)).find(Boolean);
  const local = await findSubscriber(idOf(obj.customer), [obj.customer_email, obj.metadata?.customer_email, metadata.customer_email]);
  if (anyExcluded([obj, { id: subId, metadata }, typeof obj.customer === 'object' ? obj.customer : null], local.records)) return skip('excluded');
  if (!subId) return skip('missing_subscription');

  const stripe = opts.stripe || createStripeClient();
  const sub = await stripe.subscriptions.retrieve(subId);
  return sendAdvanceReminder(sub, kind, { ...opts, stripe, eventObject: obj });
}

export async function runScheduledBillingReminders(opts = {}) {
  const stripe = opts.stripe || createStripeClient();
  const counts = { checked: 0, sent: 0, skipped: 0, failed: 0 };
  for (const status of ['trialing', 'active', 'past_due']) {
    let startingAfter = null;
    for (;;) {
      const page = await stripe.subscriptions.list({
        status, limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      });
      for (const sub of page.data || []) {
        counts.checked++;
        try {
          const kind = sub.status === 'trialing' ? 'trial_ending' : 'annual_renewal';
          const result = await sendAdvanceReminder(sub, kind, { ...opts, stripe, scheduled: true });
          if (result.sent) counts.sent++;
          else counts.skipped++;
        } catch (err) {
          counts.failed++;
          console.error('Billing reminder failed', sub.id, err?.message || String(err));
        }
      }
      if (!page.has_more || !page.data?.length) break;
      startingAfter = page.data[page.data.length - 1].id;
    }
  }
  console.log('Billing reminders', JSON.stringify(counts));
  if (counts.failed) throw new Error(counts.failed + ' billing reminder(s) failed');
  return counts;
}

