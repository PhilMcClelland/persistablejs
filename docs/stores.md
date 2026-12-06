# Stores

Persistable.js is one client and a choice of where the objects are kept. A page codes to the client; the store is one option.

```js
Persistable({ url })                                    // the Worker (worker.js), the default
Persistable({ store: 'supabase', url, apiKey })         // a Supabase project (stores/supabase.js, loaded after persistable.js)
Persistable({ store: 'session' })                       // this browser tab only (stores/session.js): nothing shared, nothing sent
Persistable({ store: myStore, … })                      // one of your own: a function, see below
```

## What every store does

This is the contract. A page written against it runs unchanged on every store, and `verify.mjs` checks each store against it (the session store has one person, so only the shape, the parent rules and the events apply; `tests/stores.mjs` checks it):

- Spaces, collections and objects shaped `{ id, owner, parent, created, updated, data, open }`. Every write moves `updated` on, even two in the same millisecond: the client compares by it.
- The one rule: only whoever created an object changes its `data` or deletes it; anyone changes `open`.
- Deleting an object deletes its children. An id cannot be used twice. A child needs a parent that exists.
- One person is a different `owner` in every space.
- A page on one site cannot use a space named after another site.
- The same limits: `data` 100 KB, `open` 8 KB, 32 levels deep, 2000 objects and 16 MB to a collection, 50 collections to a space. The Worker measures what it stores and Supabase what was sent, so the edge can differ by a few bytes.
- A refusal is an `Error` with `status` (400, 401, 403, 404, 409, 413; Supabase also answers 429, "try again", when a person or the store has written too much in a minute) and `detail`.
- The same ways in. No key: the space is named after the page's origin (or `space`), and the one rule holds. A key: a circle, which every store names the same way, after a hash of the key (`tests/circle.mjs` fixes the value for one key), so the name cannot be turned back into the key; inside it everyone is trusted. A token from the page's own site: the space and person it names; inside, everyone is trusted, as with a key (a token that only reads still only reads). Read keys were removed in 0.3.0 and are refused, never ignored.
- The same events. `subscribe` hands over each create, update and delete on every store. A store that pushes says what changed; for one that polls, and for any store after a break in the line, the client reads the collection again and works out what changed. `db.watch` is the low-level signal: it always gets the collection's name, and `what` only when the store said it.

## Where they differ

The session store is left out of the table: it keeps one tab's objects in `sessionStorage`, for starting before there is a backend or for a demo. One person, so no rule to enforce and nothing shared.

| | Worker | Supabase | Your own machine (`server.mjs`) |
| --- | --- | --- | --- |
| Where the data is | Your Cloudflare account | Your Postgres | A SQLite file on it, your Postgres (Cloud SQL, RDS, Neon…), your Firestore, or a Google Sheet |
| Setup | One deploy | A project, a setting and one SQL file | `node server.mjs`, behind HTTPS |
| A person is | A secret the browser makes up | An anonymous sign-in (with a token, none) | As the Worker |
| Changes arrive | Pushed, at once, with the object | Pushed, at once; the client fetches the object | As the Worker |
| Link keys | Yes | Yes | Yes |
| Tokens from your own site | Signed with a private key (ES256) or a shared secret (HS256) | A shared secret only (HS256): its SQL cannot check a signature | As the Worker |
| The owner's way in | `ADMIN_SECRET`, or an owner's token | An owner's token, or the SQL editor | As the Worker |
| Closing it to other websites | `ALLOW_ORIGINS` | Not available | `ALLOW_ORIGINS` |
| How many spaces | No limit | 200000 objects and 200 MB in all | The disk's, or the database's |
| Writes in a minute | No limit | 10 MB a person; past 100 MB in all, only light writers go on | 10 MB a client address (`PERSISTABLE_WRITES`); in a sheet, also under one change a second in all (Google's 60 writes a minute; through the Apps Script, about one a second) |
| Text it will not keep | None | A NUL character, or half of an emoji (a lone surrogate) | None |

Where a store cannot push (Supabase with Realtime off or out of connections), the client asks every few seconds instead: each change to a collection then costs one full read of it while someone subscribes, and arrives a few seconds late. That is the whole difference a page can notice.

## Writing a store

The aim is that the store does not matter: a page written for one runs unchanged on every other. A new store therefore does everything in "What every store does", including the ways in (keys and tokens) and telling the client what changed, preferably over a connection it keeps open. If its backend cannot do something, that belongs in the client for every store, not in a refusal from this one. `AGENTS.md`, "Working on this repo itself", has the full list.

A store is a function `(opt, kit) => store`. `opt` is what the page passed to `Persistable`. `kit` has `space`, `storage` (`getItem`, `setItem`), `fetch`, `random(n)` (hex of `n` random bytes), `mark(up)`, which the store calls with `true` when its backend answers (even with a refusal) and `false` when it does not, and `key()`, the circle's key or `null`. The client works out the key (the link, the address bar, `adopt`, `fresh`) the same for every store; a store that takes keys says `keys: true` and sends `kit.key()` with each request, and its backend names the circle from it (see "What every store does"). With a token, `kit.token` is the client's token handling (otherwise `null`): `kit.token.get()` gives the token in hand, or a new one from the site (`{ token, space, ... }`; use its `space`, not `kit.space`), and after each answer `kit.token.heard(t, status, refused)` says whether to ask once more with a new one (`get(t.token)`). It renews tokens before they run out and rests when the site or the store keeps refusing, the same for every store. A store that takes tokens says `token: true`, and gives `told: kit.token.get` and `says: kit.token.says`, so `db.ready()`, `db.space`, `db.readOnly` and `db.name` work.

The store returns:

```js
{
  me(),                       // -> Promise<{ id }>: the caller in this space
  list(name),                 // -> Promise<object[]>, oldest first
  get(name, id),              // -> Promise<object | null>
  create(name, body),         // body is { data, id?, parent?, open? } -> Promise<object>
  patch(name, id, parts),     // parts is { data?, open? }; a key set to null is removed -> Promise<object>
  remove(name, id),           // -> Promise
  // one of these two, or neither (then watch() does nothing):
  listen(ear),                // push: call ear.state(true|false) as the line comes and goes and ear.change(name, what) for each change; return a stop function
  pulse(),                    // -> Promise<{ [collection]: anything that differs when the collection has changed }>
  // optional: keys (true: this store sends kit.key()), token, told and says (with kit.token), readOnly
}
```

The client has already checked names and ids before it calls. Everything else is the store's to enforce, on the server: a rule kept only in the page is not kept. Reject with an `Error` that has `status` and `detail`.

To check one, add it to `verify.mjs` beside the two that are there and make it pass the shared checks. `stores/supabase.js` and `stores/supabase.sql` are the worked example.
