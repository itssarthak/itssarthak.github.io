// node contact-worker/test.mjs
import assert from 'node:assert';
import worker, { emailFlag, buildEmail } from './src/index.js';

assert.equal(emailFlag('jane@gmail.com'), '');
assert.match(emailFlag('a@mailinator.com'), /disposable/);
assert.match(emailFlag('x@sub.yopmail.com'), /disposable/);
assert.match(emailFlag('test@acme.io'), /made up/);
assert.match(emailFlag('nope'), /invalid/);

const req = (body, origin = 'https://sarthakchhabra.com') => Object.assign(new Request('https://w.dev/contact', { method: 'POST',
  headers: { Origin: origin, 'CF-Connecting-IP': '1.2.3.4', 'User-Agent': 'UA' }, body: JSON.stringify(body) }),
  { cf: { city: 'Gurgaon', country: 'IN', asn: 24560, asOrganization: 'Airtel' } });
const ok = { fullname: 'Jane', email: 'jane@gmail.com', message: 'hi', ms: 9000, client: { source: { pages: 3 }, device: { os: 'macOS' } } };

const e = buildEmail(ok, req(ok));
assert.equal(e.subject, 'New lead: Jane (Gurgaon, IN)');
for (const s of ['Message', 'Contact', 'Location', 'Device', 'Source']) assert.ok(e.text.includes('———— ' + s), s);
assert.ok(e.text.includes('AS24560 Airtel'));

let sent = 0; globalThis.fetch = async () => { sent++; return new Response('OK'); };
const env = { ALLOWED_ORIGINS: 'https://sarthakchhabra.com' };
assert.equal((await worker.fetch(req({ ...ok, website: 'x' }), env)).status, 200); // honeypot: silent drop
assert.equal((await worker.fetch(req({ ...ok, ms: 500 }), env)).status, 200);      // too fast: silent drop
assert.equal(sent, 0);
assert.equal((await worker.fetch(req(ok, 'https://evil.com'), env)).status, 403);
for (let i = 0; i < 5; i++) assert.equal((await worker.fetch(req(ok), env)).status, 200);
assert.equal(sent, 5);
assert.equal((await worker.fetch(req(ok), env)).status, 429);                    // 6th in 10 min
console.log('ok');
