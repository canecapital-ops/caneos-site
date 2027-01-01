import crypto from 'node:crypto';
import verify, { clearVerifyRateLimits } from '../netlify/functions/key-verify.mjs';
import { handleStripeEvent, getSubscriberByEmail } from '../netlify/lib/subscribers.mjs';

export async function callVerify(hash, auth = 'Bearer ' + process.env.CANEOS_KEY_VERIFY_SECRET) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth !== null) headers.Authorization = auth;
  const res = await verify(new Request('http://localhost/api/key/verify', {
    method: 'POST', headers,
    body: JSON.stringify(typeof hash === 'string' ? { key_sha256: hash } : hash),
  }), { ip: '127.0.0.1' });
  return { http: res.status, body: await res.json(), cache: res.headers.get('cache-control') };
}

// Build fixture subscribers through the same event handler the Stripe webhook uses.
// sendEvent lets the E2E runner deliver these as signed webhook requests.
export async function runVerifyScenarios(sendEvent = async (e) => handleStripeEvent(e)) {
  clearVerifyRateLimits();
  const now = Math.floor(Date.now() / 1000);
  let seq = 0;
  const out = [];
  const add = (id, name, pass, r) => out.push({ id, name, pass, evidence: { http: r.http, ...r.body, cache_control: r.cache } });

  const ev = async (type, object) => {
    const r = await sendEvent({ id: 'evt_verify_' + crypto.randomBytes(8).toString('hex'), type, livemode: false, data: { object } });
    const status = r?.httpStatus ?? r?.status;
    if (typeof status === 'number' && status !== 200) throw new Error('Fixture webhook failed: ' + status);
    return r;
  };

  async function fixture(options = {}) {
    seq++;
    const suffix = crypto.randomBytes(4).toString('hex');
    const customer = 'cus_verify_' + suffix;
    const email = 'verify-' + seq + '-' + suffix + '@example.com';
    const end = options.end || now + 14 * 86400;
    const customerEvent = { customer, customer_email: email };
    await ev('customer.subscription.created', {
      id: 'sub_verify_' + suffix, customer, status: 'trialing', trial_end: end, current_period_end: end,
      metadata: { customer_email: email },
      items: { data: [{ price: { lookup_key: options.full ? 'caneos_entrepreneur_monthly' : 'caneos_individual_monthly' }, quantity: 1 }] },
    });
    if (options.full) {
      await ev('invoice.paid', { ...customerEvent, id: 'in_verify_' + suffix, amount_paid: 9900, lines: { data: [{ period: { end } }] } });
    }
    const sub = await getSubscriberByEmail(email);
    if (!sub?.key_sha256) throw new Error('Fixture did not create a subscriber key');
    return { customer, email, end, hash: sub.key_sha256, customerEvent };
  }

  let f = await fixture();
  let r = await callVerify(f.hash);
  add('verify_trialing_core', 'Verify trialing key (valid, core)', r.http === 200 && r.body.valid === true && r.body.access === 'core' && r.body.status === 'trialing' && r.cache === 'private, max-age=300', r);

  f = await fixture({ full: true });
  r = await callVerify(f.hash);
  add('verify_active_full', 'Verify active paid key (valid, full)', r.http === 200 && r.body.valid === true && r.body.access === 'full' && r.body.status === 'active' && r.body.plan === 'entrepreneur', r);
  const activeHash = f.hash;

  f = await fixture();
  await ev('invoice.payment_failed', { ...f.customerEvent, id: 'in_failed', amount_due: 2900 });
  r = await callVerify(f.hash);
  add('verify_past_due', 'Verify past_due key (invalid)', r.http === 200 && r.body.valid === false && r.body.status === 'past_due' && r.body.last_paid_through === new Date(f.end * 1000).toISOString(), r);

  f = await fixture({ full: true, end: now - 86400 });
  await ev('customer.subscription.deleted', { customer: f.customer, status: 'canceled', current_period_end: f.end });
  r = await callVerify(f.hash);
  add('verify_canceled', 'Verify canceled key after period end (invalid)', r.http === 200 && r.body.valid === false && r.body.status === 'canceled' && Boolean(r.body.last_paid_through), r);

  f = await fixture({ full: true });
  await ev('charge.refunded', { customer: f.customer, refunded: true });
  r = await callVerify(f.hash);
  add('verify_revoked', 'Verify revoked key (invalid)', r.http === 200 && r.body.valid === false && r.body.status === 'revoked', r);

  r = await callVerify(crypto.randomBytes(32).toString('hex'));
  add('verify_unknown', 'Verify unknown hash (invalid, unknown)', r.http === 200 && r.body.valid === false && r.body.status === 'unknown', r);

  const none = await callVerify(activeHash, null);
  const wrong = await callVerify(activeHash, 'Bearer incorrect');
  add('verify_bad_auth', 'Verify rejects missing and wrong authorization (401)', none.http === 401 && wrong.http === 401, { http: none.http, body: { wrong_auth_http: wrong.http }, cache: none.cache });

  const bad = await callVerify('ABC');
  add('verify_bad_input', 'Verify rejects malformed hash (400)', bad.http === 400, bad);
  return out;
}
