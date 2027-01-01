import { getJSON, setJSON, deleteKey } from './store.mjs';
import { generateSubscriberKey, hashKey, keyPrefix } from './keys.mjs';
import { extractTierAndAddonsFromItems } from './plans.mjs';
import { upsertKey, revokeKey } from './playbook-push.mjs';
import { sendSetupEmail } from './email.mjs';
import { getStripeMode } from './stripe-client.mjs';

function normEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function unixToIso(sec) {
  if (!sec || !Number.isFinite(Number(sec))) return null;
  return new Date(Number(sec) * 1000).toISOString();
}

export async function getSubscriberByEmail(email) {
  const e = normEmail(email);
  if (!e) return null;
  return getJSON('subscribers', 'email:' + e);
}

export async function getSubscriberByCustomer(customerId) {
  if (!customerId) return null;
  const idx = await getJSON('subscribers', 'cust:' + customerId);
  if (!idx?.email) return null;
  return getSubscriberByEmail(idx.email);
}

export async function saveSubscriber(record) {
  const email = normEmail(record.email);
  if (!email) throw new Error('Subscriber email is required');
  const clean = {
    ...record,
    email,
    updated_at: new Date().toISOString(),
  };
  await setJSON('subscribers', 'email:' + email, clean);
  if (clean.customer_id) {
    await setJSON('subscribers', 'cust:' + clean.customer_id, { email });
  }
  return clean;
}

export async function hasPendingReveal(email) {
  const e = normEmail(email);
  if (!e) return false;
  const rec = await getJSON('pending_reveal', 'email:' + e);
  return Boolean(rec?.key);
}

export async function consumePendingReveal(email) {
  const e = normEmail(email);
  if (!e) return null;
  const rec = await getJSON('pending_reveal', 'email:' + e);
  if (!rec?.key) return null;
  await deleteKey('pending_reveal', 'email:' + e);
  return rec.key;
}

export async function rotateSubscriberKey(email, opts = {}) {
  const sub = await getSubscriberByEmail(email);
  if (!sub) return { ok: false, reason: 'not_found' };
  if (sub.status === 'revoked') return { ok: false, reason: 'revoked' };

  const oldSha = sub.key_sha256;
  const mode = opts.mode || (getStripeMode() === 'live' ? 'live' : 'test');
  const newKey = generateSubscriberKey(mode);
  const newSha = hashKey(newKey);

  const updated = await saveSubscriber({
    ...sub,
    key_sha256: newSha,
    key_prefix: keyPrefix(newKey),
    key_rotated_at: new Date().toISOString(),
  });

  // Clear any old unrevealed key since we return the new key immediately once
  await deleteKey('pending_reveal', 'email:' + updated.email);

  // Push new key upsert first, then revoke old hash
  const upsertRes = await upsertKey({
    key_sha256: newSha,
    tier: updated.tier,
    access: updated.access,
    status: updated.status,
    paid_through: updated.paid_through,
    customer_ref: updated.customer_id,
    addons: updated.addons || [],
  }, opts.pushOpts);

  let revokeRes = null;
  if (oldSha && oldSha !== newSha) {
    revokeRes = await revokeKey(oldSha, opts.pushOpts);
  }

  return {
    ok: true,
    key: newKey,
    key_sha256: newSha,
    key_prefix: updated.key_prefix,
    upsert: upsertRes,
    revoke: revokeRes,
  };
}

/**
 * Ensures a subscriber has a key issued; if newly issued, stores one-time reveal and sends setup email.
 */
async function ensureKeyAndNotify(sub, { mode, pushOpts, sendEmailNow = true } = {}) {
  let plainKey = null;
  let newlyIssued = false;

  if (!sub.key_sha256) {
    const keyMode = mode || (getStripeMode() === 'live' ? 'live' : 'test');
    plainKey = generateSubscriberKey(keyMode);
    sub.key_sha256 = hashKey(plainKey);
    sub.key_prefix = keyPrefix(plainKey);
    sub.key_issued_at = new Date().toISOString();
    newlyIssued = true;
    // Store one-time reveal copy so user can reveal it ONCE on /account/, then it is deleted
    await setJSON('pending_reveal', 'email:' + sub.email, {
      key: plainKey,
      created_at: sub.key_issued_at,
    });
  }

  const saved = await saveSubscriber(sub);

  const pushRes = await upsertKey({
    key_sha256: saved.key_sha256,
    tier: saved.tier,
    access: saved.access,
    status: saved.status,
    paid_through: saved.paid_through,
    customer_ref: saved.customer_id,
    addons: saved.addons || [],
  }, pushOpts);

  let emailRes = null;
  if (newlyIssued && sendEmailNow && plainKey) {
    emailRes = await sendSetupEmail({
      to: saved.email,
      tier: saved.tier,
      access: saved.access,
      subscriberKey: plainKey,
    });
  }

  return { subscriber: saved, newlyIssued, push: pushRes, email: emailRes };
}

/**
 * Processes a verified Stripe event object.
 */
export async function handleStripeEvent(event, opts = {}) {
  if (!event || !event.id || !event.type) {
    return { handled: false, reason: 'invalid_event' };
  }

  // Idempotency check
  const seen = await getJSON('events', event.id);
  if (seen && !opts.ignoreIdempotency) {
    return { handled: true, duplicate: true, event_id: event.id, type: event.type };
  }

  const obj = event.data?.object || {};
  let result = { handled: false, type: event.type, event_id: event.id };

  if (event.type === 'checkout.session.completed' && obj.mode === 'subscription') {
    const email = normEmail(obj.customer_details?.email || obj.customer_email);
    const customerId = typeof obj.customer === 'string' ? obj.customer : obj.customer?.id;
    const subId = typeof obj.subscription === 'string' ? obj.subscription : obj.subscription?.id;
    const tier = obj.metadata?.caneos_tier || 'individual';
    const existing = (await getSubscriberByEmail(email)) || (await getSubscriberByCustomer(customerId)) || {};
    const trialEnd = existing.trial_end || new Date(Date.now() + 14 * 86400 * 1000).toISOString();

    const sub = {
      ...existing,
      email: email || existing.email,
      customer_id: customerId || existing.customer_id,
      subscription_id: subId || existing.subscription_id,
      tier: existing.tier || tier,
      addons: existing.addons || (obj.metadata?.caneos_addons ? JSON.parse(obj.metadata.caneos_addons) : []),
      access: existing.access || 'core',
      status: existing.status || 'active',
      trial_end: trialEnd,
      paid_through: existing.paid_through || trialEnd,
      cancel_at_period_end: Boolean(existing.cancel_at_period_end),
    };

    if (sub.email) {
      const out = await ensureKeyAndNotify(sub, { mode: event.livemode ? 'live' : 'test', pushOpts: opts.pushOpts });
      result = { handled: true, type: event.type, event_id: event.id, ...out };
    }
  } else if (event.type === 'customer.subscription.created' || event.type === 'customer.subscription.updated') {
    const customerId = typeof obj.customer === 'string' ? obj.customer : obj.customer?.id;
    const email = normEmail(obj.metadata?.customer_email || obj.customer_email);
    const existing = (await getSubscriberByCustomer(customerId)) || (await getSubscriberByEmail(email)) || {};
    const items = obj.items?.data || [];
    const parsed = extractTierAndAddonsFromItems(items);
    const isTrial = obj.status === 'trialing';
    const trialEnd = unixToIso(obj.trial_end) || existing.trial_end;
    const periodEnd = unixToIso(obj.current_period_end) || trialEnd || existing.paid_through;

    let mappedStatus = 'active';
    if (obj.status === 'past_due' || obj.status === 'unpaid') mappedStatus = 'past_due';
    else if (obj.status === 'canceled') mappedStatus = 'canceled';
    else if (obj.status === 'active' || obj.status === 'trialing') mappedStatus = 'active';

    const access = existing.access === 'full'
      ? 'full'
      : (isTrial ? 'core' : (obj.status === 'active' ? 'full' : (existing.access || 'core')));

    const resolvedEmail = email || existing.email;
    if (resolvedEmail) {
      const sub = {
        ...existing,
        email: resolvedEmail,
        customer_id: customerId || existing.customer_id,
        subscription_id: obj.id || existing.subscription_id,
        tier: parsed.tier || existing.tier || 'individual',
        addons: parsed.addons.length ? parsed.addons : (existing.addons || []),
        access,
        status: mappedStatus,
        trial_end: trialEnd,
        paid_through: isTrial ? (trialEnd || periodEnd) : periodEnd,
        cancel_at_period_end: Boolean(obj.cancel_at_period_end),
        pending_downgrade_tier: obj.metadata?.pending_downgrade_tier || existing.pending_downgrade_tier || null,
      };
      const out = await ensureKeyAndNotify(sub, { mode: event.livemode ? 'live' : 'test', pushOpts: opts.pushOpts });
      result = { handled: true, type: event.type, event_id: event.id, ...out };
    }
  } else if (event.type === 'invoice.paid') {
    const customerId = typeof obj.customer === 'string' ? obj.customer : obj.customer?.id;
    const email = normEmail(obj.customer_email);
    const existing = (await getSubscriberByCustomer(customerId)) || (await getSubscriberByEmail(email));
    if (existing) {
      const amountPaid = Number(obj.amount_paid || 0);
      const linePeriodEnd = obj.lines?.data?.[0]?.period?.end;
      const periodEnd = unixToIso(linePeriodEnd) || unixToIso(obj.period_end) || existing.paid_through;
      const sub = {
        ...existing,
        status: 'active',
        access: amountPaid > 0 ? 'full' : (existing.access || 'core'),
        paid_through: periodEnd,
      };
      const out = await ensureKeyAndNotify(sub, { mode: event.livemode ? 'live' : 'test', pushOpts: opts.pushOpts });
      result = { handled: true, type: event.type, event_id: event.id, amount_paid: amountPaid, ...out };
    }
  } else if (event.type === 'invoice.payment_failed') {
    const customerId = typeof obj.customer === 'string' ? obj.customer : obj.customer?.id;
    const email = normEmail(obj.customer_email);
    const existing = (await getSubscriberByCustomer(customerId)) || (await getSubscriberByEmail(email));
    if (existing) {
      const sub = await saveSubscriber({
        ...existing,
        status: 'past_due',
      });
      const pushRes = await upsertKey({
        key_sha256: sub.key_sha256,
        tier: sub.tier,
        access: sub.access,
        status: 'past_due',
        paid_through: sub.paid_through,
        customer_ref: sub.customer_id,
        addons: sub.addons || [],
      }, opts.pushOpts);
      result = { handled: true, type: event.type, event_id: event.id, subscriber: sub, push: pushRes };
    }
  } else if (event.type === 'customer.subscription.deleted') {
    const customerId = typeof obj.customer === 'string' ? obj.customer : obj.customer?.id;
    const existing = await getSubscriberByCustomer(customerId);
    if (existing) {
      const periodEnd = unixToIso(obj.current_period_end) || existing.paid_through;
      const sub = await saveSubscriber({
        ...existing,
        status: 'canceled',
        paid_through: periodEnd,
        cancel_at_period_end: true,
      });
      const pushRes = await upsertKey({
        key_sha256: sub.key_sha256,
        tier: sub.tier,
        access: sub.access,
        status: 'canceled',
        paid_through: sub.paid_through,
        customer_ref: sub.customer_id,
        addons: sub.addons || [],
      }, opts.pushOpts);
      result = { handled: true, type: event.type, event_id: event.id, subscriber: sub, push: pushRes };
    }
  } else if (
    event.type === 'charge.refunded' ||
    event.type === 'radar.early_fraud_warning.created' ||
    event.type === 'charge.dispute.created'
  ) {
    const customerId = typeof obj.customer === 'string' ? obj.customer : obj.customer?.id;
    const existing = await getSubscriberByCustomer(customerId);
    if (existing && existing.key_sha256) {
      const sub = await saveSubscriber({
        ...existing,
        status: 'revoked',
        revoked_at: new Date().toISOString(),
        revoked_reason: event.type,
      });
      await deleteKey('pending_reveal', 'email:' + sub.email);
      const revokeRes = await revokeKey(sub.key_sha256, opts.pushOpts);
      result = { handled: true, type: event.type, event_id: event.id, subscriber: sub, revoke: revokeRes };
    }
  }

  await setJSON('events', event.id, { type: event.type, processed_at: new Date().toISOString() });
  return result;
}
