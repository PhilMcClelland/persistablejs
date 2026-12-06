/*! Persistable.js 0.10.0 google · MIT · (c) 2026 Phil McClelland · https://github.com/PhilMcClelland/persistablejs */
/* Signing in to Google's APIs for stores/firestore.mjs and stores/sheets.mjs, with no package, as Google's own client
   libraries do (Application Default Credentials), looking in this order:
     1. GOOGLE_APPLICATION_CREDENTIALS, naming a credentials file (JSON)
     2. the file gcloud writes: ~/.config/gcloud/application_default_credentials.json (%APPDATA%\gcloud\ on Windows)
     3. the metadata server, on Google Cloud (Cloud Run, a Compute Engine VM, GKE): the service account the service
        runs as. Nothing to keep: the recommended way there.
   A credentials file is one of:
     impersonated_service_account   gcloud auth application-default login --impersonate-service-account=<its email>
                                    You sign in as yourself, and act as the service account (you need the Service
                                    Account Token Creator role on it). No long-lived key: the way off Google Cloud,
                                    and the only one where key files are turned off (new organisations, by default).
     service_account                a service account's key file
     authorized_user                gcloud auth application-default login: your own account. Firestore only; a sheet
                                    needs a scope this sign-in does not ask for.
   Each holds a secret: keep it outside the repository, readable only by the server (chmod 600).
   A token is kept until a minute before it runs out. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

/* A request to Google, answered as { status, json, headers }. node:http, not fetch: fetch reads Date.now() as it finishes a
   body, and the rules' clock is Date.now() (tests set it, and a store's own requests must not move it). */
export function request(method, url, { headers = {}, body } = {}) {
  return new Promise((done, fail) => {
    const u = new URL(url), text = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const h = Object.assign({}, headers); if (text !== undefined) h['Content-Length'] = Buffer.byteLength(text);
    const r = (u.protocol === 'https:' ? https : http).request(u, { method, headers: h }, res => {
      const parts = []; res.on('data', d => parts.push(d));
      res.on('end', () => { const t = Buffer.concat(parts).toString('utf8'); let json = null; try { json = t ? JSON.parse(t) : null; } catch (_) { json = null; } done({ status: res.statusCode, json, headers: res.headers }); });
      res.on('error', fail);
    });
    r.on('error', fail); r.setTimeout(60000, () => r.destroy(new Error('no answer from ' + u.host + ' in 60 seconds')));
    if (text !== undefined) r.write(text); r.end();
  });
}

export const clock = () => Math.floor(performance.timeOrigin + performance.now());   // never Date.now(): see request()
const b64 = v => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

const form = o => ({ headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString() });
const until = t => clock() + (t.expires_in - 60) * 1000;

/* a token from what a credentials file holds */
async function fromFile(key, scopes) {
  if (key.type === 'service_account') {
    if (!key.private_key || !key.client_email) throw new Error('persistable: the service account key file has no private key or email');
    const now = Math.floor(clock() / 1000), aud = key.token_uri || 'https://oauth2.googleapis.com/token';
    const top = b64({ alg: 'RS256', typ: 'JWT', kid: key.private_key_id }) + '.' + b64({ iss: key.client_email, scope: scopes.join(' '), aud, iat: now, exp: now + 3600 });
    const assertion = top + '.' + crypto.sign('RSA-SHA256', Buffer.from(top), key.private_key).toString('base64url');
    const r = await request('POST', aud, form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion })), t = r.json || {};
    if (r.status !== 200 || !t.access_token) throw new Error('persistable: Google refused the service account key (' + r.status + '): ' + (t.error_description || t.error || ''));
    return { token: t.access_token, until: until(t) };
  }
  if (key.type === 'authorized_user') {
    const r = await request('POST', key.token_uri || 'https://oauth2.googleapis.com/token', form({ grant_type: 'refresh_token', client_id: key.client_id, client_secret: key.client_secret, refresh_token: key.refresh_token })), t = r.json || {};
    if (r.status !== 200 || !t.access_token) throw new Error('persistable: Google refused the saved sign-in (' + r.status + '): ' + (t.error_description || t.error || '') + '; sign in again with gcloud auth application-default login');
    return { token: t.access_token, until: until(t) };
  }
  if (key.type === 'impersonated_service_account') {
    if (!key.source_credentials || !key.service_account_impersonation_url) throw new Error('persistable: the impersonation file is missing its source sign-in or service account');
    const source = await fromFile(key.source_credentials, ['https://www.googleapis.com/auth/cloud-platform']);
    const r = await request('POST', key.service_account_impersonation_url, { headers: { Authorization: 'Bearer ' + source.token, 'Content-Type': 'application/json' }, body: { scope: scopes, delegates: key.delegates || [], lifetime: '3600s' } }), t = r.json || {};
    if (r.status !== 200 || !t.accessToken) throw new Error('persistable: Google would not let you act as the service account (' + r.status + '): ' + ((t.error && t.error.message) || '') + (r.status === 403 ? ' (give your account the Service Account Token Creator role on it)' : ''));
    return { token: t.accessToken, until: Math.min(Date.parse(t.expireTime) || Infinity, clock() + 3600000) - 60000 };
  }
  throw new Error('persistable: a Google credentials file of type ' + JSON.stringify(key.type) + ' is not one this reads (service_account, authorized_user, impersonated_service_account)');
}

export function googleToken(scopes, env = process.env) {
  let kept = null;
  const home = env.HOME || env.USERPROFILE || '';
  const known = env.APPDATA ? path.join(env.APPDATA, 'gcloud', 'application_default_credentials.json') : path.join(home, '.config', 'gcloud', 'application_default_credentials.json');
  const file = env.GOOGLE_APPLICATION_CREDENTIALS || (home && fs.existsSync(known) ? known : null);
  async function fresh() {
    if (file) {
      let key;
      try { key = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error('persistable: cannot read the Google credentials file ' + file + ': ' + e.message); }
      return fromFile(key, scopes);
    }
    const at = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token?scopes=' + encodeURIComponent(scopes.join(','));
    let r;
    try { r = await request('GET', at, { headers: { 'Metadata-Flavor': 'Google' } }); } catch (_) {
      throw new Error('persistable: no Google sign-in: not on Google Cloud (no metadata server), GOOGLE_APPLICATION_CREDENTIALS is not set, and gcloud has saved none (gcloud auth application-default login --impersonate-service-account=<email>)');
    }
    const t = r.json || {};
    if (r.status !== 200 || !t.access_token) throw new Error('persistable: the metadata server gave no token (' + r.status + ')');
    return { token: t.access_token, until: until(t) };
  }
  return async () => {
    if (!kept || kept.until <= clock()) kept = await fresh();
    return kept.token;
  };
}
