/*! Persistable.js 0.10.0 postgres · MIT · (c) 2026 Phil McClelland · https://github.com/PhilMcClelland/persistablejs */
/* server.mjs keeping its data in Postgres: Cloud SQL, RDS, Neon, Azure, one on your NAS. Any number of server
   processes can share one database (several machines on Cloud Run or Fly, say).
     PERSISTABLE_DB=postgres://… node server.mjs     (the address carries a password: keep it in an env file)
   It needs the postgres.js package (`npm install postgres` beside server.mjs); nothing else does.

   What server.mjs asks of storage (run, onNotice: see queued() there), and how Postgres gives it:
     one request at a time per space   each request is one transaction holding a lock on its space
                                       (pg_advisory_xact_lock), which holds across processes and machines
     whole or not at all               the transaction; its writes go in one statement at its end
     notices only once kept            pg_notify in that statement: Postgres sends it only on commit, to every
                                       process listening, this one too. A notice carries the changed object when it
                                       fits (Postgres takes under 8000 bytes), and otherwise not, and a page fetches it.
   The data is one table of key -> JSON text per space, in a schema of its own (persistable_kv): never in `public`,
   which some hosts (Supabase) expose to a public key, going round every rule. Values are text, not jsonb, which
   would reorder keys and refuse \u0000. Keys sort in "C" order, which is JavaScript's. tests/golden.mjs checks it
   keeps exactly what the Worker keeps. */
const CHANNEL = 'persistable_kv', MAX_NOTICE = 7900;
const bytes = v => new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v)).length;

/* hosts starting at once (two cold starts) would race on these: one at a time, behind a lock of its own */
export async function setup(sql) {
  await sql.begin(async tx => { await tx`select pg_advisory_xact_lock(hashtextextended('persistable_kv setup', 0))`; await tx.unsafe(`
    create schema if not exists persistable_kv;
    create table if not exists persistable_kv.kv (
      space text collate "C" not null, k text collate "C" not null, v text not null, primary key (space, k));
    revoke all on schema persistable_kv from public;
    do $$ begin
      if exists (select 1 from pg_roles where rolname = 'anon') then execute 'revoke all on schema persistable_kv from anon, authenticated'; end if;
    end $$;`); });
}

/* The store core.js is given for one space, inside one transaction. Each trip to the database costs a round trip
   (from an Edge Function, the most of what a request takes), so: a space's own small keys (its counters, its list of
   collections, its random value: everything but objects) are read in one query when first asked for; writes are held,
   and sent with the request's notices in one statement at the end (flush). Reads see the request's own writes. */
function spaceStore(tx, space) {
  let meta = null, cleared = false; const writes = new Map();
  const load = async () => { if (!meta) meta = new Map((await tx`select k, v from persistable_kv.kv where space = ${space} and not starts_with(k, 'o:')`).map(r => [r.k, r.v])); return meta; };
  const parse = t => (t === undefined || t === null ? undefined : JSON.parse(t));
  return {
    get: async key => {
      if (writes.has(key)) return parse(writes.get(key));
      if (cleared) return undefined;
      if (!key.startsWith('o:')) return parse((await load()).get(key));
      return parse(((await tx`select v from persistable_kv.kv where space = ${space} and k = ${key}`)[0] || {}).v);
    },
    put: async (key, value) => { writes.set(key, JSON.stringify(value)); },
    delete: async key => { for (const k of [].concat(key)) writes.set(k, null); },
    deleteAll: async () => { writes.clear(); cleared = true; meta = new Map(); },
    /* starts_with, not LIKE: `_` is a wildcard there, and collection names have it */
    list: async ({ prefix = '' } = {}) => {
      const out = new Map(cleared ? [] : (await tx`select k, v from persistable_kv.kv where space = ${space} and starts_with(k, ${prefix}) order by k`).map(r => [r.k, r.v]));
      for (const [k, v] of writes) if (k.startsWith(prefix)) { if (v === null) out.delete(k); else out.set(k, v); }
      return new Map([...out].sort(([x], [y]) => (x < y ? -1 : 1)).map(([k, v]) => [k, JSON.parse(v)]));
    },
    /* everything held, in one statement: the space emptied (if it was), keys deleted, keys written, and the notices */
    flush: async notices => {
      const puts = [...writes].filter(([, v]) => v !== null), dels = [...writes].filter(([, v]) => v === null).map(([k]) => k);
      if (!cleared && !puts.length && !dels.length && !notices.length) return;
      const ks = puts.map(([k]) => k), vs = puts.map(([, v]) => v);
      await tx`
        with wiped as (delete from persistable_kv.kv where ${cleared} and space = ${space} and not (k = any(${ks}::text[]))),
             gone as (delete from persistable_kv.kv where space = ${space} and k = any(${dels}::text[])),
             kept as (insert into persistable_kv.kv (space, k, v) select ${space}, k, v from unnest(${ks}::text[], ${vs}::text[]) as t(k, v)
                      on conflict (space, k) do update set v = excluded.v returning 1)
        select (select count(*) from kept), (select count(*) from (select pg_notify(${CHANNEL}, n) from unnest(${notices}::text[]) as n) x)`;
    }
  };
}

/* sql: a postgres.js connection */
export async function postgresDriver(sql) {
  await setup(sql);
  const heard = new Set(), queues = new Map();
  /* A notice sent while the listening connection is down (the database restarting, a network blip) never comes, so
     when it is made again every listener here is let go: a page's client reconnects and reads everything again. */
  let listened = false;
  await sql.listen(CHANNEL, text => { let n; try { n = JSON.parse(text); } catch (_) { return; } for (const h of heard) h(n); },
    () => { if (listened) for (const h of heard) h({ op: 'lost' }); listened = true; });
  return {
    /* A space's requests in this process wait for each other here, before taking a connection: waiting on the
       space's lock in the database while holding one, a busy space would hold the whole pool and stall the others.
       The lock is for other processes. */
    run(space, fn) {
      const before = queues.get(space) || Promise.resolve();
      const run = before.then(() => sql.begin(async tx => {
        await tx`select pg_advisory_xact_lock(hashtextextended(${space}, 0))`;
        const store = spaceStore(tx, space);
        const [answer, notices] = await fn(store);
        await store.flush(notices.map(n => {
          const text = JSON.stringify(n);
          return bytes(text) <= MAX_NOTICE ? text : JSON.stringify(Object.assign({}, n, { object: undefined }));
        }));
        return answer;
      }));
      const settled = run.then(() => null, () => null);
      queues.set(space, settled);
      settled.then(() => { if (queues.get(space) === settled) queues.delete(space); });
      return run;
    },
    onNotice(h) { heard.add(h); },
    dump: async name => Object.fromEntries((await sql`select k, v from persistable_kv.kv where space = ${name} order by k`).map(r => [r.k, JSON.parse(r.v)])),
    close: () => sql.end({ timeout: 5 })
  };
}

/* from an address: loads postgres.js, which only this needs */
/* pool: connections for requests (PERSISTABLE_PG_POOL, 4 unless set); one more listens. Small database tiers allow
   few connections, and each process takes pool + 1. */
export async function connect(url, { pool = Number(process.env.PERSISTABLE_PG_POOL) || 4 } = {}) {
  let postgres;
  try { postgres = (await import('postgres')).default; }
  catch (_) { throw new Error('persistable: keeping data in Postgres needs the postgres.js package: npm install postgres (beside server.mjs)'); }
  return postgresDriver(postgres(url, { max: pool, onnotice: () => {} }));
}
