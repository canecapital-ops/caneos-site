// Internal monitoring records are never customers, revenue, or cleanup targets.
// Complimentary family (comp) records are internal too: never customers, revenue, or cleanup targets.
import { isCompRecord } from './comp.mjs';

export function isInternalRecord(record, storageKey = '') {
  return isMonitoringRecord(record, storageKey) || isCompRecord(record, storageKey);
}
const decode = (key = '') => {
  const k = String(key);
  return k.startsWith('encoded:') ? Buffer.from(k.slice(8), 'hex').toString('utf8') : k;
};
const reserved = (v) => typeof v === 'string' && /^(?:sub_)?monitoring_/.test(v);
const monitoringEmail = (v) => typeof v === 'string' && v.toLowerCase().endsWith('@monitoring.caneos.invalid');

export function isMonitoringRecord(record, storageKey = '') {
  const k = decode(storageKey).replace(/^(email|cust):/, '');
  if (reserved(k) || monitoringEmail(k)) return true;
  if (!record || typeof record !== 'object') return false;
  const metadata = record.metadata || {};
  return record.monitoring === true
    || record.internal === true && reserved(record.customer_ref)
    || metadata.caneos_monitoring === 'true'
    || [record.customer_id, record.customer_ref, record.customer, record.subscription_id, record.subscription,
        record.id, metadata.customer_id].some(reserved)
    || [record.email, record.customer_email, record.customer_details?.email, record.receipt_email].some(monitoringEmail);
}

// Records may be plain values or { key, value } entries from a Blob listing.
function entries(list = []) {
  return list.map((r) => r && Object.prototype.hasOwnProperty.call(r, 'value') && Object.prototype.hasOwnProperty.call(r, 'key')
    ? { key: decode(r.key), value: r.value }
    : { key: '', value: r });
}

export function countStoredSubscribers({ subscribers = [], keys = [] } = {}) {
  const s = entries(subscribers);
  const k = entries(keys);
  const subscriberRecords = s.filter(r => !r.key.startsWith('cust:') && r.value && (r.key.startsWith('email:') || r.value.email));
  const monitoring = [
    ...subscriberRecords.filter(r => isInternalRecord(r.value, r.key)),
    ...k.filter(r => isInternalRecord(r.value, r.key)),
    ...s.filter(r => r.key.startsWith('cust:') && isInternalRecord(r.value, r.key)),
  ].map(r => r.value || {});
  const refs = new Set(monitoring.flatMap(v => [v.customer_id, v.customer_ref]).filter(Boolean));
  const emails = new Set(monitoring.map(v => v.email).filter(Boolean));
  const hashes = new Set(monitoring.map(v => v.key_sha256).filter(Boolean));
  const excluded = (r) => isInternalRecord(r.value, r.key)
    || [r.value?.customer_id, r.value?.customer_ref].some(x => x && refs.has(x))
    || (r.value?.email && emails.has(r.value.email))
    || (r.value?.key_sha256 && hashes.has(r.value.key_sha256));
  const customers = subscriberRecords.filter(r => !excluded(r) && r.value.test_seed !== true);
  const customerKeys = k.filter(r => r.value && !excluded(r) && r.value.test_seed !== true);
  return {
    subscribers: customers.length,
    active_subscribers: customers.filter(r => ['active', 'trialing'].includes(r.value.status)).length,
    keys: customerKeys.length,
    excluded_monitoring_subscribers: subscriberRecords.filter(excluded).length,
    excluded_monitoring_keys: k.filter(excluded).length,
  };
}

const idOf = (v) => typeof v === 'string' ? v : v?.id || null;

// CaneOS-only Stripe summary. Sponsorships and other products on the shared account are excluded.
export function summarizeCaneOSRevenue({ subscriptions = [], invoices = [], priceIds = [] } = {}) {
  const prices = new Set(priceIds);
  const isCaneLine = (x) => {
    const price = x?.price || x?.pricing?.price_details?.price;
    return prices.has(idOf(price)) || String(price?.lookup_key || x?.plan?.lookup_key || '').startsWith('caneos_')
      || prices.has(x?.pricing?.price_details?.price);
  };
  const markedSubs = new Set(subscriptions.filter(s => isMonitoringRecord(s)).map(s => s.id));
  const realSubs = subscriptions.filter(s => !isMonitoringRecord(s) && (s.items?.data || []).some(isCaneLine));
  const subIds = new Set(realSubs.map(s => s.id));
  const paid = invoices.filter(inv => {
    const sid = idOf(inv.subscription) || idOf(inv.parent?.subscription_details?.subscription)
      || (inv.lines?.data || []).map(l => idOf(l.subscription) || idOf(l.parent?.subscription_item_details?.subscription)).find(Boolean);
    const subMeta = inv.subscription_details?.metadata || inv.parent?.subscription_details?.metadata || {};
    if (isMonitoringRecord(inv) || isMonitoringRecord({ metadata: subMeta }) || reserved(sid) || markedSubs.has(sid)) return false;
    if (!(Number(inv.amount_paid) > 0)) return false;
    return subIds.has(sid) || (inv.lines?.data || []).some(isCaneLine);
  }).sort((a, b) => (a.status_transitions?.paid_at || a.created || 0) - (b.status_transitions?.paid_at || b.created || 0));
  const revenue = {};
  for (const inv of paid) {
    const currency = inv.currency || 'usd';
    revenue[currency] = (revenue[currency] || 0) + Number(inv.amount_paid);
  }
  const first = paid[0];
  return {
    subscriptions: realSubs.length,
    customers: new Set(realSubs.map(s => idOf(s.customer)).filter(Boolean)).size,
    paid_invoices: paid.length,
    paid_revenue_minor: revenue,
    first_conversion: first ? {
      invoice: first.id,
      paid_at: new Date((first.status_transitions?.paid_at || first.created) * 1000).toISOString(),
      amount_paid: first.amount_paid,
      currency: first.currency,
    } : null,
  };
}
