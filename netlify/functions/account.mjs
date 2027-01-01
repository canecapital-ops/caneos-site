import { jsonResponse, handleOptions } from '../lib/stripe-client.mjs';
import { getSessionFromRequest } from '../lib/auth.mjs';
import { getSubscriberByEmail, hasPendingReveal } from '../lib/subscribers.mjs';
import { PLANS } from '../lib/plans.mjs';

export default async function handler(req) {
  if (req.method === 'OPTIONS') return handleOptions(req);
  if (req.method !== 'GET') return jsonResponse(req, 405, { error: 'Method not allowed' });

  const session = getSessionFromRequest(req);
  if (!session?.email) {
    return jsonResponse(req, 200, { signed_in: false });
  }

  const sub = await getSubscriberByEmail(session.email);
  if (!sub) {
    return jsonResponse(req, 200, { signed_in: true, has_subscription: false, email: session.email });
  }

  const planDef = PLANS[sub.tier] || PLANS.individual;
  const unrevealed = await hasPendingReveal(sub.email);

  return jsonResponse(req, 200, {
    signed_in: true,
    has_subscription: true,
    email: sub.email,
    tier: sub.tier,
    plan_name: planDef.name,
    seats: planDef.seats,
    addons: sub.addons || [],
    status: sub.status,
    access: sub.access,
    trial_end: sub.trial_end || null,
    paid_through: sub.paid_through || null,
    cancel_at_period_end: Boolean(sub.cancel_at_period_end),
    pending_downgrade_tier: sub.pending_downgrade_tier || null,
    key_prefix: sub.key_prefix || 'cos_••••',
    key_hash_short: sub.key_sha256 ? sub.key_sha256.slice(0, 12) + '…' : null,
    has_unrevealed_key: unrevealed,
    can_manage_billing: Boolean(sub.customer_id),
  });
}

export const config = { path: '/api/account' };
