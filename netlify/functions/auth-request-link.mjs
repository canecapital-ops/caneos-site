import { jsonResponse, handleOptions } from '../lib/stripe-client.mjs';
import { createMagicLinkToken } from '../lib/auth.mjs';
import { getSubscriberByEmail } from '../lib/subscribers.mjs';
import { sendMagicLinkEmail } from '../lib/email.mjs';

export default async function handler(req) {
  if (req.method === 'OPTIONS') return handleOptions(req);
  if (req.method !== 'POST') return jsonResponse(req, 405, { error: 'Method not allowed' });

  let body;
  try {
    body = await req.json();
  } catch {
    return jsonResponse(req, 400, { error: 'Invalid JSON body' });
  }

  const email = String(body.email || '').trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return jsonResponse(req, 400, { error: 'Please enter a valid email address.' });
  }

  const sub = await getSubscriberByEmail(email);
  if (sub) {
    const { rawToken } = await createMagicLinkToken(email);
    const siteBase = (process.env.SITE_URL || 'https://www.os.cane.capital').replace(/\/+$/, '');
    const magicUrl = siteBase + '/account/?token=' + encodeURIComponent(rawToken);
    await sendMagicLinkEmail({ to: email, magicUrl, expiresMinutes: 15 });
  }

  // Always return generic success to avoid email enumeration
  return jsonResponse(req, 200, {
    ok: true,
    message: 'If an account exists for that email, a one-time Sign-In link has been sent. It expires in 15 minutes.',
  });
}

export const config = { path: '/api/auth/request-link' };
