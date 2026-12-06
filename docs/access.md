# Who can get in

The one rule first. Each object has two parts: `data`, which only its creator can change, and `open`, which anyone can. A comment's words are the author's; its "resolved" tick is everyone's. Deleting an object deletes the objects created with it as `parent`. What goes inside `data` and `open` is yours to decide; the store never looks.

The store has no accounts. What it sees is one of three things, and that decides who can reach a space and which rule holds inside it:

| The page passes | Who can reach the space | Inside |
| --- | --- | --- |
| Nothing (the default) | Anyone who knows the store's address and the space's name | The one rule, enforced: only an object's creator changes its `data` or deletes it |
| A key | Only whoever has the key | Everyone is trusted: anyone may change or delete anything |
| A token from your own site | Only the visitors your site's server vouches for, each in the space it names | Everyone is trusted, as with a key (a token that only reads still only reads) |

The line around a space is always hard: without the key or the token, the store gives you a different, empty space. Inside, an open space is for strangers, so the rule is enforced; a key or a token is for people you chose or your site let in, so it is manners. Each object records who made it either way, for a page to show.

### No key

`Persistable({ url })`. Anyone who finds the store's address can read a space and add to it; the space is named after the page's address unless you name it. The one rule is the only protection: nobody can change someone else's words.

A page behind a sign-in with no key is still this case. The sign-in guards the page, not the data: the store answers anyone who asks for that space by name, without loading the page. To keep the data behind the sign-in too, give the page a key.

### A key

Everyone who has the key is in the same space, a circle, and anyone without it reaches a different, empty one. The store keeps no list of keys or members. Inside, everyone is trusted: anyone may change or delete anything, the way colleagues can in a shared document. Each object still records who created it, so an app can show authors and offer "edit" only on your own. That is manners, not enforcement: someone calling the store directly can change anything in the circle.

A key keeps strangers out; it does not make the data private. Anyone given it can pass it on, and nobody can be removed without starting a new circle. To the store a key is a key wherever it came from; there are two places to keep one:

- **In the link.** `Persistable({ url, key: 'link' })`. For sharing with people you send a link to. The prototype's link carries a random key after the `#`, the part of an address a browser never sends to the page's own server. The client does send the key to your store with every request, which is how the store finds the circle, so it is in the store's request logs and in anything else that logs the addresses a browser asks for; it sits in the address bar and the browser's history; and any other script on the page can read it. Treat the link as the key it is. The first person to open the page with no key starts a circle, and their address bar becomes the link to share (`db.link()` returns it too).

  A browser comes back to the first circle it held. For a browser that already holds one, someone else's link is followed for that visit only, so opening it cannot cut a person off from their own data; call `db.adopt()` (behind a "stay in this one" button, say) to keep the new circle instead. A browser that holds none keeps the first it is given: someone whose first visit is through your link is in your circle from then on, link or no link. To shut people out, call `db.fresh()`: it makes a new, empty circle, remembers it and returns its link to share. `location.href = db.fresh()` moves the page there: when the address comes to carry the key this browser now keeps, the client reloads the page, which starts again in the new circle. Someone else's link clicked or pasted into the same tab does nothing, so a link cannot throw away what is on the page; open it in a new tab. Nobody can be removed from the old one.
- **In the page.** `Persistable({ url, key: '<16 or more letters and digits>' })`. For a page that sits behind a sign-in or a password (your company's, or your host's): only the people let in can read the page's source, so only they have the key. On a public page a key in the source protects nothing.

### A token

`Persistable({ url, token: () => fetch('/api/token').then(r => r.text()) })`. For a page on a site that already knows who its visitors are: a sign-in, a password for each client, anything its server checks. The server vouches for each visitor, and the store takes its word for which space they are in and who they are, so several audiences can use one prototype without seeing each other's data, under the names your site has for them. It is the only way in that needs code on a server, so it is not for a page on a static host. The rest of it is under "A token from your own site", below.

## A token from your own site

Use it when one prototype goes in front of several audiences who should not see each other's data, or when the people using it should appear under the names your site already has for them.

**Once, for the store.** Make a key pair: `node newkey.mjs .env.token-key` writes the private key to that file (only you can read it; git ignores `.env.*`) and prints the public half. Set the public half on the store as `TOKEN_PUBLIC_KEY` (on the Worker, `node newkey.mjs .env.token-key | npx wrangler@4 secret put TOKEN_PUBLIC_KEY` does both at once), and give your site's server the private key, the file's contents, as a secret of its own, `TOKEN_PRIVATE_KEY`. The store can then check a token and never make one: a leak of the store's settings lets nobody in. This is ES256, the standard JWT signature, so any JWT library can make the tokens too.

The other way is a shared secret (HS256), and it is the only way on Supabase, whose SQL can check an HMAC and not a signature: make a random secret of 32 characters or more (`openssl rand -hex 32`), keep it in an env file that git ignores, and set it on the store as `TOKEN_SECRET` (on the Worker with `npx wrangler@4 secret put TOKEN_SECRET`, on Supabase as in [stores/SUPABASE.md](../stores/SUPABASE.md#tokens)), and give the same value to your site's server. Make it a new one, used for nothing else. A store can take both at once, which is how a site moves from one to the other: the same `person` is the same author either way. A store with neither refuses every token.

**Changing keys.** Make a new pair, set `TOKEN_PUBLIC_KEY` to both public keys as `{"keys": [old, new]}`, move your server to the new private key, and once the last old token has run out (an hour at most), set it to the new one alone. Each key carries a `kid`, and each token says which key made it.

**On your server.** Add one address that answers with a token, after your own check that the visitor is let in. Copy [`token.mjs`](../token.mjs) next to your server's code; it is one ES module that runs in a Cloudflare Worker and in Node 20 or later, imports nothing, and reads no arguments or environment, so it can be bundled:

```js
import { tokenResponse } from './token.mjs';

// inside your request handler, for GET /api/token
const visitor = await whoIsThis(request);          // your own check: a session cookie, say
if (!visitor) return new Response('sign in first', { status: 401 });
return tokenResponse(env.TOKEN_PRIVATE_KEY, {      // or env.TOKEN_SECRET
  space: 'review/' + visitor.groupId,              // which set of data
  person: visitor.id,                              // who this one visitor is
  name: visitor.name                               // optional: a name to show
});
```

**In the page.** Pass the client a function that fetches from that address, and nothing else about access:

```js
const db = Persistable({ url: '<store address>', token: () => fetch('/api/token').then(r => r.ok ? r.text() : Promise.reject(Object.assign(new Error('not let in'), { status: r.status }))) });
await db.ready();                                  // the first token is in: db.space and db.readOnly are known
const me = await db.me();                          // { id, name }; db.name has the name too, with no call to the store
```

The client asks for a token when it first needs one and again shortly before each runs out. If the function fails, calls reject with its error, so a page can tell "not let in" from a store that is down; the client then asks your server again less and less often, up to once a minute. A token already in hand goes on being used for as long as it is good.

**What to put in a token.**

- `space`: one per audience. Use an id of yours that never changes, not a label somebody may rename: a new name is a new, empty space. The name need not be secret, since nothing reaches the space without a token, so it can be worked out from your own records each time and kept nowhere.
- `person`: one value for each person: an account id, or an id your server keeps in a cookie for each browser. Never the group's. Everyone who shares a `person` is one author to the store and can change or delete each other's objects. The store keeps a fingerprint of it, not the value: readers see an `owner` of 32 hex digits.
- `name`: optional, up to 80 characters, and only passed through to the page. The store does not keep it or check what a page writes into an object, so a name stored inside an object's `data` is still its author's own claim.
- `read: true`: this visitor reads and listens, and the store refuses anything else.
- `seconds`: how long it lasts, from 60 to 3600; 600 unless set. The store refuses a token good for more than an hour, and one that has run out, by its own clock. It allows a minute over the hour and nothing past the end, so keep your server's clock right, and stay off the two ends of the range if you cannot.

**What it gives you.**

- A space reached by token is its own. The same name with no token, or with a key, is a different and separate space, so nobody gets in by guessing a name, and one audience cannot ask for another's.
- Inside, everyone the site let in is trusted, as in a keyed space: anyone may change or delete anything. Each object records who made it, under the site's own name for them, so a page can show authors and offer "edit" only on your own; that is manners, not enforcement. What the site said is still held to: a token that only reads cannot write, a token for one space reaches no other, and only the owner's token removes a space or clears a collection.
- Access ends by itself. Stop handing someone tokens (they signed out, the password changed) and the last one they hold stops working within its `seconds`. There is nothing to rotate and no data to move. There is also no way to end one sooner, which is why they are short.

**What it does not.**

- It cannot tell whether your server put the right space in a token. The store checks that the token is yours, not that it is right: a mistake there puts a visitor in another audience's data.
- Whoever holds the private key (or `TOKEN_SECRET`) can make a token for any space in the store. Keep it where you keep other server secrets. Sites that should not be able to reach each other's data need a store each.
- The data is no more private than before. A token keeps other audiences and strangers out; everyone let into a space reads all of it.
- Limits are still per space and per store, not per audience you care about more.

**Rules for your token address.** Check the visitor first, every time. Answer only to your own pages (same site; no `Access-Control-Allow-Origin`). Never let any cache keep the answer: `tokenResponse` sets `Cache-Control: no-store, private`, and if you build the answer another way, set it yourself, or one visitor's token is served to the next.

**From another language.** A token is a JWT signed with ES256 and your private key (with the key's `kid` in its header), or with HS256 and your `TOKEN_SECRET`, with the claims `space`, `sub` (the person), `exp` (seconds since 1970, at most an hour ahead), `iat` (when it was made), and optionally `name`, `read` and `owner`. Any JWT library makes one. The store does not need `iat`, but send it: the page uses it to know how long the token is good for without trusting the visitor's clock. An ES256 signature is the two numbers r and s, 32 bytes each, as JWT libraries write it; Node's own `crypto.sign` writes DER unless given `dsaEncoding: 'ieee-p1363'`, and a DER signature is refused. The store reads ES256 and HS256 and nothing else, and never a key or key address (`jwk`, `jku`, `x5u`, `x5c`) a token brings with it.

**Tidying up.** Your own script reaches a token's space with the owner's token; see [admin.md](admin.md).

Removing what a stranger added, and the limits on a space, are in [admin.md](admin.md).
