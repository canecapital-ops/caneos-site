import Stripe from 'stripe';

export function getStripeMode() {
  const key = process.env.STRIPE_SECRET_KEY || '';
  if (key.startsWith('sk_test_') || key.startsWith('rk_test_')) return 'test';
  if (key.startsWith('sk_live_') || key.startsWith('rk_live_')) return 'live';
  return 'unconfigured';
}

export function createStripeClient(overrideKey = null) {
  const key = overrideKey || process.env.STRIPE_SECRET_KEY || '';
  if (!key) {
    throw new Error('STRIPE_SECRET_KEY is not configured');
  }
  const opts = {
    apiVersion: '2025-02-24.acacia',
  };
  if (process.env.STRIPE_API_BASE) {
    const u = new URL(process.env.STRIPE_API_BASE);
    opts.host = u.hostname;
    opts.port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
    opts.protocol = u.protocol.replace(':', '');
  }
  return new Stripe(key, opts);
}

const ALLOWED_ORIGINS = new Set([
  'https://www.os.cane.capital',
  'https://os.cane.capital',
  'https://timely-manatee-135d41.netlify.app',
]);

export function corsHeaders(req) {
  const origin = req.headers.get('origin') || '';
  let allowOrigin = 'https://www.os.cane.capital';
  if (
    ALLOWED_ORIGINS.has(origin) ||
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
  ) {
    allowOrigin = origin;
  }
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Stripe-Signature',
    'Vary': 'Origin',
  };
}

export function jsonResponse(req, status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(req),
      ...extraHeaders,
    },
  });
}

export function handleOptions(req) {
  return new Response(null, { status: 204, headers: corsHeaders(req) });
}
