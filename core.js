/*! Persistable.js 0.10.0 rules · MIT · (c) 2026 Phil McClelland · https://github.com/PhilMcClelland/persistablejs */
/* The rules every Persistable.js store keeps, in one place, written only against the web platform (fetch's Request
   and Response, crypto.subtle, TextEncoder), so the same code runs on Cloudflare Workers, Node 20+, Deno 2 and Bun
   (tests/portable.mjs checks the last three). worker.js puts it on Cloudflare; server.mjs on a machine of your own. What a store is (the shape, who is who,
   circles, tokens, the owner, the limits, the addresses) is described at the top of worker.js.

   A host gives the rules two things for each space:
     store   where the space keeps things, by key: get(key), put(key, value), delete(key or [keys]), deleteAll(), and
             list({ prefix }) giving a Map of key -> value in key order. Values are plain JSON. Keys are 'o:' +
             collection + ':' + id for objects, 'n:' and 'b:' + collection for its counters, 'cols' and 'salt'.
     hub     the space's listeners: tell(collection, op, id, object) after each change; listen(request, feed2, until)
             answering a request for _watch (a WebSocket, or a refusal); closeAll() when the space is removed.
   and one promise: a space handles one request at a time, from its first read to its last write. A Durable Object
   gives that for free while every wait in between is a storage call (its input gates), which is why the rules never
   wait on anything else between reading a count and writing it back; any other host has to queue a space's requests.
   Two more things a host owes: a request's writes are kept whole or not at all, and its tells reach listeners only once
   they are kept, so nobody hears of a change that was lost (a Durable Object's output gate does this for the Worker);
   and a listener that has gone quiet is let go (a page pings every 30 seconds), or dead ones fill the space's places.
   route() is the front door: it checks the address and the caller, and says which space's rules answer. */

const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/, ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/, KEY = /^[A-Za-z0-9_-]{16,200}$/;
const BAD_NAME = 'a collection name is up to 40 lower-case letters, digits, - and _, starting with a letter or digit';
const BAD_ID = 'an id is up to 80 letters, digits, . - and _, starting with a letter or digit';
const MAX_BYTES = 100 * 1024, MAX_OPEN = 8 * 1024, MAX_OBJECTS = 2000, MAX_SPACE_NAME = 200, DELETE_AT_ONCE = 128;
/* a request's body carries both parts and a little besides; each part is then measured on its own */
const MAX_BODY = MAX_BYTES + MAX_OPEN + 1024;
/* what one space may hold and carry, so a stranger cannot grow it past what the store can read back or the owner can afford */
const MAX_COLLECTION_BYTES = 16 * 1024 * 1024, MAX_COLLECTIONS = 50, MAX_DEPTH = 32;
/* a listener is sent a changed object only when it is small; a larger one it fetches, if it wants it */
export const MAX_FEED_OBJECT = 8 * 1024;
/* sizes are bytes as stored (UTF-8), not characters: a limit in characters lets three times as much through */
export const bytes = v => new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v)).length;
export const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '86400' };
export const reply = (status, body) => new Response(body == null ? null : JSON.stringify(body), { status, headers: Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }, CORS) });
export const no = (status, message) => reply(status, { message });
const plain = v => v && typeof v === 'object' && !Array.isArray(v);
const hex = buffer => [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
const METHODS = ['GET', 'POST', 'PATCH', 'DELETE'];
const wrong = () => no(405, 'this address does not take that method');
const NOBODY = '-';   // never an owner: an owner is 32 hex digits, or "owner"
const NO_SECRET = 'send a secret of 16 to 200 characters as a Bearer token';
/* a token is good for an hour at most: there is no way to take one back, so running out is all that ends it. The slack
   is for two clocks that do not quite agree. */
const MAX_TOKEN_LIFE = 3600, CLOCK_SLACK = 60, MAX_TOKEN = 2000, MAX_PERSON = 200;
/* headers the Worker writes for the space to read. Whatever a caller sent under these names is thrown away first. */
const OURS = ['X-Persistable-Admin', 'X-Persistable-Person', 'X-Persistable-Read', 'X-Persistable-Until'];

/* A circle's name: the first 20 bytes of SHA-256 over a fixed label and its key, in hex. A store that adds circles
   should name them the same way (tests/circle.mjs fixes the value for one key). Never change the label: existing
   circles are found by it. It says "read key" because read keys, removed in 0.3.0, were this hash. */
export async function circleOf(key) {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('persistable read key\n' + key))).slice(0, 40);
}
/* base64url to bytes; null for anything that is not base64url */
function unbase64(text) {
  if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) return null;
  try { return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)); } catch (_) { return null; }
}
const unjson = bytes => { try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch (_) { return null; } };
/* What a token says, once it is known to be the site's own: { person, read, owner, until }. Otherwise { status, message }.
   Only HS256 is read. The header's word for the algorithm is checked and never followed: a token that names another
   ("none", or a public-key one) is refused, not verified some other way. The signature is checked before a word of
   the payload is believed, by the platform's own comparison, which takes the same time for a near miss as a wild one. */
/* The site's public key, for tokens it signs with ES256: TOKEN_PUBLIC_KEY, one JWK or a set of them ({"keys": [...]},
   for changing keys), as JWKS publishes them. Only P-256 public keys; one holding its private part ("d") is refused,
   since a store that holds the private key could be made to sign tokens. Read once for each value set. */
const publicKeys = new Map();
async function siteKeys(raw) {
  if (publicKeys.has(raw)) return publicKeys.get(raw);
  let given = null; try { given = JSON.parse(raw); } catch (_) { /* below */ }
  const list = plain(given) && Array.isArray(given.keys) ? given.keys : plain(given) ? [given] : null;
  const problem = !list || !list.length ? 'TOKEN_PUBLIC_KEY is a JWK, or {"keys": [...]}, as JSON'
    : list.some(k => !plain(k) || 'd' in k) ? 'TOKEN_PUBLIC_KEY holds a private key: give the store only the public half'
    : list.some(k => k.kty !== 'EC' || k.crv !== 'P-256' || typeof k.x !== 'string' || typeof k.y !== 'string' || ('alg' in k && k.alg !== 'ES256') || ('use' in k && k.use !== 'sig')) ? 'TOKEN_PUBLIC_KEY is for ES256: kty EC, crv P-256'
    : list.length > 1 && list.some(k => typeof k.kid !== 'string' || !k.kid) ? 'with more than one key in TOKEN_PUBLIC_KEY, each has a kid'
    : null;
  let out;
  if (problem) out = { problem };
  else {
    try { out = { keys: await Promise.all(list.map(async k => ({ kid: typeof k.kid === 'string' ? k.kid : null, key: await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: k.x, y: k.y }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']) }))) }; }
    catch (_) { out = { problem: 'TOKEN_PUBLIC_KEY is not a P-256 public key' }; }
  }
  publicKeys.set(raw, out);
  return out;
}
export async function readToken(token, env, space) {
  const secret = env && typeof env.TOKEN_SECRET === 'string' ? env.TOKEN_SECRET : '';
  const pub = env && typeof env.TOKEN_PUBLIC_KEY === 'string' && env.TOKEN_PUBLIC_KEY.trim() ? env.TOKEN_PUBLIC_KEY : '';
  if (secret.length < 32 && !pub) return { status: 403, message: 'this store takes no tokens' };
  const bad = { status: 401, message: 'that is not a token this store signed' };
  const parts = String(token).split('.');
  if (token.length > MAX_TOKEN || parts.length !== 3) return bad;
  const head = unbase64(parts[0]), body = unbase64(parts[1]), mark = unbase64(parts[2]);
  if (!head || !body || !mark) return bad;
  const said = unjson(head);
  if (!plain(said)) return bad;
  /* a token never brings the key it is checked with, nor rules the store would have to know */
  if (['jwk', 'jku', 'x5u', 'x5c', 'crit'].some(k => k in said)) return bad;
  const text = new TextEncoder(), signed = text.encode(parts[0] + '.' + parts[1]);
  /* Which key checks a token is the store's setting, and the token only says which of them it was made with: HS256 is
     checked with TOKEN_SECRET and nothing else, ES256 with TOKEN_PUBLIC_KEY and nothing else. (A store that let the
     token choose could be handed an HS256 token made with the public key as its secret.) */
  if (said.alg === 'HS256') {
    if (secret.length < 32 || mark.length !== 32) return bad;
    const key = await crypto.subtle.importKey('raw', text.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    if (!(await crypto.subtle.verify('HMAC', key, mark, signed))) return bad;
  } else if (said.alg === 'ES256') {
    if (!pub || mark.length !== 64) return bad;   // r and s, 32 bytes each, as JWS has them (not DER)
    const site = await siteKeys(pub);
    if (site.problem) return { status: 500, message: site.problem };
    const kid = typeof said.kid === 'string' ? said.kid : null;
    if ('kid' in said && kid === null) return bad;
    const one = site.keys.length === 1 && (kid === null || site.keys[0].kid === null || site.keys[0].kid === kid) ? site.keys[0] : kid === null ? null : site.keys.find(k => k.kid === kid);
    if (!one || !(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, one.key, mark, signed))) return bad;
  } else return bad;
  const claim = unjson(body), now = Date.now() / 1000;
  if (!plain(claim)) return bad;
  if (typeof claim.exp !== 'number' || !Number.isFinite(claim.exp)) return { status: 401, message: 'a token says when it runs out (exp)' };
  if (claim.exp <= now) return { status: 401, message: 'this token has run out' };
  if (claim.exp > now + MAX_TOKEN_LIFE + CLOCK_SLACK) return { status: 401, message: 'a token lasts an hour at most' };
  if ('nbf' in claim && (typeof claim.nbf !== 'number' || claim.nbf > now + CLOCK_SLACK)) return { status: 401, message: 'this token is not good yet' };
  if (typeof claim.space !== 'string' || claim.space !== space) return { status: 403, message: 'this token is for another space' };
  const owner = claim.owner === true, read = claim.read === true;
  if (('owner' in claim && typeof claim.owner !== 'boolean') || ('read' in claim && typeof claim.read !== 'boolean')) return { status: 401, message: 'owner and read are true or false' };
  let person = null;
  if (claim.sub != null || !owner) {
    if (typeof claim.sub !== 'string' || !claim.sub || claim.sub.length > MAX_PERSON || /[\u0000-\u001f]/.test(claim.sub)) return { status: 401, message: 'a token says who the person is (sub), in up to ' + MAX_PERSON + ' characters' };
    try { encodeURIComponent(claim.sub); } catch (_) { return { status: 401, message: 'a token says who the person is (sub), in whole characters' }; }   // half a character pair cannot be carried on
    person = claim.sub;
  }
  return { person, read: read && !owner, owner, until: claim.exp };
}
/* a body is read with a running count and dropped the moment it is too big, whatever length it claimed */
async function readCapped(request, most) {
  if (!request.body) return '';
  const reader = request.body.getReader(), chunks = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > most) { try { await reader.cancel(); } catch (_) { /* already closed */ } return null; }
    chunks.push(value);
  }
  const all = new Uint8Array(size); let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.byteLength; }
  return new TextDecoder().decode(all);
}
/* What is wrong with a value's shape, or null: too deep to read back safely, or a key that would reach an object's
   prototype. Only objects and arrays count as a level. The body is level 0, so `data` and `open` are level 1. */
function misshapen(v, depth) {
  if (!v || typeof v !== 'object') return null;
  if (depth > MAX_DEPTH) return 'data and open can be nested at most ' + MAX_DEPTH + ' deep';
  for (const k of Object.keys(v)) {
    if (k === '__proto__') return 'a key cannot be named __proto__';
    const bad = misshapen(v[k], depth + 1); if (bad) return bad;
  }
  return null;
}
/* the owner's way in: ADMIN_SECRET, set with `npx wrangler@4 secret put`, sent as the Bearer token. Compared as hashes, so the
   time taken says nothing about how much of a guess was right. */
async function isAdmin(request, env) {
  const set = env && typeof env.ADMIN_SECRET === 'string' ? env.ADMIN_SECRET : '';
  const sent = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (set.length < 24 || !sent) return false;
  const [a, b] = await Promise.all([set, sent].map(v => crypto.subtle.digest('SHA-256', new TextEncoder().encode(v))));
  const x = new Uint8Array(a), y = new Uint8Array(b); let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
function merge(into, patch) {
  const out = Object.assign({}, into);
  for (const k of Object.keys(patch)) { if (patch[k] === null) delete out[k]; else out[k] = patch[k]; }
  return out;
}


/* The front door, the same on every host: the address, the caller's key, token or owner's secret, and the page's
   origin. Its answer is { response } for a request it settles here, or { name, request }: the space whose rules answer
   (a circle's and a token's are the space's name, a line break and more, which no address can name) and the request
   to give them, with the caller's word replaced by the store's in X-Persistable-* headers. */
export async function route(request, env) {
  const answer = response => ({ response });
  if (request.method === 'OPTIONS') return answer(new Response(null, { status: 204, headers: CORS }));
  const url = new URL(request.url);
  /* "is it up?" is often asked with HEAD */
  if (url.pathname === '/' && request.method === 'HEAD') return answer(new Response(null, { status: 200, headers: CORS }));
  if (!METHODS.includes(request.method)) return answer(wrong());
  if (url.pathname === '/') return answer(reply(200, { service: 'persistable', v: 1 }));
  /* An empty part (`…/votes/`, `…//`) is refused, not dropped. Dropped, `DELETE …/votes/` with its id missing would
     clear the collection, and an address shortened on the way would mean something wider than was asked. */
  let parts = url.pathname.split('/').slice(1);
  if (parts.includes('')) return answer(no(404, 'no such address'));
  try { parts = parts.map(decodeURIComponent); } catch (_) { return answer(no(400, 'bad address')); }
  const space = parts[2];
  if (parts[0] !== 'v1' || parts[1] !== 's' || !space || space.length > MAX_SPACE_NAME || /[\u0000-\u001f]/.test(space) || parts.length > 5) return answer(no(404, 'no such address'));
  if (parts.length === 3 && request.method !== 'DELETE') return answer(wrong());
  const k = url.searchParams.get('k'), t = url.searchParams.get('token');
  if (url.searchParams.has('r')) return answer(no(400, 'read keys were removed in Persistable.js 0.3.0'));
  if (k !== null && !KEY.test(k)) return answer(no(400, 'a key is 16 to 200 letters, digits, - and _'));
  if (t !== null && k !== null) return answer(no(400, 'send a token or a key, not both'));
  if (url.searchParams.getAll('token').length > 1) return answer(no(400, 'send one token'));
  /* when a browser says which page is asking (it does on every write, and on reads from another site), it cannot lie about it: keep other sites out of a space named
     after a site, and out of the store altogether when ALLOW_ORIGINS is set */
  const origin = request.headers.get('Origin');
  if (origin) {
    const allowed = String(env.ALLOW_ORIGINS || '').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);   // an origin has no trailing slash; forgive one
    if (allowed.length && !allowed.includes(origin)) return answer(no(403, 'this page may not use this store'));
    if (/^https?:\/\//.test(space) && space !== origin) return answer(no(403, 'this space belongs to another site'));
  }
  /* A keyed space is named after a one-way hash of its key (a line break cannot occur in a space name, so the two
     never collide), so the name cannot be turned back into the key. No list of keys is kept anywhere. */
  let circle = k !== null ? await circleOf(k) : null;
  /* the space is told who this is, in headers no caller can set for themselves */
  const headers = new Headers(request.headers); for (const h of OURS) headers.delete(h);
  let owner = await isAdmin(request, env);
  if (t !== null) {
    /* A space reached by token is named with a word no circle's name can be (those are 40 characters), so
       it is its own space, and nothing but a token of the site's reaches it. */
    const told = await readToken(t, env, space);
    if (told.status) return answer(no(told.status, told.message));
    circle = 'token'; owner = owner || told.owner;
    if (told.person !== null) headers.set('X-Persistable-Person', encodeURIComponent(told.person));   // a header carries only plain characters
    if (told.read) headers.set('X-Persistable-Read', '1');
    headers.set('X-Persistable-Until', String(told.until));
  }
  if (owner) headers.set('X-Persistable-Admin', '1');
  return { name: circle === null ? space : space + '\n' + circle, request: new Request(request, { headers }) };
}

/* One space's rules, over the store and hub its host gives it (see the top of this file). The host keeps one of these
   for as long as it keeps the space awake: who() keeps the space's random value here once read. */
export class SpaceRules {
  constructor(store, hub) { this.store = store; this.hub = hub; }
  async all(collection) {
    const found = await this.store.list({ prefix: 'o:' + collection + ':' });
    return [...found.values()].sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : 1));
  }
  /* Who a caller is in this space: a fingerprint of their secret, keyed (HMAC-SHA-256) with a random value the space
     makes up once and keeps. Unkeyed, anyone could test guesses at a secret against the `owner` every reader sees,
     and the same secret would be the same `owner` in every space. Removing the space removes the value with it.
     The owner is "owner" whatever the secret's length, and its fingerprint is never stored.
     In a space reached by token the same is done to the person's name in the token, so `owner` does not show readers
     the site's own name for anyone. */
  async who(request, admin, make) {
    if (admin) return 'owner';
    /* with a token, the person is who the site says; the Bearer secret, if one came too, is not looked at */
    const person = request.headers.get('X-Persistable-Person'), text = new TextEncoder();
    const secret = person !== null ? 'person\n' + decodeURIComponent(person) : (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    if (person === null && (secret.length < 16 || secret.length > 200)) return null;
    if (!this.salt) this.salt = await this.store.get('salt');
    /* A space with no value yet holds nothing anyone made, so until someone asks who they are (_me) or adds something,
       a caller is nobody in particular and nothing is made up: a read, or a request that is refused, must not be what
       makes a space start keeping something. The new value is kept by keepSalt(), along with the write it is for. */
    if (!this.salt) { if (!make) return NOBODY; this.salt = hex(crypto.getRandomValues(new Uint8Array(32))); this.unkept = true; }
    const key = await crypto.subtle.importKey('raw', text.encode(this.salt), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return hex(await crypto.subtle.sign('HMAC', key, text.encode(secret))).slice(0, 32);
  }
  keepSalt() { if (!this.unkept) return null; this.unkept = false; return this.store.put('salt', this.salt); }
  /* How many objects a collection holds, and how many bytes: kept in two counters, so adding an object does not mean
     reading them all. Counted from the objects when a counter is missing.
     The counters are read here and written back by the caller, which is only safe because every `await` between the
     read and the write is a storage call: Cloudflare lets no other request into the object while one of those is
     waiting. Put any other wait in between (a fetch, a hash, a timer) and two requests could count from the same
     number. */
  async tally(collection) {
    const n = await this.store.get('n:' + collection), b = await this.store.get('b:' + collection);
    if (typeof n === 'number' && typeof b === 'number') return { n, b };
    let count = 0, sum = 0;
    for (const o of (await this.store.list({ prefix: 'o:' + collection + ':' })).values()) { count++; sum += bytes(o); }
    return { n: count, b: sum };
  }
  /* an emptied collection gives its place in the space back, and the last one leaves no list behind */
  async forget(collection) {
    const cols = ((await this.store.get('cols')) || []).filter(c => c !== collection);
    return Promise.all([this.store.delete(['n:' + collection, 'b:' + collection]), cols.length ? this.store.put('cols', cols) : this.store.delete('cols')]);
  }
  async handle(request) {
    const url = new URL(request.url), parts = url.pathname.split('/').slice(1).map(decodeURIComponent);
    const collection = parts[3], id = parts[4], method = request.method;
    const admin = request.headers.get('X-Persistable-Admin') === '1';   // the owner (ADMIN_SECRET): may read, change and delete anything
    const byToken = request.headers.has('X-Persistable-Until');
    /* Who may change anyone's words: everyone in a trusted space, one reached with a key (they were given it) or a token
       (the site vouched for them). Inside, that is manners: each object records who made it, for a page to show. The
       one rule is enforced only in an open space, which strangers reach. A token that only reads is held to that below. */
    const trusted = admin || url.searchParams.has('k') || byToken;
    const reading = !admin && request.headers.get('X-Persistable-Read') === '1';   // a token that only reads: may look and listen, nothing else
    const wide = url.searchParams.getAll('all').join() === '1';   // a delete of more than one object has to say it means it
    if (reading && method !== 'GET') return no(403, 'this token only reads');
    if (collection === undefined) {   // the owner removes the space whole; its listeners reconnect and read again
      if (method !== 'DELETE') return wrong();
      if (!admin) return no(403, 'only the owner can remove a space');
      if (!wide) return no(400, 'to remove a whole space, add ?all=1 to the address');
      await this.store.deleteAll(); this.salt = null; this.unkept = false;
      this.hub.closeAll();
      return reply(204, null);
    }
    if (collection === '_collections' || collection === '_watch' || collection === '_me') {
      if (id !== undefined) return no(404, 'no such address');
      if (method !== 'GET') return wrong();
    }
    if (collection === '_collections') return admin ? reply(200, (await this.store.get('cols')) || []) : no(403, 'only the owner can list collections');
    if (collection === '_watch') {
      /* the host opens the line, keeps at most its number of listeners, and lets one that came with a token go once it runs out */
      return this.hub.listen(request, url.searchParams.get('feed') === '2', byToken ? Number(request.headers.get('X-Persistable-Until')) : null);
    }
    if (collection === '_me') { const me = await this.who(request, admin, true); if (me) await this.keepSalt(); return me ? reply(200, { id: me }) : no(401, byToken ? 'this token names no person' : NO_SECRET); }
    if (!NAME.test(collection)) return no(400, BAD_NAME);
    if (id !== undefined && !ID.test(id)) return no(400, BAD_ID);
    if (!(id === undefined ? ['GET', 'POST', 'DELETE'] : ['GET', 'PATCH', 'DELETE']).includes(method)) return wrong();
    const key = 'o:' + collection + ':' + id;

    if (method === 'GET') {
      if (id === undefined) return reply(200, await this.all(collection));
      const one = await this.store.get(key);
      return one ? reply(200, one) : no(404, 'missing');
    }
    /* worked out only now: a read needs no name */
    let who = await this.who(request, admin, false);
    if (!who) return no(401, NO_SECRET);   // never by token: one that is not the owner's names a person
    let body = {};
    if (method !== 'DELETE') {
      /* refuse on the stated length before reading, and stop reading at the limit whatever was stated */
      if (Number(request.headers.get('Content-Length')) > MAX_BODY) return no(413, 'a request can be at most ' + MAX_BODY + ' bytes');
      const text = await readCapped(request, MAX_BODY);
      if (text === null) return no(413, 'a request can be at most ' + MAX_BODY + ' bytes');
      try { body = JSON.parse(text || '{}'); } catch (_) { return no(400, 'the body must be JSON'); }
      if (!plain(body) || ('data' in body && !plain(body.data)) || ('open' in body && !plain(body.open))) return no(400, 'data and open must be objects');
      const bad = misshapen(body, 0); if (bad) return no(400, bad);
    }
    const now = Date.now();

    if (method === 'POST') {
      if ((body.id != null && typeof body.id !== 'string') || (body.parent != null && typeof body.parent !== 'string')) return no(400, 'id and parent are strings');
      const newId = body.id == null ? crypto.randomUUID() : body.id, parent = body.parent == null ? null : body.parent;
      if (!ID.test(newId)) return no(400, BAD_ID);
      /* asked again here, after the body has arrived: the space may have been removed while it was on its way, and
         the object must be owned by who its creator is now. From here to the write every wait is a storage call. */
      who = await this.who(request, admin, true);
      const at = 'o:' + collection + ':' + newId;
      if (await this.store.get(at)) return no(409, 'that id is taken');
      if (parent !== null && !(ID.test(parent) && await this.store.get('o:' + collection + ':' + parent))) return no(400, 'no such parent');
      const made = { id: newId, owner: who, parent, created: now, updated: now, data: body.data || {}, open: body.open || {} };
      if (bytes(made.open) > MAX_OPEN) return no(413, 'the open part can be at most ' + MAX_OPEN + ' bytes');
      /* measured as stored, not as sent: a short body can stand for a long value */
      if (bytes(made.data) > MAX_BYTES) return no(413, 'an object\'s data can be at most ' + MAX_BYTES + ' bytes');
      const held = await this.tally(collection), size = bytes(made);
      if (held.n >= MAX_OBJECTS || held.b + size > MAX_COLLECTION_BYTES) return no(409, 'this collection is full');
      const cols = (await this.store.get('cols')) || [], isNew = !cols.includes(collection);
      if (isNew && cols.length >= MAX_COLLECTIONS) return no(409, 'this space has all the collections it can take');
      /* started together, with no wait between, so the storage commits them as one write: the counters cannot part from the objects */
      await Promise.all([this.store.put('n:' + collection, held.n + 1), this.store.put('b:' + collection, held.b + size), this.store.put(at, made), isNew ? this.store.put('cols', cols.concat(collection)) : null, this.keepSalt()]);
      this.hub.tell(collection, 'create', newId, made);
      return reply(201, made);
    }
    if (id === undefined) {   // DELETE: the owner clears a whole collection
      if (!admin) return no(403, 'only the owner can clear a collection');
      if (!wide) return no(400, 'to clear a whole collection, add ?all=1 to the address');
      const keys = [...(await this.store.list({ prefix: 'o:' + collection + ':' })).keys()];
      for (let i = 0; i < keys.length; i += DELETE_AT_ONCE) await this.store.delete(keys.slice(i, i + DELETE_AT_ONCE));
      await this.forget(collection);
      this.hub.tell(collection, 'clear', null);
      return reply(204, null);
    }
    const was = await this.store.get(key);
    if (!was) return no(404, 'missing');

    if (method === 'PATCH') {
      if (!('data' in body) && !('open' in body)) return no(400, 'send data, open or both');
      if ('data' in body && was.owner !== who && !trusted) return no(403, 'only whoever created this can change its data');
      const next = Object.assign({}, was, { updated: Math.max(now, was.updated + 1) });   // always later than the last write, even in the same millisecond: subscribe compares by it
      if ('data' in body) next.data = merge(was.data, body.data);
      if ('open' in body) next.open = merge(was.open, body.open);
      /* the open part is anyone's to change, so it has a small limit of its own: nobody can pad it until the author's
         own words no longer fit */
      if ('open' in body && bytes(next.open) > MAX_OPEN) return no(413, 'the open part can be at most ' + MAX_OPEN + ' bytes');
      if ('data' in body && bytes(next.data) > MAX_BYTES) return no(413, 'an object\'s data can be at most ' + MAX_BYTES + ' bytes');
      const held = await this.tally(collection), grown = held.b + bytes(next) - bytes(was);
      if (grown > MAX_COLLECTION_BYTES && grown > held.b) return no(409, 'this collection is full');
      await Promise.all([this.store.put('n:' + collection, held.n), this.store.put('b:' + collection, Math.max(0, grown)), this.store.put(key, next)]);
      this.hub.tell(collection, 'update', id, next);
      return reply(200, next);
    }
    /* what is left is DELETE of one object */
    if (was.owner !== who && !trusted) return no(403, 'only whoever created this can delete it');
    const everything = await this.all(collection), gone = [id];
    for (let i = 0; i < gone.length; i++) for (const o of everything) if (o.parent === gone[i] && !gone.includes(o.id)) gone.push(o.id);
    /* storage deletes a limited number of keys in one call, so a long family goes in batches, children first:
       if a batch fails part way, what is left is still a whole tree and can be deleted again. The counters are
       written last, from what is left, so they never say less than is there. */
    const keys = gone.slice().reverse().map(g => 'o:' + collection + ':' + g), left = everything.filter(o => !gone.includes(o.id));
    for (let i = 0; i < keys.length; i += DELETE_AT_ONCE) await this.store.delete(keys.slice(i, i + DELETE_AT_ONCE));
    if (left.length) await Promise.all([this.store.put('n:' + collection, left.length), this.store.put('b:' + collection, left.reduce((sum, o) => sum + bytes(o), 0))]);
    else await this.forget(collection);
    for (const g of gone.reverse()) this.hub.tell(collection, 'delete', g);   // children first
    return reply(204, null);
  }
}
