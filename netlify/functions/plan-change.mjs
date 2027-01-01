import { createStripeClient, getStripeMode, jsonResponse, handleOptions } from '../lib/stripe-client.mjs';
import { getSessionFromRequest } from '../lib/auth.mjs';
import { getSubscriberByEmail, saveSubscriber } from '../lib/subscribers.mjs';
import { PLANS } from '../lib/plans.mjs';
import {
  listPlanOptions, previewPlanChange, applyPlanChange, cancelScheduledChange, PlanChangeError,
} from '../lib/plan-change-service.mjs';

const ALLOWED_ORIGINS = new Set([
  'https://www.os.cane.capital',
  'https://os.cane.capital',
  'https://timely-manatee-135d41.netlify.app',
]);

function parseRequest(params) {
  const action = params.get('action');
  if (action === 'cancel_scheduled') return { action };
  const addon = params.get('addon');
  if (addon) return { addon: addon.toLowerCase(), quantity: params.get('quantity') || 1 };
  const tier = params.get('tier');
  if (tier) return { tier: tier.toLowerCase(), interval: params.get('interval') ? params.get('interval').toLowerCase() : undefined };
  return null;
}

async function resolveSubscriptionId(stripe, sub) {
  if (sub.subscription_id) return sub.subscription_id;
  if (!sub.customer_id) return null;
  const list = await stripe.subscriptions.list({ customer: sub.customer_id, status: 'all', limit: 10 });
  const live = list.data.find((s) => ['active', 'trialing', 'past_due'].includes(s.status));
  return live?.id || null;
}

export default async function handler(req) {
  if (req.method === 'OPTIONS') return handleOptions(req);
  if (!['GET', 'POST', 'DELETE'].includes(req.method)) return jsonResponse(req, 405, { error: 'Method not allowed' });
  if (getStripeMode() === 'unconfigured') return jsonResponse(req, 503, { error: 'Billing is not configured yet.' });

  const session = getSessionFromRequest(req);
  if (!session?.email) return jsonResponse(req, 401, { error: 'Not signed in' });

  if (req.method !== 'GET') {
    const origin = req.headers.get('origin');
    if (origin && !ALLOWED_ORIGINS.has(origin) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      return jsonResponse(req, 403, { error: 'Origin not allowed' });
    }
  }

  const sub = await getSubscriberByEmail(session.email);
  if (!sub?.customer_id) return jsonResponse(req, 404, { error: 'No subscription found for this account.' });

  const stripe = createStripeClient();
  const subscriptionId = await resolveSubscriptionId(stripe, sub);
  if (!subscriptionId) return jsonResponse(req, 404, { error: 'No subscription found for this account.' });

  try {
    if (req.method === 'GET') {
      const url = new URL(req.url);
      const request = parseRequest(url.searchParams);
      if (!request) return jsonResponse(req, 200, await listPlanOptions(stripe, subscriptionId));
      if (request.action) return jsonResponse(req, 400, { error: 'Use POST to cancel a scheduled change.' });
      return jsonResponse(req, 200, await previewPlanChange(stripe, subscriptionId, request));
    }

    let body = {};
    try { body = await req.json(); } catch { body = {}; }
    if (req.method === 'DELETE' || body.action === 'cancel_scheduled') {
      return jsonResponse(req, 200, await cancelScheduledChange(stripe, subscriptionId));
    }
    const params = new URLSearchParams();
    for (const k of ['tier', 'interval', 'addon', 'quantity']) if (body[k] !== undefined && body[k] !== null) params.set(k, String(body[k]));
    const request = parseRequest(params);
    if (!request) return jsonResponse(req, 400, { error: 'Choose a plan or add-on.' });
    if (body.preview) return jsonResponse(req, 200, await previewPlanChange(stripe, subscriptionId, request));

    const result = await applyPlanChange(stripe, subscriptionId, request);
    if (result.applied && result.current?.tier && PLANS[result.current.tier]) {
      // Keep the stored subscriber tier in sync immediately; the webhook confirms it.
      await saveSubscriber({ ...sub, tier: result.current.tier, subscription_id: subscriptionId }).catch(() => {});
    }
    return jsonResponse(req, result.applied ? 200 : 402, result);
  } catch (err) {
    if (err instanceof PlanChangeError) return jsonResponse(req, err.status, { error: err.message, code: err.code });
    return jsonResponse(req, 500, { error: err?.message || 'Plan change failed' });
  }
}

export const config = { path: '/api/plan-change' };
