// stores/google.mjs signs in as Google's client libraries do: each kind of credentials file, against a stand-in for
// Google's token endpoints. node tests/google.mjs
import http from 'node:http'; import crypto from 'node:crypto'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { googleToken } from '../stores/google.mjs';

let failed = 0;
const check = async (name, f) => { try { await f(); console.log('  ok   ' + name); } catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message); } };
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const seen = [];
const server = http.createServer((req, res) => {
  let body = ''; req.on('data', d => { body += d; });
  req.on('end', () => {
    const send = (s, j) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(j)); };
    seen.push(req.url);
    if (req.url === '/token') {
      const f = new URLSearchParams(body);
      if (f.get('grant_type') === 'refresh_token') return f.get('refresh_token') === 'good-refresh' && f.get('client_secret') === 'cs' ? send(200, { access_token: 'user-token', expires_in: 3600 }) : send(400, { error: 'invalid_grant' });
      const [h, p, sig] = f.get('assertion').split('.');
      if (!crypto.verify('RSA-SHA256', Buffer.from(h + '.' + p), publicKey, Buffer.from(sig, 'base64url'))) return send(400, { error: 'invalid_grant' });
      return send(200, { access_token: 'sa-token:' + JSON.parse(Buffer.from(p, 'base64url')).scope, expires_in: 3600 });
    }
    if (req.url === '/v1/projects/-/serviceAccounts/svc@x.iam.gserviceaccount.com:generateAccessToken') {
      if (req.headers.authorization !== 'Bearer user-token') return send(403, { error: { message: 'Permission iam.serviceAccounts.getAccessToken denied' } });
      return send(200, { accessToken: 'as-svc:' + JSON.parse(body).scope.join(' '), expireTime: new Date(Date.now() + 3600000).toISOString() });
    }
    send(404, {});
  });
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const at = 'http://127.0.0.1:' + server.address().port, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-google-'));
const file = (name, o) => { const f = path.join(dir, name); fs.writeFileSync(f, JSON.stringify(o)); return f; };
const user = { type: 'authorized_user', client_id: 'ci', client_secret: 'cs', refresh_token: 'good-refresh', token_uri: at + '/token' };
const scopes = ['https://www.googleapis.com/auth/spreadsheets'];

await check('a service account key file: a signed assertion, with the scopes asked for', async () => {
  const t = await googleToken(scopes, { GOOGLE_APPLICATION_CREDENTIALS: file('sa.json', { type: 'service_account', client_email: 'svc@x', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), private_key_id: 'k1', token_uri: at + '/token' }) })();
  if (t !== 'sa-token:' + scopes[0]) throw new Error(t);
});
await check('a saved sign-in (authorized_user)', async () => {
  const t = await googleToken(scopes, { GOOGLE_APPLICATION_CREDENTIALS: file('user.json', user) })();
  if (t !== 'user-token') throw new Error(t);
});
await check('impersonating a service account: your sign-in, then a token as the service account, with the scopes asked for', async () => {
  const t = await googleToken(scopes, { GOOGLE_APPLICATION_CREDENTIALS: file('imp.json', { type: 'impersonated_service_account', service_account_impersonation_url: at + '/v1/projects/-/serviceAccounts/svc@x.iam.gserviceaccount.com:generateAccessToken', source_credentials: user, delegates: [] }) })();
  if (t !== 'as-svc:' + scopes[0]) throw new Error(t);
});
await check('without the right to act as the service account, the error says which role is missing', async () => {
  let e = null; try { await googleToken(scopes, { GOOGLE_APPLICATION_CREDENTIALS: file('imp2.json', { type: 'impersonated_service_account', service_account_impersonation_url: at + '/v1/projects/-/serviceAccounts/svc@x.iam.gserviceaccount.com:generateAccessToken', source_credentials: Object.assign({}, user, { refresh_token: 'good-refresh', client_secret: 'cs' }), delegates: [] }) })(); } catch (x) { e = x; }
  if (e) throw new Error('refused with the right sign-in: ' + e.message);
  let e2 = null; try { await googleToken(scopes, { GOOGLE_APPLICATION_CREDENTIALS: file('imp3.json', { type: 'impersonated_service_account', service_account_impersonation_url: at + '/v1/projects/-/serviceAccounts/other@x.iam.gserviceaccount.com:generateAccessToken', source_credentials: user }) })(); } catch (x) { e2 = x; }
  if (!e2 || !/404|Token Creator/.test(e2.message)) throw new Error('no clear refusal: ' + (e2 && e2.message));
});
await check('the file gcloud writes is found without GOOGLE_APPLICATION_CREDENTIALS', async () => {
  const home = path.join(dir, 'home'); fs.mkdirSync(path.join(home, '.config', 'gcloud'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'gcloud', 'application_default_credentials.json'), JSON.stringify(user));
  const t = await googleToken(scopes, { HOME: home })();
  if (t !== 'user-token') throw new Error(t);
});
await check('a token is kept, not asked for again on every call', async () => {
  const get = googleToken(scopes, { GOOGLE_APPLICATION_CREDENTIALS: file('user2.json', user) }), before = seen.length;
  await get(); await get(); await get();
  if (seen.length - before !== 1) throw new Error((seen.length - before) + ' token requests for three calls');
});
server.close(); fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? '\n' + failed + ' check(s) failed.' : '\nAll Google sign-in checks passed.');
process.exit(failed ? 1 : 0);
