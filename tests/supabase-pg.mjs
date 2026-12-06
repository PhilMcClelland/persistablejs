// stores/supabase.sql itself, run on plain Postgres, with the few pieces of Supabase it needs stood in for: the anon and
// authenticated roles, auth.uid(), the request's headers, pgcrypto in `extensions`, and Realtime's messages, topic()
// and send(). The same shape as tests/mock-supabase.mjs (fetch, Socket, env, realtime), so verify.mjs runs every
// Supabase check against the real SQL, with no project:
//   PERSISTABLE_PG=postgres://… PERSISTABLE_VERIFY_MOCK=sql node verify.mjs --store supabase https://sql.invalid any-key
// It makes a database of its own and drops it at the end (close()), so the address needs a role that may create one.
// What it stands in for is PostgREST and Realtime, as stores/supabase.js uses them: an RPC is the function called with
// the body as its one json argument, as the caller's role, with request.jwt.claims and request.headers set; an error
// raised with SQLSTATE PTnnn answers with status nnn. Who may join a channel and send on one is Realtime's (its
// policies on realtime.messages): stood in for here as the SQL sets them up (listen on a private persistable- topic,
// never send). It needs the postgres.js package (`npm install --no-save postgres`).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const url = process.env.PERSISTABLE_PG;
if (!url) throw new Error('supabase-pg: set PERSISTABLE_PG to a Postgres address (a role that may create a database)');
let postgres;
try { postgres = (await import('postgres')).default; } catch (_) { throw new Error('supabase-pg: needs the postgres package: npm install --no-save postgres'); }

const admin = postgres(url, { max: 1, onnotice: () => {} });
const db = 'persistable_sql_' + process.pid + '_' + Date.now().toString(36);
await admin.unsafe('create database ' + db);
const at = new URL(url); at.pathname = '/' + db;
const sql = postgres(at.toString(), { max: 4, onnotice: () => {} });

/* the roles are the cluster's, not the database's: made only if missing, and dropped at the end only if made here */
const made = [];
for (const role of ['anon', 'authenticated']) {
  if (!(await sql`select 1 from pg_roles where rolname = ${role}`).length) { await sql.unsafe('create role ' + role + ' nologin'); made.push(role); }
}
await sql.unsafe(`
  create schema extensions; create extension pgcrypto schema extensions;
  grant usage on schema extensions to anon, authenticated;
  create schema auth;
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'sub', '')::uuid $$;
  grant usage on schema auth to anon, authenticated;
  create schema realtime;
  create table realtime.messages (id bigserial primary key, topic text not null, extension text not null default 'broadcast',
    event text, payload jsonb, private boolean not null default true, inserted_at timestamptz not null default now());
  alter table realtime.messages enable row level security;
  create function realtime.topic() returns text language sql stable as $$ select nullif(current_setting('realtime.topic', true), '') $$;
  create function realtime.send(payload jsonb, event text, topic text, private boolean default true) returns void
  language plpgsql security definer set search_path = '' as $$
  begin
    insert into realtime.messages (topic, event, payload, private) values (topic, event, payload, private);
    perform pg_notify('persistable_realtime_stand', json_build_object('topic', topic, 'event', event, 'payload', payload, 'private', private)::text);
  end $$;
  grant usage on schema realtime to anon, authenticated;
`);
await sql.unsafe(fs.readFileSync(path.join(here, '..', 'stores', 'supabase.sql'), 'utf8'));
const returns = new Map((await sql`select p.proname, p.prorettype::regtype::text as r from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.proname like 'persistable\\_%' and has_function_privilege('anon', p.oid, 'execute')`).map(r => [r.proname, r.r]));

/* the token secret is a row in the database, set the way stores/SUPABASE.md says to */
let pending = Promise.resolve();
export const env = {
  set TOKEN_SECRET(v) { pending = pending.then(() => sql`update public.persistable_settings set token_secret = ${v || null} where one`); },
  get TOKEN_SECRET() { return undefined; },
  set TOKEN_PUBLIC_KEY(_) { /* Supabase checks only HS256: there is nowhere to put one */ },
  get TOKEN_PUBLIC_KEY() { return undefined; }
};
export const realtime = { on: true };   // false: Realtime turned off, so joins are refused
export const older = null;              // only the JavaScript mock can play an older stores/supabase.sql

const people = new Map();   // access token -> uid
const reply = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
export default async function fetch(address, init = {}) {
  await pending;
  const u = new URL(address), headers = new Headers(init.headers);
  if (!headers.get('apikey')) return reply(401, { message: 'No API key found in request' });
  if (u.pathname === '/auth/v1/signup' || u.pathname === '/auth/v1/token') {
    const uid = crypto.randomUUID(), access = 'access-' + crypto.randomUUID();
    people.set(access, uid);
    return reply(200, { access_token: access, refresh_token: 'refresh-' + crypto.randomUUID(), expires_in: 3600, user: { id: uid } });
  }
  const fn = (/^\/rest\/v1\/rpc\/(persistable_[a-z]+)$/.exec(u.pathname) || [])[1];
  if (!fn || !returns.has(fn)) return reply(404, { code: 'PGRST202', message: 'Could not find the function' });
  const uid = people.get((headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')) || null;
  const claims = uid ? { sub: uid, role: 'authenticated' } : { role: 'anon' }, told = {};
  for (const [k, v] of headers) told[k.toLowerCase()] = v;
  try {
    const [row] = await sql.begin(async t => {
      await t.unsafe('set local role ' + (uid ? 'authenticated' : 'anon'));
      await t`select set_config('request.jwt.claims', ${JSON.stringify(claims)}, true), set_config('request.headers', ${JSON.stringify(told)}, true)`;
      return t.unsafe('select public.' + fn + '($1::text::json) as out', [init.body || '{}']);   // as text: postgres.js would write a string bound to json as a JSON string
    });
    if (returns.get(fn) === 'void') return reply(204);
    return reply(200, row.out);
  } catch (e) {
    const m = /^PT(\d{3})$/.exec(e.code || '');
    if (m) return reply(Number(m[1]), { code: e.code, message: e.message });
    if (e.code === '42501') return reply(401, { code: e.code, message: e.message });
    if (e.code === '22P02') return reply(400, { code: e.code, message: e.message });
    console.error('supabase-pg:', fn, e.code, e.message);
    return reply(500, { code: e.code, message: e.message });
  }
}

/* Realtime: a page joins a private channel by its name and hears what the database sends on it, after commit */
const ears = new Set();
await sql.listen('persistable_realtime_stand', text => {
  const n = JSON.parse(text);
  if (!n.private) return;
  const frame = JSON.stringify({ topic: 'realtime:' + n.topic, event: 'broadcast', payload: { event: n.event, payload: n.payload } });
  for (const ws of ears) if (ws.joined === 'realtime:' + n.topic) setTimeout(() => ws.readyState === 1 && ws.onmessage && ws.onmessage({ data: frame }), 1);
});
export class Socket {
  constructor(address) {
    this.readyState = 0; this.joined = null;
    if (!/\/realtime\/v1\/websocket\?apikey=[^&]+&vsn=1\.0\.0$/.test(address)) throw new Error('supabase-pg realtime: unexpected address ' + address);
    setTimeout(() => { this.readyState = 1; ears.add(this); this.onopen && this.onopen(); }, 1);
  }
  send(text) {
    const m = JSON.parse(text), answer = status => setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify({ topic: m.topic, event: 'phx_reply', payload: { status, response: {} }, ref: m.ref }) }), 1);
    const priv = !!(m.payload && m.payload.config && m.payload.config.private === true);
    if (m.event === 'phx_join') {
      // the select policy: a persistable- topic, privately; a public channel of the same name is a different channel
      if (!realtime.on || !/^realtime:persistable-/.test(m.topic)) return answer('error');
      this.joined = priv ? m.topic : 'public:' + m.topic; answer('ok');
    }
    else if (m.event === 'heartbeat') answer('ok');
    else if (m.event === 'broadcast') {
      if (this.joined && this.joined.startsWith('public:')) {   // a public channel: anyone on it hears it, and nobody on the private one
        const frame = JSON.stringify({ topic: m.topic, event: 'broadcast', payload: m.payload });
        for (const ws of ears) if (ws !== this && ws.joined === this.joined) setTimeout(() => ws.readyState === 1 && ws.onmessage && ws.onmessage({ data: frame }), 1);
        return answer('ok');
      }
      answer('error');   // no insert policy: nobody but the database sends on a private persistable channel
    }
  }
  close() { if (this.readyState === 3) return; this.readyState = 3; ears.delete(this); setTimeout(() => this.onclose && this.onclose({ code: 1000 }), 1); }
}

export async function close() {
  for (const ws of [...ears]) ws.close();
  await sql.end({ timeout: 2 });
  await admin.unsafe('drop database if exists ' + db + ' with (force)');
  for (const role of made) await admin.unsafe('drop role if exists ' + role);
  await admin.end({ timeout: 2 });
}
