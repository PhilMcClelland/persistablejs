// Makes the key pair for tokens signed with ES256 (token.mjs): a private key for your server and its public half for
// the store. The private key goes into a file only you can read; the public key is printed, to set on the store.
//   node newkey.mjs ~/.config/mysite/token-key.json
// Then:
//   your server   TOKEN_PRIVATE_KEY = the contents of that file (an env file or a secret store; never in the repo)
//   the store     TOKEN_PUBLIC_KEY  = what this prints (`npx wrangler@4 secret put TOKEN_PUBLIC_KEY` on the Worker)
// Changing keys: make a new pair, set the store's TOKEN_PUBLIC_KEY to {"keys": [old, new]}, move your server to the new
// private key, and once the last old token has run out (an hour at most), drop the old key from the store.
// Each key is named (kid) by its RFC 7638 thumbprint, so tokens say which key made them.
import fs from 'node:fs'; import { webcrypto as crypto } from 'node:crypto';

const file = process.argv[2];
if (!file || process.argv.length > 3) { console.error('usage: node newkey.mjs <file for the private key>'); process.exit(2); }
if (fs.existsSync(file)) { console.error('newkey: ' + file + ' is there already; this never writes over a key'); process.exit(1); }
const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const priv = await crypto.subtle.exportKey('jwk', pair.privateKey);
/* RFC 7638: the SHA-256 of the key's required members, in this order, with nothing else */
const thumb = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify({ crv: priv.crv, kty: priv.kty, x: priv.x, y: priv.y })))).toString('base64url');
const kid = thumb.slice(0, 16);
fs.writeFileSync(file, JSON.stringify({ kty: 'EC', crv: 'P-256', x: priv.x, y: priv.y, d: priv.d, kid, alg: 'ES256' }) + '\n', { mode: 0o600, flag: 'wx' });
console.error('newkey: the private key is in ' + file + ' (only you can read it). The store\'s TOKEN_PUBLIC_KEY:');
console.log(JSON.stringify({ kty: 'EC', crv: 'P-256', x: priv.x, y: priv.y, kid, alg: 'ES256', use: 'sig' }));
