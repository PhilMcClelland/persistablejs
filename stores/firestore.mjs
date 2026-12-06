/*! Persistable.js 0.10.0 firestore · MIT · (c) 2026 Phil McClelland · https://github.com/PhilMcClelland/persistablejs */
/* server.mjs keeping its data in Firestore, for an organisation that already keeps its data there.
     PERSISTABLE_DB=firestore://my-project node server.mjs            the project's (default) database
     PERSISTABLE_DB=firestore://my-project/notes node server.mjs      a named database
   No package: it speaks Firestore's REST API, signed in as stores/google.mjs says (on Cloud Run, the service's own
   service account; it needs the Cloud Datastore User role). FIRESTORE_EMULATOR_HOST, Google's own setting, sends it
   to the emulator instead, with no sign-in.

   What server.mjs asks of storage, and how Firestore gives it (through queued(), as memory and SQLite do):
     one request at a time per space   a queue per space in this process, and ONE process per database, held to:
                                       a lease document (persistable_lease/holder) it renews every 20 seconds. A
                                       second process waits for it (PERSISTABLE_LEASE_WAIT seconds, 120 unless set:
                                       a new Cloud Run revision waits for the old one to let go) and then refuses.
                                       On Cloud Run set maximum instances to 1.
     whole or not at all               a request's writes go in one Firestore commit, which is atomic
     notices only once kept            queued() tells listeners after the commit
   The data is one collection, persistable_kv: a document per key, holding the space, the key and the value as JSON
   text (v), and sk, the space, a generation and the key, which a space's lists are read by, in order, as a range on
   that one field (no composite index to make). Removing a whole space is one write: it moves the space to its next
   generation (persistable_spaces), and the old generation's documents, unseen from then on, are deleted afterwards. */
import crypto from 'node:crypto';
import { googleToken, request, clock } from './google.mjs';

const KV = 'persistable_kv', SPACES = 'persistable_spaces', LEASE = 'persistable_lease', SEP = '\u0000';
const LEASE_FOR = 60000, RENEW_EVERY = 20000;
const hash = t => crypto.createHash('sha256').update(t).digest('hex');
const str = v => ({ stringValue: v });

export async function connect(url, { env: given = process.env } = {}) {
  const env = Object.assign({}, process.env, given);   // Google's settings (the emulator, a key file) are the process's
  const m = /^firestore:\/\/([a-z][a-z0-9-]{4,29})(?:\/([a-z0-9-]{1,63}|\(default\)))?\/?$/.exec(url || '');
  if (!m) throw new Error('persistable: a Firestore address is firestore://<project id> or firestore://<project id>/<database>');
  const project = m[1], database = m[2] || '(default)';
  const emulator = env.FIRESTORE_EMULATOR_HOST;
  const root = (emulator ? 'http://' + emulator : 'https://firestore.googleapis.com') + '/v1/projects/' + project + '/databases/' + database + '/documents';
  const token = emulator ? async () => 'owner' : googleToken(['https://www.googleapis.com/auth/datastore'], env);
  async function call(method, path, body) {
    const r = await request(method, root + path, { headers: { Authorization: 'Bearer ' + await token(), 'Content-Type': 'application/json' }, body });
    if (r.status === 404 && method === 'GET') return null;
    const out = r.json;
    if (r.status < 200 || r.status > 299) {
      const e = new Error('persistable: Firestore said ' + r.status + ': ' + ((out && out.error && out.error.message) || ''));
      e.status = r.status; e.code = out && out.error && out.error.status; throw e;
    }
    return out;
  }
  const docName = (collection, id) => 'projects/' + project + '/databases/' + database + '/documents/' + collection + '/' + id;

  /* the lease: one process per database */
  const me = crypto.randomUUID(), wait = Number(env.PERSISTABLE_LEASE_WAIT ?? 120) * 1000;
  let lost = false;
  async function hold(first) {
    const { transaction } = await call('POST', ':beginTransaction', { options: { readWrite: {} } });
    const got = await call('POST', ':batchGet', { documents: [docName(LEASE, 'holder')], transaction });
    const doc = (got.find(x => x.found) || {}).found;
    const holder = doc && doc.fields.holder.stringValue, until = doc ? Number(doc.fields.until.integerValue) : 0;
    if (holder && holder !== me && until > clock()) { await call('POST', ':rollback', { transaction }).catch(() => {}); return false; }
    if (!first && holder !== me) { await call('POST', ':rollback', { transaction }).catch(() => {}); return false; }   // lost it while away
    await call('POST', ':commit', { transaction, writes: [{ update: { name: docName(LEASE, 'holder'), fields: { holder: str(me), until: { integerValue: String(clock() + LEASE_FOR) } } } }] });
    return true;
  }
  const start = clock();
  for (;;) {
    let ok = false;
    try { ok = await hold(true); } catch (e) { if (e.code !== 'ABORTED') throw e; }
    if (ok) break;
    if (clock() - start >= wait) throw new Error('persistable: firestore://' + project + (m[2] ? '/' + database : '') + ' is in use by another process (run one per database; on Cloud Run, maximum instances 1)');
    await new Promise(r => setTimeout(r, Math.min(5000, Math.max(250, wait / 10))));
  }
  const renew = setInterval(() => {
    hold(false).then(ok => { if (!ok) lost = true; }, e => { if (e.code !== 'ABORTED') console.error(e.message); });
  }, RENEW_EVERY);
  if (renew.unref) renew.unref();
  const check = () => { if (lost) throw new Error('persistable: another process took this Firestore database over; this one stops answering'); };

  /* generations: removing a space is one write */
  const gens = new Map();
  async function genOf(space) {
    if (gens.has(space)) return gens.get(space);
    const doc = await call('GET', '/' + SPACES + '/' + hash(space));
    const g = doc ? Number(doc.fields.gen.integerValue) : 0;
    gens.set(space, g); return g;
  }
  const sk = (space, gen, key) => space + SEP + gen + SEP + key;
  async function range(lo, hi, onlyNames) {
    const q = { structuredQuery: { from: [{ collectionId: KV }], where: { compositeFilter: { op: 'AND', filters: [
      { fieldFilter: { field: { fieldPath: 'sk' }, op: 'GREATER_THAN_OR_EQUAL', value: str(lo) } },
      { fieldFilter: { field: { fieldPath: 'sk' }, op: 'LESS_THAN', value: str(hi) } }] } },
      orderBy: [{ field: { fieldPath: 'sk' }, direction: 'ASCENDING' }] } };
    if (onlyNames) { q.structuredQuery.select = { fields: [{ fieldPath: '__name__' }] }; q.structuredQuery.limit = 400; }
    return (await call('POST', ':runQuery', q)).filter(x => x.document).map(x => x.document);
  }
  /* a removed space's old generations, deleted after; the space's record says how far that got (swept), so a process
     stopped part way through leaves the rest to the next one, which carries on at start */
  let sweeping = Promise.resolve();
  function sweep(space, from, to) {
    sweeping = sweeping.then(async () => {
      for (let g = from; g < to; g++) {
        const lo = sk(space, g, ''), hi = lo + '￿';
        for (;;) {
          const docs = await range(lo, hi, true);   // at most 400 at a time, under a commit's 500 writes
          if (!docs.length) break;
          await call('POST', ':commit', { writes: docs.map(d => ({ delete: d.name })) });
        }
      }
      await call('POST', ':commit', { writes: [{ update: { name: docName(SPACES, hash(space)), fields: { swept: { integerValue: String(to) } } }, updateMask: { fieldPaths: ['swept'] } }] });
    }).catch(e => console.error('persistable: could not delete a removed space\'s old documents (they are unseen, and deleted at the next start): ' + e.message));
  }
  for (let page = ''; ;) {
    const got = await call('GET', '/' + SPACES + '?pageSize=300' + (page ? '&pageToken=' + encodeURIComponent(page) : ''));
    for (const d of (got && got.documents) || []) {
      const f = d.fields, gen = Number(f.gen.integerValue), swept = f.swept ? Number(f.swept.integerValue) : 0;
      if (swept < gen) sweep(f.space.stringValue, swept, gen);
    }
    if (!got || !got.nextPageToken) break;
    page = got.nextPageToken;
  }

  const driver = {
    read: async (space, key) => {
      check();
      const doc = await call('GET', '/' + KV + '/' + hash(sk(space, await genOf(space), key)));
      return doc ? doc.fields.v.stringValue : undefined;
    },
    /* keys are plain ASCII (collection names and ids are), so Firestore's byte order is JavaScript's order too */
    scan: async (space, prefix) => {
      check();
      const lo = sk(space, await genOf(space), prefix);
      return (await range(lo, lo + '￿')).map(d => [d.fields.key.stringValue, d.fields.v.stringValue]);
    },
    commit: async (space, writes, cleared) => {
      check();
      const was = await genOf(space), gen = cleared ? was + 1 : was, out = [];
      if (cleared) out.push({ update: { name: docName(SPACES, hash(space)), fields: { space: str(space), gen: { integerValue: String(gen) } } }, updateMask: { fieldPaths: ['space', 'gen'] } });
      for (const [k, v] of writes) {
        const name = docName(KV, hash(sk(space, gen, k)));
        if (v === undefined) { if (!cleared) out.push({ delete: name }); }
        else out.push({ update: { name, fields: { space: str(space), key: str(k), sk: str(sk(space, gen, k)), v: str(v) } } });
      }
      if (!out.length) return;
      await call('POST', ':commit', { writes: out });
      if (cleared) { gens.set(space, gen); sweep(space, was, gen); }
    },
    close: async () => {
      clearInterval(renew);
      await sweeping;
      if (!lost) await call('POST', ':commit', { writes: [{ delete: docName(LEASE, 'holder') }] }).catch(() => {});
    }
  };
  return driver;
}
