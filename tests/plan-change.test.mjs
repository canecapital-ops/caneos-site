import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyPlanChange, upgradeOptions, renewalAfterUpgrade, splitItems, periodEnd,
} from '../netlify/lib/plan-change.mjs';

const c = (tier, interval) => ({ tier, interval });

test('higher tier is an upgrade', () => {
  assert.equal(classifyPlanChange(c('individual', 'monthly'), c('entrepreneur', 'monthly')), 'upgrade');
  assert.equal(classifyPlanChange(c('family', 'monthly'), c('entrepreneur', 'monthly')), 'upgrade');
  assert.equal(classifyPlanChange(c('family', 'yearly'), c('executive', 'yearly')), 'upgrade');
});

test('monthly to annual on the same or higher tier is an upgrade', () => {
  assert.equal(classifyPlanChange(c('individual', 'monthly'), c('individual', 'yearly')), 'upgrade');
  assert.equal(classifyPlanChange(c('family', 'monthly'), c('executive', 'yearly')), 'upgrade');
});

test('lower tier or annual to monthly is a downgrade', () => {
  assert.equal(classifyPlanChange(c('entrepreneur', 'monthly'), c('family', 'monthly')), 'downgrade');
  assert.equal(classifyPlanChange(c('executive', 'yearly'), c('individual', 'yearly')), 'downgrade');
  assert.equal(classifyPlanChange(c('individual', 'yearly'), c('individual', 'monthly')), 'downgrade');
  assert.equal(classifyPlanChange(c('entrepreneur', 'yearly'), c('executive', 'monthly')), 'downgrade');
  assert.equal(classifyPlanChange(c('entrepreneur', 'monthly'), c('family', 'yearly')), 'downgrade');
});

test('same plan is not a change; unknown tier is rejected', () => {
  assert.equal(classifyPlanChange(c('family', 'monthly'), c('family', 'monthly')), 'same');
  assert.equal(classifyPlanChange(c('family', 'monthly'), c('bogus', 'monthly')), null);
});

test('upgrade options never include downgrades or the current plan', () => {
  const opts = upgradeOptions(c('family', 'monthly'));
  assert.ok(opts.some((o) => o.tier === 'entrepreneur' && o.interval === 'monthly'));
  assert.ok(opts.some((o) => o.tier === 'family' && o.interval === 'yearly'));
  assert.ok(!opts.some((o) => o.tier === 'individual'));
  assert.ok(!opts.some((o) => o.tier === 'family' && o.interval === 'monthly'));
  assert.ok(!opts.some((o) => o.interval === 'monthly' && o.tier === 'family'));
  const annual = upgradeOptions(c('entrepreneur', 'yearly'));
  assert.ok(annual.every((o) => o.interval === 'yearly' && o.tier === 'executive'));
  assert.deepEqual(upgradeOptions(c('executive', 'yearly')), []);
});

test('an upgrade restarts the billing period today', () => {
  const jan1 = Math.floor(Date.UTC(2027, 0, 1, 7, 0, 0) / 1000);
  assert.equal(new Date(renewalAfterUpgrade(jan1, 'monthly') * 1000).toISOString(), '2027-02-01T07:00:00.000Z');
  assert.equal(new Date(renewalAfterUpgrade(jan1, 'yearly') * 1000).toISOString(), '2028-01-01T07:00:00.000Z');
  const jan31 = Math.floor(Date.UTC(2027, 0, 31) / 1000);
  assert.equal(new Date(renewalAfterUpgrade(jan31, 'monthly') * 1000).toISOString(), '2027-02-28T00:00:00.000Z');
});

test('subscription items split into base plan and add-ons, with item-level periods', () => {
  const sub = {
    items: { data: [
      { id: 'si_1', quantity: 1, current_period_end: 1800000000, price: { lookup_key: 'caneos_entrepreneur_monthly', recurring: { interval: 'month' } } },
      { id: 'si_2', quantity: 1, current_period_end: 1800000000, price: { lookup_key: 'caneos_family_addon_monthly', recurring: { interval: 'month' } } },
    ] },
  };
  const { base, addons } = splitItems(sub);
  assert.equal(base.tier, 'entrepreneur');
  assert.equal(base.interval, 'monthly');
  assert.equal(addons.length, 1);
  assert.equal(addons[0].addon, 'family_addon');
  assert.equal(periodEnd(sub), 1800000000);
});
