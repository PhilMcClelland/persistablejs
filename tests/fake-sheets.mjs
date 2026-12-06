// A stand-in for the Google Sheets API, as stores/sheets.mjs uses it, for tests: the spreadsheet's tabs, batchUpdate
// (addSheet, updateCells, appendDimension, addProtectedRange, updateDimensionProperties; applied whole or not at all,
// and refused past a tab's edge, as Google does), and values:batchGet (unformatted; trailing empty cells and rows left
// out, as Google does). It checks the store's reading of the API, not Google: a live sheet is the real check.
//   const fake = await fakeSheets(); ... connect('sheets://' + fake.id, { endpoint: fake.endpoint, token: async () => 'x' })
//   fake.fail = 'before'   the next batchUpdate fails and changes nothing
//   fake.fail = 'after'    the next batchUpdate is applied, then answers 500 (a write that timed out but was kept)
//   fake.busy = n          the next n calls answer 429 (past Google's quota)
//   fake.grid(title)       a tab's cells, to look at or to change as a person might (sorting it, say)
// And fakeBridge(fake): stores/sheets-bridge.gs itself, run in a sandbox with Apps Script's services standing in, as
// a web app (a POST answered with a redirect to the reply, as Google answers):
//   const bridge = await fakeBridge(fake); const secret = bridge.setup();
//   connect('sheets-script://' + bridge.deployment, { scriptEndpoint: bridge.endpoint, env: { PERSISTABLE_SHEETS_SECRET: secret } })
//   bridge.html = n        the next n posts answer with Google's error page, as a web app not deployed for anyone does
//   bridge.older = true    it answers as a script deployed before the store's 'write' call (not redeployed)
//   bridge.down = n        the next n posts answer 503, as Google does while it is down
//   a Google Workspace account's address, /a/macros/example.com/s/<id>/exec, is answered too
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';

export async function fakeSheets() {
  const id = 'fake' + crypto.randomBytes(12).toString('hex');
  let sheets = [], nextId = 1;   // { sheetId, title, rows, cols, cells: string[][] }
  const fake = { id, fail: null, busy: 0, batches: 0, grid: title => (sheets.find(s => s.title === title) || {}).cells };
  const clone = () => sheets.map(s => Object.assign({}, s, { cells: s.cells.map(r => r.slice()) }));
  function apply(requests) {
    const work = clone();
    const tab = sheetId => { const s = work.find(x => x.sheetId === sheetId); if (!s) throw new Error('no sheet ' + sheetId); return s; };
    for (const q of requests) {
      if (q.addSheet) {
        const p = q.addSheet.properties, g = p.gridProperties || {};
        if (work.some(s => s.title === p.title)) throw new Error('a sheet named ' + p.title + ' already exists');
        work.push({ sheetId: nextId++, title: p.title, rows: g.rowCount || 1000, cols: g.columnCount || 26, cells: [] });
      } else if (q.updateCells) {
        const u = q.updateCells, s = tab(u.start.sheetId);
        if (u.fields !== 'userEnteredValue') throw new Error('fields ' + u.fields);
        u.rows.forEach((row, i) => {
          const r = u.start.rowIndex + i;
          if (r >= s.rows) throw new Error('Range (' + s.title + '!' + (r + 1) + ') exceeds grid limits. Max rows: ' + s.rows);
          row.values.forEach((v, j) => {
            const c = u.start.columnIndex + j;
            if (c >= s.cols) throw new Error('column ' + c + ' exceeds grid limits');
            const val = v.userEnteredValue;
            if (val && typeof val.stringValue !== 'string') throw new Error('the store writes only text');
            while (s.cells.length <= r) s.cells.push([]);
            s.cells[r][c] = val ? val.stringValue.toWellFormed() : undefined;   // kept as UTF-8, as Google keeps it: half of an emoji becomes U+FFFD
          });
        });
      } else if (q.appendDimension) {
        const a = q.appendDimension, s = tab(a.sheetId);
        if (a.dimension === 'ROWS') s.rows += a.length; else s.cols += a.length;
      } else if (q.addProtectedRange || q.updateDimensionProperties) { /* how the tab looks: nothing to keep here */ }
      else throw new Error('a request this stand-in does not know: ' + Object.keys(q)[0]);
    }
    return work;
  }
  function read(a1) {
    const m = /^'([^']+)'!([A-Z])(\d+)(?::([A-Z])(\d*))?$/.exec(a1);
    if (!m) throw new Error('range ' + a1);
    const s = sheets.find(x => x.title === m[1]); if (!s) throw new Error('Unable to parse range: ' + a1);
    const c0 = m[2].charCodeAt(0) - 65, r0 = Number(m[3]) - 1, c1 = m[4] ? m[4].charCodeAt(0) - 65 : c0, r1 = m[4] ? (m[5] ? Number(m[5]) - 1 : s.rows - 1) : r0;
    const out = [];
    for (let r = r0; r <= r1 && r < s.rows; r++) {
      const row = [];
      for (let c = c0; c <= c1; c++) row.push((s.cells[r] || [])[c]);
      while (row.length && (row[row.length - 1] === undefined || row[row.length - 1] === '')) row.pop();
      out.push(row.map(v => (v === undefined ? '' : v)));
    }
    while (out.length && !out[out.length - 1].length) out.pop();
    return out;
  }
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', d => { body += d; });
    req.on('end', () => {
      const send = (status, json) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(json)); };
      const u = new URL(req.url, 'http://x'), prefix = '/v4/spreadsheets/' + id;
      if (!u.pathname.startsWith(prefix)) return send(404, { error: { code: 404, message: 'Requested entity was not found.' } });
      const rest = u.pathname.slice(prefix.length);
      if (req.url.length > 8000) return send(400, { error: { code: 400, message: 'the address is too long (Google refuses these too)' } });
      if (fake.busy > 0) { fake.busy--; return send(429, { error: { code: 429, message: 'Quota exceeded for quota metric \'Write requests\'' } }); }
      try {
        if (req.method === 'GET' && rest === '') return send(200, { sheets: sheets.map(s => ({ properties: { sheetId: s.sheetId, title: s.title, gridProperties: { rowCount: s.rows, columnCount: s.cols } } })) });
        if (req.method === 'POST' && rest === ':batchUpdate') {
          fake.batches++;
          if (fake.fail === 'before') { fake.fail = null; return send(500, { error: { code: 500, message: 'Internal error encountered.' } }); }
          let work;
          try { work = apply(JSON.parse(body).requests); } catch (e) { return send(400, { error: { code: 400, message: 'Invalid requests: ' + e.message } }); }
          sheets = work;
          if (fake.fail === 'after') { fake.fail = null; return send(500, { error: { code: 500, message: 'The service is currently unavailable.' } }); }
          return send(200, { replies: [] });
        }
        if (req.method === 'GET' && rest === '/values:batchGet') {
          if (u.searchParams.get('valueRenderOption') !== 'UNFORMATTED_VALUE') return send(400, { error: { code: 400, message: 'the store reads unformatted values' } });
          return send(200, { valueRanges: u.searchParams.getAll('ranges').map(r => ({ range: r, majorDimension: 'ROWS', values: read(r) })) });
        }
        send(404, { error: { code: 404, message: 'not a call this stand-in knows: ' + req.method + ' ' + rest } });
      } catch (e) { send(400, { error: { code: 400, message: e.message } }); }
    });
  });
  /* the same, as the Advanced Sheets service in Apps Script gives it: answers returned, failures thrown */
  const copy = x => JSON.parse(JSON.stringify(x));
  const failing = (call, why) => { throw new Error('API call to sheets.spreadsheets.' + call + ' failed with error: ' + why); };
  fake.api = {
    get() {
      if (fake.busy > 0) { fake.busy--; failing('get', "Quota exceeded for quota metric 'Read requests'"); }
      return copy({ spreadsheetId: id, sheets: sheets.map(x => ({ properties: { sheetId: x.sheetId, title: x.title, gridProperties: { rowCount: x.rows, columnCount: x.cols } } })) });
    },
    batchGet(ranges) {
      if (fake.busy > 0) { fake.busy--; failing('values.batchGet', "Quota exceeded for quota metric 'Read requests'"); }
      return copy({ spreadsheetId: id, valueRanges: ranges.map(r => ({ range: r, majorDimension: 'ROWS', values: read(r) })) });
    },
    batchUpdate(requests) {
      if (fake.busy > 0) { fake.busy--; failing('batchUpdate', "Quota exceeded for quota metric 'Write requests'"); }
      fake.batches++;
      if (fake.fail === 'before') { fake.fail = null; failing('batchUpdate', 'Internal error encountered.'); }
      let work;
      try { work = apply(requests); } catch (e) { failing('batchUpdate', 'Invalid requests: ' + e.message); }
      sheets = work;
      if (fake.fail === 'after') { fake.fail = null; failing('batchUpdate', 'The service is currently unavailable.'); }
      return { spreadsheetId: id, replies: [] };
    }
  };
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  fake.endpoint = 'http://127.0.0.1:' + server.address().port;
  fake.close = () => new Promise(r => server.close(r));
  return fake;
}

export async function fakeBridge(fake) {
  const props = new Map(), logs = [], replies = new Map();
  const mine = got => { if (got !== fake.id) throw new Error('Requested entity was not found.'); };
  const sandbox = {
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => (props.has(k) ? props.get(k) : null), setProperty: (k, v) => { props.set(k, String(v)); } }) },
    Utilities: { getUuid: () => crypto.randomUUID() },
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getId: () => fake.id }) },
    Logger: { log: line => { logs.push(String(line)); } },
    ContentService: { MimeType: { JSON: 'application/json' }, createTextOutput: text => ({ text, mime: 'text/plain', setMimeType(m) { this.mime = m; return this; } }) },
    Sheets: { Spreadsheets: {
      get: (got, o) => { mine(got); return fake.api.get(o); },
      batchUpdate: (body, got) => { mine(got); return fake.api.batchUpdate(body.requests); },
      Values: { batchGet: (got, o) => { mine(got); if (o.valueRenderOption !== 'UNFORMATTED_VALUE') throw new Error('the store reads unformatted values'); return fake.api.batchGet(o.ranges); } }
    } }
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(new URL('../stores/sheets-bridge.gs', import.meta.url), 'utf8'), sandbox, { filename: 'sheets-bridge.gs' });
  const deployment = 'AKfycb' + crypto.randomBytes(24).toString('hex');
  const bridge = { deployment, html: 0, down: 0, posts: 0, setup() { sandbox.setup(); const line = logs.filter(l => l.startsWith('PERSISTABLE_SHEETS_SECRET=')).pop(); return line.split('=')[1]; } };
  const page = '<!DOCTYPE html><html><body>Sorry, unable to open the file at this time.</body></html>';
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', d => { body += d; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      if (req.method === 'POST' && (u.pathname === '/macros/s/' + deployment + '/exec' || u.pathname === '/a/macros/example.com/s/' + deployment + '/exec')) {
        bridge.posts++;
        if (bridge.down > 0) { bridge.down--; res.writeHead(503, { 'Content-Type': 'text/html' }); return res.end(page); }
        if (bridge.html > 0) { bridge.html--; res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(page); }
        if (bridge.older && /"op":"write"/.test(body)) { const key = crypto.randomBytes(16).toString('hex'); replies.set(key, { mime: 'application/json', text: JSON.stringify({ ok: false, status: 400, message: 'not a call this script answers: write' }) }); res.writeHead(302, { Location: '/macros/echo?user_content_key=' + key }); return res.end(); }
        let out;
        try { out = sandbox.doPost({ postData: { contents: body, type: req.headers['content-type'] || '', length: body.length } }); }
        catch (e) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(page); }   // a script that throws: Google's page
        const key = crypto.randomBytes(16).toString('hex');
        replies.set(key, out);
        res.writeHead(302, { Location: '/macros/echo?user_content_key=' + key }); return res.end();
      }
      if (req.method === 'GET' && u.pathname === '/macros/echo') {
        const out = replies.get(u.searchParams.get('user_content_key')); replies.delete(u.searchParams.get('user_content_key'));
        if (!out) { res.writeHead(404, { 'Content-Type': 'text/html' }); return res.end(page); }
        res.writeHead(200, { 'Content-Type': out.mime }); return res.end(out.text);
      }
      res.writeHead(404, { 'Content-Type': 'text/html' }); res.end(page);
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  bridge.endpoint = 'http://127.0.0.1:' + server.address().port;
  bridge.close = () => new Promise(r => server.close(r));
  return bridge;
}
