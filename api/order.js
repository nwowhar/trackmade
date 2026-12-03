// Customer-facing order API (one function so we stay well under Vercel's function limit).
//   POST /api/order?a=create   {size,email,title,subtitle,font,source,link,strava,gpx,note} -> {url} (Stripe Checkout)
//   POST /api/order?a=request  {email,what,link}                                       -> {ref}  (fully custom idea)
//   GET  /api/order?a=view&ref=TM-1001&t=TOKEN                                         -> the order, for the order page
//   POST /api/order?a=contact  {email,name,message}                                 -> {ok}   (question from the contact form)
//   POST /api/order?a=respond  {ref,t,action:'approve'|'changes',note}                 -> the order
//   POST /api/order?a=check    {text}                                                  -> {links:[{url,site,state,title,km}]} (can we see their activity?)
//   POST /api/order?a=pay      {ref,t}                                                 -> {url} (pay a custom request's price)
//   POST /api/order?a=gift     {tier,email,from,to,to_email,message}                  -> {url} (buy a gift card)
//   GET  /api/order?a=ping                                                             -> {ok} (daily Vercel cron: keeps the free Supabase project from pausing)
import { handle, query, json, readJson, HttpError } from '../lib/http.js';
import * as orders from '../lib/orders.js';
import { checkLinks } from '../lib/linkcheck.js';
import { listOrders, live } from '../lib/db.js';

export default handle(async (req, res) => {
  const a = query(req).a;
  if (a === 'ping') {   // one tiny read a day so Supabase sees activity; returns nothing about orders
    if (process.env.CRON_SECRET && req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) throw new HttpError(401, 'Not allowed');
    if (live()) await listOrders({ limit: 1 });
    return json(res, 200, { ok: true });
  }
  if (a === 'view' && req.method === 'GET') {
    const q = query(req);
    return json(res, 200, orders.publicView(await orders.forCustomer(q.ref, q.t)));
  }
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
  if (a === 'create') return json(res, 200, await orders.createOrder(await readJson(req, 4_000_000)));
  if (a === 'gift') return json(res, 200, await orders.buyGift(await readJson(req, 20_000)));
  if (a === 'request') return json(res, 200, await orders.createRequest(await readJson(req, 20_000)));
  if (a === 'contact') return json(res, 200, await orders.contactMessage(await readJson(req, 20_000)));
  if (a === 'respond') {
    const b = await readJson(req, 20_000);
    const o = await orders.forCustomer(b.ref, b.t);
    return json(res, 200, orders.publicView(await orders.respond(o, b.action === 'approve' ? 'approve' : 'changes', b.note)));
  }
  if (a === 'check') return json(res, 200, { links: await checkLinks((await readJson(req, 8000)).text) });
  if (a === 'pay') {
    const b = await readJson(req, 2000);
    return json(res, 200, await orders.payQuote(await orders.forCustomer(b.ref, b.t)));
  }
  throw new HttpError(404, 'Not found');
});
