/*! Persistable.js 0.10.0 store · MIT · (c) 2026 Phil McClelland · https://github.com/PhilMcClelland/persistablejs */
/* Persistable.js: a small JSON object store for prototypes, for a Cloudflare Worker. The rules are in core.js, which
   this file imports (wrangler bundles the two); this file is Cloudflare's part: a Durable Object per space, its
   storage, and its sleeping WebSockets.
   Deploy it once to your own account (see SETUP.md) and any number of prototypes can keep shared data in it
   with a script tag and no API keys. There is nothing to keep running: the Worker sleeps when nobody is using it.

   Shape. Data is split into spaces (by default one per prototype address). A space holds collections; a collection
   holds objects:
     { id, owner, parent, created, updated, data: {…}, open: {…} }
   `data` can be changed only by whoever created the object; `open` can be changed by anyone. That one rule covers
   most prototypes: a comment's words are the author's, its "resolved" tick is everyone's.
   Deleting an object deletes the objects that name it as `parent`.

   Who is who. Each browser sends a random secret it made up; the store only ever keeps a fingerprint of it, as
   `owner`. The fingerprint is keyed with a random value each space makes up once and keeps, so the same secret is a
   different `owner` in every space, and a guess at a secret cannot be checked against an `owner` without asking the store.
   No accounts, no sign-in. Anyone who can reach the address can read and add; treat it like a shared doc with link
   access, not like a vault.

   A circle of trust. Add ?k=<key> to any address and the key becomes part of which space is meant: the same
   space name with another key, or with none, is a different and separate space. The store keeps no list of keys;
   a key works because nobody can guess it, so whoever was given it (in the prototype's link) is in. Inside a keyed
   space everyone is trusted: anyone may change `data` or delete, whoever created the object. `owner` is still
   recorded, so an app can go on showing who wrote what.

   Read keys (?r=, read-only access to a keyed space) were removed in 0.3.0. An address carrying r= is refused, not
   ignored: ignored, a page still using one would land in the open space anyone can write to.

   Vouched for by the page's own site. Set TOKEN_PUBLIC_KEY (`npx wrangler@4 secret put TOKEN_PUBLIC_KEY`): the public
   half of a P-256 key pair (newkey.mjs makes one), as a JWK or {"keys": [...]}, and give the private key to the server
   of a site that already knows who its visitors are; or set TOKEN_SECRET (32 characters or more, random) and give the
   same value to that server. That server signs a token for each visitor it has let in: a JWT, ES256 checked with
   TOKEN_PUBLIC_KEY or HS256 checked with TOKEN_SECRET, and nothing else (core.js, readToken), saying
     { space, sub, exp }        which space, who the person is there, and when the token runs out (an hour at most)
     iat                        when it was made. Not read here; the client times the token by it. Send it.
     read: true                 optional: this person may read and listen, nothing else
     owner: true                optional: this caller is the owner in this space (see below); `sub` is then optional
   Add ?token=<token> to any address. The space in the address has to be the token's. A space reached by token is separate
   from the same name reached without one, or with a key, and can be reached in no other way: nobody gets in by
   guessing its name. Who a person is comes from `sub`, not from a secret the browser made up. Inside, everyone the site
   let in is trusted, as in a keyed space: anyone may change or delete anything, and each object still records who made
   it (manners, not enforcement). A token that only reads still only reads. There is no list of
   tokens and no way to take one back; a token stops working when it runs out, which is why it cannot last long.
   `token` is the store's word on every address: one that is not a token is refused, not ignored.
   token.mjs in this repository makes them. With neither set, every token is refused.

   The owner. Set ADMIN_SECRET (`npx wrangler@4 secret put ADMIN_SECRET`, 24 characters or more) and send it as the
   Bearer token: that caller may read, change and delete anything in the space an address reaches, list its
   collections, clear one, or remove the space whole. It is how abuse is taken down. A keyed space is still reached
   only with its key in the address, and the store keeps no list of spaces, so the owner has to know which
   space is meant. Without ADMIN_SECRET set, nobody has this.

   Limits. An object's data is at most 100 KB as stored and its open part 8 KB; each nests at most 32 deep, counting
   the part itself as the first level; a collection holds at most 2000 objects and 16 MB; a space has at most 50
   collections and 200 listeners. The number of spaces has no limit.

   Addresses (all under /v1/s/<space>/):
     GET    <collection>            every object, oldest first
     POST   <collection>            add one         body { id?, parent?, data, open? }
     GET    <collection>/<id>       one object
     PATCH  <collection>/<id>       change one      body { data?, open? }   (keys set to null are removed)
     DELETE <collection>/<id>       remove one, and its children
     GET    _me                     { id } for the caller's secret, in this space
     GET    _collections            the collections in this space (the owner only; see below)
     DELETE <collection>?all=1      clear a whole collection (the owner only)
     GET    _watch                  WebSocket; sends the collection's name whenever something in it changes.
                                    With ?feed=2 it sends JSON instead: { collection, op, id, object? }, where op is
                                    create, update, delete or clear (the owner emptied the collection; no id), and
                                    object is the new state (absent for delete and clear, and for an object over
                                    8 KB as stored: GET it). Listeners only listen: one that sends anything but
                                    a keep-alive "ping" is closed, and one that has
                                    not pinged for 75 seconds is let go (persistable.js pings every 30). One
                                    that came with a token hears nothing after the token runs out: both are
                                    closed when there is next something to send or a listener asks for a place.
   and, with nothing after the space:
     DELETE /v1/s/<space>?all=1     remove everything in the space and drop its listeners (the owner only)
   The two wide deletes are refused (400) without ?all=1, and an address with an empty part or a slash on the end is
   no address (404): an address that lost its last part on the way must not come to mean something wider. A method
   an address does not take is answered 405.

   Settings (optional): TOKEN_PUBLIC_KEY, TOKEN_SECRET and ADMIN_SECRET, above. ALLOW_ORIGINS, a comma-separated list of page origins that may use this store. Without it
   any page may. With it, a page on this machine (http://localhost:8000) is turned away like any other until its
   origin is listed, and so is a page opened from a file, which says its origin is `null`. In wrangler.jsonc "vars",
   or as a secret. */

import { route, SpaceRules, no, bytes, MAX_FEED_OBJECT } from './core.js';
const MAX_LISTENERS = 200;
const QUIET = 75000;   // a listener heard from (its keep-alive ping) less recently than this is let go, as server.mjs does

export default {
  async fetch(request, env) {
    const to = await route(request, env);
    if (to.response) return to.response;
    try {
      return await env.SPACES.get(env.SPACES.idFromName(to.name)).fetch(to.request);
    } catch (e) { console.error(e); return no(500, 'the store could not do that'); }
  }
};

/* One of these per space. Cloudflare keeps its storage, wakes it for a request, and lets it sleep between them. The
   rules are core.js's; this is what Cloudflare adds: the storage, and listeners on WebSockets that outlive its sleep. */
export class Space {
  constructor(ctx, env) {
    this.ctx = ctx; this.store = ctx.storage; this.env = env;
    /* answer keep-alive pings without waking up */
    if (typeof WebSocketRequestResponsePair !== 'undefined' && ctx.setWebSocketAutoResponse) ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    this.rules = new SpaceRules(this.store, {
      tell: (collection, op, id, object) => this.tell(collection, op, id, object),
      listen: (request, feed2, until) => this.listen(request, feed2, until),
      closeAll: () => { if (this.ctx.getWebSockets) for (const ws of this.ctx.getWebSockets()) { try { ws.close(1000, 'cleared'); } catch (_) { /* already gone */ } } }
    });
  }
  /* nothing a caller sends should be able to take the store down with an unhandled error: say so in JSON, and leave
     the error where `npx wrangler@4 tail` shows it */
  async fetch(request) {
    try { return await this.rules.handle(request); } catch (e) { console.error(e); return no(500, 'the store could not do that'); }
  }
  /* a listener: at most MAX_LISTENERS a space; one that came with a token is let go once the token has run out */
  listen(request, feed2, until) {
    if (request.headers.get('Upgrade') !== 'websocket' || typeof WebSocketPair === 'undefined') return no(426, 'open this address as a WebSocket');
    if (this.ctx.getWebSockets && this.ctx.getWebSockets().filter(ws => !this.gone(ws)).length >= MAX_LISTENERS) return no(429, 'this space has all the listeners it can take');
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], feed2 ? ['feed2'] : []);
    if (pair[1].serializeAttachment) pair[1].serializeAttachment({ until, at: Date.now() });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  /* Listeners that asked for feed=2 get what changed; the rest get the collection's name. A large object is left out
     and the listener fetches it if it wants it: sent along, a 16-byte change to `open` would push 100 KB to every
     listener, and anyone may change `open`. */
  tell(collection, op, id, object) {
    const all = this.ctx.getWebSockets ? this.ctx.getWebSockets() : [];
    if (!all.length) return;
    const full = JSON.stringify({ collection, op, id, object: object && bytes(object) <= MAX_FEED_OBJECT ? object : undefined }), wantFull = new Set(this.ctx.getWebSockets('feed2'));
    for (const ws of all) { if (this.gone(ws)) continue; try { ws.send(wantFull.has(ws) ? full : collection); } catch (_) { /* that listener has gone */ } }
  }
  /* Whether to let a listener go: one that came with a token once the token has run out, and one not heard from for
     QUIET (a laptop shut, a network that dropped it without a word: Cloudflare may keep such a socket open, and dead
     ones would fill the space's places). A page's client pings every 30 seconds; Cloudflare answers the ping without
     waking the space and notes when (getWebSocketAutoResponseTimestamp). Looked at whenever there is something to
     send or a new listener asks for a place, so nothing wakes a quiet space to do it. */
  gone(ws) {
    let kept = null;
    try { kept = ws.deserializeAttachment ? ws.deserializeAttachment() : null; } catch (_) { kept = null; }
    const now = Date.now();
    if (kept && typeof kept.until === 'number' && kept.until * 1000 <= now) {
      try { ws.close(4001, 'token ran out'); } catch (_) { /* already gone */ }
      return true;
    }
    let pinged = null;
    try { pinged = this.ctx.getWebSocketAutoResponseTimestamp ? this.ctx.getWebSocketAutoResponseTimestamp(ws) : null; } catch (_) { pinged = null; }
    const heard = Math.max(kept && typeof kept.at === 'number' ? kept.at : 0, pinged ? +pinged : 0);
    if (!heard || heard > now - QUIET) return false;   // a listener from before `at` was kept, never pinged: no way to tell
    try { ws.close(4002, 'nothing heard'); } catch (_) { /* already gone */ }
    return true;
  }
  /* listeners only listen, so one that speaks is let go; its keep-alive "ping" is answered above and never gets here */
  webSocketMessage(ws) { try { ws.close(1008, 'listeners only listen'); } catch (_) { /* already gone */ } }
  webSocketClose(ws, code) { try { ws.close(code === 1005 || code === 1006 ? 1000 : code, 'closed'); } catch (_) { /* already closed */ } }
  webSocketError() { /* the browser reconnects on its own */ }
}
