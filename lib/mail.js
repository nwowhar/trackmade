// Order emails through Resend. Locally (no RESEND_API_KEY, not on Vercel) they're written to dev/data/outbox/ instead.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { site } from './http.js';
import { SIZES, STATUSES, MAKE_DAYS, AUTO_APPROVE_DAYS, SHIPPING } from './config.js';

const OUTBOX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dev', 'data', 'outbox');
const FROM = () => process.env.MAIL_FROM || 'TrackMade <onboarding@resend.dev>';
export const ADMIN = () => process.env.ADMIN_EMAIL || '';

export async function send({ to, subject, html, text, replyTo }) {
  if (!to) return { skipped: true };
  if (!process.env.RESEND_API_KEY) {
    if (process.env.VERCEL) { console.warn('email not sent (RESEND_API_KEY missing):', subject); return { skipped: true }; }
    fs.mkdirSync(OUTBOX, { recursive: true });
    const f = path.join(OUTBOX, `${Date.now()}_${to.replace(/[^a-z0-9]+/gi, '_')}.html`);
    fs.writeFileSync(f, `<!-- to: ${to}\nsubject: ${subject} -->\n${html}`);
    return { local: f };
  }
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: FROM(), to: [to], subject, html, text, reply_to: replyTo || ADMIN() || undefined }),
  });
  if (!r.ok) console.error('resend', r.status, (await r.text()).slice(0, 300));   // an email failing never breaks the order
  return { ok: r.ok };
}

// ---------------------------------------------------------------- templates
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => 'A$' + Number(n || 0).toFixed(2).replace(/\.00$/, '');
export const orderLink = o => `${site()}/order/${o.ref}?t=${o.token}`;

function layout(title, body) {
  return `<!doctype html><html><body style="margin:0;background:#f1efea;font-family:Helvetica,Arial,sans-serif;color:#1d2125">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1efea;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;overflow:hidden">
<tr><td style="padding:22px 28px 6px"><img src="${site()}/email-logo.png" alt="TrackMade" width="150" style="display:block;border:0"></td></tr>
<tr><td style="padding:10px 28px 28px;font-size:16px;line-height:1.55">
<h1 style="font-size:22px;line-height:1.25;margin:8px 0 14px">${esc(title)}</h1>
${body}
</td></tr>
<tr><td style="padding:16px 28px;background:#f7f6f3;font-size:12px;color:#6b7782;line-height:1.5">TrackMade · Made to order in Australia · @trackmade.co<br>Questions? Just reply to this email.</td></tr>
</table></td></tr></table></body></html>`;
}
const button = (href, label, color = '#c8302a') =>
  `<a href="${href}" style="display:inline-block;background:${color};color:#ffffff;text-decoration:none;font-weight:bold;padding:13px 22px;border-radius:10px;margin:6px 8px 6px 0">${esc(label)}</a>`;
const rows = pairs => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:14px 0;font-size:15px">${pairs.filter(p => p[1]).map(([k, v]) =>
  `<tr><td style="padding:6px 0;color:#6b7782;width:38%">${esc(k)}</td><td style="padding:6px 0;font-weight:bold">${esc(v)}</td></tr>`).join('')}</table>`;

function summary(o) {
  const s = SIZES[o.size] || {};
  return rows([['Order', o.ref], ['Model', s.name ? `${s.name}, ${s.mm} mm` : o.size], ['Title', o.title], ['Details', o.subtitle], ['Lettering', o.font],
    ['Shipping', o.shipping_name], ['Total paid', o.amount_total ? money(o.amount_total) : null]]);
}

const RENDER_NOTE = '*This is a computer render of your model. The finished piece is printed layer by layer, so colours, texture and fine detail will look slightly different in person.';
const renderNote = () => `<p style="font-size:13px;color:#6b7782;margin:-4px 0 12px">${RENDER_NOTE}</p>`;

export const templates = {
  paid: o => ({
    subject: `Order ${o.ref} received: thanks!`,
    html: layout('Thanks, your order is in', `<p>${(o.source || '').startsWith('later:') ? 'Thanks for your order.' : 'We\'ve got everything we need to make your TrackMade.'}</p>${summary(o)}
${(o.source || '').startsWith('later:') ? `<p style="background:#fff4e8;border-radius:10px;padding:12px 14px"><b>One thing from you:</b> reply to this email with your track file attached (GPX, FIT, TCX or KML), or a link to it. We start your 3D model as soon as it arrives.</p>` : ''}
<p><b>What happens next.</b> Within 2 days of getting your track we'll email you an order confirmation with your final 3D model. Check the crop, stops and lettering, then approve it or ask for changes (free). We only start making it once you approve.</p>
<p>Made to order in Australia and shipped within ${MAKE_DAYS} days of your approval.</p>${button(orderLink(o), 'View your order', '#1d2125')}`),
  }),
  preview_sent: o => ({
    subject: `Your TrackMade is ready to check (${o.ref})`,
    html: layout('Your model is ready to check', `<p>Here's your final model. Have a look at the crop, the numbered stops and the lettering.</p>
${o.preview_url ? `<img src="${o.preview_url}" alt="Your TrackMade model" width="504" style="display:block;width:100%;max-width:504px;border-radius:10px;margin:12px 0">${renderNote()}` : ''}
${o.preview_note ? `<p style="background:#f7f6f3;border-radius:10px;padding:12px 14px">${esc(o.preview_note)}</p>` : ''}
${button(orderLink(o) + '&do=approve', 'Looks great, make it')}${button(orderLink(o) + '&do=changes', 'Request a change', '#1d2125')}
<p style="font-size:14px;color:#6b7782">No reply within ${AUTO_APPROVE_DAYS} days and we'll go ahead and make it as shown.</p>`),
  }),
  printing: o => ({
    subject: `Your TrackMade is being made (${o.ref})`,
    html: layout('Your model is being made', `<p>Thanks for approving. Your ${esc((SIZES[o.size] || {}).name || '')} model is now being made. We'll email you the tracking number as soon as it ships.</p>${button(orderLink(o), 'View your order', '#1d2125')}`),
  }),
  shipped: o => ({
    subject: `Your TrackMade has shipped (${o.ref})`,
    html: layout('It’s on its way', `<p>Your model is packed and with Australia Post.</p>${rows([['Tracking number', o.tracking_number]])}
${o.tracking_number ? button(`https://auspost.com.au/mypost/track/details/${encodeURIComponent(o.tracking_number)}`, 'Track your parcel') : ''}
<p>When it arrives, we'd love a photo of it on your shelf. Tag <b>@trackmade.co</b>.</p>`),
  }),
  request: o => ({
    subject: 'We’ve got your idea',
    html: layout('Thanks, we’ve got your idea', `<p>We'll look at what you'd like made and reply within 2 days with a 3D preview and a price.</p>
<p style="background:#f7f6f3;border-radius:10px;padding:12px 14px">${esc(o.request_text)}</p>`),
  }),
  quoted: o => ({
    subject: `Your TrackMade price (${o.ref})`,
    html: layout('Here’s your price', `${o.preview_url ? `<p>Here's your model.</p><img src="${o.preview_url}" alt="Your TrackMade model" width="504" style="display:block;width:100%;max-width:504px;border-radius:10px;margin:12px 0">${renderNote()}` : '<p>Thanks for your idea. Here’s what it costs to make.</p>'}
${o.preview_note ? `<p style="background:#f7f6f3;border-radius:10px;padding:12px 14px">${esc(o.preview_note)}</p>` : ''}
${rows([['Order', o.ref], ['Model', (SIZES[o.size] || {}).name && o.size !== 'custom' ? `${SIZES[o.size].name}, ${SIZES[o.size].mm} mm` : 'Custom'], ['Price', money(o.price_aud)], ['Shipping', `A$${SHIPPING[0].amount}, Australia Post tracked`]])}
${button(orderLink(o) + '&do=pay', `Pay ${money(o.price_aud)} and make it`)}
<p style="font-size:14px;color:#6b7782">${o.preview_url ? 'Paying approves the model in the photo. Want something changed first? Just reply to this email.' : 'Questions or changes? Just reply to this email.'}</p>`),
  }),
  declined: o => ({
    subject: `About your TrackMade idea (${o.ref})`,
    html: layout('Thanks for your idea', `<p>Sorry, this is one we can't make for you right now.</p>${o.preview_note ? `<p style="background:#f7f6f3;border-radius:10px;padding:12px 14px">${esc(o.preview_note)}</p>` : ''}<p>Nothing has been charged. Questions? Just reply to this email.</p>`),
  }),
  gift_buyer: g => ({
    subject: g.to_email ? `Your gift card for ${g.to} is on its way` : `Your TrackMade gift card for ${g.to}`,
    html: layout(g.to_email ? `We’ve emailed ${g.to} their gift card` : `Here’s ${g.to}’s gift card`,
      `<p>${g.to_email ? `Thanks! We've just sent the gift card to <b>${esc(g.to_email)}</b>. Here's a copy for you in case you'd like to print it or hand it over yourself.` : 'Thanks! Forward this email, print it, or write the code in a card.'}</p>${giftCard(g)}`),
  }),
  gift_recipient: g => ({
    subject: `${g.from} sent you a TrackMade gift card`,
    html: layout(`${g.from} sent you a gift`, giftCard(g)),
  }),
  // to Nic
  admin_gift: g => ({
    subject: `Gift card sold: ${g.label} · ${money(g.value)}`,
    html: layout('Gift card sold', rows([['Code', g.code], ['Card', g.label], ['Paid', money(g.value)], ['From', `${g.from} · ${g.buyer}`], ['For', [g.to, g.to_email].filter(Boolean).join(' · ')]])),
  }),
  admin_new: o => ({
    subject: `New order ${o.ref}: ${(SIZES[o.size] || {}).name || o.size} · ${o.title || 'no title'}`,
    html: layout(`New order ${o.ref}`, `${summary(o)}${rows([['Customer', [o.customer_name, o.email].filter(Boolean).join(' · ')], ['Track', sourceText(o)],
      ['Ship by', o.ship_by ? new Date(o.ship_by).toLocaleDateString('en-AU', { day: 'numeric', month: 'short' }) : null]])}${button(`${site()}/admin#${o.ref}`, 'Open in dashboard', '#1d2125')}`),
  }),
  admin_request: o => ({
    subject: `Custom request from ${o.email}`,
    html: layout('New custom request', `<p style="background:#f7f6f3;border-radius:10px;padding:12px 14px">${esc(o.request_text)}</p>${rows([['From', o.email], ['Link', o.link]])}${button(`${site()}/admin#${o.ref}`, 'Open in dashboard', '#1d2125')}`),
  }),
  admin_reply: o => ({
    subject: `${o.ref} ${o.status === 'approved' ? 'approved ✓' : 'needs changes'}: ${o.title || ''}`,
    html: layout(o.status === 'approved' ? `${o.ref} approved` : `${o.ref}: changes requested`,
      `${o.customer_note ? `<p style="background:#f7f6f3;border-radius:10px;padding:12px 14px">${esc(o.customer_note)}</p>` : ''}${summary(o)}${button(`${site()}/admin#${o.ref}`, 'Open in dashboard', '#1d2125')}`),
  }),
};

// The gift card itself: who it's for, the message, the code and how to use it.
function giftCard(g) {
  return `<div style="border:2px solid #1d2125;border-radius:14px;padding:20px 22px;margin:16px 0;background:#faf9f6">
<p style="margin:0;font-size:13px;letter-spacing:.12em;text-transform:uppercase;color:#6b7782">TrackMade gift card</p>
<p style="margin:6px 0 2px;font-size:20px;font-weight:bold">For ${esc(g.to)}</p>
<p style="margin:0 0 12px;color:#6b7782">From ${esc(g.from)}</p>
${g.message ? `<p style="white-space:pre-wrap;font-style:italic;margin:0 0 14px">“${esc(g.message)}”</p>` : ''}
<p style="margin:0 0 4px">A ${esc(g.size.name)} terrain model (${g.size.mm} mm) of any trek, ride, run or road trip, delivered anywhere in Australia.</p>
<p style="margin:16px 0 6px;font-size:13px;color:#6b7782">Gift card code</p>
<p style="margin:0;font:bold 26px/1.2 'Courier New',monospace;letter-spacing:.08em;color:#c8302a">${esc(g.code)}</p>
</div>
<p><b>How to use it:</b> design the model on trackmade.com.au with your own GPS track or one of 50 famous routes, then enter the code at checkout. Delivery is included, and you approve your 3D model before it's made. Want the bigger Signature size? Just pay the difference.</p>
${button(`${site()}/?code=${encodeURIComponent(g.code)}#build`, 'Design yours')}
<p style="font-size:13px;color:#6b7782">One use. Never expires. Can’t be swapped for cash.</p>`;
}

export function sourceText(o) {
  if (o.source === 'strava') return `Strava (${(o.strava_ids || []).length} activities)`;
  if (o.source === 'file') return 'GPX file';
  if (o.source === 'link') return o.link || 'Link';
  if ((o.source || '').startsWith('famous:')) return 'Route library: ' + o.source.slice(7);
  if ((o.source || '').startsWith('later:')) return `Sending it by email (${o.source.slice(6)})`;
  return o.source || '';
}

export const statusLabel = s => (STATUSES[s] || {}).label || s;
