/*!
 * Shopify A/B testing client (no dependencies).
 *
 * Supports three experiment types, all driven by window.ABTestConfig:
 *   - content  : change text/HTML/attributes/CSS on a page (e.g. product page copy)
 *   - redirect : split-URL test, sends variant traffic to a different page
 *   - flow     : change the path to purchase (e.g. "Add to cart" -> straight to checkout)
 *
 * Assignment is deterministic (hash of visitor id + experiment id), persisted in a
 * cookie, and mirrored to cart attributes so the checkout/pixel can attribute orders.
 * Exposures/goals go to the collector, GA4 (gtag/dataLayer) and Microsoft Clarity.
 */
(function () {
  'use strict';

  var cfg = window.ABTestConfig;
  if (!cfg || !cfg.experiments || !cfg.experiments.length || window.AB) return;

  var doc = document;
  var root = doc.documentElement;
  var VID_COOKIE = 'ab_vid';
  var ASSIGN_COOKIE = 'ab_assign';
  var CART_SYNC_KEY = 'ab_cart_sync';
  var BOT_RE = /bot|crawl|spider|slurp|lighthouse|headless|preview/i;

  // ---------- helpers ----------
  function getCookie(name) {
    var m = doc.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : null;
  }
  function setCookie(name, value, days) {
    doc.cookie =
      name + '=' + encodeURIComponent(value) + '; path=/; max-age=' + days * 86400 +
      '; SameSite=Lax' + (location.protocol === 'https:' ? '; Secure' : '');
  }
  function store(kind, key, value) {
    try {
      var s = kind === 'session' ? sessionStorage : localStorage;
      if (value === undefined) return s.getItem(key);
      s.setItem(key, value);
    } catch (e) { /* storage blocked */ }
    return null;
  }
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }
  // FNV-1a -> float in [0, 1)
  function hash01(str) {
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return h / 4294967296;
  }
  function parseJSON(s, fallback) {
    try { return s ? JSON.parse(s) : fallback; } catch (e) { return fallback; }
  }

  // ---------- QA preview: ?ab_force=exp_id:variant_id (no tracking) ----------
  var forced = parseJSON(store('session', 'ab_force'), {});
  var m = location.search.match(/[?&]ab_force=([^&]+)/);
  if (m) {
    var parts = decodeURIComponent(m[1]).split(':');
    if (parts[0] && parts[1]) {
      forced[parts[0]] = parts[1];
      store('session', 'ab_force', JSON.stringify(forced));
    }
  }
  var preview = Object.keys(forced).length > 0;

  // ---------- tracking gate ----------
  function trackingAllowed() {
    if (preview) return false;
    if (BOT_RE.test(navigator.userAgent) || navigator.webdriver) return false;
    if (cfg.requireConsent) {
      var cp = window.Shopify && window.Shopify.customerPrivacy;
      return !!(cp && cp.analyticsProcessingAllowed && cp.analyticsProcessingAllowed());
    }
    return true;
  }

  // ---------- visitor + assignment ----------
  var vid = getCookie(VID_COOKIE);
  if (!vid) { vid = uuid(); }
  setCookie(VID_COOKIE, vid, 365);

  var stored = parseJSON(getCookie(ASSIGN_COOKIE), {});

  function pageType() {
    return (cfg.page && cfg.page.type) || '';
  }
  function matches(exp) {
    var m = exp.match || {};
    if (m.pageTypes && m.pageTypes.length && m.pageTypes.indexOf(pageType()) === -1) return false;
    if (m.pathRegex && !new RegExp(m.pathRegex).test(location.pathname)) return false;
    return true;
  }
  function pickVariant(exp) {
    var variants = exp.variants || [];
    if (variants.length < 2) return null;
    var f = forced[exp.id];
    if (f) {
      for (var k = 0; k < variants.length; k++) if (variants[k].id === f) return variants[k];
    }
    var prior = stored[exp.id];
    if (prior) {
      for (var j = 0; j < variants.length; j++) if (variants[j].id === prior) return variants[j];
    }
    var traffic = exp.traffic == null ? 1 : exp.traffic;
    if (hash01(vid + ':t:' + exp.id) >= traffic) return null; // not in the experiment
    var total = 0, i;
    for (i = 0; i < variants.length; i++) total += variants[i].weight == null ? 1 : variants[i].weight;
    var bucket = hash01(vid + ':v:' + exp.id) * total, acc = 0;
    for (i = 0; i < variants.length; i++) {
      acc += variants[i].weight == null ? 1 : variants[i].weight;
      if (bucket < acc) return variants[i];
    }
    return variants[variants.length - 1];
  }

  var active = []; // { exp, variant }
  var assignments = {};
  var tracking = trackingAllowed();

  cfg.experiments.forEach(function (exp) {
    if (exp.enabled === false || !matches(exp)) return;
    var variant = pickVariant(exp);
    if (!variant) return;
    active.push({ exp: exp, variant: variant });
  });
  // A visitor being redirected never sees this page, so only the redirecting experiment
  // may count them; otherwise other experiments on the same page get phantom exposures.
  var redirector = null;
  active.forEach(function (a) { if (!redirector && a.variant.redirect) redirector = a; });
  if (redirector) active = [redirector];

  // Also remember variants from earlier pages so conversions on other pages attribute.
  Object.keys(stored).forEach(function (id) { assignments[id] = stored[id]; });
  active.forEach(function (a) { assignments[a.exp.id] = a.variant.id; });
  if (tracking) setCookie(ASSIGN_COOKIE, JSON.stringify(assignments), 90);

  // ---------- outbound: collector, GA4, Clarity ----------
  function sendCollector(events) {
    if (!tracking || !cfg.endpoint || !events.length) return;
    var body = JSON.stringify({ events: events });
    var url = cfg.endpoint.replace(/\/$/, '') + '/collect';
    try {
      // string body => text/plain => no CORS preflight
      if (!(navigator.sendBeacon && navigator.sendBeacon(url, body))) {
        fetch(url, { method: 'POST', body: body, keepalive: true, mode: 'no-cors' });
      }
    } catch (e) { /* never break the storefront */ }
  }
  function sendGA4(name, params) {
    if (!tracking || cfg.ga4 === false) return;
    try {
      if (typeof window.gtag === 'function') window.gtag('event', name, params);
      else (window.dataLayer = window.dataLayer || []).push(Object.assign({ event: name }, params));
    } catch (e) { /* ignore */ }
  }
  function clarityCall() {
    if (!tracking || cfg.clarity === false) return;
    // Clarity's own snippet drains this queue once it loads.
    window.clarity = window.clarity || function () { (window.clarity.q = window.clarity.q || []).push(arguments); };
    try { window.clarity.apply(null, arguments); } catch (e) { /* ignore */ }
  }
  function record(type, a, extra) {
    var ev = {
      visitor_id: vid,
      experiment_id: a.exp.id,
      variant_id: a.variant.id,
      type: type,
      url: location.pathname
    };
    if (extra) for (var k in extra) ev[k] = extra[k];
    return ev;
  }

  // ---------- applying variants ----------
  function addStyle(css, id) {
    var s = doc.createElement('style');
    if (id) s.id = id;
    s.appendChild(doc.createTextNode(css));
    (doc.head || root).appendChild(s);
  }

  function applyChange(ch) {
    var nodes = doc.querySelectorAll(ch.selector);
    if (!nodes.length) return false;
    nodes.forEach(function (el) {
      if (ch.text != null) el.textContent = ch.text;
      if (ch.html != null) el.innerHTML = ch.html;
      if (ch.attr) for (var k in ch.attr) el.setAttribute(k, ch.attr[k]);
      if (ch.addClass) el.classList.add.apply(el.classList, ch.addClass.split(/\s+/).filter(Boolean));
      if (ch.removeClass) el.classList.remove.apply(el.classList, ch.removeClass.split(/\s+/).filter(Boolean));
      if (ch.style) el.style.cssText += ';' + ch.style;
      if (ch.insertHTML) el.insertAdjacentHTML(ch.insertHTML.position || 'beforeend', ch.insertHTML.html);
      if (ch.hide) el.style.display = 'none';
      if (ch.remove) el.remove();
    });
    return true;
  }

  function applyContentVariant(variant) {
    var pending = (variant.changes || []).slice();
    function run() {
      pending = pending.filter(function (ch) { return !applyChange(ch); });
      return pending.length === 0;
    }
    function go() {
      if (run()) return finish();
      // Late-rendered sections: retry as the DOM changes, give up after 3s.
      var mo = new MutationObserver(function () { if (run()) { mo.disconnect(); } });
      mo.observe(doc.documentElement, { childList: true, subtree: true });
      setTimeout(function () { mo.disconnect(); }, 3000);
      finish();
    }
    if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', go);
    else go();
  }

  var hiding = false;
  function finish() {
    if (hiding) { root.classList.remove('ab-hide'); hiding = false; }
  }

  // ---------- flow: Add to cart -> straight to checkout ----------
  var flowBound = false;
  function bindDirectCheckout(selector) {
    if (flowBound) return;
    flowBound = true;
    doc.addEventListener('submit', function (e) {
      var form = e.target;
      if (!form.matches || !form.matches(selector || 'form[action*="/cart/add"]')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      var data = new FormData(form);
      fetch('/cart/add.js', { method: 'POST', body: data, headers: { Accept: 'application/json' } })
        .then(function (r) {
          if (!r.ok) throw new Error('add failed');
          window.location.href = '/checkout';
        })
        .catch(function () { form.submit(); });
    }, true);
  }

  // ---------- run ----------
  var redirecting = false;
  var needsHide = false;

  active.forEach(function (a) {
    var v = a.variant, exp = a.exp;
    root.classList.add('ab-' + exp.id + '-' + v.id);
    root.setAttribute('data-ab-' + exp.id, v.id);
    if (v.css) addStyle(v.css, 'ab-css-' + exp.id);
    if (v.changes && v.changes.length) needsHide = true;
  });

  if (needsHide && !preview) {
    addStyle('html.ab-hide{opacity:0!important}', 'ab-antiflicker');
    root.classList.add('ab-hide');
    hiding = true;
    setTimeout(finish, cfg.antiFlickerMs || 1000); // failsafe
  } else if (needsHide) {
    // preview: no flicker guard needed
  }

  // Exposure fires once per visitor+experiment per session.
  var exposureEvents = [];
  active.forEach(function (a) {
    var key = 'ab_seen_' + a.exp.id;
    if (store('session', key)) return;
    store('session', key, '1');
    exposureEvents.push(record('exposure', a));
    var params = { experiment_id: a.exp.id, experiment_name: a.exp.name || a.exp.id, variant_id: a.variant.id };
    sendGA4('ab_exposure', params);
    if (typeof window.gtag === 'function' && tracking && cfg.ga4 !== false) {
      var up = {}; up['ab_' + a.exp.id] = a.variant.id;
      window.gtag('set', 'user_properties', up);
    }
    clarityCall('set', 'ab_' + a.exp.id, a.variant.id);
    clarityCall('event', 'ab_exposure');
  });
  sendCollector(exposureEvents);

  active.forEach(function (a) {
    var v = a.variant;
    if (v.redirect && !redirecting) {
      redirecting = true;
      var target = v.redirect + (v.redirect.indexOf('?') === -1 ? location.search : '') + location.hash;
      if (target !== location.pathname + location.search + location.hash) {
        finish();
        location.replace(target);
      }
    }
    if (v.changes || v.css) applyContentVariant(v);
    if (v.flow === 'direct_checkout') bindDirectCheckout(v.flowSelector);
  });
  if (!active.some(function (a) { return a.variant.changes && a.variant.changes.length; })) finish();

  // ---------- goals + add_to_cart ----------
  function trackAll(type, extra, name) {
    var evs = [];
    active.forEach(function (a) {
      evs.push(record(type, a, extra));
      clarityCall('event', 'ab_' + (name || type));
    });
    if (active.length) sendGA4('ab_' + (name || type), { experiment_id: active.map(function (a) { return a.exp.id; }).join(','), variants: active.map(function (a) { return a.variant.id; }).join(',') });
    sendCollector(evs);
  }

  // Theme goals declared on an experiment: { name, selector, event: 'click' }
  active.forEach(function (a) {
    (a.exp.goals || []).forEach(function (g) {
      var fired = false;
      doc.addEventListener(g.event || 'click', function (e) {
        if (fired || !e.target.closest || !e.target.closest(g.selector)) return;
        fired = true;
        sendCollector([record('goal', a, { name: g.name })]);
        sendGA4('ab_goal', { experiment_id: a.exp.id, variant_id: a.variant.id, goal: g.name });
        clarityCall('event', 'ab_goal_' + g.name);
      }, true);
    });
  });

  // add_to_cart: wrap fetch (AJAX themes) + native form submit
  var ADD_RE = /\/cart\/add(\.js)?(\?|$)/;
  if (window.fetch && active.length) {
    var origFetch = window.fetch;
    window.fetch = function (input) {
      try {
        var u = typeof input === 'string' ? input : input && input.url;
        if (u && ADD_RE.test(u)) trackAll('add_to_cart', null, 'add_to_cart');
      } catch (e) { /* ignore */ }
      return origFetch.apply(this, arguments);
    };
  }
  doc.addEventListener('submit', function (e) {
    var f = e.target;
    if (f && f.getAttribute && /\/cart\/add/.test(f.getAttribute('action') || '') && !f.__abTracked) {
      f.__abTracked = true;
      trackAll('add_to_cart', null, 'add_to_cart');
    }
  }, true);

  // ---------- cart attributes: lets checkout pixel / orders know the variant ----------
  function syncCartAttributes() {
    if (!tracking || cfg.syncCartAttributes === false) return;
    var attrs = { ab_vid: vid };
    Object.keys(assignments).forEach(function (id) { attrs['ab_x_' + id] = assignments[id]; });
    var sig = JSON.stringify(attrs);
    if (store('local', CART_SYNC_KEY) === sig) return;
    fetch('/cart/update.js', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ attributes: attrs })
    }).then(function (r) { if (r.ok) store('local', CART_SYNC_KEY, sig); }).catch(function () {});
  }
  if (Object.keys(assignments).length) {
    if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', syncCartAttributes);
    else syncCartAttributes();
  }

  // ---------- public API ----------
  window.AB = {
    visitorId: vid,
    variant: function (id) { return assignments[id] || null; },
    assignments: function () { return Object.assign({}, assignments); },
    isPreview: preview,
    /** Custom goal for all active experiments, e.g. AB.goal('newsletter_signup') */
    goal: function (name) {
      sendCollector(active.map(function (a) { return record('goal', a, { name: String(name) }); }));
      sendGA4('ab_goal', { goal: String(name) });
      clarityCall('event', 'ab_goal_' + name);
    }
  };
})();
