import { createStripeClient, jsonResponse } from '../lib/stripe-client.mjs';
import { handleStripeEvent } from '../lib/subscribers.mjs';

export default async function handler(req) {
  if (req.method !== 'POST') {
    return jsonResponse(req, 405, { error: 'Method not allowed' });
  }

  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    return jsonResponse(req, 503, { error: 'STRIPE_WEBHOOK_SECRET is not configured' });
  }

  const sig = req.headers.get('stripe-signature');
  if (!sig) {
    return jsonResponse(req, 400, { error: 'Missing Stripe-Signature header' });
  }

  const rawBody = await req.text();
  let event;
  try {
    const stripe = createStripeClient();
    event = stripe.webhooks.constructEvent(rawBody, sig, webhookSecret);
  } catch (err) {
    return jsonResponse(req, 400, { error: 'Invalid webhook signature: ' + (err?.message || 'verification failed') });
  }

  try {
    const outcome = await handleStripeEvent(event, { requireBillingCountry: true, checkCurrent: event.livemode === true });
    return jsonResponse(req, 200, { received: true, ...outcome });
  } catch (err) {
    return jsonResponse(req, 500, { error: err?.message || 'Webhook processing error' });
  }
}

export const config = { path: '/api/webhook' };
