// POST /contact: the portfolio's contact form lands here. We add what only the server can see (IP, rough location,
// network), drop obvious spam, store the lead in KV, then send it to Sarthak's WhatsApp via homeAgent (and by
// EmailJS too, only if EMAILJS_PRIVATE_KEY is set).

const MIN_FILL_MS = 3000;           // a human takes longer than this to fill the form
const MAX_BYTES = 10 * 1024;        // a real message with all its details is ~3 KB
const RATE = { max: 3, windowMs: 10 * 60 * 1000 }; // per IP
// The PER_IP / GLOBAL Rate Limiting bindings (wrangler.toml) are the real limits, but they only count per 10 s or 60 s.
// ponytail: this 3-per-10-min layer is per-isolate memory and resets when Cloudflare recycles the Worker; move it to
// a Durable Object if spam ever gets past the bindings.
const hits = new Map();

async function humanCheck(token, ip, env) {
  if (!env.TURNSTILE_SECRET) return false; // fail closed: a missing secret must not open the door
  if (typeof token !== 'string' || !token || token.length > 2048) return false;
  const form = new FormData();
  form.append('secret', env.TURNSTILE_SECRET); form.append('response', token); form.append('remoteip', ip);
  try {
    const r = await (await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form })).json();
    return r.success === true && (!env.TURNSTILE_HOSTNAMES || env.TURNSTILE_HOSTNAMES.split(',').includes(r.hostname));
  } catch { return false; }
}

const DISPOSABLE = ['example.com', 'example.org', 'example.net', 'test.com', 'mailinator.com', 'guerrillamail.com',
  'guerrillamail.info', 'sharklasers.com', '10minutemail.com', 'tempmail.com', 'temp-mail.org', 'yopmail.com',
  'trashmail.com', 'getnada.com', 'dispostable.com', 'throwawaymail.com', 'maildrop.cc', 'fakeinbox.com',
  'mailnesia.com', 'emailondeck.com', 'mintemail.com', 'mohmal.com', 'tempail.com', 'burnermail.io'];

export function emailFlag(email) {
  const at = String(email || '').toLowerCase().trim();
  const domain = at.split('@')[1] || '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(at)) return 'looks invalid';
  if (DISPOSABLE.some(d => domain === d || domain.endsWith('.' + d))) return 'disposable / fake domain (' + domain + ')';
  if (/^(test|asdf|qwerty|abc|aaa+|xxx+|fake|none|no-?reply)@/.test(at)) return 'looks made up';
  return '';
}

function rateLimited(ip, now = Date.now()) {
  const list = (hits.get(ip) || []).filter(t => now - t < RATE.windowMs);
  list.push(now); hits.set(ip, list);
  if (hits.size > 5000) hits.clear(); // keep memory bounded
  return list.length > RATE.max;
}

const line = (k, v) => (v === undefined || v === null || v === '' ? null : (k + ':').padEnd(16) + v);
const section = (title, rows) => '———— ' + title + ' ————\n' + rows.filter(Boolean).join('\n');

export function buildEmail(body, req) {
  const cf = req.cf || {}, h = req.headers, c = body.client || {}, s = c.source || {}, d = c.device || {};
  const where = [cf.city, cf.country].filter(Boolean).join(', ') || 'unknown location';
  const flag = emailFlag(body.email);
  const name = String(body.fullname || '').trim();
  const parts = [
    section('Message', [String(body.message || '').trim()]),
    section('Contact', [line('name', name), line('email', body.email + (flag ? '  ⚠ ' + flag : '')), line('phone', body.phone), line('sent via', body.via)]),
    section('Location', [line('ip', h.get('CF-Connecting-IP')), line('city', cf.city), line('region', cf.region),
      line('country', cf.country), line('postal', cf.postalCode),
      line('lat/long', cf.latitude ? cf.latitude + ', ' + cf.longitude + '  https://maps.google.com/?q=' + cf.latitude + ',' + cf.longitude : ''),
      line('timezone', cf.timezone), line('network', cf.asn ? 'AS' + cf.asn + ' ' + (cf.asOrganization || '') : '')]),
    section('Device', [line('type', d.type), line('os', d.os), line('browser', d.browser), line('screen', d.screen),
      line('viewport', d.viewport), line('language', d.language || h.get('Accept-Language')), line('timezone', d.timezone),
      line('dark mode', d.dark === undefined ? '' : d.dark ? 'yes' : 'no'), line('touch', d.touch === undefined ? '' : d.touch ? 'yes' : 'no'),
      line('user agent', h.get('User-Agent'))]),
    section('Source', [line('referrer', s.referrer || 'direct / none'), line('utm', s.utm), line('gclid', s.gclid), line('fbclid', s.fbclid),
      line('landing page', s.landing), line('current page', s.page), line('first referrer', s.firstReferrer), line('first landing', s.firstLanding),
      line('pages viewed', s.pages), line('time on site', s.timeOnSite), line('origin', h.get('Origin')), line('referer hdr', h.get('Referer'))]),
  ];
  const summary = parts.join('\n\n');
  const text = body.visitor ? summary + '\n\n' + section('Visitor details (from the browser)', [String(body.visitor)]) : summary;
  return { subject: 'New lead: ' + (name || 'no name') + ' (' + where + ')' + (flag ? ' ⚠' : ''), summary, text };
}

// homeAgent's "contact-worker" source: forward-only, accepts just event "lead" and posts the text to the "Website Leads"
// WhatsApp group with no AI turn. Its own secret, never the macbook one (that one can prompt homeAgent).
// Delivered means HTTP 202 and nothing else.
export async function reachHome(text, env) {
  if (!env.REACH_SECRET) return false;
  const body = JSON.stringify({ agentId: 'leads', event: 'lead', payload: { text } });
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.REACH_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)))].map(b => b.toString(16).padStart(2, '0')).join('');
  try {
    const r = await fetch(env.REACH_URL || 'https://reach.filedownloader.in/event', { method: 'POST', body,
      headers: { 'Content-Type': 'application/json', 'X-Source': 'contact-worker', 'X-Signature': 'sha256=' + sig } });
    return r.status === 202;
  } catch { return false; }
}

// The queue, in KV. unsent:<id> waits for WhatsApp; delivered moves to lead:<id>; after GIVE_UP_MS it moves to failed:<id>.
const MIN = 60 * 1000, GIVE_UP_MS = 7 * 24 * 60 * MIN, CRON_BATCH = 20;
export const backoff = attempts => Math.min(5 * MIN * 2 ** Math.max(0, attempts - 1), 6 * 60 * MIN); // 5m, 10m, 20m … 6h
const meta = r => ({ created: r.created, attempts: r.attempts, nextAt: r.nextAt });
const queue = (env, r) => env.LEADS.put('unsent:' + r.id, JSON.stringify(r), { metadata: meta(r) });

// One delivery attempt for a queued lead; updates the queue either way. Returns true when WhatsApp took it.
export async function deliver(env, r, now = Date.now()) {
  if (await reachHome(r.whatsapp, env)) {
    await env.LEADS.put('lead:' + r.id, JSON.stringify({ ...r, sentAt: now }));
    await env.LEADS.delete('unsent:' + r.id);
    return true;
  }
  r.attempts++; r.nextAt = now + backoff(r.attempts);
  await queue(env, r);
  return false;
}

// Cron (every 5 min): retry what is due, give up on anything older than 7 days.
export async function retryQueue(env, now = Date.now()) {
  let cursor, done = 0;
  do {
    const page = await env.LEADS.list({ prefix: 'unsent:', cursor });
    for (const k of page.keys) {
      const m = k.metadata || {};
      if (m.nextAt > now) continue;
      if (done++ >= CRON_BATCH) return; // the rest wait for the next run (free plan: 50 outbound requests per run)
      const r = JSON.parse(await env.LEADS.get(k.name));
      if (!r) continue;
      if (now - r.created > GIVE_UP_MS) { await env.LEADS.put('failed:' + r.id, JSON.stringify(r)); await env.LEADS.delete(k.name); continue; }
      await deliver(env, r, now);
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
}

async function sendEmailJs(body, subject, text, env) {
  try {
    const r = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ service_id: env.EMAILJS_SERVICE_ID, template_id: env.EMAILJS_TEMPLATE_ID,
        user_id: env.EMAILJS_PUBLIC_KEY, accessToken: env.EMAILJS_PRIVATE_KEY,
        template_params: { fullname: body.fullname, email: body.email, subject, message: text } })
    });
    return r.ok;
  } catch { return false; }
}

export default {
  async scheduled(event, env, ctx) { if (env.LEADS) ctx.waitUntil(retryQueue(env)); },
  async fetch(req, env, ctx) {
    const origin = req.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim());
    const cors = { 'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0] || '', 'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin' };
    const reply = (status, msg) => new Response(JSON.stringify({ ok: status < 300, msg }), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

    // Cheapest checks first; nothing below runs for a request that fails one.
    if (!allowed.includes(origin)) return reply(403, 'origin not allowed');
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (new URL(req.url).pathname !== '/contact' || req.method !== 'POST') return reply(404, 'not found');
    if (!/^application\/json/.test(req.headers.get('Content-Type') || '')) return reply(415, 'json only');
    if (+(req.headers.get('Content-Length') || 0) > MAX_BYTES) return reply(413, 'too large');
    const raw = await req.text();
    if (raw.length > MAX_BYTES) return reply(413, 'too large');

    let body;
    try { body = JSON.parse(raw); } catch { return reply(400, 'bad json'); }
    if (!body || typeof body !== 'object') return reply(400, 'bad json');
    const ip = req.headers.get('CF-Connecting-IP') || 'unknown';

    // Turnstile before anything else touches the message. Only verified humans count against the limits below,
    // so bots can't use up the global cap and lock real visitors out.
    if (!(await humanCheck(body.token, ip, env))) return reply(403, 'verification failed, reload the page and try again');

    if (env.PER_IP && !(await env.PER_IP.limit({ key: ip })).success) return reply(429, 'too many messages, try again later');
    if (env.GLOBAL && !(await env.GLOBAL.limit({ key: 'all' })).success) return reply(429, 'busy, try again in a minute');
    if (rateLimited(ip)) return reply(429, 'too many messages, try again later');

    for (const k of ['fullname', 'email', 'message']) if (typeof body[k] !== 'string' || !body[k].trim()) return reply(400, 'missing ' + k);
    if (body.fullname.length > 200 || body.email.length > 254 || String(body.phone || '').length > 40) return reply(400, 'field too long');
    // Spam: answer "ok" so bots don't learn what tripped them, and send nothing.
    if (body.website) return reply(200, 'ok');
    if (typeof body.ms === 'number' && body.ms < MIN_FILL_MS) return reply(200, 'ok');

    const { subject, summary, text } = buildEmail(body, req);
    // 1) Queue first (unsent), so a lead survives the Mac mini being down. 2) Send now; one quick retry; then the cron.
    const now = Date.now();
    const r = { id: new Date(now).toISOString() + '-' + crypto.randomUUID().slice(0, 8), subject, text, whatsapp: subject + '\n\n' + summary,
      ip, created: now, attempts: 0, nextAt: now };
    let stored = false;
    if (env.LEADS) stored = await queue(env, r).then(() => true, () => false);
    let delivered = stored ? await deliver(env, r).catch(() => false) : await reachHome(r.whatsapp, env);
    if (!delivered && stored) ctx.waitUntil(deliver(env, r).catch(() => false)); // the inline retry, after we answer
    // 3) EmailJS, only if its private key is set.
    const emailed = env.EMAILJS_PRIVATE_KEY ? await sendEmailJs(body, subject, text, env) : false;
    if (!stored && !delivered && !emailed) return reply(502, 'could not deliver');
    return reply(200, 'ok');
  }
};
