#!/usr/bin/env node
// Proves a deployed Persistable.js store works, using the real client against the real address.
//   node verify.mjs https://persistable.YOUR-SUBDOMAIN.workers.dev
//   node verify.mjs --store supabase https://YOUR-PROJECT.supabase.co YOUR_PUBLISHABLE_KEY
// The checks every store must pass come first; the few about one store's own workings (the Worker's addresses, Supabase's channel) are marked.
// Two made-up people write to a throwaway space; it checks who may do what, that changes are pushed, and deletes the objects it made.
// Exit code 0 means a prototype pointed at this address can keep shared data in it.
import fs from 'node:fs'; import path from 'node:path'; import vm from 'node:vm'; import { fileURLToPath } from 'node:url';
const args = process.argv.slice(2), store = args[0] === '--store' ? args.splice(0, 2)[1] : 'worker', worker = store === 'worker';
const [url, apiKey] = args;
if (!url || !['worker', 'supabase'].includes(store) || (!worker && !apiKey)) { console.error('usage: node verify.mjs <store address>\n       node verify.mjs --store supabase <project url> <publishable key>'); process.exit(2); }
const here = path.dirname(fileURLToPath(import.meta.url));
// PERSISTABLE_VERIFY_MOCK=1 runs the same checks against tests/mock.mjs (the Worker's code in Node; no account needed)
const mock = !!process.env.PERSISTABLE_VERIFY_MOCK;
/* PERSISTABLE_VERIFY_MOCK=sql with --store supabase: stores/supabase.sql itself on Postgres (tests/supabase-pg.mjs, PERSISTABLE_PG) */
const stand = mock ? await import(path.join(here, 'tests', worker ? 'mock.mjs' : process.env.PERSISTABLE_VERIFY_MOCK === 'sql' ? 'supabase-pg.mjs' : 'mock-supabase.mjs')) : null, fetch = mock ? stand.default : globalThis.fetch;
const ctx = { fetch, console, atob, crypto: globalThis.crypto, WebSocket: mock ? stand.Socket : globalThis.WebSocket, setTimeout, clearTimeout, setInterval, clearInterval };
ctx.globalThis = ctx; ctx.window = ctx;
for (const file of worker ? ['persistable.js'] : ['persistable.js', 'stores/' + store + '.js']) vm.runInNewContext(fs.readFileSync(path.join(here, file), 'utf8'), ctx);
const memory = () => { const m = {}; return { getItem: k => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); } }; };
const space = 'persistable-verify-' + Date.now().toString(36);
const person = more => ctx.Persistable(Object.assign({ url, space, storage: memory(), fetch }, worker ? {} : { store, apiKey, poll: mock ? 250 : 1000 }, more));
const ada = person(), ben = person(), things = db => db.collection('things');
let failed = 0;
const step = async (name, fn) => { try { await fn(); console.log('  ok   ' + name); } catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); } };
// a refusal only counts if the store said no with the expected status; failing to reach it is not a refusal
const refuses = async (what, status, fn) => { let why = null; try { await fn(); } catch (e) { why = e || {}; } if (why === null) throw new Error(what + ' was allowed, and should not be'); if (why.status !== status) throw new Error(what + ' failed for the wrong reason: ' + why.message); };
const wait = ms => new Promise(r => setTimeout(r, ms)), lag = worker ? (mock ? 50 : 1500) : (mock ? 700 : 3000);   // how long a change is given to arrive: pushed by the Worker, asked for elsewhere
const at = path => url.replace(/\/+$/, '') + '/v1/s/' + encodeURIComponent(space) + '/' + path;
/* a Supabase function called with the publishable key alone, as a page with a token calls it */
const rpc = (fn, body) => fetch(url.replace(/^(https?:\/\/[^\/?#]+).*$/i, '$1') + '/rest/v1/rpc/persistable_' + fn, { method: 'POST', headers: { apikey: apiKey, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
/* a token sent as it is, past the client (which turns many bad ones away itself): the status the store answers with */
const sendToken = async t => (worker ? await fetch(at('things') + '?token=' + encodeURIComponent(t)) : await rpc('list', { space, token: t, collection: 'things' })).status;

console.log('Persistable.js (' + store + '): ' + url + '\nspace: ' + space);
if (worker) await step('the address answers as Persistable.js', async () => { const r = await fetch(url.replace(/\/+$/, '') + '/'); const j = await r.json(); if (j.service !== 'persistable') throw new Error('unexpected answer: ' + JSON.stringify(j)); });
else await step('the project answers, and the functions from stores/supabase.sql are there', async () => { const me = await person().me(); if (!me || !/^[0-9a-f]{32}$/.test(me.id)) throw new Error('unexpected answer: ' + JSON.stringify(me)); });
if (failed && !worker) { if (stand && stand.close) await stand.close(); console.log('\nThe project has to answer before anything else can be checked. Is the address right, has stores/supabase.sql been run in it, and are anonymous sign-ins turned on? See stores/SUPABASE.md.'); process.exit(1); }
if (failed) { if (stand && stand.close) await stand.close(); console.log('\nThe address has to answer before anything else can be checked. Is the Worker deployed, and is this its address?\nA first deploy can take up to a minute to start answering.'); process.exit(1); }
await step('two browsers are two different people', async () => { const a = await ada.me(), b = await ben.me(); if (!a.id || !b.id || a.id === b.id) throw new Error('expected two distinct ids'); });
await step('the same secret is a different person in another space', async () => { const kept = memory(), a = await person({ storage: kept }).me(), b = await person({ storage: kept }).me(), c = await person({ storage: kept, space: space + '-other' }).me(); if (a.id !== b.id) throw new Error('one browser was two people in one space'); if (a.id === c.id) throw new Error('the same id in two spaces'); });
const pushed = [], large = [], stop = ben.watch((name, what) => pushed.push(what || { collection: name })), stopLarge = things(ben).subscribe({ onUpdate: o => large.push(o) });
await wait(lag);
let made;
await step('a person can add an object', async () => { made = await things(ada).create({ label: 'one' }, { open: { votes: 0 } }); if (!made.id || made.data.label !== 'one' || made.open.votes !== 0) throw new Error('unexpected: ' + JSON.stringify(made)); });
await step('someone watching hears that the collection changed', async () => { await wait(lag); if (!pushed.find(p => p.collection === 'things')) throw new Error('nothing was heard'); });
await step('a subscriber hears each create, update and delete, on every store', async () => {
  const heard = [], stopSub = ben.collection('subs').subscribe({ onCreate: o => heard.push('create ' + o.data.n), onUpdate: o => heard.push('update ' + o.open.n), onDelete: () => heard.push('delete') });
  await wait(lag); const t = ada.collection('subs'), o = await t.create({ n: 1 }); await wait(lag);
  await t.setOpen(o.id, { n: 2 }); await wait(lag); await t.remove(o.id); await wait(lag); stopSub();
  if (heard.join() !== 'create 1,update 2,delete') throw new Error('heard ' + JSON.stringify(heard));
});
if (worker) await step('the Worker pushes what changed with the object', async () => { const got = pushed.find(p => p.collection === 'things'); if (!got || got.op !== 'create' || got.id !== made.id || !got.object || got.object.data.label !== 'one') throw new Error('the change arrived without saying what changed: ' + JSON.stringify(got)); });
if (worker) await step('a large object is pushed without its contents, and the client fetches them', async () => {
  await things(ada).update(made.id, { pad: 'x'.repeat(20000) }); await wait(lag);
  const got = pushed.find(p => p.op === 'update' && p.id === made.id); if (!got) throw new Error('nothing arrived over the WebSocket'); if (got.object) throw new Error('a 20 KB object was sent to every listener');
  if (large.length !== 1 || large[0].data.pad.length !== 20000) throw new Error('subscribe did not hand over the whole object: ' + JSON.stringify(large).slice(0, 200));
  await things(ada).update(made.id, { pad: null });
});
stop(); stopLarge();
if (worker) await step('a listener only listens: its ping is answered, and anything else it says ends the call', async () => {
  const ws = new ctx.WebSocket(at('_watch').replace(/^http/, 'ws')), heard = [];
  const code = await new Promise((done, fail) => { ws.onopen = () => { ws.send('ping'); setTimeout(() => ws.send('hello'), lag / 5); }; ws.onmessage = e => heard.push(String(e.data)); ws.onclose = e => done(e.code); setTimeout(() => fail(new Error('still open after 5 seconds')), 5000); });
  if (heard.join() !== 'pong' || code !== 1008) throw new Error('heard ' + JSON.stringify(heard) + ', closed with ' + code);
});
await step('someone else can read it, and an object that is not there reads as null', async () => { const all = await things(ben).list(), one = await things(ben).get(made.id), none = await things(ben).get('no-such-object'); if (all.length !== 1 || one.data.label !== 'one' || one.owner !== (await ada.me()).id || none !== null) throw new Error('unexpected: ' + JSON.stringify([all, none])); });
if (worker) await step('an address with a slash on the end, or an empty part, is no address', async () => { for (const path of ['things/', 'things//' + made.id]) { const r = await fetch(at(path)); if (r.status !== 404) throw new Error(path + ': expected 404, got ' + r.status); } });
await step('someone else can change its open part', async () => { const got = await things(ben).setOpen(made.id, { votes: 1 }); if (got.open.votes !== 1 || got.data.label !== 'one') throw new Error('unexpected: ' + JSON.stringify(got)); });
await step('every write moves `updated` on, even several in the same millisecond (subscribe compares by it)', async () => { const t = ada.collection('ticks'), o = await t.create({ n: 0 }); let at = o.updated; const all = await Promise.all([1, 2, 3].map(n => t.setOpen(o.id, { n }))); const got = (await t.get(o.id)).updated; for (const x of all) if (!(x.updated > at - 1)) throw new Error('updated went back'); if (!(got > o.updated)) throw new Error('updated did not move: ' + o.updated + ' then ' + got); const seen = new Set(all.map(x => x.updated)); if (seen.size !== all.length) throw new Error('two writes left the same updated: ' + JSON.stringify(all.map(x => x.updated))); await t.remove(o.id); });
await step('the client refuses a read key', async () => { let why = null; try { person({ read: 'a'.repeat(40) }); } catch (e) { why = e; } if (!why || !/read keys were removed/.test(why.message)) throw new Error('the read option was taken'); });
await step('someone else cannot change its data', () => refuses('changing another person\'s data', 403, () => things(ben).update(made.id, { label: 'hijacked' })));
await step('someone else cannot delete it', () => refuses('deleting another person\'s object', 403, () => things(ben).remove(made.id)));
await step('its creator can change its data, and null removes a key', async () => { const got = await things(ada).update(made.id, { label: 'two', extra: 1 }); const cut = await things(ada).update(made.id, { extra: null }); if (got.data.label !== 'two' || 'extra' in cut.data) throw new Error('unexpected: ' + JSON.stringify(cut)); });
await step('an id cannot be used twice', () => refuses('a second object with the same id', 409, () => things(ben).create({}, { id: made.id })));
await step('a child needs a parent that exists', () => refuses('a child of nothing', 400, () => things(ben).create({}, { parent: 'no-such-object' })));
await step('someone else can add a child', async () => { const kid = await things(ben).create({ label: 'child' }, { parent: made.id }); if (kid.parent !== made.id) throw new Error('unexpected: ' + JSON.stringify(kid)); });
await step('another collection and another space see nothing', async () => { const a = await ada.collection('other').list(), b = await things(person({ space: space + '-other' })).list(); if (a.length || b.length) throw new Error('data leaked'); });
await step('a page on another site cannot use a space named after a site', async () => {
  if (!worker) { const from = (u, init) => fetch(u, Object.assign({}, init, { headers: Object.assign({}, init.headers, { Origin: 'https://other.example' }) })); return refuses('another site\'s page', 403, () => things(person({ space: 'https://mine.example', fetch: from })).list()); }
  const r = await fetch(url.replace(/\/+$/, '') + '/v1/s/' + encodeURIComponent('https://mine.example') + '/things', { headers: { Origin: 'https://other.example' } }); if (r.status !== 403) throw new Error('expected 403, got ' + r.status); });
await step('its creator can delete it, and the child goes with it', async () => { await things(ada).remove(made.id); const all = await things(ben).list(); if (all.length) throw new Error('still there: ' + JSON.stringify(all)); });
await step('the limits hold: an open part over 8 KB is refused', async () => { const o = await things(ada).create({}); await refuses('an oversized open part', 413, () => things(ben).setOpen(o.id, { pad: 'x'.repeat(9000) })); await things(ada).remove(o.id); });
await step('changes are pushed, not asked for: they arrive with asking slowed to once in ten minutes', async () => {
  const slow = person({ poll: 600000, WebSocket: ctx.WebSocket }), heard = [];
  const t = slow.collection('pushed'), mine = ada.collection('pushed'), until = async n => { for (let i = 0; i < 40 && heard.length < n; i++) await wait(250); };
  const stop = t.subscribe({ onCreate: o => heard.push('create ' + o.id), onUpdate: o => heard.push('update ' + o.id), onDelete: id => heard.push('delete ' + id) });
  await wait(lag); const o = await mine.create({ label: 'pushed' }); await until(1);
  await mine.update(o.id, { label: 'pushed again' }); await until(2); await mine.remove(o.id); await until(3);
  stop();
  if (heard.join() !== ['create', 'update', 'delete'].map(w => w + ' ' + o.id).join()) throw new Error('heard ' + JSON.stringify(heard));
});
if (!worker) await step('nobody but the database can send on a space\'s channel, even knowing its name', async () => {
  const { topic } = await ada.me(); if (typeof topic !== 'string') throw new Error('the project gave no channel');
  const ws = new ctx.WebSocket(url.replace(/^(https?:\/\/[^\/?#]+).*$/i, '$1').replace(/^http/, 'ws') + '/realtime/v1/websocket?apikey=' + encodeURIComponent(apiKey) + '&vsn=1.0.0');
  const said = await new Promise((ok, fail) => {
    const t = setTimeout(() => fail(new Error('Realtime did not answer')), 10000);
    ws.onopen = () => ws.send(JSON.stringify({ topic: 'realtime:' + topic, event: 'phx_join', payload: { config: { broadcast: { self: false, ack: true }, presence: { key: '' }, private: true } }, ref: '1', join_ref: '1' }));
    ws.onmessage = e => { const m = JSON.parse(String(e.data));
      if (m.ref === '1' && m.event === 'phx_reply') { if (m.payload.status !== 'ok') { clearTimeout(t); fail(new Error('could not even listen: ' + JSON.stringify(m.payload))); return; }
        ws.send(JSON.stringify({ topic: 'realtime:' + topic, event: 'broadcast', payload: { type: 'broadcast', event: 'change', payload: { collection: 'things', op: 'delete', id: 'forged' } }, ref: '2', join_ref: '1' })); }
      if (m.ref === '2' && m.event === 'phx_reply') { clearTimeout(t); ok(m.payload.status); } };
  });
  try { ws.close(); } catch (_) { /* closed */ }
  if (said === 'ok') throw new Error('a message from a page was taken');
});
if (!worker) await step('a message sent on the public channel of the same name never reaches a page', async () => {
  const { topic } = await ada.me(), target = await things(ada).create({ label: 'forge target' });
  const listener = person({ poll: 600000, WebSocket: ctx.WebSocket }), heard = [];
  const stop = things(listener).subscribe({ onCreate: o => heard.push('create ' + o.id), onUpdate: o => heard.push('update ' + o.id), onDelete: id => heard.push('delete ' + id) });
  await wait(lag); heard.length = 0;
  const ws = new ctx.WebSocket(url.replace(/^(https?:\/\/[^\/?#]+).*$/i, '$1').replace(/^http/, 'ws') + '/realtime/v1/websocket?apikey=' + encodeURIComponent(apiKey) + '&vsn=1.0.0');
  const joined = await new Promise(ok => {
    const t = setTimeout(() => ok('no answer'), 10000);
    ws.onopen = () => ws.send(JSON.stringify({ topic: 'realtime:' + topic, event: 'phx_join', payload: { config: { broadcast: { self: false, ack: true }, presence: { key: '' }, private: false } }, ref: '1', join_ref: '1' }));
    ws.onmessage = e => { const m = JSON.parse(String(e.data)); if (m.ref === '1' && m.event === 'phx_reply') { clearTimeout(t); ok(m.payload.status); } };
  });
  if (joined === 'ok') ws.send(JSON.stringify({ topic: 'realtime:' + topic, event: 'broadcast', payload: { type: 'broadcast', event: 'change', payload: { collection: 'things', op: 'delete', id: target.id } }, ref: '2', join_ref: '1' }));
  await wait(lag * 2);
  try { ws.close(); } catch (_) { /* closed */ }
  stop(); await things(ada).remove(target.id);
  if (heard.length) throw new Error('a page acted on a message from the public channel: ' + JSON.stringify(heard));
});
if (mock && !worker) await step('where Realtime cannot be had, the client asks instead, and says so once', async () => {
  stand.realtime.on = false; const said = [], was = ctx.console; ctx.console = Object.assign(Object.create(was), { info: m => said.push(m) });
  try {
    const p = person({ poll: 250 }), heard = [], stop = p.collection('asked').subscribe({ onCreate: o => heard.push(o.id) });
    await wait(lag); const o = await ada.collection('asked').create({ label: 'asked for' });
    for (let i = 0; i < 40 && !heard.length; i++) await wait(250);
    stop(); await ada.collection('asked').remove(o.id);
    if (heard[0] !== o.id) throw new Error('not heard');
    if (said.filter(m => /live changes are not available/.test(m)).length !== 1) throw new Error('said ' + JSON.stringify(said));
  } finally { stand.realtime.on = true; ctx.console = was; }
});
if (mock && !worker && stand.older) await step('a project on an older stores/supabase.sql, which would ignore a key, is refused, not used', async () => {
  stand.older.on = true;
  try { await refuses('a circle on an older project', undefined, () => things(person({ key: 'a-key-for-an-older-project-0123' })).create({ label: 'should not be open' })); }
  finally { stand.older.on = false; }
  if ((await things(person()).list()).some(o => o.data.label === 'should not be open')) throw new Error('it went into the open space');
});
// a circle of trust: a key in the address makes a separate space, where everyone who has the key may change anything
const key = 'verify-key-' + Date.now().toString(36) + '-0123456789', cat = person({ key }), dan = person({ key });
let shared;
await step('with a key, people who have it share a space', async () => { shared = await things(cat).create({ label: 'ours' }); const all = await things(dan).list(); if (all.length !== 1 || all[0].id !== shared.id) throw new Error('unexpected: ' + JSON.stringify(all)); });
await step('without the key, or with another, there is nothing to see', async () => { const a = await things(person()).list(), b = await things(person({ key: key + 'x' })).list(); if (a.length || b.length) throw new Error('a keyed space leaked'); });
await step('with the key, someone else can change its data', async () => { const got = await things(dan).update(shared.id, { label: 'edited' }); if (got.data.label !== 'edited' || got.owner !== (await cat.me()).id) throw new Error('unexpected: ' + JSON.stringify(got)); });
await step('with the key, someone else can delete it', async () => { await things(dan).remove(shared.id); if ((await things(cat).list()).length) throw new Error('still there'); });
if (worker) await step('a read key is refused, not ignored (removed in 0.3.0)', async () => { const r = await fetch(url.replace(/\/+$/, '') + '/v1/s/' + encodeURIComponent(space) + '/things?r=' + 'a'.repeat(40)); if (r.status !== 400) throw new Error('expected 400, got ' + r.status + ': is this store older than 0.3.0?'); });
await step('the client refuses a short key', async () => { let why = null; try { person({ key: 'short' }); } catch (e) { why = e; } if (!why || !/16 to 200/.test(why.message)) throw new Error('a short key was taken'); });
if (worker) await step('a short key is refused by the store', async () => { const r = await fetch(url.replace(/\/+$/, '') + '/v1/s/' + encodeURIComponent(space) + '/things?k=short'); if (r.status !== 400) throw new Error('expected 400, got ' + r.status); });
if (!worker) await step('without a sign-in or a token, the project refuses every function', async () => {
  for (const fn of ['me', 'list', 'get', 'create', 'patch', 'remove', 'pulse', 'clear']) { const r = await rpc(fn, { space, collection: 'things', id: 'x', body: { data: {} }, parts: { data: {} } }); if (r.status !== 401) throw new Error(fn + ': expected 401, got ' + r.status); }
});
// tokens: a site vouching for its visitors. Checked in full when TOKEN_SECRET is in the environment (the same value the store has); otherwise only that a made-up one is turned away.
if (mock) stand.env.TOKEN_SECRET = process.env.TOKEN_SECRET = 'made-up-for-the-mock-' + 'x'.repeat(24);
/* signed with the store's shared secret (HS256), or, for a store that has only TOKEN_PUBLIC_KEY, the private key (ES256) */
const SECRET = process.env.TOKEN_SECRET || (process.env.TOKEN_PRIVATE_KEY && !mock ? process.env.TOKEN_PRIVATE_KEY : undefined), { token } = await import(path.join(here, 'token.mjs'));
const ES = !!SECRET && SECRET.trim().startsWith('{');
await step('a token the store did not sign is refused', async () => { const status = await sendToken(await token('not-the-store-s-secret-' + 'x'.repeat(24), { space, person: 'nobody' })); if (status !== 401 && status !== 403) throw new Error('expected 401 (or 403 from a store with no TOKEN_SECRET), got ' + status); });
if (!SECRET) console.log('  --   tokens not checked further: to check them, put the store\'s TOKEN_SECRET, or the private key as TOKEN_PRIVATE_KEY, in the environment (docs/access.md)');
else {
  const by = (who, more) => ctx.Persistable(Object.assign({ url, fetch, WebSocket: null, token: () => token(SECRET, Object.assign(who === null ? { space } : { space, person: who }, more)) }, worker ? {} : { store, apiKey, poll: mock ? 250 : 1000 })), eve = by('eve', { name: 'Eve' }), fay = by('fay');
  let theirs;
  await step('with a token, the store takes the site\'s word for the space and the person', async () => { await eve.ready(); const me = await eve.me(), again = await by('eve').me(); if (eve.space !== space || me.name !== 'Eve' || me.id !== again.id || me.id === (await fay.me()).id) throw new Error('unexpected: ' + JSON.stringify(me)); });
  await step('a space reached by token is its own', async () => { theirs = await things(eve).create({ label: 'by token' }); const inside = await things(fay).list(), outside = await things(person()).list(); if (inside.length !== 1 || outside.some(o => o.id === theirs.id)) throw new Error('inside ' + inside.length + ', outside ' + outside.length); });
  await step('with a token, changes are pushed, not asked for', async () => {
    const listener = ctx.Persistable(Object.assign({ url, fetch, WebSocket: ctx.WebSocket, token: () => token(SECRET, { space, person: 'gil' }) }, worker ? {} : { store, apiKey }, { poll: 600000 })), heard = [];
    const stop = listener.collection('pushed-token').subscribe({ onCreate: o => heard.push(o.id) });
    await wait(lag); const o = await eve.collection('pushed-token').create({ label: 'by token, pushed' });
    for (let i = 0; i < 40 && !heard.includes(o.id); i++) await wait(250);
    stop(); await eve.collection('pushed-token').remove(o.id);
    if (!heard.includes(o.id)) throw new Error('not heard within ten seconds, with asking slowed to once in ten minutes');
  });
  await step('with a token, everyone the site let in is trusted: someone else changes the data and deletes, and the object still says who made it', async () => {
    const changed = await things(fay).update(theirs.id, { label: 'changed by fay' });
    if (changed.data.label !== 'changed by fay' || changed.owner !== theirs.owner) throw new Error('after the change: ' + JSON.stringify(changed).slice(0, 200));
    const spare = await things(eve).create({ label: 'to go' }); await things(fay).remove(spare.id);
    if ((await things(eve).list()).some(o => o.id === spare.id)) throw new Error('fay could not delete eve\'s object');
  });
  /* every store reads a token by the same rules: each of these is turned away, with the same status */
  const crypto = await import('node:crypto'), b64 = v => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
  const jwk = ES ? JSON.parse(SECRET) : null, other = ES ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey : null;
  const plain = ES ? { alg: 'ES256', typ: 'JWT', ...(jwk.kid ? { kid: jwk.kid } : {}) } : { alg: 'HS256', typ: 'JWT' };
  const signed = (claim, head = plain, secret = SECRET) => { const top = b64(head) + '.' + b64(claim);
    if (!ES) return top + '.' + crypto.createHmac('sha256', secret).update(top).digest('base64url');
    const key = secret === SECRET ? crypto.createPrivateKey({ key: jwk, format: 'jwk' }) : other;   // "another secret": a key the store does not have
    return top + '.' + crypto.sign('sha256', Buffer.from(top), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url'); };
  const now = Math.floor(Date.now() / 1000), good = { space, sub: 'eve', exp: now + 600 };
  await step('every store refuses the same bad tokens, with the same status', async () => {
    const table = [
      ['signed with another secret', 401, signed(good, undefined, 'x'.repeat(40))],
      [ES ? 'not ES256' : 'not HS256', 401, signed(good, Object.assign({}, plain, { alg: ES ? 'ES384' : 'HS512' }))],
      ['no exp', 401, signed({ space, sub: 'eve' })],
      ['run out', 401, signed(Object.assign({}, good, { exp: now - 5 }))],
      ['more than an hour', 401, signed(Object.assign({}, good, { exp: now + 7200 }))],
      ['not good yet (nbf)', 401, signed(Object.assign({}, good, { nbf: now + 600 }))],
      ['for another space', 403, signed(Object.assign({}, good, { space: space + '-other' }))],
      ['owner is not true or false', 401, signed(Object.assign({}, good, { owner: 'yes' }))],
      ['no sub', 401, signed({ space, exp: now + 600 })],
      ['sub with a control character', 401, signed(Object.assign({}, good, { sub: 'e\u0001ve' }))],
      ['sub of 201 characters', 401, signed(Object.assign({}, good, { sub: 'e'.repeat(201) }))],
      ['two parts', 401, signed(good).split('.').slice(0, 2).join('.')],
      ['alg none, unsigned', 401, b64({ alg: 'none', typ: 'JWT' }) + '.' + b64(good) + '.'],
      ['read is not true or false', 401, signed(Object.assign({}, good, { read: 'yes' }))],
      ['over 2000 characters', 401, signed(Object.assign({}, good, { pad: 'x'.repeat(2100) }))],
    ];
    const wrong = [];
    for (const [what, status, t] of table) { const got = await sendToken(t); if (got !== status) wrong.push(what + ': ' + got + ' (expected ' + status + ')'); }
    if (await sendToken(signed(good)) !== 200) wrong.push('a good token, sent the same way, was not taken');
    if (wrong.length) throw new Error(wrong.join('; '));
  });
  await step('a token that only reads cannot write', () => refuses('writing with a read token', 403, () => things(by('gus', { read: true })).create({})));
  await step('the owner\'s token may change and delete anything', async () => { const boss = by(null, { owner: true }), o = await things(fay).create({ label: 'fay' }), got = await things(boss).update(o.id, { label: 'tidied' }); if (got.data.label !== 'tidied') throw new Error('not changed'); await things(boss).remove(o.id); });
  /* the owner's wide deletes: raw, as an owner's own tidying script calls them (docs/admin.md) */
  const wide = async (t, collection, all = true) => worker
    ? (await fetch(url.replace(/\/+$/, '') + '/v1/s/' + encodeURIComponent(space) + (collection ? '/' + collection : '') + (all ? '?all=1&' : '?') + 'token=' + t, { method: 'DELETE' })).status
    : (await rpc('clear', Object.assign({ space, token: t }, collection ? { collection } : {}, all ? { all: true } : {}))).status;
  await step('the owner\'s token clears a collection, and only when it says all', async () => {
    const t = await token(SECRET, { space, owner: true }); await things(fay).create({ label: 'to clear' });
    const without = await wide(t, 'things', false); if (without !== 400) throw new Error('without all: expected 400, got ' + without);
    const notOwner = await wide(await token(SECRET, { space, person: 'fay' }), 'things'); if (notOwner !== 403) throw new Error('not the owner: expected 403, got ' + notOwner);
    const status = await wide(t, 'things'); if (status !== 204 && status !== 200) throw new Error('status ' + status);
    if ((await things(fay).list()).length) throw new Error('the collection is not empty');
  });
  await step('the owner\'s token removes the space', async () => { await things(fay).create({ label: 'to remove' }); await fay.collection('other').create({}); const status = await wide(await token(SECRET, { space, owner: true })); if ((status !== 204 && status !== 200) || (await things(fay).list()).length || (await fay.collection('other').list()).length) throw new Error('status ' + status); });
}
// tokens signed with a private key (ES256): the store has the public half, TOKEN_PUBLIC_KEY. Checked in full when the
// private key is in the environment as TOKEN_PRIVATE_KEY (the JSON newkey.mjs wrote). Supabase checks only HS256 and
// says so, which is checked with a key made up here.
if (mock && worker) {
  const p = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']), j = await crypto.subtle.exportKey('jwk', p.privateKey);
  process.env.TOKEN_PRIVATE_KEY = JSON.stringify({ kty: 'EC', crv: 'P-256', x: j.x, y: j.y, d: j.d, kid: 'verify' });
  stand.env.TOKEN_PUBLIC_KEY = JSON.stringify({ kty: 'EC', crv: 'P-256', x: j.x, y: j.y, kid: 'verify' });
}
const someKey = async () => { const p = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']), j = await crypto.subtle.exportKey('jwk', p.privateKey); return { kty: 'EC', crv: 'P-256', x: j.x, y: j.y, d: j.d }; };
if (!worker) {
  await step('a token signed with a private key is refused, saying the store checks only its token secret', async () => {
    const r = await rpc('list', { space, token: await token(await someKey(), { space, person: 'nobody' }), collection: 'things' }), said = await r.json().catch(() => ({}));
    if (r.status !== 401 || !/HS256/.test(said.message || '')) throw new Error(r.status + ' ' + JSON.stringify(said).slice(0, 200));
  });
} else {
  await step('a token signed with a key the store does not have is refused', async () => { const status = await sendToken(await token(await someKey(), { space, person: 'nobody' })); if (status !== 401 && status !== 403) throw new Error('expected 401 (or 403 from a store that takes no tokens), got ' + status); });
  const PRIVATE = process.env.TOKEN_PRIVATE_KEY;
  if (!PRIVATE) console.log('  --   tokens signed with a private key not checked further: to check them, put the private key (newkey.mjs) in the environment as TOKEN_PRIVATE_KEY');
  else {
    const signed = (who, more) => ctx.Persistable({ url, fetch, WebSocket: null, token: () => token(PRIVATE, Object.assign({ space: space + '-es', person: who }, more)) });
    await step('a person with a token signed by the site\'s private key writes, and another reads and changes it', async () => {
      const one = signed('gus'), two = signed('hal'), x = await one.collection('things').create({ via: 'es256' });
      const seen = await two.collection('things').list(); if (!seen.some(o => o.id === x.id)) throw new Error('the other person does not see it');
      const changed = await two.collection('things').update(x.id, { via: 'changed' }); if (changed.owner !== x.owner) throw new Error('the change took the author away');
    });
    await step('a token signed with the private key that only reads changes nothing', async () => { await refuses('a reader writing', 403, () => signed('ivy', { read: true }).collection('things').create({})); });
  }
}
if (stand && stand.close) await stand.close();
console.log(failed ? '\n' + failed + ' check(s) failed. See ' + (worker ? 'SETUP.md' : 'stores/SUPABASE.md') + '.' : '\nAll checks passed.');
process.exit(failed ? 1 : 0);
