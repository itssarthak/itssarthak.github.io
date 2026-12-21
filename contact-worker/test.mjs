// node contact-worker/test.mjs
import assert from 'node:assert';
import { createHmac } from 'node:crypto';
import worker, { emailFlag, buildEmail } from './src/index.js';

assert.equal(emailFlag('jane@gmail.com'), '');
assert.match(emailFlag('a@mailinator.com'), /disposable/);
assert.match(emailFlag('x@sub.yopmail.com'), /disposable/);
assert.match(emailFlag('test@acme.io'), /made up/);
assert.match(emailFlag('nope'), /invalid/);

let ipN = 0;
const req = (body, { origin = 'https://sarthakchhabra.com', ip = '1.2.3.4', raw } = {}) => Object.assign(new Request('https://w.dev/contact', { method: 'POST',
  headers: { Origin: origin, 'CF-Connecting-IP': ip, 'User-Agent': 'UA', 'Content-Type': 'application/json' }, body: raw ?? JSON.stringify(body) }),
  { cf: { city: 'Gurgaon', country: 'IN', asn: 24560, asOrganization: 'Airtel' } });
const ok = { fullname: 'Jane', email: 'jane@gmail.com', message: 'hi', ms: 9000, token: 'good', client: { source: { pages: 3 }, device: { os: 'macOS' } } };

const e = buildEmail(ok, req(ok));
assert.equal(e.subject, 'New lead: Jane (Gurgaon, IN)');
for (const s of ['Message', 'Contact', 'Location', 'Device', 'Source']) assert.ok(e.text.includes('———— ' + s), s);
assert.ok(e.text.includes('AS24560 Airtel'));

let sent = 0, verified = 0, emails = 0, reachUp = true, lastReach;
globalThis.fetch = async (url, init) => {
  if (String(url).includes('turnstile')) { verified++; return Response.json({ success: init.body.get('response') === 'good', hostname: 'sarthakchhabra.com' }); }
  if (String(url).includes('emailjs')) { emails++; return new Response('OK'); }
  // homeAgent's contact-worker source: event "lead", HMAC sha256 of the exact body
  assert.equal(init.headers['X-Signature'], 'sha256=' + createHmac('sha256', 'shh').update(init.body).digest('hex'));
  assert.equal(init.headers['X-Source'], 'contact-worker');
  lastReach = JSON.parse(init.body); assert.equal(lastReach.event, 'lead'); assert.equal(lastReach.agentId, 'main');
  sent++; return new Response(reachUp ? '{"accepted":true}' : 'down', { status: reachUp ? 202 : 503 });
};
const kv = new Map(); const LEADS = { put: async (k, v, o) => { kv.set(k, { v: JSON.parse(v), meta: o.metadata }); } };
const limiter = (max) => { const n = new Map(); return { limit: async ({ key }) => { n.set(key, (n.get(key) || 0) + 1); return { success: n.get(key) <= max }; } }; };
const env = { LEADS, REACH_SECRET: 'shh', ALLOWED_ORIGINS: 'https://sarthakchhabra.com', TURNSTILE_SECRET: 's', TURNSTILE_HOSTNAMES: 'sarthakchhabra.com', PER_IP: limiter(1), GLOBAL: limiter(3) };
const st = async (r, en = env) => (await worker.fetch(r, en)).status;

assert.equal(await st(req(ok, { origin: 'https://evil.com' })), 403);
assert.equal(await st(req(null, { raw: 'x'.repeat(11 * 1024) })), 413);
assert.equal(verified, 0);                                           // rejected before any outbound call
assert.equal(await st(req({ ...ok, token: 'bad' }, { ip: 'a' })), 403);
assert.equal(await st(req({ ...ok, token: undefined }, { ip: 'a' })), 403);
assert.equal(await st(req(ok, { ip: 'a' }), { ...env, TURNSTILE_SECRET: '' }), 403); // missing secret fails closed
assert.equal(await st(req({ ...ok, website: 'x' }, { ip: 'h' })), 200); // honeypot: silent drop
assert.equal(await st(req({ ...ok, ms: 500 }, { ip: 'f' })), 200);      // too fast: silent drop
assert.equal(sent, 0);
assert.equal(await st(req(ok, { ip: 'b' })), 200);
assert.equal(await st(req(ok, { ip: 'b' })), 429);                     // per-IP binding
assert.equal(await st(req(ok, { ip: 'c' })), 429);                     // global cap (h, f, b already used 3)
assert.equal(sent, 1); assert.equal(emails, 0);                       // no EmailJS without its private key
assert.ok(lastReach.payload.text.startsWith('New lead: Jane (Gurgaon, IN)'));
assert.ok(!lastReach.payload.text.includes('Visitor details'));           // WhatsApp gets the neat summary only
assert.equal([...kv.values()].at(-1).meta.whatsapp, true);
// Mac mini down: lead still stored, marked unsent, visitor still told "sent"
reachUp = false;
assert.equal(await st(req(ok, { ip: 'd' }), { ...env, GLOBAL: undefined }), 200);
assert.equal([...kv.values()].at(-1).meta.whatsapp, false);
// nothing worked at all: 502 so the page falls back to direct EmailJS
assert.equal(await st(req(ok, { ip: 'e' }), { ...env, GLOBAL: undefined, LEADS: { put: async () => { throw 1; } } }), 502);
// EmailJS key set: email goes too
reachUp = true;
assert.equal(await st(req(ok, { ip: 'g' }), { ...env, GLOBAL: undefined, EMAILJS_PRIVATE_KEY: 'p' }), 200);
assert.equal(emails, 1);
console.log('ok');
