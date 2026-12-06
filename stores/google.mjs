/*! Persistable.js 0.8.0 google · MIT · (c) 2026 Phil McClelland · https://github.com/PhilMcClelland/persistablejs */
/* Signing in to Google's APIs for stores/firestore.mjs and stores/sheets.mjs, with no package, the two standard ways:
     on Google Cloud (Cloud Run, a Compute Engine VM, GKE)   the service account the service runs as, from the metadata
                                                           server. Nothing to keep: the recommended way.
     anywhere else                                         GOOGLE_APPLICATION_CREDENTIALS names a service account's key
                                                           file (JSON). It is a secret: keep it outside the repository,
                                                           readable only by the server (chmod 600).
   A token is kept until a minute before it runs out. */
import fs from 'node:fs';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

/* A request to Google, answered as { status, json }. node:http, not fetch: fetch reads Date.now() as it finishes a
   body, and the rules' clock is Date.now() (tests set it, and a store's own requests must not move it). */
export function request(method, url, { headers = {}, body } = {}) {
  return new Promise((done, fail) => {
    const u = new URL(url), text = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const h = Object.assign({}, headers); if (text !== undefined) h['Content-Length'] = Buffer.byteLength(text);
    const r = (u.protocol === 'https:' ? https : http).request(u, { method, headers: h }, res => {
      const parts = []; res.on('data', d => parts.push(d));
      res.on('end', () => { const t = Buffer.concat(parts).toString('utf8'); let json = null; try { json = t ? JSON.parse(t) : null; } catch (_) { json = null; } done({ status: res.statusCode, json }); });
      res.on('error', fail);
    });
    r.on('error', fail); r.setTimeout(60000, () => r.destroy(new Error('no answer from ' + u.host + ' in 60 seconds')));
    if (text !== undefined) r.write(text); r.end();
  });
}

export const clock = () => Math.floor(performance.timeOrigin + performance.now());   // never Date.now(): see request()
const b64 = v => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

export function googleToken(scopes, env = process.env) {
  let kept = null;
  const file = env.GOOGLE_APPLICATION_CREDENTIALS;
  async function fresh() {
    if (file) {
      let key;
      try { key = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error('persistable: cannot read the key file in GOOGLE_APPLICATION_CREDENTIALS: ' + e.message); }
      if (key.type !== 'service_account' || !key.private_key || !key.client_email) throw new Error('persistable: GOOGLE_APPLICATION_CREDENTIALS is not a service account key file');
      const now = Math.floor(clock() / 1000), aud = key.token_uri || 'https://oauth2.googleapis.com/token';
      const top = b64({ alg: 'RS256', typ: 'JWT', kid: key.private_key_id }) + '.' + b64({ iss: key.client_email, scope: scopes.join(' '), aud, iat: now, exp: now + 3600 });
      const assertion = top + '.' + crypto.sign('RSA-SHA256', Buffer.from(top), key.private_key).toString('base64url');
      const r = await request('POST', aud, { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString() });
      const t = r.json || {};
      if (r.status !== 200 || !t.access_token) throw new Error('persistable: Google refused the service account key (' + r.status + '): ' + (t.error_description || t.error || ''));
      return { token: t.access_token, until: clock() + (t.expires_in - 60) * 1000 };
    }
    const at = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token?scopes=' + encodeURIComponent(scopes.join(','));
    let r;
    try { r = await request('GET', at, { headers: { 'Metadata-Flavor': 'Google' } }); } catch (_) {
      throw new Error('persistable: no Google sign-in: not on Google Cloud (no metadata server), and GOOGLE_APPLICATION_CREDENTIALS is not set');
    }
    const t = r.json || {};
    if (r.status !== 200 || !t.access_token) throw new Error('persistable: the metadata server gave no token (' + r.status + ')');
    return { token: t.access_token, until: clock() + (t.expires_in - 60) * 1000 };
  }
  return async () => {
    if (!kept || kept.until <= clock()) kept = await fresh();
    return kept.token;
  };
}
