/* CaneOS first-touch campaign attribution. Stores sanitized UTM values for 30 days. */
(function (root) {
  'use strict';
  var KEY = 'caneos_attribution_v1';
  var DAYS = 30;
  var TTL = DAYS * 24 * 60 * 60 * 1000;
  var FIELDS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];

  function clean(v) {
    if (typeof v !== 'string') return '';
    return v.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 100);
  }
  function cleanPath(p) {
    if (typeof p !== 'string' || p.charAt(0) !== '/') return '/';
    p = p.split(/[?#]/)[0].replace(/[^A-Za-z0-9_./~%-]/g, '').slice(0, 200);
    if (p.charAt(0) !== '/' || p.charAt(1) === '/') return '/';
    return p;
  }
  function normalize(obj, now) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    var out = {};
    var found = false;
    for (var i = 0; i < FIELDS.length; i++) {
      var v = clean(obj[FIELDS[i]]);
      if (v) { out[FIELDS[i]] = v; found = true; }
    }
    if (!found) return null;
    var t = typeof obj.first_touch_at === 'string' ? Date.parse(obj.first_touch_at) : NaN;
    if (!isFinite(t) || now - t >= TTL || t - now > TTL) return null;
    out.landing_path = cleanPath(obj.landing_path);
    out.first_touch_at = new Date(t).toISOString();
    return out;
  }
  function parse(s, now) {
    try { return s ? normalize(JSON.parse(s), now) : null; } catch (e) { return null; }
  }
  function readLocal(w, now) {
    try { return parse(w.localStorage.getItem(KEY), now); } catch (e) { return null; }
  }
  function readCookie(w, now) {
    try {
      var parts = String(w.document.cookie || '').split(';');
      for (var i = 0; i < parts.length; i++) {
        var p = parts[i].trim();
        if (p.indexOf(KEY + '=') === 0) return parse(decodeURIComponent(p.slice(KEY.length + 1)), now);
      }
    } catch (e) { /* cookies unavailable */ }
    return null;
  }
  function write(w, data, now) {
    var raw = JSON.stringify(data);
    try {
      w.localStorage.setItem(KEY, raw);
      if (w.localStorage.getItem(KEY) !== raw) throw new Error('localStorage not persisted');
      return;
    } catch (e) { /* fall back to first-party cookie */ }
    try {
      var remaining = Math.max(1, Math.floor((Date.parse(data.first_touch_at) + TTL - now) / 1000));
      w.document.cookie = KEY + '=' + encodeURIComponent(raw) + '; Max-Age=' + remaining + '; Path=/; SameSite=Lax' +
        (w.location.protocol === 'https:' ? '; Secure' : '');
    } catch (e2) { /* storage unavailable */ }
  }
  function capture(w, now) {
    if (typeof now !== 'number') now = Date.now();
    var existing = readLocal(w, now) || readCookie(w, now);
    if (existing) return existing;
    var params;
    try { params = new URLSearchParams(w.location.search || ''); } catch (e) { return null; }
    var data = {};
    var found = false;
    for (var i = 0; i < FIELDS.length; i++) {
      var v = clean(params.get(FIELDS[i]));
      if (v) { data[FIELDS[i]] = v; found = true; }
    }
    if (!found) {
      memory = null;
      return null;
    }
    data.landing_path = cleanPath(w.location.pathname);
    data.first_touch_at = new Date(now).toISOString();
    write(w, data, now);
    return data;
  }
  // Keep attribution for the current page if all browser storage is blocked.
  var memory = null;
  function run() {
    var now = Date.now();
    var saved = normalize(memory, now);
    try {
      var existing = readLocal(root, now) || readCookie(root, now);
      if (existing) { memory = existing; return existing; }
      if (saved) return saved;
      memory = capture(root, now);
    } catch (e) { /* never break the page */ }
    return memory;
  }

  // Paid-ads attribution for this browser session: UTMs plus ad click ids from the landing URL.
  // Stored in sessionStorage (first-party cookie fallback) and merged into get() for Stripe Checkout metadata.
  var ADS_KEY = 'caneos_ads_attribution_v1';
  var CLICK_IDS = ['gclid', 'msclkid', 'fbclid', 'twclid'];
  function cleanClick(v) {
    if (typeof v !== 'string') return '';
    return v.replace(/[^A-Za-z0-9_.\-~]/g, '').slice(0, 500);
  }
  function cleanAds(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    var out = {};
    var found = false;
    for (var i = 0; i < FIELDS.length; i++) {
      var v = clean(obj[FIELDS[i]]);
      if (v) { out[FIELDS[i]] = v; found = true; }
    }
    for (var j = 0; j < CLICK_IDS.length; j++) {
      var c = cleanClick(obj[CLICK_IDS[j]]);
      if (c) { out[CLICK_IDS[j]] = c; found = true; }
    }
    if (!found) return null;
    if (typeof obj.landing_path === 'string') out.landing_path = cleanPath(obj.landing_path);
    return out;
  }
  function readAds(w) {
    try {
      if (!w.sessionStorage) throw new Error('no sessionStorage');
      var s = w.sessionStorage.getItem(ADS_KEY);
      if (s) { var p = cleanAds(JSON.parse(s)); if (p) return p; }
    } catch (e) { /* sessionStorage unavailable */ }
    try {
      var parts = String(w.document.cookie || '').split(';');
      for (var i = 0; i < parts.length; i++) {
        var p2 = parts[i].trim();
        if (p2.indexOf(ADS_KEY + '=') === 0) return cleanAds(JSON.parse(decodeURIComponent(p2.slice(ADS_KEY.length + 1))));
      }
    } catch (e2) { /* cookies unavailable */ }
    return null;
  }
  function writeAds(w, data) {
    var raw = JSON.stringify(data);
    try {
      if (!w.sessionStorage) { adsMemory = data; return; }
      w.sessionStorage.setItem(ADS_KEY, raw);
      if (w.sessionStorage.getItem(ADS_KEY) === raw) return;
    } catch (e) { /* fall back to session cookie */ }
    try {
      w.document.cookie = ADS_KEY + '=' + encodeURIComponent(raw) + '; Path=/; SameSite=Lax' +
        (w.location.protocol === 'https:' ? '; Secure' : '');
    } catch (e2) { /* storage unavailable */ }
  }
  var adsMemory = null;
  function captureAds(w) {
    var params;
    try { params = new URLSearchParams(w.location.search || ''); } catch (e) { return readAds(w) || adsMemory; }
    var fromUrl = {};
    var i;
    for (i = 0; i < FIELDS.length; i++) { var v = clean(params.get(FIELDS[i])); if (v) fromUrl[FIELDS[i]] = v; }
    for (i = 0; i < CLICK_IDS.length; i++) { var c = cleanClick(params.get(CLICK_IDS[i])); if (c) fromUrl[CLICK_IDS[i]] = c; }
    if (Object.keys(fromUrl).length) {
      // A new ad click (click id present) replaces the session record. UTM-only landings start a record
      // but do not overwrite one already saved in this session.
      var hasClick = CLICK_IDS.some(function (k) { return !!fromUrl[k]; });
      var prior = hasClick ? null : (readAds(w) || adsMemory);
      if (prior) { adsMemory = prior; return prior; }
      fromUrl.landing_path = cleanPath(w.location.pathname);
      writeAds(w, fromUrl);
      adsMemory = fromUrl;
      return fromUrl;
    }
    var saved = readAds(w) || adsMemory;
    if (saved) adsMemory = saved;
    return saved;
  }

  function getMerged() {
    var base = run();
    var ads = null;
    try { ads = captureAds(root); } catch (e) { /* never break the page */ }
    if (!ads) return base;
    var out = {};
    var k;
    if (base) for (k in base) if (Object.prototype.hasOwnProperty.call(base, k)) out[k] = base[k];
    // The session's ad landing replaces older campaign fields so stale values are not mixed in.
    var drop = FIELDS.concat(CLICK_IDS, ['landing_path']);
    for (var d = 0; d < drop.length; d++) delete out[drop[d]];
    for (k in ads) if (Object.prototype.hasOwnProperty.call(ads, k)) out[k] = ads[k];
    if (base && base.first_touch_at) out.first_touch_at = base.first_touch_at;
    return out;
  }
  var api = { capture: capture, get: getMerged, getAds: function () { try { return captureAds(root); } catch (e) { return null; } } };
  root.CaneOSAttribution = api;
  if (root.location && root.document) run();
})(typeof window !== 'undefined' ? window : globalThis);
