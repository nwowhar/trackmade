// Stripe Checkout without the Stripe library: two REST calls and the webhook signature check.
// Stripe hosts the payment page, so card details never touch our site.
import crypto from 'node:crypto';
import { HttpError, site } from './http.js';

export const live = () => !!process.env.STRIPE_SECRET_KEY;

// Stripe wants nested form fields: line_items[0][price_data][currency]=aud
function form(obj, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') form(v, key, out); else out.append(key, String(v));
  }
  return out;
}

async function call(method, p, params, idem) {
  const r = await fetch('https://api.stripe.com/v1' + p, {
    method,
    headers: { Authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY, 'Content-Type': 'application/x-www-form-urlencoded', 'Stripe-Version': '2024-06-20',
      ...(idem ? { 'Idempotency-Key': idem } : {}) },
    body: params ? form(params) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { console.error('stripe', p, r.status, JSON.stringify(j).slice(0, 400)); throw new HttpError(502, 'Payment couldn’t be started. Try again in a moment.'); }
  return j;
}

/** order: our row. size: from config. shipping: list of {id,name,amount,min_days,max_days}.
 *  gift: optional {id, code} promotion code from lookupGift; it's applied up front (Stripe allows one or the other). */
export async function createCheckout(order, size, shipping, gift = null) {
  if (!live()) {
    if (process.env.VERCEL) throw new HttpError(503, 'Payments aren’t switched on yet. Please try again soon.');
    return { id: 'cs_test_local_' + order.id.slice(0, 8), url: `/dev-pay.html?order=${order.id}` };   // local stand-in page
  }
  const s = await call('POST', '/checkout/sessions', {
    mode: 'payment',
    customer_email: order.email,
    client_reference_id: order.id,
    metadata: { order_id: order.id, ref: order.ref, ...(gift ? { gift: gift.code } : {}) },
    payment_intent_data: { metadata: { order_id: order.id, ref: order.ref }, description: `TrackMade ${order.ref}` },
    line_items: [{
      quantity: 1,
      price_data: {
        currency: 'aud', unit_amount: Math.round(size.price * 100),
        product_data: { name: size.mm ? `TrackMade ${size.name} (${size.mm} mm)` : `TrackMade ${size.name}`, description: (order.title || order.request_text || 'Your terrain model').slice(0, 200) },
      },
    }],
    shipping_address_collection: { allowed_countries: ['AU'] },
    phone_number_collection: { enabled: true },
    shipping_options: shipping.map(o => ({
      shipping_rate_data: {
        type: 'fixed_amount', display_name: o.name, fixed_amount: { amount: Math.round(o.amount * 100), currency: 'aud' },
        delivery_estimate: { minimum: { unit: 'business_day', value: o.min_days }, maximum: { unit: 'business_day', value: o.max_days } },
      },
    })),
    ...(gift ? { discounts: [{ promotion_code: gift.id }] } : { allow_promotion_codes: true }),
    success_url: `${site()}/order/${order.ref}?t=${order.token}&paid=1`,
    cancel_url: order.status === 'quoted' ? `${site()}/order/${order.ref}?t=${order.token}` : `${site()}/#build`,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
  });
  return { id: s.id, url: s.url };
}

// ------------------------------------------------------------------ gift cards
// A gift card is a Stripe promotion code (one use, never expires) on a fixed-amount coupon worth the model.
// Delivery is free on any order that uses one; we set that when the order is created (Stripe discounts can't touch shipping).

/** Checkout for buying a gift card. gift: {tier, value, model, email, from, to, to_email, message}. */
export async function createGiftCheckout(g, label) {
  if (!live()) {
    if (process.env.VERCEL) throw new HttpError(503, 'Payments aren’t switched on yet. Please try again soon.');
    return { id: 'cs_test_gift_local', url: '/?gift=done#gift' };
  }
  const s = await call('POST', '/checkout/sessions', {
    mode: 'payment',
    customer_email: g.email,
    metadata: { kind: 'gift', tier: g.tier, from: g.from, to: g.to, to_email: g.to_email || '', message: g.message || '' },
    payment_intent_data: { description: `TrackMade gift card (${label})`, metadata: { kind: 'gift', tier: g.tier } },
    line_items: [{ quantity: 1, price_data: { currency: 'aud', unit_amount: Math.round(g.value * 100),
      product_data: { name: `TrackMade gift card: ${label}`, description: `For ${g.to}. Emailed straight after payment. Never expires.`.slice(0, 200) } } }],
    success_url: `${site()}/?gift=done#gift`,
    cancel_url: `${site()}/#gift`,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
  });
  return { id: s.id, url: s.url };
}

// Same paid session always gives the same code, so a repeated webhook can't make a second gift card.
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function giftCode(sessionId) {
  const h = crypto.createHmac('sha256', process.env.STRIPE_WEBHOOK_SECRET || 'local').update('gift:' + sessionId).digest();
  let c = ''; for (let i = 0; i < 8; i++) c += ALPHA[h[i] % ALPHA.length];
  return `TM-${c.slice(0, 4)}-${c.slice(4)}`;
}

/** Make the promotion code for a paid gift session. Returns {code, created}; created=false if it already existed. */
export async function issueGift(session, model) {
  const code = giftCode(session.id);
  if (!live()) return { code, created: true };
  const found = await call('GET', `/promotion_codes?code=${encodeURIComponent(code)}&limit=1`);
  if (found.data?.length) return { code, created: false };
  const meta = { kind: 'gift', tier: session.metadata?.tier || '', buyer: session.customer_details?.email || session.customer_email || '', session: session.id };
  const coupon = await call('POST', '/coupons', { amount_off: Math.round(model * 100), currency: 'aud', duration: 'once',
    name: `TrackMade gift card ${code}`.slice(0, 40), metadata: meta }, `gift-coupon-${session.id}`);
  await call('POST', '/promotion_codes', { coupon: coupon.id, code, max_redemptions: 1, metadata: meta }, `gift-code-${session.id}`);
  return { code, created: true };
}

/** Check a code typed at checkout. Returns {id, code, gift, amount} or throws a friendly error. */
export async function lookupGift(raw) {
  const code = String(raw || '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 40);
  if (!code) return null;
  if (!live()) {
    if (process.env.VERCEL) throw new HttpError(503, 'Payments aren’t switched on yet. Please try again soon.');
    if (/^TM-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) return { id: 'promo_local', code, gift: true, amount: 99 };
    throw new HttpError(400, 'We couldn’t find that gift card code. Check it and try again.');
  }
  const r = await call('GET', `/promotion_codes?code=${encodeURIComponent(code)}&active=true&limit=1&expand[]=data.coupon`);
  const p = r.data?.[0];
  if (!p) throw new HttpError(400, 'We couldn’t find that gift card code. Check it and try again.');
  if (p.max_redemptions && p.times_redeemed >= p.max_redemptions) throw new HttpError(400, 'That gift card has already been used. Questions? Email hello@trackmade.com.au.');
  const coupon = typeof p.coupon === 'object' ? p.coupon : {};
  return { id: p.id, code: p.code, gift: p.metadata?.kind === 'gift', amount: (coupon.amount_off || 0) / 100 };
}

// Stripe signs every webhook: "t=timestamp,v1=hmac". Reject anything unsigned, forged or older than 5 minutes.
export function verifyWebhook(raw, header, secret = process.env.STRIPE_WEBHOOK_SECRET) {
  if (!secret) throw new HttpError(503, 'Webhook secret not set');
  const parts = Object.fromEntries((header || '').split(',').map(p => p.split('=')).filter(p => p.length === 2).map(([k, v]) => [k, v]));
  const sigs = (header || '').split(',').filter(p => p.startsWith('v1=')).map(p => p.slice(3));
  const t = +parts.t;
  if (!t || !sigs.length) throw new HttpError(400, 'Missing signature');
  if (Math.abs(Date.now() / 1000 - t) > 300) throw new HttpError(400, 'Signature too old');
  const want = crypto.createHmac('sha256', secret).update(`${t}.${raw.toString('utf8')}`).digest('hex');
  const ok = sigs.some(s => s.length === want.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(want)));
  if (!ok) throw new HttpError(400, 'Bad signature');
  return JSON.parse(raw.toString('utf8'));
}
