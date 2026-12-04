// Everything that happens to an order, in one place. The API routes only check who's asking and call these.
import crypto from 'node:crypto';
import { HttpError } from './http.js';
import { SIZES, SHIPPING, MAKE_DAYS, AUTO_APPROVE_DAYS, FONTS, STATUSES, GIFTS, giftValue } from './config.js';
import * as db from './db.js';
import { createCheckout, createGiftCheckout, issueGift, lookupGift } from './stripe.js';
import { send, templates, ADMIN } from './mail.js';

const EMAIL = /^[^@\s]{1,64}@[^@\s]{1,190}\.[^@\s]{2,24}$/;
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
const now = () => new Date().toISOString();
const event = (o, what, by = 'system') => [...(o.history || []), { at: now(), what, by }];

// A customer's GPS file is only ever stored and handed to Studio as data. We still check it's plain GPX:
// no DTD/entity declarations (XML attacks), a size cap, and real coordinates.
export function checkGpx(text) {
  if (typeof text !== 'string' || !text) return null;
  if (text.length > 3_500_000) throw new HttpError(413, 'That track is too big. Try a shorter date range, or email us the file.');
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new HttpError(400, 'That file doesn’t look like a normal GPS file.');
  if (!/<gpx[\s>]/i.test(text)) throw new HttpError(400, 'That file isn’t a GPX file.');
  let n = 0;
  for (const m of text.matchAll(/<(?:trkpt|rtept)\s+[^>]*?lat="(-?[\d.]+)"[^>]*?lon="(-?[\d.]+)"/g)) {
    const la = +m[1], lo = +m[2];
    if (Math.abs(la) <= 90 && Math.abs(lo) <= 180) n++;
  }
  if (n < 2) throw new HttpError(400, 'That GPS file has no track points.');
  return n;
}

// ------------------------------------------------------------------ checkout
export async function createOrder(p) {
  const size = SIZES[p.size];
  if (!size || size.retired) throw new HttpError(400, 'Pick a size.');
  const email = clean(p.email, 254).toLowerCase();
  if (!EMAIL.test(email)) throw new HttpError(400, 'Add your email so we can send your order confirmation.');
  if (await db.countRecent(email, 60) >= 6) throw new HttpError(429, 'Lots of orders from this email in the last hour. Wait a bit, or email hello@trackmade.com.au.');
  const source = clean(p.source, 80);
  if (!source || source === 'example') throw new HttpError(400, 'Add your track first.');
  const gift = p.gift ? await lookupGift(p.gift) : null;   // checked before we save anything, so a bad code is a quick fix
  const gpx = typeof p.gpx === 'string' && p.gpx ? p.gpx : null;
  const points = gpx ? checkGpx(gpx) : 0;
  if ((source === 'file' || source === 'strava') && !gpx) throw new HttpError(400, 'Your track didn’t come through. Add it again.');
  const order = await db.insertOrder({
    status: 'pending_payment',
    token: crypto.randomBytes(18).toString('base64url'),
    email, size: p.size, price_aud: size.price,
    title: clean(p.title, 32).toUpperCase(), subtitle: clean(p.subtitle, 70).toUpperCase(),
    font: FONTS.includes(p.font) ? p.font : 'Sora',
    source, link: String(p.link ?? '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, 2000) || null,
    strava_ids: Array.isArray(p.strava) ? p.strava.slice(0, 200).map(x => clean(x, 24)) : null,
    track_points: points || null,
    customer_note: clean(p.note, 1000) || null,
    history: [{ at: now(), what: gift ? `Checkout started with ${gift.gift ? 'gift card' : 'code'} ${gift.code}` : 'Checkout started', by: 'customer' }],
  });
  if (gpx) {
    const name = `${order.id}.gpx`;
    await db.putFile('tracks', name, Buffer.from(gpx, 'utf8'), 'application/gpx+xml');
    await db.updateOrder(order.id, { track_path: name });
  }
  const ship = gift?.gift ? SHIPPING.map(o => ({ ...o, amount: 0, name: `${o.name} (gift card)` })) : SHIPPING;
  const s = await createCheckout(order, size, ship, gift);
  await db.updateOrder(order.id, { stripe_session: s.id });
  return { url: s.url, ref: order.ref };
}

// Stripe says it's paid (webhook). Safe to run twice.
export async function markPaid(orderId, session = {}) {
  const o = await db.getOrder({ id: orderId });
  if (!o) throw new HttpError(404, 'Order not found');
  if (o.status !== 'pending_payment' && o.status !== 'quoted') return o;
  const quoted = o.status === 'quoted';
  const ship = session.shipping_details || session.collected_information?.shipping_details || {};
  const cust = session.customer_details || {};
  const shipAmt = (session.total_details?.amount_shipping ?? session.shipping_cost?.amount_total ?? 0) / 100;
  const gift = session.metadata?.gift || null;
  const opt = SHIPPING.find(s => s.amount === shipAmt) || (gift && !shipAmt ? { name: `${SHIPPING[0].name} (gift card)` } : null);
  const patch = {
    status: quoted && o.preview_url ? 'approved' : 'new', paid_at: now(), ...(quoted && o.preview_url ? { approved_at: now() } : {}),
    amount_total: (session.amount_total ?? o.price_aud * 100) / 100,
    shipping_aud: shipAmt, shipping_name: opt ? opt.name : null,
    customer_name: ship.name || cust.name || null, phone: cust.phone || null,
    shipping_address: ship.address || cust.address || null,
    stripe_payment_intent: session.payment_intent || null,
    ship_by: new Date(Date.now() + MAKE_DAYS * 86400e3).toISOString(),
  };
  patch.history = event(o, `Paid ${patch.amount_total ? 'A$' + patch.amount_total : ''}${gift ? ` with gift card ${gift}` : ''}`.trim(), 'stripe');
  if (patch.status === 'approved') patch.history.push({ at: now(), what: 'Approved by paying for the model in the photo', by: 'customer' });
  const done = await db.updateOrder(o.id, patch);
  await send({ to: done.email, ...templates.paid(done) });
  await send({ to: ADMIN(), ...templates.admin_new(done) });
  return done;
}

// ------------------------------------------------------------------ gift cards
// Buying one: checkout only (nothing saved until it's paid). Paying makes the code and emails it.
export async function buyGift(p) {
  const tier = GIFTS[p.tier] ? p.tier : null;
  if (!tier) throw new HttpError(400, 'Pick a gift card.');
  if (clean(p.website, 50)) return { url: '/?gift=done#gift' };   // honeypot
  const email = clean(p.email, 254).toLowerCase();
  if (!EMAIL.test(email)) throw new HttpError(400, 'Add your email so we can send you the gift card.');
  const to = clean(p.to, 60), from = clean(p.from, 60);
  if (!to) throw new HttpError(400, 'Who’s it for? Add their name.');
  if (!from) throw new HttpError(400, 'Add your name so they know who it’s from.');
  const to_email = clean(p.to_email, 254).toLowerCase();
  if (to_email && !EMAIL.test(to_email)) throw new HttpError(400, 'Their email doesn’t look right. Check it, or leave it blank to get the gift card yourself.');
  const message = String(p.message ?? '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, 300);
  const s = await createGiftCheckout({ tier, value: giftValue(tier), email, from, to, to_email, message }, GIFTS[tier].label);
  return { url: s.url };
}

// Stripe says a gift card was paid (webhook). Safe to run twice: the code is made once and emailed once.
export async function giftPaid(session) {
  const m = session.metadata || {};
  const tier = GIFTS[m.tier] ? m.tier : 'classic';
  const size = SIZES[GIFTS[tier].size];
  const { code, created } = await issueGift(session, size.price);
  if (!created) return { code };
  const g = { code, tier, label: GIFTS[tier].label, size, value: (session.amount_total ?? giftValue(tier) * 100) / 100,
    from: m.from, to: m.to, to_email: m.to_email || '', message: m.message || '',
    buyer: session.customer_details?.email || session.customer_email || '' };
  if (g.to_email) await send({ to: g.to_email, ...templates.gift_recipient(g) });
  await send({ to: g.buyer, ...templates.gift_buyer(g) });
  await send({ to: ADMIN(), ...templates.admin_gift(g) });
  return { code };
}

// "Fully custom" form: no payment yet, just an idea to quote.
export async function createRequest(p) {
  const email = clean(p.email, 254).toLowerCase();
  if (clean(p.website, 50)) return { ref: 'TM-0000' };            // honeypot: bots fill every field
  if (!EMAIL.test(email)) throw new HttpError(400, 'Add your email so we can send your preview and quote.');
  if (await db.countRecent(email, 24 * 60) >= 3) throw new HttpError(429, 'We’ve already got requests from this email today. We’ll be in touch, or email hello@trackmade.com.au.');
  const text = clean(p.what, 2000);
  if (text.length < 8) throw new HttpError(400, 'Tell us a little about what you’d like made.');
  const o = await db.insertOrder({
    status: 'request', token: crypto.randomBytes(18).toString('base64url'), email, size: 'custom', price_aud: 0,
    source: 'custom', link: clean(p.link, 500) || null, request_text: text,
    history: [{ at: now(), what: 'Custom request', by: 'customer' }],
  });
  await send({ to: email, ...templates.request(o) });
  await send({ to: ADMIN(), ...templates.admin_request(o) });
  return { ref: o.ref };
}

// Contact form: a question from the website, emailed to us with Reply-To set to the customer.
export async function contactMessage(p) {
  if (clean(p.website, 50)) return { ok: true };                  // honeypot: bots fill every field
  const email = clean(p.email, 254).toLowerCase();
  if (!EMAIL.test(email)) throw new HttpError(400, 'Add your email so we can reply.');
  const name = clean(p.name, 80);
  const msg = String(p.message ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim().slice(0, 3000);
  if (msg.length < 5) throw new HttpError(400, 'Write a short message first.');
  if (!ADMIN()) throw new HttpError(503, 'Messages aren’t set up yet. DM us on Instagram @trackmade.co.');
  const h = x => x.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  await send({ to: ADMIN(), replyTo: email, subject: `Website message from ${name || email}`,
    text: `${msg}\n\n— ${name ? name + ', ' : ''}${email}`,
    html: `<p style="white-space:pre-wrap;font:15px/1.5 sans-serif">${h(msg)}</p><p style="color:#5d6872;font:13px sans-serif">${h(name ? name + ' · ' : '')}${h(email)} · reply to this email to answer them</p>` });
  return { ok: true };
}

// ------------------------------------------------------------------ customer
export async function forCustomer(ref, token) {
  let o = ref && await db.getOrder({ ref: clean(ref, 20) });
  const ok = o && token && o.token.length === String(token).length && crypto.timingSafeEqual(Buffer.from(o.token), Buffer.from(String(token)));
  if (!ok) throw new HttpError(404, 'We couldn’t find that order. Use the link in your email.');
  o = await autoApprove(o);
  return o;
}

export function publicView(o) {
  const size = SIZES[o.size] || {};
  return {
    ref: o.ref, status: o.status, statusLabel: (STATUSES[o.status] || {}).label || o.status,
    size: size.name ? `${size.name}, ${size.mm} mm` : o.size, title: o.title, subtitle: o.subtitle, font: o.font,
    preview_url: o.preview_url || null, preview_note: o.preview_note || null,
    price_aud: o.status === 'quoted' ? o.price_aud : null, request_text: o.request_text || null,
    tracking_number: o.status === 'shipped' || o.status === 'delivered' ? o.tracking_number : null,
    created_at: o.created_at, paid_at: o.paid_at, ship_by: o.ship_by,
    auto_approve_at: o.preview_sent_at ? new Date(Date.parse(o.preview_sent_at) + AUTO_APPROVE_DAYS * 86400e3).toISOString() : null,
  };
}

export async function respond(o, action, note) {
  if (o.status !== 'preview_sent' && o.status !== 'changes_requested') throw new HttpError(409, 'This order isn’t waiting on you right now.');
  const text = clean(note, 1500);
  if (action === 'changes' && text.length < 3) throw new HttpError(400, 'Tell us what you’d like changed.');
  const status = action === 'approve' ? 'approved' : 'changes_requested';
  const done = await db.updateOrder(o.id, {
    status, customer_note: text || o.customer_note, ...(status === 'approved' ? { approved_at: now() } : {}),
    history: event(o, status === 'approved' ? 'Customer approved' : `Customer asked for changes: ${text}`, 'customer'),
  });
  await send({ to: ADMIN(), ...templates.admin_reply(done) });
  return done;
}

// No reply 3 days after the confirmation = approved (the email says so).
export async function autoApprove(o) {
  if (o.status === 'preview_sent' && o.preview_sent_at && Date.now() - Date.parse(o.preview_sent_at) > AUTO_APPROVE_DAYS * 86400e3) {
    return db.updateOrder(o.id, { status: 'approved', approved_at: now(), history: event(o, `Auto-approved after ${AUTO_APPROVE_DAYS} days`) });
  }
  return o;
}

// ------------------------------------------------------------------ you (dashboard / Studio)
export async function sendPreview(o, image, type, note, text = {}) {
  if (o.status === 'request' || o.status === 'quoted') throw new HttpError(409, 'This is a custom request: send the photo with a price instead.');
  if (!['new', 'changes_requested', 'preview_sent'].includes(o.status)) throw new HttpError(409, `Can’t send a preview while the order is ${o.status}.`);
  if (!image || image.length < 1000) throw new HttpError(400, 'No image.');
  if (image.length > 3_000_000) throw new HttpError(413, 'Image too big (max 3 MB). Save it as JPEG.');
  const ext = type === 'image/png' ? 'png' : 'jpg';
  const name = `${o.id}/${crypto.randomBytes(8).toString('hex')}.${ext}`;   // unguessable name in the public bucket
  await db.putFile('previews', name, image, type === 'image/png' ? 'image/png' : 'image/jpeg');
  // Checked on your phone: the base text you settled on becomes the order's text, so Studio prints what the customer saw.
  const t = {};
  if (typeof text.title === 'string' && clean(text.title, 32).toUpperCase() !== (o.title || '')) t.title = clean(text.title, 32).toUpperCase();
  if (typeof text.subtitle === 'string' && clean(text.subtitle, 70).toUpperCase() !== (o.subtitle || '')) t.subtitle = clean(text.subtitle, 70).toUpperCase();
  if (FONTS.includes(text.font) && text.font !== o.font) t.font = text.font;
  const history = event(o, 'Order confirmation sent', 'you');
  if (Object.keys(t).length) history.push({ at: now(), what: `Text changed: ${Object.entries(t).map(([k, v]) => `${k} “${v}”`).join(', ')}`, by: 'you' });
  const done = await db.updateOrder(o.id, {
    status: 'preview_sent', preview_url: db.publicUrl('previews', name), preview_note: clean(note, 1000) || null, preview_sent_at: now(), ...t, history,
  });
  await send({ to: done.email, ...templates.preview_sent(done) });
  return done;
}

const MOVES = ['approved', 'printing', 'packed', 'shipped', 'delivered', 'cancelled', 'new'];
export async function setStatus(o, status, extra = {}) {
  if (!MOVES.includes(status)) throw new HttpError(400, 'Unknown status');
  const patch = { status, history: event(o, `Status → ${(STATUSES[status] || {}).label || status}`, 'you') };
  if (status === 'shipped') {
    const t = clean(extra.tracking_number, 40);
    if (!t) throw new HttpError(400, 'Add the tracking number.');
    Object.assign(patch, { tracking_number: t, shipped_at: now() });
  }
  if (status === 'approved' && !o.approved_at) patch.approved_at = now();
  const done = await db.updateOrder(o.id, patch);
  if (status === 'printing' && o.status !== 'printing') await send({ to: done.email, ...templates.printing(done) });
  if (status === 'shipped' && o.status !== 'shipped') await send({ to: done.email, ...templates.shipped(done) });
  return done;
}

// Print tracking per plate: Studio (or the dashboard) reports each plate as printing / printed.
// The first plate starting moves an approved order to Printing (customer gets "being made");
// both plates printed adds "Printed, ready to pack" to the history.
const PLATES = ['terrain', 'route'], PSTATES = ['queued', 'printing', 'printed'];
export async function setProduction(o, plate, state) {
  if (!PLATES.includes(plate) || !PSTATES.includes(state)) throw new HttpError(400, 'Unknown plate or state');
  const production = { ...(o.production || {}), [plate]: state, [`${plate}_at`]: now() };
  let history = event(o, `${plate === 'terrain' ? 'Terrain' : 'Route'} plate ${state}`, 'studio');
  const both = PLATES.every(p => production[p] === 'printed');
  if (both && !PLATES.every(p => (o.production || {})[p] === 'printed')) history = [...history, { at: now(), what: 'Printed, ready to pack', by: 'studio' }];
  let done = await db.updateOrder(o.id, { production, history });
  if (state !== 'queued' && ['approved', 'new'].includes(done.status)) done = await setStatus(done, 'printing');
  return done;
}

// A track you fetched by hand (e.g. from the customer's Strava link) and added in Studio.
export async function attachTrack(o, gpx) {
  const points = checkGpx(gpx);
  if (!points) throw new HttpError(400, 'No GPX.');
  const name = `${o.id}.gpx`;
  await db.putFile('tracks', name, Buffer.from(gpx, 'utf8'), 'application/gpx+xml');
  return db.updateOrder(o.id, { track_path: name, track_points: points, history: event(o, `Track added in Studio (${points.toLocaleString()} points)`, 'studio') });
}

export async function saveNote(o, note) {
  return db.updateOrder(o.id, { admin_note: clean(note, 4000) });
}

// ------------------------------------------------------------------ custom requests: price, decline, pay
// You send a price (optionally with a photo of the model). The customer pays from their order page; paying for a model
// they've already seen in the photo counts as approving it.
export async function sendQuote(o, p, image, type) {
  if (!['request', 'quoted'].includes(o.status)) throw new HttpError(409, `Can’t send a price while the order is ${o.status}.`);
  const price = Math.round(Number(p.price) * 100) / 100;
  if (!(price >= 20 && price <= 5000)) throw new HttpError(400, 'Set a price between A$20 and A$5,000.');
  const size = ['classic', 'sig', 'custom'].includes(p.size) ? p.size : 'custom';
  const patch = { status: 'quoted', size, price_aud: price, preview_note: clean(p.note, 1500) || null,
    title: clean(p.title, 32).toUpperCase() || o.title || null, subtitle: clean(p.subtitle, 70).toUpperCase() || o.subtitle || null,
    history: event(o, `Price sent: A$${price}${image ? ' with a photo' : ''}`, 'you') };
  if (image) {
    if (image.length > 3_000_000) throw new HttpError(413, 'Image too big (max 3 MB). Save it as JPEG.');
    const name = `${o.id}/${crypto.randomBytes(8).toString('hex')}.${type === 'image/png' ? 'png' : 'jpg'}`;
    await db.putFile('previews', name, image, type === 'image/png' ? 'image/png' : 'image/jpeg');
    Object.assign(patch, { preview_url: db.publicUrl('previews', name), preview_sent_at: now() });
  }
  const done = await db.updateOrder(o.id, patch);
  await send({ to: done.email, ...templates.quoted(done) });
  return done;
}

export async function declineRequest(o, note) {
  if (!['request', 'quoted'].includes(o.status)) throw new HttpError(409, 'Only custom requests can be declined. Cancel paid orders instead.');
  const text = clean(note, 1500);
  const done = await db.updateOrder(o.id, { status: 'cancelled', preview_note: text || null, history: event(o, 'Request declined' + (text ? `: ${text}` : ''), 'you') });
  await send({ to: done.email, ...templates.declined(done) });
  return done;
}

export async function payQuote(o) {
  if (o.status !== 'quoted') throw new HttpError(409, o.paid_at ? 'This order is already paid.' : 'There’s no price to pay yet.');
  const size = SIZES[o.size] && o.size !== 'custom' ? { ...SIZES[o.size], price: o.price_aud } : { name: 'custom model', mm: 0, price: o.price_aud };
  const s = await createCheckout(o, size, SHIPPING);
  await db.updateOrder(o.id, { stripe_session: s.id });
  return { url: s.url };
}
