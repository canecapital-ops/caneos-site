/* CaneOS paid-ads tags: Microsoft UET 343294510, Google Ads AW-18650905300, optional Meta and X pixels.
   Loaded async only on /start/, /pricing/ and the checkout success page (/account/).
   Drop later IDs into window.CANEOS_ADS before this file runs; empty values stay inactive and never error. */
(function (w, d) {
  'use strict';
  var cfg = w.CANEOS_ADS = Object.assign({ googleTrialStartLabel: 'UEyDCKLsm9odENT1uL1F', googlePurchaseLabel: 'bFhbCKXsm9odENT1uL1F', metaPixelId: '2031811417792800', xPixelId: '' }, w.CANEOS_ADS || {});
  var UET_ID = '343294510';
  var GOOGLE_ID = 'AW-18650905300';

  function loadScript(src) {
    try {
      var s = d.createElement('script');
      s.async = true;
      s.src = src;
      var f = d.getElementsByTagName('script')[0];
      if (f && f.parentNode) f.parentNode.insertBefore(s, f); else (d.head || d.documentElement).appendChild(s);
    } catch (e) { /* never break the page */ }
  }

  // Microsoft UET base tag (standard async loader; queued commands are passed to UET via o.q)
  try {
    w.uetq = w.uetq || [];
    var uetLoaded = function () {
      try {
        if (typeof w.UET !== 'function' || (w.uetq && w.uetq.push !== Array.prototype.push)) return;
        var o = { ti: UET_ID, enableAutoSpaTracking: false };
        o.q = w.uetq;
        w.uetq = new w.UET(o);
        w.uetq.push('pageLoad');
      } catch (e) { /* ignore */ }
    };
    var us = d.createElement('script');
    us.async = true;
    us.src = 'https://bat.bing.com/bat.js';
    us.onload = uetLoaded;
    var uf = d.getElementsByTagName('script')[0];
    if (uf && uf.parentNode) uf.parentNode.insertBefore(us, uf); else (d.head || d.documentElement).appendChild(us);
  } catch (e) { /* ignore */ }

  // Google tag base
  try {
    w.dataLayer = w.dataLayer || [];
    if (typeof w.gtag !== 'function') { w.gtag = function () { w.dataLayer.push(arguments); }; }
    loadScript('https://www.googletagmanager.com/gtag/js?id=' + GOOGLE_ID);
    w.gtag('js', new Date());
    w.gtag('config', GOOGLE_ID);
  } catch (e) { /* ignore */ }

  // Meta pixel (inactive while metaPixelId is empty)
  try {
    if (cfg.metaPixelId) {
      if (!w.fbq) {
        var n = w.fbq = function () { n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments); };
        if (!w._fbq) w._fbq = n;
        n.push = n; n.loaded = true; n.version = '2.0'; n.queue = [];
      }
      loadScript('https://connect.facebook.net/en_US/fbevents.js');
      w.fbq('init', String(cfg.metaPixelId));
      w.fbq('track', 'PageView');
    }
  } catch (e) { /* ignore */ }

  // X pixel (inactive while xPixelId is empty)
  try {
    if (cfg.xPixelId) {
      if (!w.twq) {
        var tw = w.twq = function () { tw.exe ? tw.exe.apply(tw, arguments) : tw.queue.push(arguments); };
        tw.version = '1.1'; tw.queue = [];
        loadScript('https://static.ads-twitter.com/uwt.js');
      }
      w.twq('config', String(cfg.xPixelId));
    }
  } catch (e) { /* ignore */ }

  function uet(name) {
    try { w.uetq = w.uetq || []; w.uetq.push('event', name, {}); } catch (e) { /* ignore */ }
  }
  function google(name, params) {
    try { if (typeof w.gtag === 'function') w.gtag('event', name, params || {}); } catch (e) { /* ignore */ }
  }

  function beginCheckout(detail) {
    uet('caneos_begin_checkout');
    google('begin_checkout', detail || {});
    try { if (cfg.metaPixelId && typeof w.fbq === 'function') { w.fbq('track', 'InitiateCheckout'); w.fbq('trackCustom', 'begin_checkout'); } } catch (e) { /* ignore */ }
    try { if (cfg.xPixelId && typeof w.twq === 'function') w.twq('track', 'begin_checkout'); } catch (e) { /* ignore */ }
  }

  function trialStart(sessionId) {
    uet('caneos_trial_start');
    google('trial_start', { transaction_id: sessionId });
    var label = typeof cfg.googleTrialStartLabel === 'string' ? cfg.googleTrialStartLabel.trim() : '';
    if (label) google('conversion', { send_to: GOOGLE_ID + '/' + label, value: 0, currency: 'USD', transaction_id: sessionId });
    try { if (cfg.metaPixelId && typeof w.fbq === 'function') { w.fbq('track', 'StartTrial', { value: 0, currency: 'USD' }, { eventID: sessionId }); w.fbq('trackCustom', 'trial_start'); } } catch (e) { /* ignore */ }
    try { if (cfg.xPixelId && typeof w.twq === 'function') w.twq('track', 'trial_start', { conversion_id: sessionId }); } catch (e) { /* ignore */ }
  }

  w.CaneOSAds = { beginCheckout: beginCheckout, trialStart: trialStart, config: cfg };

  function isTrialButton(el) {
    if (!el || !el.closest) return null;
    var btn = el.closest('[data-tier], [data-checkout-tier], [data-ads-begin-checkout]');
    if (!btn) return null;
    if (btn.hasAttribute('data-waitlist-pick') && !btn.hasAttribute('data-tier')) return null;
    return btn;
  }

  d.addEventListener('click', function (ev) {
    var btn = isTrialButton(ev.target);
    if (!btn) return;
    beginCheckout({
      plan: btn.getAttribute('data-tier') || btn.getAttribute('data-checkout-tier') || undefined,
    });
  }, true);

  // Success page: /account/?checkout=success&session_id=cs_...
  try {
    var path = w.location.pathname.replace(/\/+$/, '/');
    if (/\/account\/$/.test(path)) {
      var params = new URLSearchParams(w.location.search || '');
      var sid = params.get('session_id') || '';
      if (params.get('checkout') === 'success' && /^cs_(test_|live_)?[A-Za-z0-9]+$/.test(sid)) {
        var key = 'caneos_trial_start_' + sid;
        var seen = false;
        try { seen = w.sessionStorage.getItem(key) === '1' || w.localStorage.getItem(key) === '1'; } catch (e) { /* storage blocked */ }
        if (!seen) {
          try { w.sessionStorage.setItem(key, '1'); } catch (e) { /* ignore */ }
          try { w.localStorage.setItem(key, '1'); } catch (e) { /* ignore */ }
          trialStart(sid);
        }
      }
    }
  } catch (e) { /* ignore */ }
})(window, document);
