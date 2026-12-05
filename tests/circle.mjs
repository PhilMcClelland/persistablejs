// Circles (keyed spaces), run in Node against the real Worker code (tests/mock.mjs) through the real client (persistable.js).
// A key reaches its own space and nothing else; the space is named by a fixed hash every store must share; read keys,
// removed in 0.3.0, are refused rather than ignored.
//   node tests/circle.mjs
import fs from 'node:fs'; import vm from 'node:vm'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
import { webcrypto } from 'node:crypto';
import mock, { stored } from './mock.mjs';
const here = path.dirname(fileURLToPath(import.meta.url));
const client = (opt, hash, m = {}, noRandom = false) => {
  const ctx = { fetch: mock, console, crypto: noRandom ? undefined : webcrypto, TextEncoder, Uint8Array, Math, JSON, Promise, Error, String, Array, Object, setTimeout, clearTimeout, setInterval, clearInterval,
    location: { origin: 'https://proto.example', href: 'https://proto.example/' + (hash || ''), hash: hash || '' }, history: { state: null, replaceState() {} } };
  ctx.globalThis = ctx; ctx.window = ctx;
  vm.runInNewContext(fs.readFileSync(path.join(here, '..', 'persistable.js'), 'utf8'), ctx);
  return ctx.Persistable(Object.assign({ url: 'https://store.example', space: 'circle-test', fetch: mock, WebSocket: null, storage: { getItem: k => m[k] ?? null, setItem: (k, v) => { m[k] = v; } } }, opt));
};
let failed = 0;
const step = async (name, fn) => { try { await fn(); console.log('  ok   ' + name); } catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message); } };
const KEY = 'a-key-for-the-circle-0123456789';
/* The shared rule for a circle's name: the first 20 bytes of SHA-256 over "persistable read key\n" + key, in hex.
   Fixed here as a test vector, so a store that names circles any other way fails, and existing circles stay reachable. */
const CIRCLE = '27c03d7daf5aad1824d9da523a4e97d078c7e51f';

const writer = client({ key: KEY }), notes = writer.collection('notes');
await step('someone with the key writes, and reads it back', async () => { await notes.create({ text: 'from the circle' }, { id: 'n1' }); const all = await notes.list(); if (all.length !== 1 || all[0].data.text !== 'from the circle') throw new Error(JSON.stringify(all)); });
await step('the circle is kept under the shared name (space, a line break, the fixed hash of the key)', async () => { if (!stored('circle-test\n' + CIRCLE).length) throw new Error('nothing under the expected name'); });
await step('inside the circle anyone with the key may change or delete what another wrote', async () => {
  const other = client({ key: KEY }, '', { 'persistable.https://store.example': 'another-browser-secret-0123456789abcdef0123' }).collection('notes');
  await other.update('n1', { text: 'edited by a colleague' }); const all = await notes.list(); if (all[0].data.text !== 'edited by a colleague') throw new Error(JSON.stringify(all));
});
await step('another key reaches a different, empty space', async () => { const all = await client({ key: 'another-circle-key-9876543210' }).collection('notes').list(); if (all.length) throw new Error('reached the circle: ' + JSON.stringify(all)); });
await step('the circle\'s name used as a key reaches a different, empty space', async () => { const all = await client({ key: CIRCLE }).collection('notes').list(); if (all.length) throw new Error('reached the circle: ' + JSON.stringify(all)); });
await step('no key at all reaches a different, empty space', async () => { const all = await client({}).collection('notes').list(); if (all.length) throw new Error('reached the circle: ' + JSON.stringify(all)); });
await step('the store refuses a read key (r=), alone or with a key, rather than ignoring it', async () => {
  for (const q of ['?r=' + CIRCLE, '?k=' + KEY + '&r=' + CIRCLE]) { const r = await mock('https://store.example/v1/s/circle-test/notes' + q); if (r.status !== 400) throw new Error(q + ': status ' + r.status); }
});
await step('the client refuses the read option', async () => {
  for (const opt of [{ read: CIRCLE }, { key: 'link', read: CIRCLE }]) { let why = null; try { client(opt); } catch (e) { why = e; } if (!why || !/read keys were removed/.test(why.message)) throw new Error('allowed: ' + JSON.stringify(opt)); }
});
await step('a keyed page: someone else\'s link is used for that visit and does not replace the circle already remembered', async () => {
  const mine = {}, first = client({ key: 'link' }, '', mine), own = first.key;
  const visit = client({ key: 'link' }, '#k=another-circle-key-9876543210', mine); if (visit.key !== 'another-circle-key-9876543210') throw new Error('the link was not followed for this visit');
  const back = client({ key: 'link' }, '', mine); if (back.key !== own) throw new Error('the remembered circle was replaced: ' + back.key);
});
await step('with no secure random numbers the client stops, and makes no guessable key', async () => { let threw = false; try { client({ key: 'link' }, '', {}, true); } catch (e) { threw = /secure random/.test(e.message); } if (!threw) throw new Error('a key was made anyway'); });
await step('the Supabase store names a circle the same way (checked on the stand-in for a project)', async () => {
  const sb = await import('./mock-supabase.mjs'), ctx = { fetch: sb.default, console, crypto: webcrypto, TextEncoder, Uint8Array, Math, JSON, Promise, Error, String, Array, Object, setTimeout, clearTimeout, setInterval, clearInterval,
    location: { origin: 'https://proto.example', href: 'https://proto.example/', hash: '' }, history: { state: null, replaceState() {} } };
  ctx.globalThis = ctx; ctx.window = ctx;
  vm.runInNewContext(fs.readFileSync(path.join(here, '..', 'persistable.js'), 'utf8'), ctx);
  vm.runInNewContext(fs.readFileSync(path.join(here, '..', 'stores', 'supabase.js'), 'utf8'), ctx);
  const m = {}, db = ctx.Persistable({ store: 'supabase', url: 'https://mock.supabase.co', apiKey: 'k', space: 'circle-test', key: KEY, fetch: sb.default, storage: { getItem: k => m[k] ?? null, setItem: (k, v) => { m[k] = v; } } });
  await db.collection('notes').create({ text: 'in the circle' });
  if (!sb.spaces().has('circle-test\n' + CIRCLE)) throw new Error('not kept under the shared name: ' + JSON.stringify([...sb.spaces()]));
});
console.log(failed ? '\n' + failed + ' check(s) failed.' : '\nAll circle checks passed.');
process.exit(failed ? 1 : 0);
