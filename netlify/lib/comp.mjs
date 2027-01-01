// Complimentary ("comp") CaneOS access for Alan Knitowski's approved family members.
// Source of truth for names: /workspace/playbook/caneos-comp-accounts.md (only Alan can add or remove names).
// Comp records are issued directly by Cane Capital, never through Stripe Checkout. They have no Stripe
// customer or subscription, never expire, and are never customers or revenue.
export const COMP_TIER = 'executive'; // highest tier: includes every feature of the lower plans
export const COMP_EMAIL_DOMAIN = '@comp.caneos.invalid';
export const COMP_PEOPLE = ['kane', 'dani', 'chloe', 'zach', 'skylar', 'sage'];

const decode = (key = '') => {
  const k = String(key);
  return k.startsWith('encoded:') ? Buffer.from(k.slice(8), 'hex').toString('utf8') : k;
};
const reserved = (v) => typeof v === 'string' && /^(?:sub_)?comp_/.test(v);
const compEmail = (v) => typeof v === 'string' && v.toLowerCase().endsWith(COMP_EMAIL_DOMAIN);

export function isCompRecord(record, storageKey = '') {
  const k = decode(storageKey).replace(/^(email|cust):/, '');
  if (reserved(k) || compEmail(k)) return true;
  if (!record || typeof record !== 'object') return false;
  return record.comp === true
    || [record.customer_id, record.customer_ref, record.subscription_id, record.id].some(reserved)
    || compEmail(record.email);
}

export function compEmailFor(name) {
  return String(name).toLowerCase() + COMP_EMAIL_DOMAIN;
}

// Key-store record for a comp key. paid_through is null: evaluateKey treats comp as never expiring.
export function compKeyRecord({ key_sha256, name, status = 'active', now = new Date().toISOString() }) {
  return {
    key_sha256,
    tier: COMP_TIER,
    access: 'full',
    status,
    paid_through: null,
    addons: [],
    customer_ref: 'comp_' + name,
    comp: true,
    internal: true,
    comp_name: name,
    updated_at: now,
  };
}

export function compSubscriberRecord({ key_sha256, key_prefix, name, status = 'active', now = new Date().toISOString() }) {
  return {
    email: compEmailFor(name),
    comp_name: name,
    comp: true,
    internal: true,
    purpose: 'Complimentary CaneOS family access approved by Alan Knitowski; not a customer or revenue',
    customer_id: null,
    subscription_id: null,
    tier: COMP_TIER,
    access: 'full',
    status,
    stripe_status: null,
    trial_end: null,
    paid_through: null,
    cancel_at_period_end: false,
    addons: [],
    key_sha256,
    key_prefix,
    key_issued_at: now,
    created_at: now,
    updated_at: now,
  };
}
