// core.js on any runtime with the web platform: the rules answer the same on Node, Deno and Bun (CI runs all three).
//   node tests/portable.mjs   ·   deno run --allow-read tests/portable.mjs   ·   bun tests/portable.mjs
import { route, SpaceRules } from '../core.js';
const kv = new Map(), told = [];
const store = { get: async k => kv.get(k), put: async (k, v) => { kv.set(k, structuredClone(v)); }, delete: async k => { for (const x of [].concat(k)) kv.delete(x); }, deleteAll: async () => kv.clear(),
  list: async ({ prefix = '' } = {}) => new Map([...kv].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1))) };
const rules = new SpaceRules(store, { tell: (...a) => told.push(a), listen: () => new Response(null, { status: 426 }), closeAll() {} });
const env = { TOKEN_SECRET: 'p'.repeat(32) };
const go = async (method, path, body, auth = 'k'.repeat(20)) => {
  const to = await route(new Request('http://x' + path, { method, headers: { Authorization: 'Bearer ' + auth, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }), env);
  const r = to.response || await rules.handle(to.request); return [r.status, await r.json().catch(() => null)];
};
const b64 = x => btoa(typeof x === 'string' ? x : String.fromCharCode(...new Uint8Array(x))).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const head = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' })), claims = b64(JSON.stringify({ sub: 'u1', space: 'port', exp: Math.floor(Date.now() / 1000) + 60 }));
const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.TOKEN_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
const token = head + '.' + claims + '.' + b64(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(head + '.' + claims)));
/* and one signed with a private key (ES256), checked with its public half */
const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const pub = await crypto.subtle.exportKey('jwk', pair.publicKey);
env.TOKEN_PUBLIC_KEY = JSON.stringify({ kty: 'EC', crv: 'P-256', x: pub.x, y: pub.y });
const esHead = b64(JSON.stringify({ alg: 'ES256', typ: 'JWT' }));
const esToken = esHead + '.' + claims + '.' + b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(esHead + '.' + claims)));
const [made, object] = await go('POST', '/v1/s/port/things', { data: { a: 1 } });
const got = {
  'a person makes a thing': made,
  'and changes it': (await go('PATCH', '/v1/s/port/things/' + object.id, { data: { a: 2 } }))[0],
  'and someone else may not': (await go('PATCH', '/v1/s/port/things/' + object.id, { data: { a: 3 } }, 'z'.repeat(20)))[0],
  'a signed token is let in': (await go('GET', '/v1/s/port/things?token=' + token))[0],
  'one signed with a private key is let in': (await go('GET', '/v1/s/port/things?token=' + esToken))[0],
  'a forged one is not': (await go('GET', '/v1/s/port/things?token=' + token.slice(0, -4) + (token.slice(-4) === 'AAAA' ? 'BBBB' : 'AAAA')))[0],
  'a circle answers': (await go('GET', '/v1/s/port/things?k=' + 'c'.repeat(24)))[0],
  'listeners were told': told.length
};
const want = { 'a person makes a thing': 201, 'and changes it': 200, 'and someone else may not': 403, 'a signed token is let in': 200, 'one signed with a private key is let in': 200, 'a forged one is not': 401, 'a circle answers': 200, 'listeners were told': 2 };
const runtime = typeof Deno !== 'undefined' ? 'Deno ' + Deno.version.deno : typeof Bun !== 'undefined' ? 'Bun ' + Bun.version : 'Node ' + process.versions.node;
let failed = 0;
for (const k in want) { const ok = got[k] === want[k]; if (!ok) failed++; console.log((ok ? '  ok   ' : '  FAIL ') + k + (ok ? '' : ': ' + got[k] + ', not ' + want[k])); }
console.log(failed ? '\n' + failed + ' check(s) failed on ' + runtime + '.' : '\nAll portable checks passed on ' + runtime + '.');
if (failed) (typeof Deno !== 'undefined' ? Deno : process).exit(1);
