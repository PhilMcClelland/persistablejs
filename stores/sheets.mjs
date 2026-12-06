/*! Persistable.js 0.10.0 sheets · MIT · (c) 2026 Phil McClelland · https://github.com/PhilMcClelland/persistablejs */
/* server.mjs keeping its data in a Google Sheet, for an organisation that lives in Google Workspace: the data stays
   somewhere its people can see it, filter it and export it.
     PERSISTABLE_DB=sheets://<spreadsheet id> node server.mjs      the id is in the sheet's address: /d/<id>/edit
   Share the sheet with the service account the server runs as (its email, as an Editor). No package: the Sheets API,
   signed in as stores/google.mjs says.

   Or with no Google Cloud project to set up: an Apps Script in the sheet that passes the store's calls on.
     PERSISTABLE_DB=sheets-script://<deployment id> node server.mjs      and PERSISTABLE_SHEETS_SECRET (keep it in an env file)
   Paste stores/sheets-bridge.gs into the sheet (Extensions > Apps Script), run setup() once, and deploy it as a web
   app (execute as: me; who has access: anyone); the deployment id is in its address, /macros/s/<id>/exec. On a
   Google Workspace account the address is /a/macros/<domain>/s/<id>/exec: use sheets-script://<domain>/<id>.
   setup() writes the secret to the script's log. Everything below is the same either way: only how a call reaches Google
   differs, and the data is laid out the same, so a sheet can move from one to the other.

   The sheet gets two tabs of its own:
     persistable    one row per object: its space, collection, id, author, when it was made and changed, and its data
                    and open part as JSON, to read, filter and sort (use a filter view: sorting the tab itself is
                    warned against, though it is caught). The columns the server reads, key and value, are hidden.
     _persistable   hidden: each space's counters and random value, and the lease.
   Every cell is written as plain text, so an id like 0012 or a value starting with = stays what it was.

   What server.mjs asks of storage, and how a sheet gives it (through queued(), as memory and SQLite do):
     one request at a time per space   a queue per space in this process, and ONE process per sheet, held to by a
                                       lease in _persistable, renewed every minute (a second process waits
                                       PERSISTABLE_LEASE_WAIT seconds, 120 unless set, then refuses). On Cloud Run,
                                       maximum instances 1, and minimum 1, so the sheet is not read again on a visit.
     whole or not at all               a request's writes are one spreadsheets.batchUpdate, which Google applies whole
     notices only once kept            queued() tells listeners after it
   The sheet is read once, at start, and kept in memory: reads cost nothing, and only writes reach Google. Before a
   write it checks that the rows it will change still hold the keys it expects (someone sorted the tab, say), and
   reads the sheet again if not. Google allows about 60 writes a minute for one service account on one project:
   roughly one change a second, which is plenty for a prototype's notes and too little for much more. */
import crypto from 'node:crypto';
import { googleToken, request, clock } from './google.mjs';

const DATA = 'persistable', RECORDS = '_persistable', CELL = 50000, CHUNKS = 3, LEASE_KEY = 'persistable lease';
const LEASE_FOR = 180000, RENEW_EVERY = 60000;   // a write a minute of Google's 60: SIGTERM lets go at once, so the length only matters after a crash
const HEAD = { [DATA]: ['space', 'key', 'value', 'value 2', 'value 3', 'collection', 'id', 'author', 'created', 'changed', 'data', 'open'], [RECORDS]: ['space', 'key', 'value', 'value 2', 'value 3'] };
const FIRST = { [DATA]: 1, [RECORDS]: 2 };   // the first row a key may be in (0-based): the header, and the lease below it
const tabOf = key => (key.startsWith('o:') ? DATA : RECORDS);
const text = s => ({ userEnteredValue: { stringValue: s } });

/* a value in cells of at most 50,000 characters, never cut inside a pair of surrogates (an emoji, say) */
export function split(v) {
  const out = [];
  let at = 0;
  while (at < v.length) {
    let end = Math.min(at + CELL, v.length);
    if (end < v.length && /[\uD800-\uDBFF]/.test(v[end - 1])) end--;
    out.push(v.slice(at, end)); at = end;
  }
  if (out.length > CHUNKS) throw new Error('persistable: a value of ' + v.length + ' characters does not fit in ' + CHUNKS + ' cells');
  return out;
}

/* A write is made only if the rows it changes still hold the keys the store expects (nobody sorted the tab): checks
   are [which of the ranges, row, the key it should hold ('' for a free row)], against key columns read just before.
   stores/sheets-bridge.gs does the same in one run, so a write through it is one trip to Google, not two. */
const stillThere = (columns, checks) => checks.every(([r, row, key]) => { const c = (columns[r] || [])[row]; return (c && c[0] !== undefined ? String(c[0]) : '') === key; });

/* The calls the store makes of Google, through the Sheets API: signed in as stores/google.mjs says */
function sheetsApi(id, { env, endpoint, token }) {
  const base = endpoint + '/v4/spreadsheets/' + id;
  const auth = token || googleToken(['https://www.googleapis.com/auth/spreadsheets'], env);
  async function call(method, path, body) {
    let r;
    for (let wait = 1000; ; wait *= 2) {   // past Google's quota (429), wait and try again, for about a minute and a half
      r = await request(method, base + path, { headers: { Authorization: 'Bearer ' + await auth(), 'Content-Type': 'application/json' }, body });
      if (r.status !== 429 || wait > 32000) break;
      await new Promise(ok => setTimeout(ok, wait + Math.floor(Math.random() * 500)));
    }
    if (r.status < 200 || r.status > 299) {
      const why = (r.json && r.json.error && r.json.error.message) || '';
      throw new Error('persistable: Google Sheets said ' + r.status + (r.status === 403 || r.status === 404 ? ' (is the sheet shared with the service account, as an Editor?)' : '') + ': ' + why);
    }
    return r.json;
  }
  const api = {
    get: fields => call('GET', '?fields=' + encodeURIComponent(fields)),
    batch: requests => call('POST', ':batchUpdate', { requests }),
    values: async ranges => (await call('GET', '/values:batchGet?valueRenderOption=UNFORMATTED_VALUE&majorDimension=ROWS&' + ranges.map(r => 'ranges=' + encodeURIComponent(r)).join('&'))).valueRanges.map(v => v.values || []),
    /* checked, then written: false if a row moved, and nothing was written */
    write: async (ranges, checks, requests) => { if (checks.length && !stillThere(await api.values(ranges), checks)) return false; await api.batch(requests); return true; }
  };
  return api;
}

/* The same three calls through stores/sheets-bridge.gs, a web app in the sheet: posted to its address, which answers
   with a redirect to the reply (Google's way with web apps). A web app always answers 200, so the reply says how it
   went, and anything that is not one (Google's own error page, say) means the script is not deployed as it should be.
   The secret goes in the body: a web app cannot read headers, and an address ends up in logs. */
function scriptApi(deployment, domain, { env, scriptEndpoint }) {
  const url = scriptEndpoint + (domain ? '/a/macros/' + domain : '/macros') + '/s/' + deployment + '/exec', secret = env.PERSISTABLE_SHEETS_SECRET || '';
  const where = 'sheets-script://' + (domain ? domain + '/' : '') + deployment;
  if (!secret) throw new Error('persistable: sheets-script:// needs PERSISTABLE_SHEETS_SECRET, the secret setup() wrote to the script\'s log');
  async function call(q) {
    const pause = wait => new Promise(ok => setTimeout(ok, wait + Math.floor(Math.random() * 500)));
    for (let wait = 1000; ; wait *= 2) {   // past Google's quota, or while Google is down, wait and try again, for about a minute and a half
      let r = await request('POST', url, { headers: { 'Content-Type': 'application/json' }, body: Object.assign({ secret }, q) });
      if ((r.status === 302 || r.status === 303) && r.headers.location) r = await request('GET', new URL(r.headers.location, url).href);
      if (r.status === 429 || r.status >= 500) {   // Google's own refusal, before the script ran (a repeated write is checked again, so it is safe)
        if (wait <= 32000) { await pause(wait); continue; }
        throw new Error('persistable: Google answered ' + r.status + ' for the Apps Script at ' + where + ', for about a minute and a half');
      }
      const j = r.json;
      if (r.status !== 200 || !j || typeof j.ok !== 'boolean') throw new Error('persistable: the Apps Script at ' + where + ' did not answer as stores/sheets-bridge.gs does (' + r.status + '): is it deployed as a web app, executing as you, with access for anyone, and is this the latest deployment?');
      if (j.ok) return j.result;
      if (/^not a call this script answers/.test(j.message || '')) throw new Error('persistable: the Apps Script at ' + where + ' is older than this server: paste the current stores/sheets-bridge.gs and deploy a new version of the same deployment (Deploy > Manage deployments > edit > Version: New version)');
      if (j.status === 429 && wait <= 32000) { await pause(wait); continue; }
      throw new Error('persistable: Google Sheets, through the Apps Script, said ' + j.status + ': ' + j.message + (j.status === 401 ? ' (PERSISTABLE_SHEETS_SECRET must be the secret setup() wrote to the script\'s log)' : ''));
    }
  }
  return {
    get: fields => call({ op: 'get', fields }),
    batch: requests => call({ op: 'batch', requests }),
    values: async ranges => (await call({ op: 'values', ranges })).valueRanges.map(v => v.values || []),
    write: async (ranges, checks, requests) => (await call({ op: 'write', ranges, checks, requests })).written
  };
}

export async function connect(url, { env: given = process.env, endpoint = 'https://sheets.googleapis.com', scriptEndpoint = 'https://script.google.com', token = null } = {}) {
  const env = Object.assign({}, process.env, given);
  const m = /^sheets:\/\/([A-Za-z0-9_-]{20,100})\/?$/.exec(url || ''), s = /^sheets-script:\/\/(?:([a-z0-9.-]+\.[a-z]{2,})\/)?([A-Za-z0-9_-]{20,200})\/?$/i.exec(url || '');
  if (!m && !s) throw new Error('persistable: a Google Sheets address is sheets://<spreadsheet id> (the id is in the sheet\'s address, /d/<id>/edit), or sheets-script://<deployment id> for stores/sheets-bridge.gs (the id is in the web app\'s address, /macros/s/<id>/exec; on Google Workspace, /a/macros/<domain>/s/<id>/exec is sheets-script://<domain>/<id>)');
  const where = m ? 'sheets://' + m[1] : 'sheets-script://' + (s[1] ? s[1] + '/' : '') + s[2];
  const { get, batch, values, write } = m ? sheetsApi(m[1], { env, endpoint, token }) : scriptApi(s[2], s[1], { env, scriptEndpoint });
  const range = (tab, a1) => "'" + tab + "'!" + a1;

  /* the tabs: made the first time */
  const tabs = {};
  async function look() {
    const got = await get('sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))');
    for (const s of got.sheets || []) tabs[s.properties.title] = { sheetId: s.properties.sheetId, rows: s.properties.gridProperties.rowCount };
  }
  await look();
  const missing = [DATA, RECORDS].filter(t => !tabs[t]);
  if (missing.length) {
    await batch(missing.map(t => ({ addSheet: { properties: { title: t, hidden: t === RECORDS, gridProperties: { rowCount: 100, columnCount: HEAD[t].length, frozenRowCount: 1 } } } })));
    await look();
    const setup = [];
    for (const t of missing) {
      setup.push({ updateCells: { start: { sheetId: tabs[t].sheetId, rowIndex: 0, columnIndex: 0 }, rows: [{ values: HEAD[t].map(text) }], fields: 'userEnteredValue' } });
      setup.push({ addProtectedRange: { protectedRange: { range: { sheetId: tabs[t].sheetId }, warningOnly: true, description: 'Kept by a Persistable.js store: read it, filter it, but change it through the store' } } });
      if (t === DATA) setup.push({ updateDimensionProperties: { range: { sheetId: tabs[t].sheetId, dimension: 'COLUMNS', startIndex: 1, endIndex: 5 }, properties: { hiddenByUser: true }, fields: 'hiddenByUser' } });
    }
    await batch(setup);
  }

  /* the lease: one process per sheet. A sheet has no transactions, so it is claimed, then read back a moment later
     (two starting in the same second: the later write wins, and the other sees that it lost) */
  const me = crypto.randomUUID(), wait = Number(env.PERSISTABLE_LEASE_WAIT ?? 120) * 1000;
  let lost = false;
  const claim = () => batch([{ updateCells: { start: { sheetId: tabs[RECORDS].sheetId, rowIndex: 1, columnIndex: 0 }, rows: [{ values: ['', LEASE_KEY, me, String(clock() + LEASE_FOR)].map(text) }], fields: 'userEnteredValue' } }]);
  const holder = async () => { const [rows] = await values([range(RECORDS, 'A2:D2')]); const r = rows[0] || []; return { who: r[2] || '', until: Number(r[3]) || 0 }; };
  const start = clock();
  for (;;) {
    const h = await holder();
    if (!h.who || h.who === me || h.until <= clock()) {
      await claim(); await new Promise(r => setTimeout(r, 1500));
      if ((await holder()).who === me) break;
    }
    if (clock() - start >= wait) throw new Error('persistable: ' + where + ' is in use by another process (run one per sheet; on Cloud Run, maximum instances 1)');
    await new Promise(r => setTimeout(r, Math.min(5000, Math.max(250, wait / 10))));
  }
  const renew = setInterval(() => {
    holder().then(h => { if (h.who !== me) { lost = true; return; } return claim(); }).catch(e => console.error(e.message));
  }, RENEW_EVERY);
  if (renew.unref) renew.unref();
  const check = () => { if (lost) throw new Error('persistable: another process took this sheet over; this one stops answering'); };

  /* the sheet, kept in memory: space -> key -> { tab, row, v }, and each tab's free rows */
  let kept, free, writing = Promise.resolve();
  async function load() {
    await look();
    kept = new Map(); free = { [DATA]: [], [RECORDS]: [] };
    const [dataRows, recRows] = await values([range(DATA, 'A2:E'), range(RECORDS, 'A3:E')]);
    for (const [tab, rows] of [[DATA, dataRows], [RECORDS, recRows]]) {
      const first = FIRST[tab];
      for (let i = first; i < tabs[tab].rows; i++) {
        const r = rows[i - first] || [];
        const key = r[1] === undefined ? '' : String(r[1]);
        if (!key) { free[tab].push(i); continue; }
        const space = String(r[0]);
        if (!kept.has(space)) kept.set(space, new Map());
        kept.get(space).set(key, { tab, row: i, v: r.slice(2, 5).map(String).join('') });
      }
    }
  }
  await load();

  function cells(space, key, v) {
    const row = [space, key].concat(split(v)); while (row.length < 5) row.push('');
    if (tabOf(key) === DATA) {
      let o = {}; try { o = JSON.parse(v); } catch (_) { o = {}; }
      const parts = key.split(':'), at = t => (typeof t === 'number' ? new Date(t).toISOString() : '');
      const show = x => { const s = JSON.stringify(x === undefined ? {} : x); return s.length > CELL ? s.slice(0, CELL - 1) + '…' : s; };
      row.push(parts[1] || '', parts.slice(2).join(':'), o.owner || '', at(o.created), at(o.updated), show(o.data), show(o.open));
    }
    return row.map(s => (s === '' ? {} : text(s)));
  }
  const blank = tab => HEAD[tab].map(() => ({}));

  async function commit(space, writes, cleared, again) {
    const mine = kept.get(space) || new Map(), plan = [], grow = { [DATA]: 0, [RECORDS]: 0 }, take = { [DATA]: 0, [RECORDS]: 0 };
    const next = new Map(cleared ? [] : mine);
    const touched = new Map();   // key -> what it becomes (undefined: gone)
    if (cleared) for (const k of mine.keys()) touched.set(k, undefined);
    for (const [k, v] of writes) touched.set(k, v);
    for (const [k, v] of touched) {
      const had = mine.get(k);
      if (v === undefined) { if (had) { plan.push({ tab: had.tab, row: had.row, key: k, check: true, values: blank(had.tab) }); next.delete(k); } continue; }
      const tab = tabOf(k);
      let row = had && had.tab === tab ? had.row : undefined, check = row !== undefined;
      if (row === undefined) {
        if (take[tab] < free[tab].length) row = free[tab][take[tab]++];
        else row = tabs[tab].rows + grow[tab]++;
      }
      plan.push({ tab, row, key: k, check, values: cells(space, k, v) });
      next.set(k, { tab, row, v });
    }
    if (!plan.length) return;
    /* the rows to change still hold what they held when read (nobody sorted the tab), and the free ones are free:
       one read of both key columns, however many rows change, then the write */
    const checks = plan.filter(p => p.row < tabs[p.tab].rows).map(p => [p.tab === DATA ? 0 : 1, p.row, p.check ? p.key : '']);
    const requests = [];
    for (const tab of [DATA, RECORDS]) if (grow[tab]) requests.push({ appendDimension: { sheetId: tabs[tab].sheetId, dimension: 'ROWS', length: grow[tab] } });
    for (const p of plan) requests.push({ updateCells: { start: { sheetId: tabs[p.tab].sheetId, rowIndex: p.row, columnIndex: 0 }, rows: [{ values: p.values }], fields: 'userEnteredValue' } });
    let written;
    try { written = await write([range(DATA, 'B1:B'), range(RECORDS, 'B1:B')], checks, requests); } catch (e) { await load().catch(() => {}); throw e; }   // a write that timed out may have been kept: read the sheet again
    if (!written) {
      if (again) throw new Error('persistable: the sheet keeps changing under the store (is someone sorting or editing the persistable tab?)');
      await load(); return commit(space, writes, cleared, true);
    }
    for (const tab of [DATA, RECORDS]) { tabs[tab].rows += grow[tab]; free[tab] = free[tab].slice(take[tab]); }
    for (const p of plan) if (p.values.every(c => !c.userEnteredValue)) free[p.tab].push(p.row);
    if (next.size) kept.set(space, next); else kept.delete(space);
  }

  return {
    read: async (space, key) => { check(); const e = kept.get(space) && kept.get(space).get(key); return e ? e.v : undefined; },
    /* keys are plain ASCII (collection names and ids are), so this order is JavaScript's */
    scan: async (space, prefix) => {
      check();
      const m2 = kept.get(space); if (!m2) return [];
      return [...m2].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, e]) => [k, e.v]);
    },
    /* one commit at a time across the whole sheet: spaces share its rows, so two spaces writing at once would take
       the same free row */
    commit: (space, writes, cleared) => {
      const turn = writing.then(() => { check(); return commit(space, writes, cleared, false); });
      writing = turn.then(() => null, () => null);
      return turn;
    },
    close: async () => {
      clearInterval(renew);
      if (!lost) await batch([{ updateCells: { start: { sheetId: tabs[RECORDS].sheetId, rowIndex: 1, columnIndex: 2 }, rows: [{ values: [{}, {}] }], fields: 'userEnteredValue' } }]).catch(() => {});
    }
  };
}
