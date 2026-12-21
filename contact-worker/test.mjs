// node contact-worker/test.mjs
import assert from 'node:assert';
import { createHmac } from 'node:crypto';
import worker, { emailFlag, buildEmail, retryQueue, backoff } from './src/index.js';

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
  lastReach = JSON.parse(init.body); assert.equal(lastReach.event, 'lead'); assert.equal(lastReach.agentId, 'leads');
  sent++; return new Response(reachUp === true ? '{"accepted":true}' : 'nope', { status: reachUp === true ? 202 : reachUp || 503 });
};
const kv = new Map();
const LEADS = { put: async (k, v, o) => { kv.set(k, { v, metadata: o && o.metadata }); }, get: async k => kv.has(k) ? kv.get(k).v : null,
  delete: async k => { kv.delete(k); }, list: async ({ prefix }) => ({ keys: [...kv].filter(([k]) => k.startsWith(prefix)).map(([name, x]) => ({ name, metadata: x.metadata })), list_complete: true }) };
const keys = p => [...kv.keys()].filter(k => k.startsWith(p));
const waits = []; const ctx = { waitUntil: p => waits.push(p) }; const flush = () => Promise.all(waits.splice(0));
const limiter = (max) => { const n = new Map(); return { limit: async ({ key }) => { n.set(key, (n.get(key) || 0) + 1); return { success: n.get(key) <= max }; } }; };
const env = { LEADS, REACH_SECRET: 'shh', ALLOWED_ORIGINS: 'https://sarthakchhabra.com', TURNSTILE_SECRET: 's', TURNSTILE_HOSTNAMES: 'sarthakchhabra.com', PER_IP: limiter(1), GLOBAL: limiter(3) };
const st = async (r, en = env) => (await worker.fetch(r, en, ctx)).status;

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
assert.equal(keys('lead:').length, 1); assert.equal(keys('unsent:').length, 0);   // delivered: moved out of the queue

// Mac mini down: lead queued, one inline retry, visitor still told "sent"
reachUp = false; sent = 0;
assert.equal(await st(req(ok, { ip: 'd' }), { ...env, GLOBAL: undefined }), 200);
await flush();
assert.equal(sent, 2); assert.equal(keys('unsent:').length, 1);
const q = JSON.parse(kv.get(keys('unsent:')[0]).v); assert.equal(q.attempts, 2);
// a 200 is not a 202: still unsent
reachUp = 200; await retryQueue(env, q.nextAt); assert.equal(keys('unsent:').length, 1);
// cron: not due yet → no call; due → delivered on 202
sent = 0; reachUp = true;
await retryQueue(env, Date.now()); assert.equal(sent, 0);
await retryQueue(env, Date.now() + 7 * 3600e3); assert.equal(sent, 1); assert.equal(keys('unsent:').length, 0); assert.equal(keys('lead:').length, 2);
// gives up after 7 days
reachUp = false;
assert.equal(await st(req(ok, { ip: 'i' }), { ...env, GLOBAL: undefined }), 200); await flush();
await retryQueue(env, Date.now() + 8 * 24 * 3600e3);
assert.equal(keys('unsent:').length, 0); assert.equal(keys('failed:').length, 1);
assert.deepEqual([1, 2, 3, 10].map(backoff), [5, 10, 20, 360].map(m => m * 60e3));
// nothing worked at all: 502 so the page falls back to direct EmailJS
assert.equal(await st(req(ok, { ip: 'e' }), { ...env, GLOBAL: undefined, LEADS: { put: async () => { throw 1; } } }), 502);
// EmailJS key set: email goes too
reachUp = true;
assert.equal(await st(req(ok, { ip: 'g' }), { ...env, GLOBAL: undefined, EMAILJS_PRIVATE_KEY: 'p' }), 200);
assert.equal(emails, 1);
console.log('ok');
