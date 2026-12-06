// A stand-in for a Supabase project with stores/supabase.sql run in it: the sign-in endpoints and the functions, in
// Node, with the same rules. It lets the Supabase store be checked with no project (PERSISTABLE_VERIFY_MOCK=1). It
// cannot catch a mistake in the SQL itself: for that, run verify.mjs against a real project.
import crypto from 'node:crypto';
const SEP = '\u0000';   // between the parts of a row's key: a circle's space has a line break in it
const rows = new Map(), people = new Map();   // "space SEP collection SEP id" -> object;  access token -> uid
const reply = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
class No extends Error { constructor(status, message) { super(message); this.status = status; } }
const no = (status, message) => { throw new No(status, message); };
const size = v => Buffer.byteLength(JSON.stringify(v)), plain = v => !!v && typeof v === 'object' && !Array.isArray(v);
const deep = (v, d) => !!v && typeof v === 'object' && (d > 32 || Object.values(v).some(k => deep(k, d + 1)));
const part = p => { if (!plain(p)) no(400, 'data and open must be objects'); if (deep(p, 1)) no(400, 'data and open can be nested at most 32 deep'); if (JSON.stringify(p).includes('"__proto__":')) no(400, 'a key cannot be named __proto__'); };
const merge = (into, patch) => { const out = { ...into }; for (const k of Object.keys(patch)) { if (patch[k] === null) delete out[k]; else out[k] = patch[k]; } return out; };
const name = c => { if (typeof c !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(c)) no(400, 'a collection name is up to 40 lower-case letters, digits, - and _, starting with a letter or digit'); };
const ident = i => { if (typeof i !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(i)) no(400, 'an id is up to 80 letters, digits, . - and _, starting with a letter or digit'); };
const inColl = (s, c) => [...rows.entries()].filter(([k]) => k.startsWith(s + SEP + c + SEP)).map(([, o]) => o);
function who(space, origin) {
  if (typeof space !== 'string' || !space || space.length > 200 || /[\u0001-\u001f]/.test(space)) no(404, 'no such address');
  if (origin && /^https?:\/\//.test(space) && space !== origin) no(403, 'this space belongs to another site');
}
/* where a request is: the space as sent, or a circle in it (the space, a line break, the circle's name from its key) */
function place(space, key) {
  if (key === undefined || key === null) return space;
  if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{16,200}$/.test(key)) no(400, 'a key is 16 to 200 letters, digits, - and _');
  return space + '\n' + crypto.createHash('sha256').update('persistable read key\n' + key).digest('hex').slice(0, 40);
}
/* a token, checked as persistable_token does: { person, read, owner } */
export const env = { TOKEN_SECRET: '' };
const salt = crypto.randomBytes(32);
function told(token, space) {
  const secret = env.TOKEN_SECRET || '', bad = () => no(401, 'that is not a token this store signed');
  if (secret.length < 32) no(403, 'this store takes no tokens');
  const parts = String(token).split('.');
  if (String(token).length > 2000 || parts.length !== 3) bad();
  const un = t => /^[A-Za-z0-9_-]+$/.test(t) && t.length % 4 !== 1 ? Buffer.from(t, 'base64url') : null, json = b => { try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b)); } catch (_) { return null; } };
  const head = un(parts[0]), body = un(parts[1]), mark = un(parts[2]);
  const said = head && json(head);
  if (plain(said) && said.alg === 'ES256') no(401, 'this store checks only tokens signed with its token secret (HS256), not with a private key (ES256)');
  if (!head || !body || !mark || mark.length !== 32) bad();
  if (!plain(said) || said.alg !== 'HS256') bad();
  if (!crypto.timingSafeEqual(crypto.createHmac('sha256', secret).update(parts[0] + '.' + parts[1]).digest(), mark)) bad();
  const c = json(body), now = Date.now() / 1000; if (!plain(c)) bad();
  if (typeof c.exp !== 'number' || !Number.isFinite(c.exp)) no(401, 'a token says when it runs out (exp)');
  if (c.exp <= now) no(401, 'this token has run out');
  if (c.exp > now + 3600 + 60) no(401, 'a token lasts an hour at most');
  if ('nbf' in c && (typeof c.nbf !== 'number' || c.nbf > now + 60)) no(401, 'this token is not good yet');
  if (typeof c.space !== 'string' || c.space !== space) no(403, 'this token is for another space');
  if (('owner' in c && typeof c.owner !== 'boolean') || ('read' in c && typeof c.read !== 'boolean')) no(401, 'owner and read are true or false');
  const isOwner = c.owner === true;
  if (c.sub != null || !isOwner) { if (typeof c.sub !== 'string' || !c.sub || c.sub.length > 200 || /[\u0001-\u001f]/.test(c.sub)) no(401, 'a token says who the person is (sub), in up to 200 characters'); }
  return { person: c.sub == null ? null : c.sub, read: c.read === true && !isOwner, owner: isOwner };
}
/* where a request is, who sent it, and what they may do, as persistable_access says */
function access(uid, a) {
  const hasKey = a.key !== undefined && a.key !== null, hasToken = a.token !== undefined && a.token !== null;
  if (hasKey && hasToken) no(400, 'send a token or a key, not both');
  if (hasToken) {
    const t = told(typeof a.token === 'string' ? a.token : '', a.space), where = a.space + '\ntoken';
    if (t.owner) return { where, me: 'owner', trusted: true, read: false };
    return { where, me: crypto.createHmac('sha256', salt).update(where + '\nperson\n' + t.person).digest('hex').slice(0, 32), trusted: false, read: t.read };
  }
  if (!uid) no(401, 'sign in first (an anonymous sign-in counts), or send a token');
  const where = older.on ? a.space : place(a.space, a.key);
  return { where, me: owner(uid, where), trusted: hasKey, read: false };
}
/* Realtime: the channel a space's changes are told on, and the sockets listening (persistable_topic, persistable_tell) */
const topic = where => 'persistable-' + crypto.createHmac('sha256', salt).update('topic\n' + where).digest('hex').slice(0, 32);
const ears = new Set();
export const realtime = { on: true };   // false: Realtime turned off in the project, so joins are refused
export const older = { on: false };   // true: the project runs the 0.3.0 stores/supabase.sql, which knows no keys and ignores one
function tell(where, collection, op, id) {
  const frame = JSON.stringify({ topic: 'realtime:' + topic(where), event: 'broadcast', payload: { event: 'change', payload: { collection, op, id } } });
  for (const ws of ears) if (ws.joined === 'realtime:' + topic(where)) setTimeout(() => ws.readyState === 1 && ws.onmessage && ws.onmessage({ data: frame }), 5);
}
export class Socket {
  constructor(address) {
    this.readyState = 0; this.joined = null;
    if (!/\/realtime\/v1\/websocket\?apikey=[^&]+&vsn=1\.0\.0$/.test(address)) throw new Error('mock realtime: unexpected address ' + address);
    setTimeout(() => { this.readyState = 1; ears.add(this); this.onopen && this.onopen(); }, 1);
  }
  send(text) {
    const m = JSON.parse(text), reply = status => setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify({ topic: m.topic, event: 'phx_reply', payload: { status, response: {} }, ref: m.ref }) }), 1);
    if (m.event === 'phx_join') { if (!realtime.on || !(m.payload && m.payload.config && m.payload.config.private === true)) return reply('error'); this.joined = m.topic; reply('ok'); }
    else if (m.event === 'heartbeat') reply('ok');
    else if (m.event === 'broadcast') reply('error');   // nobody but the database sends on a persistable channel
  }
  close() { if (this.readyState === 3) return; this.readyState = 3; ears.delete(this); setTimeout(() => this.onclose && this.onclose({ code: 1000 }), 1); }
}
const owner = (uid, where) => crypto.createHash('sha256').update(uid + '\n' + where).digest('hex').slice(0, 32);
const fns = {
  me: (me, a) => older.on ? { id: me } : { id: me, topic: topic(a.space), keys: true },
  // a page at a time, about a megabyte, as the SQL does
  list: (me, a) => { name(a.collection);
    const all = inColl(a.space, a.collection).sort((x, y) => x.created - y.created || (x.id < y.id ? -1 : 1)), after = a.after;
    if (after != null && !(Array.isArray(after) && /^[0-9]{1,18}$/.test(String(after[0])) && typeof after[1] === 'string')) no(400, 'after is the next from the page before');
    const rest = after ? all.filter(o => o.created > after[0] || (o.created === after[0] && o.id > after[1])) : all, rows = []; let run = 0;
    for (const o of rest) { if (run >= 1048576) break; rows.push(o); run += size(o.data) + size(o.open) + 300; }
    return { rows, next: rows.length < rest.length ? [rows[rows.length - 1].created, rows[rows.length - 1].id] : null }; },
  get: (me, a) => { name(a.collection); ident(a.id); return rows.get([a.space, a.collection, a.id].join(SEP)) || null; },
  create: (me, a) => {
    name(a.collection); const b = a.body;
    if (!plain(b)) no(400, 'data and open must be objects');
    if ((b.id != null && typeof b.id !== 'string') || (b.parent != null && typeof b.parent !== 'string')) no(400, 'id and parent are strings');
    const id = b.id == null ? crypto.randomUUID() : b.id, parent = b.parent == null ? null : b.parent; ident(id);
    const data = 'data' in b ? b.data : {}, open = 'open' in b ? b.open : {}; part(data); part(open);
    if (size(open) > 8192) no(413, 'the open part can be at most 8192 bytes');
    if (size(data) > 102400) no(413, 'an object\'s data can be at most 102400 bytes');
    const key = [a.space, a.collection, id].join(SEP), held = inColl(a.space, a.collection);
    if (rows.has(key)) no(409, 'that id is taken');
    if (parent !== null && !rows.has([a.space, a.collection, parent].join(SEP))) no(400, 'no such parent');
    if (held.length >= 2000 || held.reduce((n, o) => n + size(o.data) + size(o.open), 0) + size(data) + size(open) > 16777216) no(409, 'this collection is full');
    if (!held.length && new Set([...rows.keys()].filter(k => k.startsWith(a.space + SEP)).map(k => k.split(SEP)[1])).size >= 50) no(409, 'this space has all the collections it can take');
    const now = Date.now(), made = { id, owner: me, parent, created: now, updated: now, data, open };
    rows.set(key, made); return made;
  },
  patch: (me, a) => {
    name(a.collection); ident(a.id); const p = a.parts;
    if (!plain(p)) no(400, 'data and open must be objects');
    if ('data' in p) part(p.data); if ('open' in p) part(p.open);
    const key = [a.space, a.collection, a.id].join(SEP), was = rows.get(key);
    if (!was) no(404, 'missing');
    if (!('data' in p) && !('open' in p)) no(400, 'send data, open or both');
    if ('data' in p && was.owner !== me && !a.trusted) no(403, 'only whoever created this can change its data');
    const next = { ...was, updated: Math.max(Date.now(), was.updated + 1) };
    if ('data' in p) next.data = merge(was.data, p.data); if ('open' in p) next.open = merge(was.open, p.open);
    if ('open' in p && size(next.open) > 8192) no(413, 'the open part can be at most 8192 bytes');
    if ('data' in p && size(next.data) > 102400) no(413, 'an object\'s data can be at most 102400 bytes');
    rows.set(key, next); return next;
  },
  remove: (me, a) => {
    name(a.collection); ident(a.id);
    const was = rows.get([a.space, a.collection, a.id].join(SEP));
    if (!was) no(404, 'missing');
    if (was.owner !== me && !a.trusted) no(403, 'only whoever created this can delete it');
    const gone = [a.id], all = inColl(a.space, a.collection);
    for (let i = 0; i < gone.length; i++) for (const o of all) if (o.parent === gone[i] && !gone.includes(o.id)) gone.push(o.id);
    for (const g of gone) rows.delete([a.space, a.collection, g].join(SEP));
  },
  clear: (me, a) => {
    if (me !== 'owner') no(403, 'only the owner can clear a collection or remove a space');
    if (a.all !== true) no(400, 'to clear everything, say all: true');
    if (a.collection != null) name(a.collection);
    for (const k of [...rows.keys()]) { const [s, c] = k.split(SEP); if (s === a.space && (a.collection == null || c === a.collection)) rows.delete(k); }
  },
  pulse: (me, a) => { const out = {}; for (const [k, o] of rows) { const [s, c] = k.split(SEP); if (s !== a.space) continue; const [n, latest, total] = (out[c] || '0:0:0').split(':').map(Number); out[c] = (n + 1) + ':' + Math.max(latest, o.updated) + ':' + (total + o.updated); } return out; }
};
/* the spaces that hold anything, as stored (a circle's with its name after a line break) */
export const spaces = () => new Set([...rows.keys()].map(k => k.split(SEP)[0]));
export default async function fetch(address, init = {}) {
  const url = new URL(address), headers = new Headers(init.headers), body = init.body ? JSON.parse(init.body) : {};
  if (!headers.get('apikey')) return reply(401, { message: 'No API key found in request' });
  if (url.pathname === '/auth/v1/signup' || url.pathname === '/auth/v1/token') {
    const uid = crypto.randomUUID(), access = 'access-' + crypto.randomUUID();
    people.set(access, uid);
    return reply(200, { access_token: access, refresh_token: 'refresh-' + crypto.randomUUID(), expires_in: 3600, user: { id: uid } });
  }
  const fn = (/^\/rest\/v1\/rpc\/persistable_([a-z]+)$/.exec(url.pathname) || [])[1];
  if (!fn || !fns[fn]) return reply(404, { code: 'PGRST202', message: 'Could not find the function' });
  const most = fn === 'create' || fn === 'patch' ? 131072 : 4096;
  if (init.body && Buffer.byteLength(init.body) > most) return reply(413, { code: 'PT413', message: 'a request can be at most ' + most + ' bytes' });
  try {
    const uid = people.get((headers.get('Authorization') || '').replace(/^Bearer\s+/i, ''));
    who(body.space, headers.get('Origin'));
    const at = access(uid, body);
    if (at.read && (fn === 'create' || fn === 'patch' || fn === 'remove' || fn === 'clear')) no(403, 'this token only reads');
    const before = fn === 'remove' || fn === 'clear' ? new Set([...rows.keys()]) : null;
    const out = fns[fn](at.me, Object.assign({}, body, { space: at.where, trusted: at.trusted }));
    if (fn === 'create' || fn === 'patch') tell(at.where, body.collection, fn === 'create' ? 'create' : 'update', out.id);
    if (before) {   // what went, told as persistable_tell tells it: one message each, or "clear" for more than 20 in a collection
      const gone = new Map(); for (const k of before) if (!rows.has(k)) { const [, c, id] = k.split(SEP); gone.set(c, (gone.get(c) || []).concat(id)); }
      for (const [c, ids] of gone) if (ids.length > 20) tell(at.where, c, 'clear', null); else ids.forEach(id => tell(at.where, c, 'delete', id));
    }
    return out === undefined ? reply(204) : reply(200, out);
  } catch (e) { if (e instanceof No) return reply(e.status, { code: 'PT' + e.status, message: e.message }); throw e; }
}
