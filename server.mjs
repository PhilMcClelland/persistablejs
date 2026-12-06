/*! Persistable.js 0.10.0 server · MIT · (c) 2026 Phil McClelland · https://github.com/PhilMcClelland/persistablejs */
/* Persistable.js on a machine of your own: the same store as worker.js, with the same rules (core.js) and the same
   addresses, for Node 22 or later and nothing else (no packages). Pages use it exactly as they use the Worker:
   Persistable({ url: 'https://your-host' }).

     node server.mjs                          memory only: everything is gone when it stops (for trying it out)
     PERSISTABLE_DB=./persistable.db node server.mjs   kept in one SQLite file

   Settings, from the environment: PORT (8787 unless set), HOST (127.0.0.1 unless set; 0.0.0.0 to be reached from
   other machines), PERSISTABLE_DB (a file for SQLite, a postgres:// address: stores/postgres.mjs, firestore://<project>:
   stores/firestore.mjs, or sheets://<spreadsheet id> or sheets-script://<deployment id>: stores/sheets.mjs),
   PERSISTABLE_WRITES (the most a client may send in writes in a minute, in MB; 10 unless set, 0 for no limit),
   TRUST_PROXY (how many proxies in front of it add to X-Forwarded-For, so a client is told apart by the address the
   nearest one of them saw and not by the proxy's: 1 behind Caddy or on Cloud Run's own address, 2 behind Google's load
   balancer), and the Worker's own TOKEN_PUBLIC_KEY, TOKEN_SECRET, ADMIN_SECRET and ALLOW_ORIGINS (worker.js's
   header says what each does). Put it behind something that speaks HTTPS (Caddy, a tunnel, your host's proxy): pages
   on https:// cannot reach a store on plain http://, and secrets ride on every request.

   What a host gives core.js, and how this one does it:
     one request at a time per space   a queue per space
     a write is whole or not at all    a request's writes are held and committed together at its end
     listeners                         WebSockets, answered here (ping/pong, listeners only listen, at most 200, and
                                       one that came with a token let go once it runs out), as the Worker does
   One process holds the spaces it has woken in memory, with the random value each keeps; run one process per
   database file. */
import http from 'node:http'; import crypto from 'node:crypto'; import { fileURLToPath } from 'node:url';
import { route, SpaceRules, no, bytes, MAX_FEED_OBJECT } from './core.js';
const MAX_LISTENERS = 200;

/* ---- storage: by key, per space (see the top of core.js), with a request's writes held until it ends ---- */
export function memoryDriver() {
  const all = new Map();   // space -> Map(key -> JSON text)
  return {
    read: (space, key) => { const m = all.get(space); return m && m.has(key) ? m.get(key) : undefined; },
    scan: (space, prefix) => { const m = all.get(space); return m ? [...m].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)) : []; },
    commit: (space, writes, cleared) => {
      let m = all.get(space);
      if (cleared) { m = new Map(); all.set(space, m); }
      if (!m) { m = new Map(); all.set(space, m); }
      for (const [k, v] of writes) { if (v === undefined) m.delete(k); else m.set(k, v); }
      if (!m.size) all.delete(space);
    },
    spaces: () => [...all.keys()]
  };
}
async function sqliteDriver(file) {
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); } catch (_) { throw new Error('persistable: keeping a file needs node:sqlite, in Node 22.13 or later (this is ' + process.version + ')'); }
  let db;
  try { db = new DatabaseSync(file); } catch (e) { throw new Error('persistable: cannot open ' + file + ': ' + e.message); }
  /* One process per file, held to: the queues that keep a space's requests apart live in one process, and a second
     one on the same file would count from the same numbers and could make up a second random value for a new space.
     The hold is on a file beside it (name.lock), locked for as long as this process runs and freed by the system when
     it ends, so the database itself stays open to others: a backup (`sqlite3 file ".backup copy"`) works while it runs. */
  let lock;
  try {
    lock = new DatabaseSync(file + '.lock');
    lock.exec('pragma locking_mode = exclusive; create table if not exists held (x); begin immediate; commit;');
  } catch (e) {
    try { lock && lock.close(); } catch (_) { /* never opened */ }
    throw new Error(/locked|busy/i.test(e.message) ? 'persistable: ' + file + ' is in use by another process (run one per file)' : 'persistable: cannot use ' + file + '.lock: ' + e.message);
  }
  try {
    db.exec("pragma journal_mode = wal; pragma busy_timeout = 5000; create table if not exists kv (space text not null, k text not null, v text not null, primary key (space, k)) without rowid;");
  } catch (e) { lock.close(); throw new Error('persistable: cannot use ' + file + ': ' + e.message); }
  const get = db.prepare('select v from kv where space = ? and k = ?'), put = db.prepare('insert into kv (space, k, v) values (?, ?, ?) on conflict (space, k) do update set v = excluded.v');
  const del = db.prepare('delete from kv where space = ? and k = ?'), wipe = db.prepare('delete from kv where space = ?');
  const scan = db.prepare("select k, v from kv where space = ? and k >= ? and k < ? order by k");
  return {
    read: (space, key) => { const r = get.get(space, key); return r ? r.v : undefined; },
    /* keys are plain ASCII (collection names and ids are), so SQLite's byte order is JavaScript's order too */
    scan: (space, prefix) => scan.all(space, prefix, prefix + '￿').map(r => [r.k, r.v]),
    commit: (space, writes, cleared) => {
      db.exec('begin immediate');
      try {
        if (cleared) wipe.run(space);
        for (const [k, v] of writes) { if (v === undefined) del.run(space, k); else put.run(space, k, v); }
        db.exec('commit');
      } catch (e) { db.exec('rollback'); throw e; }
    },
    spaces: () => db.prepare('select distinct space from kv').all().map(r => r.space),
    close: () => { db.close(); lock.close(); }
  };
}
/* The store core.js is given for one space, during one request: reads see the request's own writes, and nothing
   reaches the driver until commit(). */
function spaceStore(driver, space, slow) {
  let writes = new Map(), cleared = false;
  const later = slow ? () => new Promise(r => setTimeout(r, 0)) : () => null;   // for tests: each read waits a turn, as a store across a network would
  const parse = t => (t === undefined ? undefined : JSON.parse(t));
  return {
    get: async key => { await later(); return writes.has(key) ? parse(writes.get(key)) : cleared ? undefined : parse(await driver.read(space, key)); },
    put: async (key, value) => { writes.set(key, JSON.stringify(value)); },
    delete: async key => { for (const k of [].concat(key)) writes.set(k, undefined); },
    deleteAll: async () => { writes = new Map(); cleared = true; },
    list: async ({ prefix = '' } = {}) => {
      await later();
      const out = new Map(cleared ? [] : await driver.scan(space, prefix));
      for (const [k, v] of writes) if (k.startsWith(prefix)) { if (v === undefined) out.delete(k); else out.set(k, v); }
      return new Map([...out].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, JSON.parse(v)]));
    },
    commit: async () => { if (writes.size || cleared) await driver.commit(space, writes, cleared); writes = new Map(); cleared = false; },
    drop: () => { writes = new Map(); cleared = false; }
  };
}

/* What the server asks of any storage: run(space, fn) runs fn(store) as one whole request on that space, one at a
   time per space, and keeps its writes only if fn returns; fn gives back [answer, notices], and the notices reach
   onNotice's listeners (in every process that shares the storage) only once the writes are kept. A driver that keeps
   keys in this process gets that from queued(): a queue per space, and its writes held to the end. Its read, scan and
   commit may answer at once (memory, SQLite) or with a promise (a store across a network: stores/firestore.mjs,
   stores/sheets.mjs); commit is whole or nothing.
   stores/postgres.mjs does it in the database, so any number of processes can share one. */
export function queued(keys, { slow = false } = {}) {
  const queues = new Map(), heard = new Set();
  return {
    run(space, fn) {
      const before = queues.get(space) || Promise.resolve();
      const run = before.then(async () => {
        const store = spaceStore(keys, space, slow);
        try {
          const [answer, notices] = await fn(store);
          await store.commit();
          for (const n of notices) for (const h of heard) h(n);
          return answer;
        } catch (e) { store.drop(); throw e; }
      });
      const settled = run.then(() => null, () => null);
      queues.set(space, settled);
      settled.then(() => { if (queues.get(space) === settled) queues.delete(space); });
      return run;
    },
    onNotice(h) { heard.add(h); },
    dump: async name => Object.fromEntries((await keys.scan(name, '')).map(([k, v]) => [k, JSON.parse(v)])),
    close: async () => { if (keys.close) await keys.close(); }
  };
}

/* ---- WebSockets, server side, as small as the store needs: text frames, ping and pong, close ---- */
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function frame(op, payload) {
  const body = Buffer.from(payload), n = body.length;
  const head = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x80 | op, 127, 0, 0, 0, 0]), Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255])]);
  return Buffer.concat([head, body]);
}
class Line {
  constructor(socket, feed2, until) {
    this.socket = socket; this.feed2 = feed2; this.until = until; this.closed = false; this.buffer = Buffer.alloc(0); this.onclose = null; this.heard = Date.now();
    socket.on('data', d => this.data(d));
    socket.on('close', () => this.gone());
    socket.on('error', () => this.gone());
  }
  send(text) { if (!this.closed) { try { this.socket.write(frame(1, text)); } catch (_) { this.gone(); } } }
  close(code = 1000, reason = '') {
    if (this.closed) return;
    const p = Buffer.alloc(2 + Buffer.byteLength(reason)); p.writeUInt16BE(code, 0); p.write(reason, 2);
    try { this.socket.end(frame(8, p)); } catch (_) { /* gone */ }
    this.gone();
  }
  gone() { if (this.closed) return; this.closed = true; try { this.socket.destroy(); } catch (_) { /* gone */ } if (this.onclose) this.onclose(); }
  /* A listener only listens: its keep-alive "ping" (as text, or as a ping frame) is answered, and anything else it
     says ends the call, as on the Worker. Frames from a browser are masked; one that is not is not a browser's. */
  data(chunk) {
    this.heard = Date.now();   // anything at all, its keep-alive included, says it is still there
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2 && !this.closed) {
      const b = this.buffer, op = b[0] & 15, masked = b[1] & 128; let n = b[1] & 127, at = 2;
      if (n === 126) { if (b.length < 4) return; n = b.readUInt16BE(2); at = 4; } else if (n === 127) { this.close(1009, 'too big'); return; }
      if (!masked || n > 1024) { this.close(1008, 'listeners only listen'); return; }
      if (b.length < at + 4 + n) return;
      const mask = b.subarray(at, at + 4), body = Buffer.from(b.subarray(at + 4, at + 4 + n));
      for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
      this.buffer = b.subarray(at + 4 + n);
      if (op === 9) { try { this.socket.write(frame(10, body)); } catch (_) { this.gone(); } continue; }
      if (op === 10) continue;
      if (op === 8) { this.close(1000, 'closed'); return; }
      if (op === 1 && body.toString() === 'ping') { this.send('pong'); continue; }
      this.close(1008, 'listeners only listen'); return;
    }
  }
  spent() { if (this.until === null || this.until * 1000 > Date.now()) return false; this.close(4001, 'token ran out'); return true; }
}

/* ---- the store: spaces woken on demand, each with its rules, its queue and its listeners ---- */
export async function createStore({ env = process.env, db = env.PERSISTABLE_DB, slow = false, driver = null, quiet = 75000 } = {}) {
  /* driver: memoryDriver()'s shape (keys in this process), or one with run() (stores/postgres.mjs) */
  let storage;
  if (driver && driver.run) storage = driver;
  else if (driver) storage = queued(driver, { slow });
  else if (db && /^postgres(ql)?:\/\//.test(db)) storage = await (await import('./stores/postgres.mjs')).connect(db);
  else if (db && /^firestore:\/\//.test(db)) storage = queued(await (await import('./stores/firestore.mjs')).connect(db, { env }), { slow });
  else if (db && /^sheets(-script)?:\/\//.test(db)) storage = queued(await (await import('./stores/sheets.mjs')).connect(db, { env }), { slow });
  else storage = queued(db ? await sqliteDriver(db) : memoryDriver(), { slow });
  const lines = new Map(), waiting = new Map();   // space -> Set of lines;  socket number -> raw socket
  let sockets = 0;
  /* a notice, from this process or (on Postgres) another one, reaches the space's listeners here */
  storage.onNotice(n => {
    if (n.op === 'lost') { for (const set of lines.values()) for (const l of [...set]) l.close(1012, 'listening again'); return; }
    const set = lines.get(n.space); if (!set) return;
    if (n.op === 'removed') { for (const l of [...set]) l.close(1000, 'cleared'); return; }
    const full = JSON.stringify({ collection: n.collection, op: n.op, id: n.id, object: n.object });
    for (const l of [...set]) { if (l.spent()) continue; l.send(l.feed2 ? full : n.collection); }
  });
  /* each request gets the rules afresh, so nothing a space had in memory outlives it (another process may have
     removed the space, and its random value with it) */
  function hub(space, notices) {
    return {
      /* held until the request's writes are kept, so nobody hears of a change that was not */
      tell(collection, op, id, object) { notices.push({ space, collection, op, id, object: object && bytes(object) <= MAX_FEED_OBJECT ? object : undefined }); },
      listen(request, feed2, until) {
        const raw = waiting.get(request.headers.get('X-Persistable-Socket'));
        if (!raw || request.headers.get('Upgrade') !== 'websocket') return no(426, 'open this address as a WebSocket');
        const set = lines.get(space) || new Set();
        if ([...set].filter(l => !l.spent()).length >= MAX_LISTENERS) return no(429, 'this space has all the listeners it can take');
        raw.accept(feed2, until, line => {
          lines.set(space, set); set.add(line);
          line.onclose = () => { set.delete(line); if (!set.size && lines.get(space) === set) lines.delete(space); };
        });
        return new Response(null, { status: 204, headers: { 'X-Persistable-Upgraded': '1' } });
      },
      closeAll() { notices.push({ space, op: 'removed' }); }
    };
  }
  async function fetch(request) {
    const incoming = new Headers(request.headers); incoming.delete('X-Persistable-Socket');
    if (request.__socket) incoming.set('X-Persistable-Socket', request.__socket);
    const to = await route(new Request(request, { headers: incoming }), env);
    if (to.response) return to.response;
    try {
      return await storage.run(to.name, async store => {
        const notices = [];
        return [await new SpaceRules(store, hub(to.name, notices)).handle(to.request), notices];
      });
    } catch (e) { console.error(e); return no(500, 'the store could not do that'); }
  }
  /* A listener that has said nothing for a while (a laptop shut, a network that dropped it without a word) is let
     go, or dead ones would fill the space's places. A page's client pings every 30 seconds. */
  const sweep = setInterval(() => {
    const before = Date.now() - quiet;
    for (const set of lines.values()) for (const l of [...set]) if (l.heard < before) l.close(1001, 'nothing heard');
  }, Math.max(50, Math.floor(quiet / 3)));
  if (sweep.unref) sweep.unref();
  /* Node's request, as the web's: what core.js reads */
  function asRequest(req, body, socketId) {
    const proto = req.socket.encrypted ? 'https' : 'http', url = proto + '://' + (req.headers.host || '127.0.0.1') + req.url;
    const headers = new Headers(); for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    const r = new Request(url, { method: req.method, headers, body: body && body.length && !['GET', 'HEAD'].includes(req.method) ? body : undefined });
    if (socketId) r.__socket = socketId;
    return r;
  }
  async function send(res, r) {
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  }
  /* How much each client may write in a minute (bodies of writes, in bytes; a write with no body counts as 1 KB), so
     one script cannot fill the disk. Told apart by address, since a person is only a secret anyone can make up more
     of. Kept in this process: with several processes on one Postgres, each gives its own minute. */
  const most = (env.PERSISTABLE_WRITES === undefined ? 10 : Number(env.PERSISTABLE_WRITES)) * 1024 * 1024;
  const spent = new Map();   // client -> { minute, bytes }
  const hops = env.TRUST_PROXY === 'true' ? 1 : Math.max(0, Math.floor(Number(env.TRUST_PROXY) || 0));
  function allowed(req, size) {
    if (!(most > 0)) return true;
    /* each proxy adds the address it saw to the end; anything before what the trusted ones added, a client could write */
    const chain = hops ? String(req.headers['x-forwarded-for'] || '').split(',').map(a => a.trim()).filter(Boolean) : [];
    const forwarded = chain.length >= hops ? chain[chain.length - hops] : chain[0];
    const who = forwarded || req.socket.remoteAddress || '?', minute = Math.floor(Date.now() / 60000);
    let s = spent.get(who);
    if (!s || s.minute !== minute) { s = { minute, bytes: 0 }; spent.set(who, s); }
    if (spent.size > 100000) for (const [k, v] of spent) if (v.minute !== minute) spent.delete(k);
    s.bytes += Math.max(size, 1024);
    return s.bytes <= most;
  }
  const server = http.createServer((req, res) => {
    /* a body too big is answered, as the Worker answers it (413), not dropped: no answer would look like the store is down */
    /* (the rest of it is read and thrown away first, up to 16 MB, since a client still sending would not hear an answer) */
    const MOST = 1 << 20, tooBig = () => { if (!res.headersSent) { res.writeHead(413, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', Connection: 'close' }); res.end('{"message":"a request can be at most ' + MOST + ' bytes"}'); } };
    const chunks = []; let size = 0, over = Number(req.headers['content-length']) > MOST;
    req.on('data', c => { size += c.length; if (size > MOST) over = true; if (size > 16 * MOST) { tooBig(); req.destroy(); return; } if (!over) chunks.push(c); });
    req.on('end', async () => {
      if (over) { tooBig(); return; }
      if (req.method !== 'GET' && req.method !== 'OPTIONS' && !allowed(req, size)) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Retry-After': '60' });
        res.end('{"message":"that is a lot of writing for one minute; wait a little"}'); return;
      }
      try { await send(res, await fetch(asRequest(req, Buffer.concat(chunks)))); }
      catch (e) { console.error(e); if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"message":"the store could not do that"}'); } }
    });
  });
  server.on('upgrade', async (req, socket) => {
    socket.on('error', () => socket.destroy());   // first: Node no longer watches this socket, and a reset would end the process
    const id = String(++sockets), key = req.headers['sec-websocket-key'];
    let done = false;
    waiting.set(id, { accept(feed2, until, keep) {
      done = true;
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + crypto.createHash('sha1').update(key + GUID).digest('base64') + '\r\n\r\n');
      keep(new Line(socket, feed2, until));
    } });
    try {
      if (!key) throw Object.assign(new Error(), { status: 400 });
      const r = await fetch(asRequest(req, null, id));
      if (!done) socket.end('HTTP/1.1 ' + r.status + ' ' + (http.STATUS_CODES[r.status] || '') + '\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n' + (await r.text()));
    } catch (_) { if (!done) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); }
    finally { waiting.delete(id); }
  });
  return {
    fetch, server, storage,
    /* what a space keeps, for tests: key -> value, in key order */
    dump: name => storage.dump(name),
    listen: (port, host) => new Promise(ok => server.listen(port, host, () => ok(server.address()))),
    close: () => new Promise(ok => { clearInterval(sweep); for (const set of lines.values()) for (const l of [...set]) l.close(1001, 'going away'); server.close(async () => { await storage.close(); ok(); }); })
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  /* Listening comes first, answering 503 until the storage is ready: a store on Firestore or a sheet waits for the
     lease, and a platform that rolls out a new process before stopping the old one (Cloud Run) sends traffic to the new
     one only once it listens, then stops the old one, which lets go of the lease as it goes (SIGTERM, below). */
  const port = Number(process.env.PORT) || 8787, host = process.env.HOST || '127.0.0.1';
  let store = null, stopping = false;
  const front = http.createServer((req, res) => {
    if (store) return void store.server.emit('request', req, res);
    res.writeHead(503, { 'Retry-After': '5', 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }); res.end('{"error":"starting"}');
  });
  front.on('upgrade', (req, socket, head) => { if (store) store.server.emit('upgrade', req, socket, head); else socket.end('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 5\r\nConnection: close\r\n\r\n'); });
  const at = await new Promise(ok => front.listen(port, host, () => ok(front.address())));
  const stop = async () => {
    if (stopping) return; stopping = true;
    front.close();
    if (store) await store.close().catch(e => console.error(e.message));
    process.exit(0);
  };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
  store = await createStore();
  if (stopping) { await store.close(); process.exit(0); }
  console.log('Persistable.js store on http://' + at.address + ':' + at.port + (process.env.PERSISTABLE_DB ? ', keeping ' + process.env.PERSISTABLE_DB : ', in memory only (set PERSISTABLE_DB to keep it)'));
}
