// Master Pricing v2 — source of truth: /workspace/playbook/DECISIONS.md
export const ALLOWED_COUNTRIES = ['US', 'CA', 'GB', 'AU', 'NZ'];

// GB remains blocked for live payments until UK VAT registration is complete.
// Test mode still allows GB so tax and checkout can be tested.
export function isBillingCountryAllowed(country, live = false) {
  const c = String(country || '').toUpperCase();
  if (!ALLOWED_COUNTRIES.includes(c)) return false;
  if (live && c === 'GB') return false;
  return true;
}

export const PLANS = {
  individual: {
    tier: 'individual',
    name: 'CaneOS Individual',
    seats: '1 adult',
    monthlyCents: 2900,
    yearlyCents: 29900,
    lookupKeys: {
      monthly: 'caneos_individual_monthly',
      yearly: 'caneos_individual_yearly',
    },
  },
  family: {
    tier: 'family',
    name: 'CaneOS Family',
    seats: 'Up to 6 adults',
    monthlyCents: 4900,
    yearlyCents: 49900,
    lookupKeys: {
      monthly: 'caneos_family_monthly',
      yearly: 'caneos_family_yearly',
    },
  },
  entrepreneur: {
    tier: 'entrepreneur',
    name: 'CaneOS Entrepreneur',
    seats: '1 founder (personal + business)',
    monthlyCents: 9900,
    yearlyCents: 99900,
    lookupKeys: {
      monthly: 'caneos_entrepreneur_monthly',
      yearly: 'caneos_entrepreneur_yearly',
    },
  },
  executive: {
    tier: 'executive',
    name: 'CaneOS Executive',
    seats: 'Up to 10 seats',
    monthlyCents: 99900,
    yearlyCents: 999900,
    lookupKeys: {
      monthly: 'caneos_executive_monthly',
      yearly: 'caneos_executive_yearly',
    },
  },
};

export const ADDONS = {
  family_addon: {
    id: 'family_addon',
    name: 'CaneOS Family Add-on',
    allowedTiers: ['entrepreneur'],
    monthlyCents: 2900,
    yearlyCents: 29900,
    lookupKeys: {
      monthly: 'caneos_family_addon_monthly',
      yearly: 'caneos_family_addon_yearly',
    },
  },
  extra_seat: {
    id: 'extra_seat',
    name: 'CaneOS Extra Executive Seat',
    allowedTiers: ['executive'],
    monthlyCents: 9900,
    yearlyCents: 99900,
    lookupKeys: {
      monthly: 'caneos_executive_seat_monthly',
      yearly: 'caneos_executive_seat_yearly',
    },
  },
};

export const TRIAL_PERIOD_DAYS = 14;

export function lookupKeyForPlan(tier, interval) {
  const plan = PLANS[tier];
  if (!plan) return null;
  if (interval !== 'monthly' && interval !== 'yearly') return null;
  return plan.lookupKeys[interval];
}

export function lookupKeyForAddon(addonId, interval) {
  const addon = ADDONS[addonId];
  if (!addon) return null;
  if (interval !== 'monthly' && interval !== 'yearly') return null;
  return addon.lookupKeys[interval];
}

export function tierFromLookupKey(lookupKey) {
  if (!lookupKey) return null;
  for (const plan of Object.values(PLANS)) {
    if (plan.lookupKeys.monthly === lookupKey || plan.lookupKeys.yearly === lookupKey) {
      return plan.tier;
    }
  }
  return null;
}

export function addonFromLookupKey(lookupKey) {
  if (!lookupKey) return null;
  for (const addon of Object.values(ADDONS)) {
    if (addon.lookupKeys.monthly === lookupKey || addon.lookupKeys.yearly === lookupKey) {
      return addon.id;
    }
  }
  return null;
}

export function extractTierAndAddonsFromItems(items = []) {
  let tier = null;
  const addons = [];
  for (const item of items) {
    const lk = item?.price?.lookup_key || item?.plan?.lookup_key || item?.price?.metadata?.lookup_key;
    const metaTier = item?.price?.metadata?.caneos_tier;
    const metaAddon = item?.price?.metadata?.caneos_addon;
    const t = tierFromLookupKey(lk) || metaTier;
    const a = addonFromLookupKey(lk) || metaAddon;
    if (t && PLANS[t]) tier = t;
    if (a && ADDONS[a]) {
      addons.push({ id: a, quantity: item?.quantity || 1 });
    }
  }
  return { tier: tier || 'individual', addons };
}
