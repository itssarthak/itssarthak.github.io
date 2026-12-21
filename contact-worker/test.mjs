// node contact-worker/test.mjs
import assert from 'node:assert';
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

let sent = 0, verified = 0;
globalThis.fetch = async (url, init) => {
  if (String(url).includes('turnstile')) { verified++; return Response.json({ success: init.body.get('response') === 'good', hostname: 'sarthakchhabra.com' }); }
  sent++; return new Response('OK');
};
const limiter = (max) => { const n = new Map(); return { limit: async ({ key }) => { n.set(key, (n.get(key) || 0) + 1); return { success: n.get(key) <= max }; } }; };
const env = { ALLOWED_ORIGINS: 'https://sarthakchhabra.com', TURNSTILE_SECRET: 's', TURNSTILE_HOSTNAMES: 'sarthakchhabra.com', PER_IP: limiter(1), GLOBAL: limiter(3) };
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
assert.equal(sent, 1);
console.log('ok');
