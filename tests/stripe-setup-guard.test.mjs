import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { checkStripeKeyAllowed } from '../scripts/stripe-setup.mjs';

// Placeholder strings only; no real keys are used here.
const LIVE = 'sk_live_placeholder';
const RK_LIVE = 'rk_live_placeholder';
const TEST = 'sk_test_placeholder';

test('test keys are allowed without any live flag', () => {
  assert.deepEqual(checkStripeKeyAllowed(TEST, [], {}), { ok: true, mode: 'test', reason: null });
});

test('live keys are refused by default', () => {
  for (const k of [LIVE, RK_LIVE]) {
    const r = checkStripeKeyAllowed(k, [], {});
    assert.equal(r.ok, false);
    assert.match(r.reason, /REFUSED/);
  }
});

test('live keys need BOTH the flag and the env confirmation', () => {
  assert.equal(checkStripeKeyAllowed(LIVE, ['--live'], {}).ok, false);
  assert.equal(checkStripeKeyAllowed(LIVE, [], { CANEOS_ALLOW_LIVE: '1' }).ok, false);
  assert.equal(checkStripeKeyAllowed(LIVE, ['--allow-live'], { CANEOS_ALLOW_LIVE: 'true' }).ok, false);
  assert.equal(checkStripeKeyAllowed(RK_LIVE, ['--live'], { CANEOS_ALLOW_LIVE: '0' }).ok, false);
});

test('live keys are allowed with --live and CANEOS_ALLOW_LIVE=1 (and the legacy pair)', () => {
  assert.equal(checkStripeKeyAllowed(LIVE, ['--live'], { CANEOS_ALLOW_LIVE: '1' }).ok, true);
  assert.equal(checkStripeKeyAllowed(RK_LIVE, ['--live'], { CANEOS_ALLOW_LIVE: '1' }).mode, 'live');
  assert.equal(checkStripeKeyAllowed(LIVE, ['--allow-live'], { CONFIRM_LIVE_STRIPE: 'YES' }).ok, true);
});

test('missing or unknown keys are refused', () => {
  assert.equal(checkStripeKeyAllowed('', ['--live'], { CANEOS_ALLOW_LIVE: '1' }).ok, false);
  assert.equal(checkStripeKeyAllowed('pk_live_placeholder', ['--live'], { CANEOS_ALLOW_LIVE: '1' }).ok, false);
});

test('CLI refuses a live key by default before contacting Stripe', () => {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'stripe-setup.mjs');
  const base = { ...process.env, STRIPE_SECRET_KEY: LIVE, STRIPE_API_BASE: 'http://127.0.0.1:9' };
  delete base.CANEOS_ALLOW_LIVE;
  delete base.CONFIRM_LIVE_STRIPE;
  const refused = spawnSync(process.execPath, [script], { env: base, encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /REFUSED/);
  const flagOnly = spawnSync(process.execPath, [script, '--live'], { env: base, encoding: 'utf8' });
  assert.equal(flagOnly.status, 1);
  assert.match(flagOnly.stderr, /REFUSED/);
  const envOnly = spawnSync(process.execPath, [script], { env: { ...base, CANEOS_ALLOW_LIVE: '1' }, encoding: 'utf8' });
  assert.equal(envOnly.status, 1);
  assert.match(envOnly.stderr, /REFUSED/);
});
