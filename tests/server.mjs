// The store on a machine of your own (server.mjs), checked as a deployed store is: it starts on a free port, in memory
// and then on a SQLite file, and verify.mjs runs every check against it, tokens included.
//   node tests/server.mjs
//   PERSISTABLE_PG=postgres://… node tests/server.mjs    and in Postgres too (needs postgres.js: npm install --no-save postgres)
import { spawn } from 'node:child_process'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
const here = path.dirname(fileURLToPath(import.meta.url)), root = path.join(here, '..');
const { createStore, memoryDriver } = await import(path.join(root, 'server.mjs'));
const env = { TOKEN_SECRET: crypto.randomBytes(24).toString('hex'), ADMIN_SECRET: crypto.randomBytes(16).toString('hex') };
/* and a key pair, so verify.mjs checks tokens signed with a private key too */
const { privateKey: esPriv } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }), esJwk = esPriv.export({ format: 'jwk' });
env.TOKEN_PUBLIC_KEY = JSON.stringify({ kty: 'EC', crv: 'P-256', x: esJwk.x, y: esJwk.y });
const TOKEN_PRIVATE_KEY = JSON.stringify({ kty: 'EC', crv: 'P-256', x: esJwk.x, y: esJwk.y, d: esJwk.d });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'persistable-server-'));
const PG = process.env.PERSISTABLE_PG, run = Date.now().toString(36);
/* a store across a network, played in memory: every read, scan and commit answers a turn later, as Firestore's or a
   sheet's would (stores/firestore.mjs, stores/sheets.mjs), so the server is checked against answers that come later */
const tick = () => new Promise(r => setImmediate(r));
const later = (base = memoryDriver()) => ({ read: async (s, k) => { await tick(); return base.read(s, k); }, scan: async (s, p) => { await tick(); return base.scan(s, p); }, commit: async (s, w, c) => { await tick(); return base.commit(s, w, c); }, spaces: base.spaces });
const { fakeSheets, fakeBridge } = await import('./fake-sheets.mjs'), { connect: sheetsConnect } = await import(path.join(root, 'stores', 'sheets.mjs'));
const apiOn = async (fake, more = {}) => sheetsConnect('sheets://' + fake.id, Object.assign({ endpoint: fake.endpoint, token: async () => 'test' }, more));
/* the same sheet through stores/sheets-bridge.gs: one bridge per stand-in, set up once, closed with it */
const bridges = new WeakMap();
async function bridgeOf(fake) {
  if (!bridges.has(fake)) { const b = await fakeBridge(fake), close = fake.close; b.secret = b.setup(); fake.close = async () => { await b.close(); await close(); }; bridges.set(fake, b); }
  return bridges.get(fake);
}
const bridgeOn = async (fake, more = {}) => { const b = await bridgeOf(fake); return sheetsConnect('sheets-script://' + b.deployment, Object.assign({}, more, { scriptEndpoint: b.endpoint, env: Object.assign({ PERSISTABLE_SHEETS_SECRET: b.secret }, more.env) })); };
const LATER = Symbol('later'), SHEET = Symbol('sheet'), BRIDGE = Symbol('bridge');
const opts = async db => (db === LATER ? { driver: later() } : db === SHEET ? { driver: await apiOn(await fakeSheets()) } : db === BRIDGE ? { driver: await bridgeOn(await fakeSheets()) } : { db });
const FS = process.env.FIRESTORE_EMULATOR_HOST ? 'firestore://demo-persistable' : null;   // the Firestore emulator
const where = name => [['in memory', undefined], ['on a SQLite file', path.join(dir, name)], ['in a store that answers later', LATER], ['in a sheet (a stand-in)', SHEET], ['in a sheet through its Apps Script (stand-ins)', BRIDGE]].concat(PG ? [['in Postgres', PG]] : [], FS ? [['in Firestore', FS]] : []);
let failed = 0;
for (const [what, db] of where('store.db')) {
  const store = await createStore(Object.assign({ env }, await opts(db))), at = await store.listen(0, '127.0.0.1');
  const out = await new Promise(done => {
    const p = spawn(process.execPath, [path.join(root, 'verify.mjs'), 'http://127.0.0.1:' + at.port], { env: Object.assign({}, process.env, { TOKEN_SECRET: env.TOKEN_SECRET, TOKEN_PRIVATE_KEY }), stdio: ['ignore', 'pipe', 'pipe'] });
    let text = ''; p.stdout.on('data', d => { text += d; }); p.stderr.on('data', d => { text += d; });
    p.on('close', code => done({ code, text }));
  });
  await store.close();
  const passed = (out.text.match(/^ {2}ok/gm) || []).length;
  if (out.code === 0) console.log('  ok   ' + what + ': verify.mjs passes (' + passed + ' checks)');
  else { failed++; console.log('  FAIL ' + what + ':\n' + out.text.split('\n').filter(l => !/^ {2}ok/.test(l)).map(l => '       ' + l).join('\n')); }
}
/* one request at a time per space: many writes at once, to one collection and to another space between them, and
   the counters still say exactly what is there (two requests interleaved would count from the same number) */
for (const [what, db] of where('busy.db')) {
  const store = await createStore(Object.assign({ env, slow: true }, await opts(db))), secret = 'busy-secret-' + 'z'.repeat(12);   // slow: reads wait a turn, so overlapping requests would show
  const post = (space, i) => store.fetch(new Request('http://store/v1/s/' + space + '/things', { method: 'POST', headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' }, body: JSON.stringify({ data: { i, pad: 'x'.repeat(i % 7 * 50) } }) }));
  const A = 'busy-a-' + run, B = 'busy-b-' + run;
  const answers = await Promise.all(Array.from({ length: 200 }, (_, i) => post(i % 2 ? A : B, i)));
  const bad = answers.filter(r => r.status !== 201).length, problems = [];
  if (bad) problems.push(bad + ' writes refused');
  for (const space of [A, B]) {
    const kept = await store.dump(space), objects = Object.keys(kept).filter(k => k.startsWith('o:things:'));
    const sum = objects.reduce((n, k) => n + new TextEncoder().encode(JSON.stringify(kept[k])).length, 0);
    if (kept['n:things'] !== objects.length || objects.length !== 100) problems.push(space + ': ' + objects.length + ' objects, counter says ' + kept['n:things']);
    if (kept['b:things'] !== sum) problems.push(space + ': ' + sum + ' bytes, counter says ' + kept['b:things']);
  }
  await store.close();
  if (problems.length) { failed++; console.log('  FAIL ' + what + ', 200 writes at once: ' + problems.join('; ')); }
  else console.log('  ok   ' + what + ', 200 writes at once to two spaces: every one kept, and the counters agree');
}
/* what a long-running process has to look after itself, which Cloudflare does for the Worker */
const net = await import('node:net');
const check = async (what, fn) => { try { await fn(); console.log('  ok   ' + what); } catch (e) { failed++; console.log('  FAIL ' + what + '\n       ' + (e && e.message)); } };
const wait = ms => new Promise(r => setTimeout(r, ms));
const upgrade = (port, address) => { const sock = net.connect(port, '127.0.0.1'); sock.on('error', () => {}); sock.write('GET ' + address + ' HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'); return sock; };
await check('a listener that drops before it is let in does not take the store down', async () => {
  /* it waits behind 300 writes in its space's queue, and resets the connection while it waits: Node no longer
     watches a socket it has handed over, so an unwatched error there would end the process */
  const store = await createStore({ env, slow: true }), at = await store.listen(0, '127.0.0.1');
  const writes = Array.from({ length: 300 }, () => store.fetch(new Request('http://store/v1/s/drops/things', { method: 'POST', headers: { Authorization: 'Bearer ' + 'k'.repeat(20), 'Content-Type': 'application/json' }, body: '{"data":{}}' })));
  const sock = upgrade(at.port, '/v1/s/drops/_watch'); setTimeout(() => sock.resetAndDestroy(), 20);
  await Promise.all(writes); await wait(200);
  const r = await fetch('http://127.0.0.1:' + at.port + '/'); await store.close();
  if (r.status !== 200) throw new Error('the store answered ' + r.status);
});
await check('a listener that has said nothing for a while is let go', async () => {
  const store = await createStore({ env, quiet: 300 }), at = await store.listen(0, '127.0.0.1');
  const sock = upgrade(at.port, '/v1/s/quiet/_watch'); let ended = false; sock.on('close', () => { ended = true; });
  let got = ''; sock.on('data', d => { got += d.toString('latin1'); });
  await wait(1200); await store.close();
  if (!ended) throw new Error('still open after a second of silence; heard ' + JSON.stringify(got.slice(0, 80)));
});
for (const [how, make] of [['', () => memoryDriver()], [', in a store that answers later', () => later()]]) await check('nobody hears of a change whose write was not kept' + how, async () => {
  const base = make(), driver = Object.assign({}, base, { commit: async (space, writes, cleared) => { await tick(); if ([...writes.keys()].some(k => k.startsWith('o:things:'))) throw new Error('disk full'); return base.commit(space, writes, cleared); } });
  const store = await createStore({ env, driver }), at = await store.listen(0, '127.0.0.1'), heard = [];
  const ws = new WebSocket('ws://127.0.0.1:' + at.port + '/v1/s/unkept/_watch?feed=2'); ws.onmessage = e => heard.push(String(e.data));
  await new Promise(r => { ws.onopen = r; });
  const was = console.error; console.error = () => {};
  const r = await fetch('http://127.0.0.1:' + at.port + '/v1/s/unkept/things', { method: 'POST', headers: { Authorization: 'Bearer ' + 'k'.repeat(20), 'Content-Type': 'application/json' }, body: '{"data":{}}' });
  console.error = was;
  await wait(200); ws.close(); await store.close();
  if (r.status !== 500) throw new Error('the write answered ' + r.status);
  if (heard.length) throw new Error('heard ' + JSON.stringify(heard));
});
await check('a body that is too big is answered 413, not dropped', async () => {
  const store = await createStore({ env }), at = await store.listen(0, '127.0.0.1');
  const r = await fetch('http://127.0.0.1:' + at.port + '/v1/s/big/things', { method: 'POST', headers: { Authorization: 'Bearer ' + 'k'.repeat(20), 'Content-Type': 'application/json' }, body: JSON.stringify({ data: { pad: 'x'.repeat(2 << 20) } }) });
  await store.close();
  if (r.status !== 413) throw new Error('answered ' + r.status);
});
await check('a backup can be taken from another process while it runs', async () => {
  const file = path.join(dir, 'backup.db'), store = await createStore({ env, db: file });
  await store.fetch(new Request('http://store/v1/s/kept/things', { method: 'POST', headers: { Authorization: 'Bearer ' + 'k'.repeat(20), 'Content-Type': 'application/json' }, body: '{"data":{"a":1}}' }));
  const copy = path.join(dir, 'copy.db');
  const code = `const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]); db.exec("vacuum into '" + process.argv[2] + "'"); db.close(); const c = new DatabaseSync(process.argv[2]); console.log(c.prepare("select count(*) n from kv where k like 'o:%'").get().n);`;
  const out = await new Promise(done => { const p = spawn(process.execPath, ['-e', code, file, copy], { stdio: ['ignore', 'pipe', 'pipe'] }); let t = '', e = ''; p.stdout.on('data', d => { t += d; }); p.stderr.on('data', d => { e += d; }); p.on('close', c => done({ c, t, e })); });
  await store.close();
  if (out.c !== 0 || out.t.trim() !== '1') throw new Error((out.t + out.e).split('\n').filter(l => !/Warning|trace-warnings/.test(l)).join(' ').slice(0, 200));
});
await check('a second process on the same file is refused, saying why', async () => {
  const file = path.join(dir, 'one.db'), first = await createStore({ env, db: file });
  let why = null; try { await createStore({ env, db: file }); } catch (e) { why = e; }
  await first.close();
  if (!why || !/in use by another process/.test(why.message)) throw new Error(why ? why.message : 'the second one opened it');
});
await check('a client that writes too much in a minute is told to wait (429), and others are not', async () => {
  const store = await createStore({ env: Object.assign({}, env, { PERSISTABLE_WRITES: '0.05', TRUST_PROXY: '1' }) }), at = await store.listen(0, '127.0.0.1');
  const post = from => fetch('http://127.0.0.1:' + at.port + '/v1/s/limit/things', { method: 'POST', headers: { Authorization: 'Bearer ' + 'k'.repeat(20), 'Content-Type': 'application/json', 'X-Forwarded-For': from }, body: JSON.stringify({ data: { pad: 'x'.repeat(10000) } }) });
  /* the same client each time, putting a different made-up address in front: only what the proxy added counts */
  const codes = []; for (let i = 0; i < 8; i++) codes.push((await post('192.0.2.' + i + ', 10.0.0.1')).status);
  const other = (await post('10.0.0.2')).status, read = (await fetch('http://127.0.0.1:' + at.port + '/v1/s/limit/things', { headers: { Authorization: 'Bearer ' + 'k'.repeat(20), 'X-Forwarded-For': '10.0.0.1' } })).status;
  await store.close();
  const two = await createStore({ env: Object.assign({}, env, { PERSISTABLE_WRITES: '0.05', TRUST_PROXY: '2' }) }), at2 = await two.listen(0, '127.0.0.1');
  const behindBalancer = []; for (let i = 0; i < 8; i++) behindBalancer.push((await fetch('http://127.0.0.1:' + at2.port + '/v1/s/limit/things', { method: 'POST', headers: { Authorization: 'Bearer ' + 'k'.repeat(20), 'Content-Type': 'application/json', 'X-Forwarded-For': '192.0.2.' + i + ', 10.0.0.9, 35.191.0.' + i }, body: JSON.stringify({ data: { pad: 'x'.repeat(10000) } }) })).status);
  await two.close();
  if (behindBalancer[7] !== 429) throw new Error('behind two proxies, one client got ' + behindBalancer.join(' '));
  if (!codes.slice(0, 4).every(c => c === 201) || codes[7] !== 429 || other !== 201 || read !== 200) throw new Error('writes ' + codes.join(' ') + ', another client ' + other + ', a read ' + read);
});
/* Postgres only: several processes share one database (Cloud Run, Fly). Two stores here have connections of their
   own, as two processes would: writes through both at once to one space still count right, and a listener on one
   hears a change made through the other. */
if (PG) {
  await check('in Postgres, two stores on one database: 200 writes at once through both, and the counters agree', async () => {
    const one = await createStore({ env, db: PG }), two = await createStore({ env, db: PG }), space = 'shared-' + run;
    const post = (store, i) => store.fetch(new Request('http://store/v1/s/' + space + '/things', { method: 'POST', headers: { Authorization: 'Bearer ' + 'k'.repeat(20), 'Content-Type': 'application/json' }, body: JSON.stringify({ data: { i } }) }));
    const answers = await Promise.all(Array.from({ length: 200 }, (_, i) => post(i % 2 ? one : two, i)));
    const kept = await one.dump(space), objects = Object.keys(kept).filter(k => k.startsWith('o:things:')).length;
    await one.close(); await two.close();
    if (answers.some(r => r.status !== 201) || objects !== 200 || kept['n:things'] !== 200) throw new Error(objects + ' objects, counter says ' + kept['n:things']);
  });
  const other = (await import('postgres')).default(PG, { max: 1, onnotice: () => {} });
  await check('in Postgres, one busy space does not stall the others', async () => {
    /* a lock on space A held elsewhere (another process mid-request): A's writes wait, and B's must not wait behind them */
    const store = await createStore({ env, db: PG }), A = 'held-' + run, B = 'free-' + run;
    const post = space => store.fetch(new Request('http://store/v1/s/' + space + '/things', { method: 'POST', headers: { Authorization: 'Bearer ' + 'k'.repeat(20), 'Content-Type': 'application/json' }, body: '{"data":{}}' }));
    let release; const held = other.reserve().then(async c => { await c`select pg_advisory_lock(hashtextextended(${A}, 0))`; await new Promise(r => { release = r; }); await c`select pg_advisory_unlock(hashtextextended(${A}, 0))`; c.release(); });
    while (!release) await wait(20);
    const waiting = Array.from({ length: 6 }, () => post(A));
    await wait(100);
    const t0 = Date.now(), b = await Promise.race([post(B), wait(2000).then(() => null)]), took = Date.now() - t0;
    release(); await held; const as = await Promise.all(waiting); await store.close();
    if (!b || b.status !== 201) throw new Error('a write to another space waited ' + took + ' ms and more');
    if (as.some(r => r.status !== 201)) throw new Error('the held space\'s writes answered ' + as.map(r => r.status).join(' '));
  });
  await check('in Postgres, listeners are let go when the listening connection drops, and new ones still hear', async () => {
    const store = await createStore({ env, db: PG }), at = await store.listen(0, '127.0.0.1'), space = 'drop-' + run;
    const open = () => new Promise(r => { const ws = new WebSocket('ws://127.0.0.1:' + at.port + '/v1/s/' + space + '/_watch?feed=2'); ws.heard = []; ws.onmessage = e => ws.heard.push(String(e.data)); ws.onclose = e => { ws.closedWith = e.code; }; ws.onopen = () => r(ws); });
    const first = await open();
    await other`select pg_terminate_backend(pid) from pg_stat_activity where query ilike 'listen%' and pid <> pg_backend_pid()`;
    for (let i = 0; i < 100 && first.closedWith === undefined; i++) await wait(50);
    if (first.closedWith === undefined) { await store.close(); throw new Error('the listener was not let go'); }
    const second = await open();
    for (let i = 0; i < 100; i++) {
      await fetch('http://127.0.0.1:' + at.port + '/v1/s/' + space + '/things', { method: 'POST', headers: { Authorization: 'Bearer ' + 'k'.repeat(20), 'Content-Type': 'application/json' }, body: '{"data":{}}' });
      await wait(100); if (second.heard.length) break;
    }
    second.close(); await store.close();
    if (!second.heard.length) throw new Error('a new listener heard nothing after the connection came back');
  });
  await check('in Postgres, a listener on one store hears a change made through another', async () => {
    const one = await createStore({ env, db: PG }), two = await createStore({ env, db: PG }), space = 'heard-' + run;
    const a = await one.listen(0, '127.0.0.1'), b = await two.listen(0, '127.0.0.1'), heard = [];
    const ws = new WebSocket('ws://127.0.0.1:' + a.port + '/v1/s/' + space + '/_watch?feed=2'); ws.onmessage = e => heard.push(JSON.parse(String(e.data)));
    await new Promise(r => { ws.onopen = r; });
    const r = await fetch('http://127.0.0.1:' + b.port + '/v1/s/' + space + '/things', { method: 'POST', headers: { Authorization: 'Bearer ' + 'k'.repeat(20), 'Content-Type': 'application/json' }, body: '{"data":{"hello":1}}' });
    const made = await r.json();
    for (let i = 0; i < 40 && !heard.length; i++) await wait(50);
    ws.close(); await one.close(); await two.close();
    if (!heard.length || heard[0].id !== made.id || !heard[0].object || heard[0].object.data.hello !== 1) throw new Error('heard ' + JSON.stringify(heard));
  });
  await other.end();
}
for (const [via, sheetsOn] of [['', apiOn], [' through the Apps Script', bridgeOn]]) {
  const post = (store, space, body, who = 'k') => store.fetch(new Request('http://store/v1/s/' + space + '/things', { method: 'POST', headers: { Authorization: 'Bearer ' + who.repeat(20), 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
  const patch = (store, space, oid, body) => store.fetch(new Request('http://store/v1/s/' + space + '/things/' + oid, { method: 'PATCH', headers: { Authorization: 'Bearer ' + 'k'.repeat(20), 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
  const same = async (store, fake, space) => {   // what the sheet's cells hold, read straight from them, and what the store holds
    const fromSheet = {};
    for (const [tab, first] of [['persistable', 1], ['_persistable', 2]]) (fake.grid(tab) || []).slice(first).forEach(r => { if (r && r[0] === space && r[1]) fromSheet[r[1]] = JSON.parse([r[2], r[3], r[4]].filter(Boolean).join('')); });
    const sorted = o => JSON.stringify(Object.keys(o).sort().map(k => [k, o[k]]));
    return { held: await store.dump(space), fromSheet, agree: sorted(await store.dump(space)) === sorted(fromSheet) };
  };
  await check('Sheets' + via + ': an id like 0012, and values like =1+1 and 1e5, stay text', async () => {
    const fake = await fakeSheets(), store = await createStore({ env, driver: await sheetsOn(fake) }), space = 'text-' + run;
    for (const id of ['0012', '1e5', 'TRUE']) if ((await post(store, space, { id, data: { f: '=1+1', n: '1e5', z: '0012', t: 'TRUE' } })).status !== 201) throw new Error('create ' + id);
    await store.close();
    const again = await createStore({ env, driver: await sheetsOn(fake) });
    for (const id of ['0012', '1e5', 'TRUE']) {
      const o = await (await again.fetch(new Request('http://store/v1/s/' + space + '/things/' + id, { headers: { Authorization: 'Bearer ' + 'k'.repeat(20) } }))).json();
      if (o.id !== id || o.data.f !== '=1+1' || o.data.n !== '1e5' || o.data.z !== '0012' || o.data.t !== 'TRUE') throw new Error('read back: ' + JSON.stringify(o));
    }
    await again.close(); await fake.close();
  });
  await check('Sheets' + via + ': a value longer than a cell is split, never inside an emoji, and read back whole', async () => {
    const fake = await fakeSheets(), store = await createStore({ env, driver: await sheetsOn(fake) }), space = 'long-' + run, made = [];
    for (let k = 0; k < 6; k++) { const t = 'a'.repeat(49700 + k) + '\u{1F600}'.repeat(400) + 'b'.repeat(200); /* the first cell ends among the emoji, at odd and even places */ const r = await post(store, space, { id: 'long' + k, data: { t } }); if (r.status !== 201) throw new Error('create ' + r.status + ' ' + await r.text()); made.push(t); }
    await store.close();
    const again = await createStore({ env, driver: await sheetsOn(fake) });
    for (let k = 0; k < 6; k++) { const o = await (await again.fetch(new Request('http://store/v1/s/' + space + '/things/long' + k, { headers: { Authorization: 'Bearer ' + 'k'.repeat(20) } }))).json(); if (o.data.t !== made[k]) throw new Error('long' + k + ' came back different'); }
    const grid = fake.grid('persistable'); if (!grid.some(r => typeof r[3] === 'string' && r[3].length)) throw new Error('nothing was split into a second cell');
    await again.close(); await fake.close();
  });
  await check('Sheets' + via + ': someone sorting the tab is caught, and the store reads the sheet again before writing', async () => {
    const fake = await fakeSheets(), store = await createStore({ env, driver: await sheetsOn(fake) }), space = 'sorted-' + run;
    const a = await (await post(store, space, { id: 'aaa', data: { n: 1 } })).json(), b = await (await post(store, space, { id: 'bbb', data: { n: 2 } })).json();
    const grid = fake.grid('persistable'), ia = grid.findIndex(r => r && r[1] === 'o:things:aaa'), ib = grid.findIndex(r => r && r[1] === 'o:things:bbb');
    [grid[ia], grid[ib]] = [grid[ib], grid[ia]];   // as a sort would
    if ((await patch(store, space, 'aaa', { data: { n: 10 } })).status !== 200) throw new Error('the change after the sort failed');
    const { held, fromSheet, agree } = await same(store, fake, space);
    if (!agree) throw new Error('the sheet and the store differ');
    if (fromSheet['o:things:aaa'].data.n !== 10 || fromSheet['o:things:bbb'].data.n !== 2) throw new Error('a row was written over: ' + JSON.stringify([fromSheet['o:things:aaa'].data, fromSheet['o:things:bbb'].data]));
    void a; void b; await store.close(); await fake.close();
  });
  await check('Sheets' + via + ': a write Google refuses keeps nothing; one it kept but answered badly is read again', async () => {
    const fake = await fakeSheets(), store = await createStore({ env, driver: await sheetsOn(fake) }), space = 'fail-' + run, was = console.error; console.error = () => {};
    try {
      fake.fail = 'before'; const r1 = await post(store, space, { id: 'one', data: {} });
      if (r1.status !== 500) throw new Error('a refused write answered ' + r1.status);
      if (Object.keys(await store.dump(space)).length) throw new Error('the refused write is held');
      fake.fail = 'after'; const r2 = await post(store, space, { id: 'two', data: {} });
      if (r2.status !== 500) throw new Error('a write answered badly answered ' + r2.status);
      const { held, fromSheet, agree } = await same(store, fake, space);
      if (!agree || !fromSheet['o:things:two']) throw new Error('after reading again, the store and sheet: ' + JSON.stringify([Object.keys(held), Object.keys(fromSheet)]));
      if ((await post(store, space, { id: 'three', data: {} })).status !== 201) throw new Error('the next write failed');
    } finally { console.error = was; }
    await store.close(); await fake.close();
  });
  await check('Sheets' + via + ': past Google\'s quota (429) the store waits and tries again; removing a space of 1000 objects is one read and one write', async () => {
    const fake = await fakeSheets(), store = await createStore({ env, driver: await sheetsOn(fake) }), space = 'many-' + run;
    fake.busy = 2; const r = await post(store, space, { id: 'first', data: {} });
    if (r.status !== 201) throw new Error('after two 429s the write answered ' + r.status);
    for (let i = 0; i < 1000; i++) if ((await post(store, space, { data: { i } })).status !== 201) throw new Error('create ' + i);
    const before = fake.batches;
    const del = await store.fetch(new Request('http://store/v1/s/' + space + '?all=1', { method: 'DELETE', headers: { Authorization: 'Bearer ' + env.ADMIN_SECRET } }));
    if (del.status !== 204) throw new Error('remove: ' + del.status + ' ' + await del.text());
    if (fake.batches - before !== 1) throw new Error((fake.batches - before) + ' writes to remove the space');
    if (Object.keys(await store.dump(space)).length) throw new Error('the space still holds keys');
    await store.close(); await fake.close();
  });
  await check('Sheets' + via + ': a second process on the same sheet waits, then is refused, saying why; the first letting go frees it', async () => {
    const fake = await fakeSheets(), first = await createStore({ env, driver: await sheetsOn(fake) });
    let why = null; try { await sheetsOn(fake, { env: { PERSISTABLE_LEASE_WAIT: '1' } }); } catch (e) { why = e; }
    if (!why || !/in use by another process/.test(why.message)) throw new Error('not refused: ' + (why && why.message));
    await first.close();
    const second = await sheetsOn(fake, { env: { PERSISTABLE_LEASE_WAIT: '1' } }); await second.close(); await fake.close();
  });
}
{
  await check('Sheets through the Apps Script: a wrong secret, no secret, an older script, and one not deployed for anyone each say what to fix', async () => {
    const fake = await fakeSheets(), b = await bridgeOf(fake);
    let why = null; try { await bridgeOn(fake, { env: { PERSISTABLE_SHEETS_SECRET: 'x'.repeat(64) } }); } catch (e) { why = e; }
    if (!why || !/401/.test(why.message) || !/setup\(\)/.test(why.message) || why.message.includes(b.secret)) throw new Error('wrong secret: ' + (why && why.message));
    why = null; try { await sheetsConnect('sheets-script://' + b.deployment, { scriptEndpoint: b.endpoint, env: { PERSISTABLE_SHEETS_SECRET: '' } }); } catch (e) { why = e; }
    if (!why || !/needs PERSISTABLE_SHEETS_SECRET/.test(why.message)) throw new Error('no secret: ' + (why && why.message));
    why = null; try { await createStore({ env: {}, db: 'sheets-script://' + b.deployment }); } catch (e) { why = e; }
    if (!why || !/needs PERSISTABLE_SHEETS_SECRET/.test(why.message)) throw new Error('PERSISTABLE_DB=sheets-script:// is not the sheet: ' + (why && why.message));
    const d = await bridgeOn(fake); b.older = true; why = null;   // a script deployed before this server's calls
    try { await d.commit('older-' + run, [['o:things:x', '{}']], false); } catch (e) { why = e; }
    b.older = false; await d.close();
    if (!why || !/older than this server/.test(why.message) || !/New version/.test(why.message)) throw new Error('an older script: ' + (why && why.message));
    b.html = 1; why = null; try { await bridgeOn(fake); } catch (e) { why = e; }
    if (!why || !/deployed as a web app/.test(why.message)) throw new Error('an error page: ' + (why && why.message));
    await fake.close();
  });
  await check('Sheets through the Apps Script: a Workspace address works, and while Google is down (503) the store waits and tries again', async () => {
    const fake = await fakeSheets(), b = await bridgeOf(fake);
    const d = await sheetsConnect('sheets-script://example.com/' + b.deployment, { scriptEndpoint: b.endpoint, env: { PERSISTABLE_SHEETS_SECRET: b.secret } });
    b.down = 2; await d.commit('down-' + run, [['o:things:x', '{"data":{}}']], false);
    if (b.down !== 0 || (await d.read('down-' + run, 'o:things:x')) !== '{"data":{}}') throw new Error('not kept after Google came back');
    await d.close(); await fake.close();
  });
  await check('Sheets through the Apps Script: a sheet written through one way reads back the same through the other', async () => {
    const fake = await fakeSheets(), post = (store, space, body) => store.fetch(new Request('http://store/v1/s/' + space + '/things', { method: 'POST', headers: { Authorization: 'Bearer ' + 'k'.repeat(20), 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
    const space = 'both-' + run, one = await createStore({ env, driver: await apiOn(fake) });
    if ((await post(one, space, { id: 'a', data: { via: 'api' } })).status !== 201) throw new Error('create through the API');
    const before = await one.dump(space); await one.close();
    const two = await createStore({ env, driver: await bridgeOn(fake) });
    if (JSON.stringify(await two.dump(space)) !== JSON.stringify(before)) throw new Error('the script reads it differently');
    if ((await post(two, space, { id: 'b', data: { via: 'script' } })).status !== 201) throw new Error('create through the script');
    await two.close(); await fake.close();
  });
}
if (FS) {
  const emulated = 'http://' + process.env.FIRESTORE_EMULATOR_HOST + '/v1/projects/demo-persistable/databases/(default)/documents';
  await check('Firestore: a second process on the same database waits, then is refused, saying why; the first one letting go frees it', async () => {
    const first = await createStore({ env, db: FS });
    let why = null; try { await createStore({ env: Object.assign({}, env, { PERSISTABLE_LEASE_WAIT: '1' }), db: FS }); } catch (e) { why = e; }
    if (!why || !/in use by another process/.test(why.message)) { await first.close(); throw new Error('not refused: ' + (why && why.message)); }
    await first.close();
    const second = await createStore({ env: Object.assign({}, env, { PERSISTABLE_LEASE_WAIT: '1' }), db: FS }); await second.close();
  });
  await check('Firestore: a rollout (a new process started before the old one stops) listens at once, answers 503, and takes over when the old one is stopped', async () => {
    const { spawn } = await import('node:child_process'), net = await import('node:net');
    const free = () => new Promise(ok => { const t = net.createServer().listen(0, '127.0.0.1', () => { const p = t.address().port; t.close(() => ok(p)); }); });
    const start = async () => { const port = await free(); const c = spawn(process.execPath, [path.join(root, 'server.mjs')], { env: Object.assign({}, process.env, env, { PORT: String(port), PERSISTABLE_DB: FS, PERSISTABLE_LEASE_WAIT: '60' }), stdio: ['ignore', 'pipe', 'pipe'] }); return { c, port }; };
    const status = port => fetch('http://127.0.0.1:' + port + '/v1/s/roll-' + run + '/things', { headers: { Authorization: 'Bearer ' + 'k'.repeat(20) } }).then(r => r.status, () => 0);
    const until = async (f, ms) => { const end = Date.now() + ms; for (;;) { const v = await f(); if (v) return v; if (Date.now() > end) return null; await new Promise(r => setTimeout(r, 200)); } };
    const old = await start();
    try {
      if (!await until(async () => (await status(old.port)) === 200, 20000)) throw new Error('the first process never answered');
      const fresh = await start();
      try {
        if (!await until(async () => (await status(fresh.port)) === 503, 10000)) throw new Error('the new process did not listen and answer 503 while the old one held the lease');
        old.c.kill('SIGTERM');
        const gone = await until(() => (old.c.exitCode !== null || old.c.signalCode !== null), 10000);
        if (gone === null) throw new Error('the old process did not stop on SIGTERM');
        if (!await until(async () => (await status(fresh.port)) === 200, 15000)) throw new Error('the new process did not take over after the old one stopped');
      } finally { fresh.c.kill('SIGTERM'); await until(() => (fresh.c.exitCode !== null || fresh.c.signalCode !== null), 10000); }
    } finally { if (old.c.exitCode === null && old.c.signalCode === null) old.c.kill('SIGKILL'); }
  });
  await check('Firestore: removing a whole space is one write, and its documents are deleted after', async () => {
    const store = await createStore({ env, db: FS }), space = 'gone-' + run, at = p => 'http://store/v1/s/' + space + '/' + p;
    for (let i = 0; i < 30; i++) { const r = await store.fetch(new Request(at('things'), { method: 'POST', headers: { Authorization: 'Bearer ' + 'k'.repeat(20), 'Content-Type': 'application/json' }, body: JSON.stringify({ data: { i } }) })); if (r.status !== 201) throw new Error('create ' + r.status); }
    const del = await store.fetch(new Request('http://store/v1/s/' + space + '?all=1', { method: 'DELETE', headers: { Authorization: 'Bearer ' + env.ADMIN_SECRET } }));
    if (del.status !== 204) throw new Error('remove: ' + del.status);
    const after = await (await store.fetch(new Request(at('things'), { headers: { Authorization: 'Bearer ' + 'k'.repeat(20) } }))).json();
    if (after.length) throw new Error('still listed: ' + after.length);
    const again = await store.fetch(new Request(at('things'), { method: 'POST', headers: { Authorization: 'Bearer ' + 'k'.repeat(20), 'Content-Type': 'application/json' }, body: '{"data":{"fresh":true}}' }));
    if (again.status !== 201) throw new Error('a new object in the emptied space: ' + again.status);
    await store.close();   // waits for the old documents to go
    const q = await (await fetch(emulated + ':runQuery', { method: 'POST', headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' }, body: JSON.stringify({ structuredQuery: { from: [{ collectionId: 'persistable_kv' }], where: { fieldFilter: { field: { fieldPath: 'space' }, op: 'EQUAL', value: { stringValue: space } } } } }) })).json();
    const left = q.filter(x => x.document);
    const objects = left.filter(d => d.document.fields.key.stringValue.startsWith('o:things:'));
    if (objects.length !== 1) throw new Error(objects.length + ' objects left for the space, of the 30 removed and the 1 made after');
  });
  await check('Firestore: a process stopped before deleting a removed space\'s old documents leaves them to the next one', async () => {
    const space = 'crash-' + run, at = p => 'http://store/v1/s/' + space + '/' + p, who = { Authorization: 'Bearer ' + 'k'.repeat(20), 'Content-Type': 'application/json' };
    const first = await createStore({ env, db: FS });
    for (let i = 0; i < 12; i++) if ((await first.fetch(new Request(at('things'), { method: 'POST', headers: who, body: JSON.stringify({ data: { i } }) }))).status !== 201) throw new Error('create');
    await first.close();
    /* what a process stopped just after removing the space leaves: the space moved on a generation, nothing swept */
    const name = 'projects/demo-persistable/databases/(default)/documents/persistable_spaces/' + crypto.createHash('sha256').update(space).digest('hex');
    const set = await fetch(emulated + ':commit', { method: 'POST', headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' }, body: JSON.stringify({ writes: [{ update: { name, fields: { space: { stringValue: space }, gen: { integerValue: '1' } } } }] }) });
    if (!set.ok) throw new Error('could not set up the stopped state: ' + set.status + ' ' + await set.text());
    const next = await createStore({ env, db: FS });
    if ((await (await next.fetch(new Request(at('things'), { headers: who }))).json()).length) throw new Error('the removed objects are still listed');
    await next.close();
    const q = await (await fetch(emulated + ':runQuery', { method: 'POST', headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' }, body: JSON.stringify({ structuredQuery: { from: [{ collectionId: 'persistable_kv' }], where: { fieldFilter: { field: { fieldPath: 'space' }, op: 'EQUAL', value: { stringValue: space } } } } }) })).json();
    const left = q.filter(x => x.document).length;
    if (left) throw new Error(left + ' old documents left after the next process ran');
  });
}
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? '\n' + failed + ' check(s) failed.' : '\nAll server checks passed.');
process.exit(failed ? 1 : 0);
