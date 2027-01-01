export const UTM_FIELDS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];
// Ad click ids (Google, Microsoft, Meta, X). Stripe metadata values are limited to 500 characters.
export const CLICK_ID_FIELDS = ['gclid', 'msclkid', 'fbclid', 'twclid'];
export const METADATA_VALUE_MAX = 500;
const TTL = 30 * 24 * 60 * 60 * 1000;
const CLOCK_SKEW = 24 * 60 * 60 * 1000;

// Returns only valid attribution metadata. Invalid fields are dropped without blocking checkout.
export function validateAttribution(input, { now = Date.now(), checkExpiry = true } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out = {};
  for (const field of UTM_FIELDS) {
    const v = input[field];
    if (typeof v === 'string' && /^[A-Za-z0-9_.-]{1,100}$/.test(v)) out[field] = v;
  }
  for (const field of CLICK_ID_FIELDS) {
    const v = input[field];
    if (typeof v === 'string' && v.length >= 1 && v.length <= METADATA_VALUE_MAX && /^[A-Za-z0-9_.\-~]+$/.test(v)) out[field] = v;
  }
  if (Object.keys(out).length === 0) return {};

  if (typeof input.landing_path === 'string') {
    const p = input.landing_path;
    if (p.length <= 200 && /^\/(?!\/)[A-Za-z0-9_./~%-]*$/.test(p)) out.landing_path = p;
  }
  if (typeof input.first_touch_at === 'string' &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(input.first_touch_at)) {
    const t = Date.parse(input.first_touch_at);
    if (Number.isFinite(t)) {
      if (checkExpiry && (now - t >= TTL || t - now > CLOCK_SKEW)) return {};
      out.first_touch_at = new Date(t).toISOString();
    }
  }
  return out;
}

export function attributionFromBody(body) {
  if (!body || typeof body !== 'object') return {};
  return validateAttribution(body.attribution && typeof body.attribution === 'object' ? body.attribution : body);
}

// Preserve the subscriber's first recorded attribution across later or out-of-order events.
export function withAttribution(sub, existing, metadata) {
  if (existing?.attribution) return sub;
  const a = validateAttribution(metadata, { checkExpiry: false });
  if (Object.keys(a).length === 0) return sub;
  if (typeof metadata.attribution_id === 'string' && /^attr_[a-f0-9]{16}$/.test(metadata.attribution_id)) {
    a.attribution_id = metadata.attribution_id;
  }
  return { ...sub, attribution: a };
}
