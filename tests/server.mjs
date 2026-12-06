// The store on a machine of your own (server.mjs), checked as a deployed store is: it starts on a free port, in memory
// and then on a SQLite file, and verify.mjs runs every check against it, tokens included.
//   node tests/server.mjs
import { spawn } from 'node:child_process'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
const here = path.dirname(fileURLToPath(import.meta.url)), root = path.join(here, '..');
const { createStore } = await import(path.join(root, 'server.mjs'));
const env = { TOKEN_SECRET: crypto.randomBytes(24).toString('hex'), ADMIN_SECRET: crypto.randomBytes(16).toString('hex') };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'persistable-server-'));
let failed = 0;
for (const [what, db] of [['in memory', undefined], ['on a SQLite file', path.join(dir, 'store.db')]]) {
  const store = await createStore({ env, db }), at = await store.listen(0, '127.0.0.1');
  const out = await new Promise(done => {
    const p = spawn(process.execPath, [path.join(root, 'verify.mjs'), 'http://127.0.0.1:' + at.port], { env: Object.assign({}, process.env, { TOKEN_SECRET: env.TOKEN_SECRET }), stdio: ['ignore', 'pipe', 'pipe'] });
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
for (const [what, db] of [['in memory', undefined], ['on a SQLite file', path.join(dir, 'busy.db')]]) {
  const store = await createStore({ env, db, slow: true }), secret = 'busy-secret-' + 'z'.repeat(12);   // slow: reads wait a turn, so overlapping requests would show
  const post = (space, i) => store.fetch(new Request('http://store/v1/s/' + space + '/things', { method: 'POST', headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' }, body: JSON.stringify({ data: { i, pad: 'x'.repeat(i % 7 * 50) } }) }));
  const answers = await Promise.all(Array.from({ length: 200 }, (_, i) => post(i % 2 ? 'busy-a' : 'busy-b', i)));
  const bad = answers.filter(r => r.status !== 201).length, problems = [];
  if (bad) problems.push(bad + ' writes refused');
  for (const space of ['busy-a', 'busy-b']) {
    const kept = store.dump(space), objects = Object.keys(kept).filter(k => k.startsWith('o:things:'));
    const sum = objects.reduce((n, k) => n + new TextEncoder().encode(JSON.stringify(kept[k])).length, 0);
    if (kept['n:things'] !== objects.length || objects.length !== 100) problems.push(space + ': ' + objects.length + ' objects, counter says ' + kept['n:things']);
    if (kept['b:things'] !== sum) problems.push(space + ': ' + sum + ' bytes, counter says ' + kept['b:things']);
  }
  await store.close();
  if (problems.length) { failed++; console.log('  FAIL ' + what + ', 200 writes at once: ' + problems.join('; ')); }
  else console.log('  ok   ' + what + ', 200 writes at once to two spaces: every one kept, and the counters agree');
}
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? '\n' + failed + ' check(s) failed.' : '\nAll server checks passed.');
process.exit(failed ? 1 : 0);
