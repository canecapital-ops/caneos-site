import { createStripeClient, getStripeMode, jsonResponse, handleOptions } from '../lib/stripe-client.mjs';
import { getSessionFromRequest } from '../lib/auth.mjs';
import { getSubscriberByEmail } from '../lib/subscribers.mjs';

export default async function handler(req) {
  if (req.method === 'OPTIONS') return handleOptions(req);
  if (req.method !== 'POST') return jsonResponse(req, 405, { error: 'Method not allowed' });

  if (getStripeMode() === 'unconfigured') {
    return jsonResponse(req, 503, { error: 'Billing portal is not configured yet.' });
  }

  const session = getSessionFromRequest(req);
  if (!session?.email) {
    return jsonResponse(req, 401, { error: 'Not signed in' });
  }

  const sub = await getSubscriberByEmail(session.email);
  if (!sub?.customer_id) {
    return jsonResponse(req, 404, { error: 'No Stripe customer found for this account.' });
  }

  try {
    const stripe = createStripeClient();
    const siteBase = (process.env.SITE_URL || 'https://www.os.cane.capital').replace(/\/+$/, '');
    const params = {
      customer: sub.customer_id,
      return_url: siteBase + '/account/',
    };
    if (process.env.STRIPE_PORTAL_CONFIGURATION_ID) {
      params.configuration = process.env.STRIPE_PORTAL_CONFIGURATION_ID;
    }
    const portalSession = await stripe.billingPortal.sessions.create(params);
    return jsonResponse(req, 200, { url: portalSession.url });
  } catch (err) {
    return jsonResponse(req, 500, { error: err?.message || 'Failed to open billing portal' });
  }
}

export const config = { path: '/api/portal' };
