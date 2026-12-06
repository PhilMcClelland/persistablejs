/*! Persistable.js 0.10.0 sheets-bridge · MIT · (c) 2026 Phil McClelland · https://github.com/PhilMcClelland/persistablejs */
/* An Apps Script for a Google Sheet, so server.mjs can keep its data there with no Google Cloud project to set up:
   it passes the store's calls (the sheet's tabs, reading cells, and a batch of changes, checked first) on to the
   Sheets API, for the sheet it lives in and no other.

   In the sheet: Extensions > Apps Script. Replace what is there with this file, then:
     1. Services (+) > Google Sheets API > Add. (Or, in Project Settings, show appsscript.json and add
        "dependencies": { "enabledAdvancedServices": [{ "userSymbol": "Sheets", "serviceId": "sheets", "version": "v4" }] })
     2. Choose setup in the toolbar and Run it. Google asks you to allow the script to see and change your
        spreadsheets (the Sheets API asks for all of them; this script only ever opens this one), and says the app
        is not verified, because it is yours: Advanced > Go to the project. setup() writes a line to
        the log, PERSISTABLE_SHEETS_SECRET=...: keep it for the server, in a file only the server can read.
     3. Deploy > New deployment > Web app. Execute as: Me. Who has access: Anyone. Deploy, and copy the web app's
        address: the deployment id is between /macros/s/ and /exec. (On a Google Workspace account the address is
        /a/macros/<domain>/s/<id>/exec.)
     4. Run the server with PERSISTABLE_DB=sheets-script://<deployment id> (on Workspace, sheets-script://<domain>/<id>)
        and PERSISTABLE_SHEETS_SECRET.
   If you change this file later, deploy again (Deploy > Manage deployments > edit > New version): the address keeps
   serving the version it was deployed with.

   "Anyone" means anyone with the address can reach the script; it answers only a request that carries the secret.
   It runs as you, with Google's permission for your spreadsheets; its code opens only this one (the id setup() kept).
   Anyone who can edit this sheet can read the secret and change this script, and a version you deploy after their
   change runs as you, with that permission: share the sheet as Viewer or Commenter, not Editor. To change the secret,
   delete PERSISTABLE_SECRET in Project Settings > Script properties and run setup again.
   A Google Workspace organisation may not let web apps be open to anyone outside it: then use sheets:// and a service
   account. */

function setup() {
  var props = PropertiesService.getScriptProperties();
  var secret = props.getProperty('PERSISTABLE_SECRET');
  if (!secret) {
    secret = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
    props.setProperty('PERSISTABLE_SECRET', secret);
  }
  var id = SpreadsheetApp.getActiveSpreadsheet().getId();
  props.setProperty('PERSISTABLE_SHEET', id);
  Sheets.Spreadsheets.get(id, { fields: 'spreadsheetId' });   // the Sheets API is added (step 1), and allowed
  Logger.log('PERSISTABLE_SHEETS_SECRET=' + secret);
}

function doPost(e) {
  var out;
  try {
    out = { ok: true, result: answer(JSON.parse(e.postData.contents)) };
  } catch (err) {
    var message = String((err && err.message) || err);
    out = { ok: false, status: message === 'not the secret' ? 401 : /quota|rate limit|too many requests/i.test(message) ? 429 : 400, message: message };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function answer(q) {
  var props = PropertiesService.getScriptProperties();
  var secret = props.getProperty('PERSISTABLE_SECRET'), id = props.getProperty('PERSISTABLE_SHEET');
  if (!secret || !q || typeof q.secret !== 'string' || !same(q.secret, secret)) throw new Error('not the secret');
  if (!id) throw new Error('run setup() in the script editor first');
  if (q.op === 'get') return Sheets.Spreadsheets.get(id, { fields: q.fields });
  if (q.op === 'values') return Sheets.Spreadsheets.Values.batchGet(id, { ranges: q.ranges, valueRenderOption: 'UNFORMATTED_VALUE', majorDimension: 'ROWS' });
  if (q.op === 'batch') return Sheets.Spreadsheets.batchUpdate({ requests: q.requests }, id);
  if (q.op === 'write') {   // the rows to change still hold the keys the store expects, then the change: one run, not two
    if (q.checks.length) {
      var got = Sheets.Spreadsheets.Values.batchGet(id, { ranges: q.ranges, valueRenderOption: 'UNFORMATTED_VALUE', majorDimension: 'ROWS' }).valueRanges;
      for (var i = 0; i < q.checks.length; i++) {
        var r = q.checks[i], cell = ((got[r[0]] && got[r[0]].values) || [])[r[1]];
        if ((cell && cell[0] !== undefined ? String(cell[0]) : '') !== r[2]) return { written: false };
      }
    }
    Sheets.Spreadsheets.batchUpdate({ requests: q.requests }, id);
    return { written: true };
  }
  throw new Error('not a call this script answers: ' + q.op);
}

/* compared in full, whatever the first difference */
function same(a, b) {
  if (a.length !== b.length) return false;
  var d = 0;
  for (var i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
