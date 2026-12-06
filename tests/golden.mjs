// What the Worker keeps, exactly: the name of each space's storage, every key in it and every value, and every answer,
// for one fixed run of writes with the clock and randomness held still. It guards the data already in deployed stores:
// a change to how a space is named, how its keys are laid out or how `owner` is worked out would leave existing objects
// unreachable or authorless, and no other test would notice, since they all start from empty spaces.
//   node tests/golden.mjs            check against tests/golden.json
//   node tests/golden.mjs --server   the same run on server.mjs (in memory), against the same record: it must keep
//                                    exactly what the Worker keeps
//   node tests/golden.mjs --server --sqlite   the same, kept in a SQLite file
//   node tests/golden.mjs --server --sheets   kept in a stand-in for a Google Sheet
//   node tests/golden.mjs --server --sheets --script   the same, reached through stores/sheets-bridge.gs (run in a
//                                    stand-in for Apps Script)
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8085 node tests/golden.mjs --server --firestore   kept in the Firestore emulator (emptied first)
//   PERSISTABLE_PG=postgres://… node tests/golden.mjs --server --postgres   the same, kept in Postgres (an empty
//                                    database: it needs postgres.js installed, npm install --no-save postgres)
//   node tests/golden.mjs --write    record it again (only for a change that is meant to alter what is kept)
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url)), file = path.join(here, 'golden.json');

/* the clock and randomness, held still: each call gives the next value of a counter */
let tick = 1767225600000, n = 0;
Date.now = () => (tick += 7);
const c = globalThis.crypto;
Object.defineProperty(c, 'randomUUID', { value: () => '00000000-0000-4000-8000-' + String(++n).padStart(12, '0'), configurable: true });
Object.defineProperty(c, 'getRandomValues', { value: a => { for (let i = 0; i < a.length; i++) a[i] = (i * 31 + n * 7 + 3) & 255; n++; return a; }, configurable: true });

const onServer = process.argv.includes('--server');
const mock = onServer ? null : await import('./mock.mjs'), env = onServer ? {} : mock.env;
const sqliteFile = process.argv.includes('--sqlite') ? (await import('node:path')).join((await import('node:fs')).mkdtempSync((await import('node:path')).join((await import('node:os')).tmpdir(), 'persistable-golden-')), 'golden.db') : undefined;
const onPostgres = process.argv.includes('--postgres');
/* --firestore: kept in the Firestore emulator (FIRESTORE_EMULATOR_HOST), emptied first */
const onFirestore = process.argv.includes('--firestore');
/* --sheets: kept in a stand-in for a Google Sheet (tests/fake-sheets.mjs) */
const onSheets = process.argv.includes('--sheets');
const sheetsFake = onSheets ? await (await import('./fake-sheets.mjs')).fakeSheets() : null;
const sheetsBridge = onSheets && process.argv.includes('--script') ? await (await import('./fake-sheets.mjs')).fakeBridge(sheetsFake) : null;
const sheetsDriver = !onSheets ? null : sheetsBridge
  ? await (await import('../stores/sheets.mjs')).connect('sheets-script://' + sheetsBridge.deployment, { scriptEndpoint: sheetsBridge.endpoint, env: { PERSISTABLE_SHEETS_SECRET: sheetsBridge.setup() } })
  : await (await import('../stores/sheets.mjs')).connect('sheets://' + sheetsFake.id, { endpoint: sheetsFake.endpoint, token: async () => 'test' });
if (onFirestore) {
  if (!process.env.FIRESTORE_EMULATOR_HOST) { console.error('--firestore needs FIRESTORE_EMULATOR_HOST (the emulator; it is emptied)'); process.exit(2); }
  await globalThis.fetch('http://' + process.env.FIRESTORE_EMULATOR_HOST + '/emulator/v1/projects/demo-persistable/databases/(default)/documents', { method: 'DELETE' });
}
const server = onServer ? await (await import('../server.mjs')).createStore(onSheets ? { env, driver: sheetsDriver } : { env, db: onPostgres ? process.env.PERSISTABLE_PG : onFirestore ? 'firestore://demo-persistable' : sqliteFile }) : null;
const fetch = onServer ? (url, init) => server.fetch(new Request(url, init)) : mock.default;
const { token } = await import('../token.mjs');
env.ADMIN_SECRET = 'golden-admin-secret-' + 'a'.repeat(20);
env.TOKEN_SECRET = 'golden-token-secret-' + 'b'.repeat(20);
const S = 'https://store.example/v1/s/';
const log = [];
async function call(label, method, address, { secret, body } = {}) {
  const headers = {};
  if (secret) headers.Authorization = 'Bearer ' + secret;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(S + address, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  log.push([label, r.status, text ? JSON.parse(text) : null]);
  return text ? JSON.parse(text) : null;
}
const ada = 'ada-secret-' + 'x'.repeat(16), ben = 'ben-secret-' + 'y'.repeat(16), key = 'golden-circle-key-0123456789';

// an open space: two people, the one rule, a family, open changes, the owner
await call('ada who', 'GET', 'golden/_me', { secret: ada });
const one = await call('ada creates', 'POST', 'golden/things', { secret: ada, body: { data: { t: 'one' }, open: { votes: 0 } } });
await call('ben creates with id', 'POST', 'golden/things', { secret: ben, body: { id: 'chosen', data: { t: 'two' } } });
await call('ben replies to one', 'POST', 'golden/things', { secret: ben, body: { parent: one.id, data: { t: 'reply' } } });
await call('ben votes on one', 'PATCH', 'golden/things/' + one.id, { secret: ben, body: { open: { votes: 1 } } });
await call('ben cannot change one', 'PATCH', 'golden/things/' + one.id, { secret: ben, body: { data: { t: 'hijack' } } });
await call('ada changes one, removes a key', 'PATCH', 'golden/things/' + one.id, { secret: ada, body: { data: { t: 'one!', extra: 1 } } });
await call('ada removes extra', 'PATCH', 'golden/things/' + one.id, { secret: ada, body: { data: { extra: null } } });
await call('a second collection', 'POST', 'golden/votes', { secret: ada, body: { data: { up: true } } });
await call('list things', 'GET', 'golden/things');
await call('ada deletes one with its reply', 'DELETE', 'golden/things/' + one.id, { secret: ada });
await call('owner lists collections', 'GET', 'golden/_collections', { secret: env.ADMIN_SECRET });
await call('owner changes ben\'s', 'PATCH', 'golden/things/chosen', { secret: env.ADMIN_SECRET, body: { data: { t: 'tidied' } } });
// a circle: anyone with the key may change anything
const inner = await call('ada in a circle', 'POST', 'golden/notes?k=' + key, { secret: ada, body: { data: { t: 'among friends' } } });
await call('ben edits in the circle', 'PATCH', 'golden/notes/' + inner.id + '?k=' + key, { secret: ben, body: { data: { t: 'edited' } } });
// by token: the person is who the site says
const eve = await token(env.TOKEN_SECRET, { space: 'golden-site', person: 'eve@example.com' });
const boss = await token(env.TOKEN_SECRET, { space: 'golden-site', owner: true });
await call('eve who', 'GET', 'golden-site/_me?token=' + eve);
await call('eve creates', 'POST', 'golden-site/notes?token=' + eve, { body: { data: { t: 'by token' } } });
await call('owner token clears a collection', 'DELETE', 'golden-site/notes?all=1&token=' + boss);
await call('eve creates again', 'POST', 'golden-site/notes?token=' + eve, { body: { data: { t: 'again' } } });
// a space that is only read keeps nothing
await call('a read of an empty space', 'GET', 'golden-empty/things');
// the owner removes a whole space
await call('a space to remove', 'POST', 'golden-gone/things', { secret: ada, body: { data: {} } });
await call('owner removes it', 'DELETE', 'golden-gone?all=1', { secret: env.ADMIN_SECRET });

const spaces = {};
for (const name of ['golden', 'golden\n' + (await circleName(key)), 'golden-site\ntoken', 'golden-empty', 'golden-gone']) {
  if (onServer) { spaces[name] = await server.dump(name); continue; }
  const s = env.SPACES.get(env.SPACES.idFromName(name)), out = {};
  for (const k of s.store.keys()) out[k] = await s.store.get(k);
  spaces[name] = out;
}
async function circleName(k) {
  const d = await c.subtle.digest('SHA-256', new TextEncoder().encode('persistable read key\n' + k));
  return [...new Uint8Array(d).slice(0, 20)].map(b => b.toString(16).padStart(2, '0')).join('');
}
const now = JSON.stringify({ answers: log, spaces }, null, 1) + '\n';
if (process.argv.includes('--write')) {
  if (onServer) { console.log('record with the Worker, not --server'); process.exit(2); } fs.writeFileSync(file, now); console.log('recorded ' + path.relative(process.cwd(), file)); process.exit(0); }
const was = fs.readFileSync(file, 'utf8');
if (server && server.storage) await server.storage.close();
if (was === now) { console.log('  ok   ' + (onServer ? 'server.mjs keeps exactly what the Worker keeps' + (onPostgres ? ', in Postgres' : onFirestore ? ', in Firestore' : onSheets ? ', in a sheet (a stand-in)' + (sheetsBridge ? ', through its Apps Script' : '') : sqliteFile ? ', in SQLite' : ', in memory') : 'the Worker keeps exactly what it kept') + ' (' + log.length + ' answers, ' + Object.keys(spaces).length + ' spaces)\n\nAll golden checks passed.'); process.exit(0); }
const a = was.split('\n'), b = now.split('\n'); let i = 0; while (i < a.length && a[i] === b[i]) i++;
console.log('  FAIL what the Worker keeps has changed, from line ' + (i + 1) + ' of tests/golden.json:\n       was: ' + (a[i] || '').trim() + '\n       now: ' + (b[i] || '').trim());
process.exit(1);
