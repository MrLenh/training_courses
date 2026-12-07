/**
 * Shopify Customer Events "custom pixel".
 *
 * Install: Shopify admin -> Settings -> Customer events -> Add custom pixel,
 * paste this file, set permission to "Analytics" (and "Marketing" is not needed),
 * then Save + Connect.
 *
 * It reports checkout_started and purchase (with revenue) to the collector,
 * attributed to the variants the visitor was assigned on the storefront.
 * The storefront script copies assignments into cart attributes (ab_vid, ab_x_<id>),
 * which survive into checkout; the cookie is only a fallback.
 */
const ENDPOINT = 'https://YOUR-COLLECTOR.example.com/collect';

async function readAssignments(event) {
  const out = { vid: null, variants: {} };
  const attrs = (event.data && event.data.checkout && event.data.checkout.attributes) || [];
  for (const a of attrs) {
    if (!a || !a.key) continue;
    if (a.key === 'ab_vid') out.vid = a.value;
    else if (a.key.indexOf('ab_x_') === 0) out.variants[a.key.slice(5)] = a.value;
  }
  if (!out.vid || !Object.keys(out.variants).length) {
    try {
      const vid = await browser.cookie.get('ab_vid');
      const raw = await browser.cookie.get('ab_assign');
      if (vid && !out.vid) out.vid = decodeURIComponent(vid);
      if (raw && !Object.keys(out.variants).length) {
        out.variants = JSON.parse(decodeURIComponent(raw));
      }
    } catch (e) { /* cookies not readable here */ }
  }
  return out;
}

async function report(type, event) {
  const { vid, variants } = await readAssignments(event);
  const ids = Object.keys(variants);
  if (!vid || !ids.length) return; // visitor not in any experiment

  const checkout = event.data.checkout || {};
  const isPurchase = type === 'purchase';
  const events = ids.map((id) => ({
    visitor_id: vid,
    experiment_id: id,
    variant_id: variants[id],
    type,
    value: isPurchase && checkout.totalPrice ? Number(checkout.totalPrice.amount) : undefined,
    currency: isPurchase && checkout.totalPrice ? checkout.totalPrice.currencyCode : undefined,
    order_id: isPurchase ? String((checkout.order && checkout.order.id) || checkout.token || '') : undefined,
    url: '/checkout'
  }));

  browser.sendBeacon(ENDPOINT, JSON.stringify({ events }));
}

analytics.subscribe('checkout_started', (event) => report('checkout_started', event));
analytics.subscribe('checkout_completed', (event) => report('purchase', event));
