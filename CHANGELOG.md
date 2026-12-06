# Changelog

Every file says its version in its first line, and a page can ask the client with `Persistable.version`. A deployed store runs whatever `worker.js` it was deployed with. After pulling a change to `worker.js`, deploy again; copy `persistable.js` again when it changes.

## 0.10.0

`server.mjs` can keep its data in a Google Sheet with no Google Cloud project to set up. Pages, data and other stores are unchanged: nothing to redeploy unless you want it.

- A Google Sheet through an Apps Script: paste `stores/sheets-bridge.gs` into the sheet (Extensions > Apps Script), run `setup` once, deploy it as a web app, and run the server with `PERSISTABLE_DB=sheets-script://<deployment id>` and the secret `setup` writes to the log. No service account, no key and no Cloud console. Google asks to let the script see and change your spreadsheets (the Sheets API asks for all of them); its code opens only the sheet it lives in. Share that sheet as Viewer or Commenter: an Editor can read the secret and change the script. On a Google Workspace account, `sheets-script://<domain>/<deployment id>`. The sheet is laid out exactly as with `sheets://`, so it can move between the two. About 1 second a change (the API is about 0.4), lists from memory at once. A Google Workspace organisation may not allow web apps open to anyone outside it: there, use `sheets://`. See [docs/server.md](docs/server.md).
- Checks: every Sheets check in `tests/server.mjs` runs twice, through the API and through `sheets-bridge.gs` itself (run in a stand-in for Apps Script, `tests/fake-sheets.mjs`), with checks of its own for a wrong or missing secret and a script not deployed for anyone; `tests/golden.mjs --server --sheets --script` checks it keeps exactly what the Worker keeps, in CI. It also passed `verify.mjs` against a real sheet.

## 0.9.0

`server.mjs` keeps its data in two more places, for organisations on Google, and hands over cleanly on a rolling deploy. Pages, data and other stores are unchanged: nothing to redeploy unless you want the new storage.

- Firestore: `PERSISTABLE_DB=firestore://<project id>`. No package; on Google Cloud it signs in as the service's own account, elsewhere through `gcloud` (no key) or a key file. One process per database, held by a lease; a new process listens at once (503 until it holds the lease) and a stopped one lets go, so a Cloud Run deploy hands over in seconds. See [docs/server.md](docs/server.md).
- A Google Sheet: `PERSISTABLE_DB=sheets://<spreadsheet id>`, shared with the service account. A readable tab of one row per object; the sheet is kept in memory and each change is one call to Google (about one a second at most). See [docs/server.md](docs/server.md).
- Google sign-in as Google's own libraries do it (Application Default Credentials), including acting as a service account with no key: new Google Cloud organisations turn key files off. `server.mjs` now listens at once and answers 503 until its storage is ready, and lets go of it on SIGTERM.
- Checks: `tests/golden.mjs --server --firestore` (on the emulator) and `--sheets` (on a stand-in for the API, `tests/fake-sheets.mjs`) check both keep exactly what the Worker keeps, and `tests/server.mjs` runs `verify.mjs` against each, in CI. Both also passed `verify.mjs` against a real Firestore database and a real sheet.

## 0.8.0

The Worker lets go of listeners that have gone quiet, and the Supabase SQL is checked without a project. Pages, data and stores keep working. A script of your own that listens on `_watch` now has to send `ping` at least once a minute (persistable.js does, every 30 seconds). Deploy the Worker again.

- Checks: `stores/supabase.sql` itself now runs in CI, on Postgres with Supabase's few pieces stood in for (`tests/supabase-pg.mjs`), through every Supabase check in `verify.mjs`; before, only a JavaScript stand-in for it did. `verify.mjs` also checks that changes are pushed to a page that came with a token, and, on Supabase, that a message sent on the public channel of the same name never reaches a page.
- The Worker lets go of a listener it has not heard from for 75 seconds, as `server.mjs` does: a browser that vanished without closing (a laptop shut, a dropped network) no longer holds one of the space's 200 places. `persistable.js` pings every 30 seconds, so pages are unaffected; a script of your own that opens `_watch` must send `ping` at least once a minute. Nothing wakes a quiet space to do it: it is checked when there is a change to send or a listener asks for a place.

## 0.7.0

One model for who may change what: the one rule is enforced in an open space, which strangers reach; inside a space reached by a key or a token, everyone is trusted. Pages, data and deployed stores keep working; what changes is that people let in by your site's tokens can now change each other's objects, as people holding a key always could. Deploy the Worker again; on Supabase, re-run `stores/supabase.sql`.

- **Changed:** inside a space reached by token, everyone the site let in is trusted, as in a keyed space: anyone may change another person's `data` or delete their objects. Each object still records who made it (under the site's own name for them), for a page to show. One model: the one rule is enforced in an open space, which strangers reach; a key or a token means people you chose or your site let in, and inside it is manners. Still held to: a token that only reads cannot write, a token for one space reaches no other, and only the owner's token removes a space or clears a collection. Supabase: re-run `stores/supabase.sql`.
- `docs/access.md` starts from the three things a store sees (no key, a key, a token): who can reach the space, and which rule holds inside it.

## 0.6.0

Tokens signed with your own private key, which the store checks and cannot make. Existing tokens, pages and stores keep working as they are; a Supabase project should re-run `stores/supabase.sql` to get the clearer message.

- Tokens signed with a private key (ES256): the store holds only the public half, `TOKEN_PUBLIC_KEY` (one JWK, or `{"keys": [...]}` to change keys, matched by `kid`), so it can check a token and never make one. `newkey.mjs` makes the pair (the private key into a file only you can read); `token.mjs` and `newtoken.mjs` sign with the private key or, as before, the shared secret, and a store can take both while a site moves over (the same person is the same author either way). The store picks the key by its own settings, never by what the token says, and refuses keys a token brings (`jwk`, `jku`, `x5u`, `x5c`) and a `TOKEN_PUBLIC_KEY` that holds a private key. Worker and `server.mjs`; Supabase checks only the shared secret (its SQL cannot check a signature) and now says so when it is sent a signed token (re-run `stores/supabase.sql`). `tests/es256.mjs`; `verify.mjs` checks ES256 when given `TOKEN_PRIVATE_KEY`.
- A store that is named and not loaded is refused with the script tag to add (`stores/<name>.js`).

## 0.5.0

A store on a machine of your own, in SQLite or in the Postgres you already run, from the same rules as the Worker. Nothing a page sees changed: pages and deployed stores keep working as they are, and copying the new `persistable.js` only changes its version.

- The store's rules moved out of `worker.js` into `core.js`, written only against the web platform, so the same rules can run on other hosts; `worker.js` is now Cloudflare's part (the Durable Object, its storage and WebSockets) and imports it, and wrangler bundles the two. Nothing a page or a deployed store can see changes: `tests/golden.mjs` records exactly what the Worker keeps (each space's name, every key and value, every answer) and the split keeps it byte for byte.
- `server.mjs`: the store on a machine of your own (a NAS, a VPS, Fly.io, a laptop), for Node 22 with no packages: the same rules (`core.js`), the same addresses and WebSockets, kept in memory or in one SQLite file. `docs/server.md` says how to run it. `tests/golden.mjs --server` checks it keeps exactly what the Worker keeps, and `tests/server.mjs` runs every `verify.mjs` check against it and checks that a space's requests never overlap, that a listener dropping mid-connect cannot stop it, that quiet listeners are let go, that nobody hears of a write that failed, that a body too big is answered 413, and that a second process on one file is refused.
- `server.mjs` keeps its data in Postgres too: set `PERSISTABLE_DB` to a `postgres://` address (Cloud SQL, RDS, Neon, your own) and install postgres.js beside it. Any number of server processes can share one database: each request locks its space in the database, and changes reach listeners on every process (`pg_notify`, sent only once a write is kept). A busy space waits in its own queue and never holds the connection pool from other spaces (`PERSISTABLE_PG_POOL`, 4); if the listening connection drops, listeners are let go so pages reconnect and read again. `stores/postgres.mjs`; golden checks it keeps exactly what the Worker keeps, and CI runs every check against a real Postgres, two servers on one database included.
- `server.mjs` limits how much a client may write in a minute (10 MB unless `PERSISTABLE_WRITES` says otherwise), told apart by address (`TRUST_PROXY` = how many proxies in front of it add to `X-Forwarded-For`: 1 behind Caddy or on Cloud Run, 2 behind Google's load balancer); past that, 429.
- `server.mjs` runs a request through its storage as one call (a queue per space for memory and SQLite, a lock in the database for Postgres) and makes a space's rules afresh for each request.
- `tests/portable.mjs`: the rules (`core.js`) answer the same on Node, Deno and Bun; CI runs all three. `core.js` said Node 18+, which has no global `crypto`; it now says Node 20+.

## 0.4.1

Fixes from a review of 0.4.0. The client and the Supabase store; redeploying the Worker is not needed. Run the new `stores/supabase.sql` in Supabase projects for the two SQL fixes (pages work against either).

- `subscribe` no longer misses a change made between its first read and the live line coming up (on Supabase, the moment while the Realtime channel joins; and the first ask, where a store polls): the collection is read again once the line is up.
- A subscriber that passes only `onResync` hears "read it again" for every change again. Under 0.4.0's pushed changes on Supabase it heard nothing, so a page written that way stopped updating.
- The Supabase store gives up on a Realtime join that never answers (10 seconds) and asks instead.
- Supabase SQL: the owner checks refuse when either side is missing (`is distinct from`), and a token whose `exp` is too big for Postgres, or whose space holds `\u0000`, is refused with the Worker's status rather than a database error.
- Docs that still said Supabase had no keys or tokens, or polled, are corrected.

## 0.4.0

Supabase now does everything the Worker does: circles, tokens, the owner's wide deletes and live changes. To upgrade: redeploy `worker.js`, and run the new `stores/supabase.sql` in each Supabase project (pages on 0.3.0 keep working against it).

- `subscribe` hands over each create, update and delete on every store. When a store can say only that a collection changed (one that polls), or after a break in the line, the client reads the collection again and works out what changed. Before, it called `onResync`. A subscriber that passes only `onResync` is still told to read again; `onResync` otherwise means the read failed.
- Every write moves `updated` on, even several in the same millisecond (the Worker could repeat one before). `verify.mjs` checks it, and that a subscriber hears each change, on every store.
- `docs/stores.md`, "What every store does", is now the contract, including the ways in and the events.
- Supabase has circles (`key: 'link'`, or a fixed key), named as the Worker names them, so the same key is the same circle's name on both.
- Supabase takes tokens from your own site, checked by the same rules as the Worker; a page with a token does not sign in, so no anonymous user is made per visitor. Run the new `stores/supabase.sql` and set the secret (`stores/SUPABASE.md`, "Tokens"). Open spaces keep their people: each person's `owner` value is unchanged.
- Supabase: the owner's token clears a collection or removes a whole space (`persistable_clear`, which needs `all: true`), as on the Worker (`docs/admin.md`).
- Token handling (asking, renewing, resting when refused) now lives in the client and is shared by every store; `docs/stores.md` says how a store uses it.
- Supabase pushes changes over Realtime, at once, in place of asking every four seconds. Run the new `stores/supabase.sql`; a page on an older one, or where Realtime cannot be had, goes on asking, and says so once in the console. Pages on 0.3.0 keep working against the new SQL. The channel is private: only the database can send on it.
- A page with a key on a Supabase project still running an older `stores/supabase.sql` is refused, saying so: that file would ignore the key and keep the circle's data in the open space.
- `verify.mjs` checks circles and tokens on every store, including a table of bad tokens that each store must refuse with the same status.

## 0.3.0

Read keys are gone. A page that passed `read`, or an address that carries `?r=`, is now refused with a message saying so, not ignored: ignored, a page that relied on one would quietly put its visitors in the open space anyone can write to. Nothing else changes for what worked in 0.2.0; keyed circles (`key: 'link'`, a fixed key) are named exactly as before, so existing ones keep their data. Deploy `worker.js` again and copy `persistable.js` again.

- Removed: the client's `read` option and `db.readKey()`, the store's `?r=<read key>`, and `readkey.mjs`. `db.readOnly` stays: it is what a token that only reads (`read: true`) says.
- `tests/circle.mjs` (in place of `tests/readkey.mjs`) fixes how the Worker names a circle, a hash of its key, with a known value for one key, so the name cannot drift and a new store with circles has a value to match.
- `verify.mjs` checks that a store refuses `?r=`, so it tells a store still running an older `worker.js` from one that is current.
- `AGENTS.md`, "Working on this repo itself": the store must not matter to the page, and what that asks of every store.

## 0.2.0

One thing changes for what worked in 0.1.0: `token` in an address's query is now the store's own word, so a request that happened to carry `?token=…` is refused where it used to be ignored. The client never sent one. To use tokens, deploy `worker.js` again and copy `persistable.js` again. The Supabase files changed only in their version line; `stores/supabase.sql` need not be run again.

- Tokens: a site that already knows who its visitors are can vouch for them. Set `TOKEN_SECRET` on the Worker, have the site's server sign a token for each visitor it lets in (`token.mjs`), and give the client `token: () => fetch('/api/token').then(r => r.text())`. The token says which space the visitor is in and who they are. A space reached by token is separate from the same name reached any other way, and inside it the one rule holds: only an object's creator changes its `data` or deletes it. A token is a JWT signed with HS256, lasts an hour at most, and cannot be taken back. `read: true` makes one that only reads; `owner: true` makes the owner's (`newtoken.mjs` makes one from a terminal). The Worker only. `docs/access.md`, "A token from your own site".
- `await db.ready()`: resolves when the store can be asked. With a token it waits for the first one, and `db.space`, `db.readOnly` and `db.name` are then what the token says.
- A listener that came with a token hears nothing after the token runs out; the store closes it, with code 4001, when there is next something to send. The client opens the line again with a new token shortly before.
- `docs/patterns.md`, "One prototype, several audiences".

## 0.1.0

The first public version.

- One client, a choice of store: `Persistable({ url })` is the Cloudflare Worker, `Persistable({ store: 'supabase', url, apiKey })` a Supabase project (`stores/supabase.js`, `stores/supabase.sql`), `Persistable({ store: 'session' })` keeps one tab's objects in the browser (`stores/session.js`), and `store` also takes a function of your own (`docs/stores.md`). `verify.mjs` runs the same checks against the Worker and Supabase.
- Objects in collections in spaces, each with a `data` part its creator owns and an `open` part anyone may change; children by `parent`, deleted with it.
- `owner` is a fingerprint of the caller's secret keyed with a random value each space keeps: the same secret is a different `owner` in every space, and removing a space makes its people new.
- Keys: `key: 'link'` or a fixed key keeps a space among the people who hold it. `db.link()`, `db.adopt()`, `db.fresh()`. When the key in the address bar changes, the client reloads the page into that circle, so `location.href = db.fresh()` is enough.
- Read keys: `?r=<read key>` and the client's `read` option read a keyed space and cannot write to it. `readkey.mjs`, `db.readOnly`, `db.readKey()`.
- Changes pushed over one WebSocket per page: `db.watch()`, `collection.subscribe()`. An object over 8 KB is left out of what listeners are sent; `subscribe` fetches it, `watch` hears the change without `object`. A listener that sends anything is closed.
- `db.onStatus(fn)`: hears when the store stops and starts answering. While it is down the client asks again by itself, more slowly each time.
- Errors from the client carry `status` and `detail`. `collection.get(id)` gives `null` for an object that is not there. A collection name or id the store would refuse is refused by the client first.
- The default space is the page's origin; a page with no real site (a file, a sandboxed frame) uses `default`.
- `ALLOW_ORIGINS`: which websites may use the store.
- `ADMIN_SECRET`: the owner may delete anything, list a space's collections, clear one, and remove a space. The two wide deletes need `?all=1`.
- Addresses are strict: an empty part or a slash on the end is 404, and a method an address does not take is 405.
- Limits: `data` 100 KB and `open` 8 KB, in bytes as stored; each nested at most 32 deep; no `__proto__` keys; 16 MB and 2000 objects to a collection; 50 collections and 200 listeners to a space.
