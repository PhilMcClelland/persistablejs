// Tokens signed with a private key (ES256): the store holds only the public half (TOKEN_PUBLIC_KEY), so it can check a
// token and never make one. Checked through the Worker's code (tests/mock.mjs), the same rules server.mjs runs.
//   node tests/es256.mjs
import { webcrypto, generateKeyPairSync, sign as nodeSign, createHmac } from 'node:crypto';
import mock, { env } from './mock.mjs';
import { token } from '../token.mjs';
const crypto = webcrypto, S = 'https://store.example', SPACE = 'review/es256';
let failed = 0;
const step = async (name, fn) => { try { await fn(); console.log('  ok   ' + name); } catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); } };
const b64 = v => Buffer.from(typeof v === 'string' ? v : v instanceof Uint8Array ? v : JSON.stringify(v)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);
const at = (t, path = 'notes') => S + '/v1/s/' + encodeURIComponent(SPACE) + '/' + path + '?token=' + encodeURIComponent(t);
const ask = async (t, init) => { const r = await mock(at(t), init); return { status: r.status, body: await r.json().catch(() => null) }; };
const write = (t, data) => ask(t, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data }) });

async function pair(kid) {
  const p = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const j = await crypto.subtle.exportKey('jwk', p.privateKey);
  const priv = { kty: 'EC', crv: 'P-256', x: j.x, y: j.y, d: j.d }, pub = { kty: 'EC', crv: 'P-256', x: j.x, y: j.y };
  if (kid) { priv.kid = kid; pub.kid = kid; }
  return { priv, pub, key: p.privateKey };
}
/* a token put together by hand, signed with ECDSA P-256 (raw r||s) unless told otherwise */
async function forge(claims, { head = { alg: 'ES256', typ: 'JWT' }, key, raw } = {}) {
  const body = b64(head) + '.' + b64(Object.assign({ space: SPACE, sub: 'mallory', exp: now() + 300 }, claims));
  const sig = raw ? raw(body) : new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(body)));
  return body + '.' + b64(sig);
}
const A = await pair('site-a'), B = await pair('site-b'), SECRET = 'hs256-secret-for-this-test-' + 'q'.repeat(20);
const use = (pub, secret) => { if (pub === undefined) delete env.TOKEN_PUBLIC_KEY; else env.TOKEN_PUBLIC_KEY = typeof pub === 'string' ? pub : JSON.stringify(pub); if (secret === undefined) delete env.TOKEN_SECRET; else env.TOKEN_SECRET = secret; };

await step('a token from token.mjs with the private key is let in, and the person writes', async () => {
  use(A.pub);
  const t = await token(A.priv, { space: SPACE, person: 'ada' }), head = JSON.parse(Buffer.from(t.split('.')[0], 'base64url'));
  if (head.alg !== 'ES256' || head.kid !== 'site-a') throw new Error('head ' + JSON.stringify(head));
  const r = await write(t, { text: 'hello' }); if (r.status !== 201) throw new Error('write ' + r.status + ' ' + JSON.stringify(r.body));
  const again = await token(JSON.stringify(A.priv), { space: SPACE, person: 'ada' });   // the key as its JSON text, as from an env file
  if ((await ask(again)).status !== 200) throw new Error('the key as JSON text was not taken');
});
await step('a token signed by another library (Node\'s own crypto.sign, as JWT libraries do) is let in', async () => {
  use(A.pub);
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  use(publicKey.export({ format: 'jwk' }));
  const t = await forge({}, { raw: body => nodeSign('sha256', Buffer.from(body), { key: privateKey, dsaEncoding: 'ieee-p1363' }) });
  const r = await ask(t); if (r.status !== 200) throw new Error(r.status + ' ' + JSON.stringify(r.body));
  /* Node signs in DER unless told otherwise; JWS wants r||s, and a DER signature is refused */
  const der = await forge({}, { raw: body => nodeSign('sha256', Buffer.from(body), privateKey) });
  if ((await ask(der)).status !== 401) throw new Error('a DER signature was let in');
});
await step('the same person is the same author whichever way the site signs, so it can move to keys', async () => {
  use(A.pub, SECRET);
  const viaKey = await write(await token(A.priv, { space: SPACE, person: 'same' }), { n: 1 });
  const viaSecret = await write(await token(SECRET, { space: SPACE, person: 'same' }), { n: 2 });
  if (viaKey.status !== 201 || viaSecret.status !== 201 || viaKey.body.owner !== viaSecret.body.owner) throw new Error('owners ' + viaKey.body?.owner + ' / ' + viaSecret.body?.owner);
});
await step('each kind of token is checked only with its own setting', async () => {
  use(A.pub);   // no TOKEN_SECRET
  if ((await ask(await token(SECRET, { space: SPACE, person: 'x' }))).status !== 401) throw new Error('an HS256 token was let in with no TOKEN_SECRET');
  use(undefined, SECRET);   // no TOKEN_PUBLIC_KEY
  if ((await ask(await token(A.priv, { space: SPACE, person: 'x' }))).status !== 401) throw new Error('an ES256 token was let in with no TOKEN_PUBLIC_KEY');
  use(undefined, undefined);
  const r = await ask(await token(A.priv, { space: SPACE, person: 'x' })); if (r.status !== 403) throw new Error('a store with neither said ' + r.status);
});
await step('an HS256 token made with the public key as its secret is refused (the store does not let the token choose)', async () => {
  const pubText = JSON.stringify(A.pub); use(pubText);
  const t = await forge({}, { head: { alg: 'HS256', typ: 'JWT' }, raw: body => createHmac('sha256', pubText).update(body).digest() });
  if ((await ask(t)).status !== 401) throw new Error('let in');
  use(pubText, pubText.padEnd(32, ' '));   // even where the secret happens to be that very text, an ES256 token is still checked with the key
  const t2 = await forge({}, { head: { alg: 'ES256', typ: 'JWT' }, raw: body => createHmac('sha256', pubText.padEnd(32, ' ')).update(body).digest() });
  if ((await ask(t2)).status !== 401) throw new Error('an HMAC under ES256 was let in');
});
await step('a token that brings its own key or rules is refused', async () => {
  use(A.pub);
  for (const extra of [{ jwk: B.pub }, { jku: 'https://evil.example/keys' }, { x5u: 'https://evil.example/c' }, { x5c: ['MIIB'] }, { crit: ['exp'] }]) {
    const t = await forge({}, { head: Object.assign({ alg: 'ES256', typ: 'JWT', kid: 'site-a' }, extra), key: A.key });
    if ((await ask(t)).status !== 401) throw new Error('let in with ' + Object.keys(extra)[0]);
  }
  for (const alg of ['none', 'RS256', 'ES384', 'EdDSA', 'es256']) {
    const t = await forge({}, { head: { alg, typ: 'JWT' }, key: A.key });
    if ((await ask(t)).status !== 401) throw new Error('let in with alg ' + alg);
  }
});
await step('which key: by kid among several; a token for another key, or none named among several, is refused', async () => {
  use({ keys: [A.pub, B.pub] });
  if ((await ask(await token(B.priv, { space: SPACE, person: 'x' }))).status !== 200) throw new Error('key b by kid');
  if ((await ask(await forge({}, { key: A.key }))).status !== 401) throw new Error('no kid among several was let in');
  if ((await ask(await forge({}, { head: { alg: 'ES256', kid: 'site-a' }, key: B.key }))).status !== 401) throw new Error('signed by b, saying a');
  use(A.pub);
  if ((await ask(await forge({}, { head: { alg: 'ES256', kid: 'site-b' }, key: A.key }))).status !== 401) throw new Error('one key named a, token naming b');
  if ((await ask(await forge({}, { key: A.key }))).status !== 200) throw new Error('one key, no kid in the token');
  use({ kty: 'EC', crv: 'P-256', x: A.pub.x, y: A.pub.y });
  if ((await ask(await forge({}, { head: { alg: 'ES256', kid: 'anything' }, key: A.key }))).status !== 200) throw new Error('one key with no kid takes any kid');
});
await step('a TOKEN_PUBLIC_KEY that is not a P-256 public key is refused, saying why, and a private key above all', async () => {
  const t = await token(A.priv, { space: SPACE, person: 'x' });
  for (const [what, value, says] of [['a private key', A.priv, /private/], ['another curve', Object.assign({}, A.pub, { crv: 'P-384' }), /P-256/], ['RSA', { kty: 'RSA', n: 'x', e: 'AQAB' }, /P-256/],
    ['another alg', Object.assign({}, A.pub, { alg: 'RS256' }), /ES256/], ['not JSON', 'not json', /JSON/], ['two keys, one without a kid', { keys: [A.pub, { kty: 'EC', crv: 'P-256', x: B.pub.x, y: B.pub.y }] }, /kid/],
    ['a point not on the curve', Object.assign({}, A.pub, { x: B.pub.x }), /not a P-256/]]) {
    use(value); const r = await ask(t);
    if (r.status !== 500 || !says.test(r.body && r.body.message)) throw new Error(what + ': ' + r.status + ' ' + JSON.stringify(r.body));
  }
});
await step('the claims are checked as for any token: space, time, owner and read', async () => {
  use(A.pub);
  const c = async claims => (await ask(await forge(claims, { key: A.key }))).status;
  if (await c({ space: 'other' }) !== 403) throw new Error('another space');
  if (await c({ exp: now() - 10 }) !== 401) throw new Error('run out');
  if (await c({ exp: now() + 7200 }) !== 401) throw new Error('two hours');
  if (await c({ read: 'true' }) !== 401) throw new Error('read as text');
  const r = await ask(await token(A.priv, { space: SPACE, person: 'reader', read: true }), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"data":{}}' });
  if (r.status !== 403) throw new Error('a reader wrote: ' + r.status);
});
use(undefined, undefined);
console.log(failed ? '\n' + failed + ' check(s) failed.' : '\nAll ES256 checks passed.');
process.exit(failed ? 1 : 0);
