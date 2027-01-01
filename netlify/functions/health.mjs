import { getStripeMode, jsonResponse, handleOptions } from '../lib/stripe-client.mjs';
import { storeHealthCheck } from '../lib/store.mjs';

export default async function handler(req) {
  if (req.method === 'OPTIONS') return handleOptions(req);
  if (req.method !== 'GET') return jsonResponse(req, 405, { error: 'Method not allowed' });

  const stripeMode = getStripeMode();
  const store = await storeHealthCheck();
  const updateServerConfigured = Boolean(process.env.CANEOS_UPDATE_BASE && process.env.CANEOS_ADMIN_SECRET);
  const emailProvider = (process.env.EMAIL_PROVIDER || 'test').toLowerCase();

  return jsonResponse(req, store.ok ? 200 : 503, {
    ok: store.ok,
    service: 'caneos-api',
    stripe_mode: stripeMode,
    stripe_configured: stripeMode !== 'unconfigured',
    blobs_ok: store.ok,
    store_mode: store.mode,
    update_server_configured: updateServerConfigured,
    email_provider: emailProvider,
    timestamp: new Date().toISOString(),
  });
}

export const config = { path: '/api/health' };
