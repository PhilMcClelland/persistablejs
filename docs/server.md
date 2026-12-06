# The store on a machine of your own

`server.mjs` is the same store as the Worker, for a machine you already have: a home server or NAS, a small VPS, Fly.io or Render, or your laptop while you build. It runs the same rules (`core.js`) and answers the same addresses, so a page uses it exactly as it uses the Worker, with `Persistable({ url: 'https://your-host' })`, and `verify.mjs` checks it the same way. It needs Node 22.13 or later (for its built-in SQLite) and nothing else: no packages, no build. Node prints a warning that SQLite is experimental when the file is first opened; that is Node's label for the module, not a fault.

```sh
node server.mjs                                    # in memory: gone when it stops (for trying it out)
PERSISTABLE_DB=./persistable.db node server.mjs    # kept in one SQLite file
PERSISTABLE_DB=postgres://… node server.mjs        # kept in Postgres (below)
```

It listens on `127.0.0.1:8787`. Set `PORT`, and `HOST=0.0.0.0` to be reached from other machines. `TOKEN_SECRET`, `ADMIN_SECRET` and `ALLOW_ORIGINS` work as on the Worker (`SETUP.md`, `docs/access.md`); keep them in an env file and load it (`set -a; . ./.env; set +a`), never on the command line.

**Postgres.** If the organisation already runs Postgres (Cloud SQL, RDS, Neon, Azure, its own), keep the data there: set `PERSISTABLE_DB` to its address and install the one package this needs beside `server.mjs`, `npm install postgres` (memory and SQLite need none). The address carries a password, so keep it in the env file with the other settings. It makes a schema of its own, `persistable_kv`, with one table, and touches nothing else. Unlike a SQLite file, one database can be shared by any number of server processes (several machines on Cloud Run or Fly, or a restart overlapping the old process): each request takes a lock on its space in the database, and a change made through one process reaches listeners on all of them. Give the database user rights to create that schema the first time, or create it yourself first. Back it up as you back up the rest of the database.

**Writing too much.** A client may send at most 10 MB of writes a minute (`PERSISTABLE_WRITES`, in MB; `0` turns it off), and past that is told to wait (429). Clients are told apart by address, since a person is only a secret anyone can make more of. Behind a proxy every request seems to come from the proxy, so set `TRUST_PROXY=1` there and the address the proxy passes on (`X-Forwarded-For`) is used. With several processes, each counts its own minute.

**HTTPS.** Pages on `https://` cannot reach a store on plain `http://`, and every request carries a secret, so put it behind something that speaks HTTPS: Caddy (`reverse_proxy 127.0.0.1:8787`), a Cloudflare or Tailscale tunnel, or your host's own proxy. The proxy must pass WebSockets through (Caddy does by default).

**Keeping it running.** Any process manager will do: a systemd unit, `pm2` (not in cluster mode), or your platform's own. Run one process per database file: a space's requests wait for each other inside one process, so two on one file could tear a space's counts. A second process on a file in use is refused at start. On Fly.io that means one machine with a volume for the file; on Render, a persistent disk (without one the file goes with each deploy).

**Backups.** Everything is in the one file (with its `-wal` beside it while running, and a small `.lock` file that keeps a second process out). `sqlite3 persistable.db ".backup copy.db"` takes a consistent copy while it runs.

**How it differs from the Worker.** Nothing a page can see: `tests/golden.mjs --server` checks that it keeps exactly what the Worker keeps, key for key, and `tests/server.mjs` runs every `verify.mjs` check against it, in memory and on SQLite. It also looks after what a long-running process has to: it lets go of a listener it has heard nothing from for 75 seconds (`persistable.js` pings every 30; a script of your own that opens `_watch` must send `ping` at least once a minute), tells listeners of a change only once it is kept, and answers a body that is too big instead of dropping it (`tests/server.mjs` checks each). What you take on is the rest of what Cloudflare would have done: keeping the machine up, HTTPS, backups, and, past the write limit above, a limit on how many requests anyone may send (put one in the proxy if the address is public).
