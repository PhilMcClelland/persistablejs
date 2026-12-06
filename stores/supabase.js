/*! Persistable.js 0.10.0 store: Supabase · MIT · (c) 2026 Phil McClelland · https://github.com/PhilMcClelland/persistablejs */
/* Persistable.js, kept in a Supabase project in place of a Cloudflare Worker. Load it after persistable.js:

     <script src="persistable.js"></script>
     <script src="stores/supabase.js"></script>
     const db = Persistable({ store: 'supabase', url: 'https://abcd1234.supabase.co', apiKey: 'the publishable key' });

   Everything else is the same client: collections, the one rule, subscribe, onStatus. The project needs
   stores/supabase.sql run in it once and anonymous sign-ins turned on (stores/SUPABASE.md).

   Options: url (the project URL), apiKey (the project's publishable key, or the legacy anon key; it is meant to be
   public), space, poll (how often to ask what changed, in ms; 4000 unless set).

   How it differs from the Worker. People are signed in anonymously (no account, no redirect), and the session is kept
   in localStorage under "persistable.supabase.<url>". Changes are pushed over Supabase Realtime, saying which
   object changed but not what it holds, so the client fetches it (or, where Realtime cannot be had, asks every few
   seconds which collections changed). Keys (circles) and tokens work as with the Worker; with a token nobody signs in. Values are kept as the text that was sent, so a number too big for a page (1e400) reads
   back as Infinity, where the Worker would have stored null. Talks to the project over plain HTTPS; no SDK. */
(function (root) {
  'use strict';
  var Persistable = root.Persistable;
  if (typeof Persistable !== 'function' || !Persistable.stores) throw new Error('persistable supabase: load persistable.js before this file');
  var waiting = Object.create(null), apart = null;   // a sign-in under way, by project; and the same for each storage a client was given
  Persistable.stores.supabase = function (opt, kit) {
    /* the dashboard shows the address in several forms (with /rest/v1/ on the end, for one); only the origin is wanted */
    var url = String(opt.url || '').trim().replace(/^(https?:\/\/[^\/?#]+).*$/i, '$1'), apiKey = opt.apiKey;
    var space = kit.space, tix = kit.token, box = kit.storage, mark = kit.mark, SLOT = 'persistable.supabase.' + url;
    if (!url || !apiKey) throw new Error('persistable supabase: url and apiKey are required');
    /* the session token rides on every request, so over plain http anyone on the way could read it and act as this person.
       A project on this machine (the Supabase CLI serves one over http) is the exception */
    if (!/^https:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(url)) throw new Error('persistable supabase: the project URL must start with https://');

    /* an answer that is not JSON (a gateway's error page) is an answer with nothing in it, not a crash */
    var parsed = function (t) { try { return t ? JSON.parse(t) : null; } catch (_) { return null; } };
    /* every request says whether the project is answering: any answer, even a refusal, means up; no answer, or its own
       failure (500 and over, which is also what a paused project gives), means down */
    function ask(path, headers, body, wait) {
      var init = { method: 'POST', headers: Object.assign({ apikey: apiKey, 'Content-Type': 'application/json' }, headers), body: JSON.stringify(body) };
      /* A request that never ends must not hold the sign-in, and with it every tab, for good. The timer is this file's
         own, so it holds in a browser with no AbortSignal.timeout and with a fetch that takes no signal; it is for
         getting an answer started, and a long answer (a big list on a slow line) is given longer. */
      var ctl = typeof root.AbortController === 'function' ? new root.AbortController() : null, t = null;
      if (ctl) init.signal = ctl.signal;
      var late = new Promise(function (_, fail) { t = setTimeout(function () { if (ctl) { try { ctl.abort(); } catch (_) { /* gone already */ } } fail(new Error('persistable: no answer from the project')); }, wait || 30000); });
      late.catch(function () { /* heard below, when it is the first to finish */ });
      var got = new Promise(function (ok) { ok(kit.fetch(url + path, init)); }).then(function (r) { return r.text().then(function (text) { return { status: r.status, ok: r.ok, json: parsed(text) }; }); });
      return Promise.race([got, late]).then(function (r) { clearTimeout(t); mark(r.status < 500); return r; }, function (e) { clearTimeout(t); mark(false); throw e; });
    }
    function refused(what, r) {
      var said = r.json && typeof r.json.message === 'string' ? r.json.message : null;
      var e = new Error('persistable: ' + what + ' failed (' + r.status + ') ' + (said || '')); e.status = r.status; e.detail = said; e.code = (r.json && (r.json.error_code || r.json.error)) || null; return e;
    }

    /* ---- the session: an anonymous user, kept in this browser and refreshed when it is about to run out ---- */
    var session = null;
    /* clients that keep their sessions in the same place share one sign-in, whichever place that is */
    var line = waiting;
    if (box && typeof box === 'object' && typeof WeakMap === 'function') { if (!apart) apart = new WeakMap(); line = apart.get(box); if (!line) { line = Object.create(null); apart.set(box, line); } }
    /* what is stored can be changed by any script on the site: a session is taken only if it has a session's shape */
    function stored() { try { var s = parsed(box.getItem(SLOT)); return s && typeof s === 'object' && typeof s.access === 'string' && /^[\x21-\x7e]+$/.test(s.access) && typeof s.refresh === 'string' && typeof s.until === 'number' ? { access: s.access, refresh: s.refresh, until: s.until } : null; } catch (_) { return null; } }
    session = stored();
    function keep(s) { session = { access: s.access_token, refresh: s.refresh_token, until: Date.now() + (Number(s.expires_in) || 3600) * 1000 }; try { box.setItem(SLOT, JSON.stringify(session)); } catch (_) { /* the session lasts for this visit only */ } return session; }
    function auth(path, body) {
      return ask('/auth/v1/' + path, {}, body).then(function (r) {
        if (!r.ok || !r.json || !r.json.access_token) { var e = refused('sign-in', r); e.message += ' Are anonymous sign-ins turned on in the project?'; throw e; }
        return keep(r.json);
      });
    }
    var fresh = function (s) { return !!(s && s.access && s.until - Date.now() > 60000); };
    /* the project's own words for "this session is finished": only these make a new person */
    var OVER = ['refresh_token_not_found', 'refresh_token_already_used', 'session_not_found', 'session_expired', 'user_not_found', 'invalid_grant'];
    function renew() {
      /* another tab, or another client on this page, may have signed in or refreshed since this one last looked, and a
         refresh token works once: take theirs */
      var theirs = stored();
      /* only when theirs is the newer: where nothing can be stored, what is stored is older than what this client holds */
      if (theirs && theirs.access && theirs.refresh !== (session && session.refresh) && (!session || theirs.until > session.until)) { session = theirs; if (fresh(session)) return Promise.resolve(session); }
      if (!session || !session.refresh) return auth('signup', { data: {} });
      /* A new person is made only when the project says this session is finished. A failure to reach it, its own
         trouble, or any other refusal is passed on instead: signing up again would cost this browser everything it
         made, for good. */
      return auth('token?grant_type=refresh_token', { refresh_token: session.refresh }).catch(function (e) { if (e && OVER.indexOf(e.code) >= 0) { session = null; return auth('signup', { data: {} }); } throw e; });
    }
    function signedIn() {
      if (fresh(session)) return Promise.resolve(session);
      /* One sign-in at a time for a project, however many clients the page has (the page's own and a widget's, say):
         two at once would be two people, and one of them would be lost at the next refresh. Across tabs, the
         browser's lock does the same where there is one. */
      if (!line[SLOT]) {
        /* where the browser will not give a lock (a sandboxed frame), go on without one, as a browser with none does */
        /* the answer is taken from renew() itself, not from what the lock hands back: a lock that never ran it, or
           gave back something else, must not become the session */
        var locks = root.navigator && root.navigator.locks, mine = null, go;
        var run = function () { return mine || (mine = renew()); };
        /* and a lock that is never given is not waited for past a minute: better two people than nobody */
        var tired = null, clear = function (v) { clearTimeout(tired); return v; };
        try { go = locks && typeof locks.request === 'function' ? Promise.race([Promise.resolve(locks.request(SLOT, run)).then(clear, function (e) { clear(); throw e; }), new Promise(function (ok) { tired = setTimeout(ok, 60000); })]).then(run, run) : run(); }
        catch (_) { go = run(); }
        line[SLOT] = Promise.resolve(go).then(function (s) { delete line[SLOT]; return s; }, function (e) { delete line[SLOT]; throw e; });
      }
      return line[SLOT].then(function (s) { session = s; return s; });
    }

    /* ---- the database: seven functions, each given one value that names the space; the table itself cannot be read directly ---- */
    /* With a key, the project is asked once, before anything else, whether it names circles. A project on a
       stores/supabase.sql from before 0.4.0 would ignore the key and keep the circle's data in the open space, where
       anyone can read it, and the page would never know; so every call is refused instead, saying why. */
    var circled = null;
    function call(fn, args, what) {
      if (kit.key() && !tix) {
        if (!circled) circled = plain('me', {}, 'whoami').then(function (me) {
          if (!me || me.keys !== true) throw new Error('persistable supabase: this project\'s stores/supabase.sql is older than 0.4.0 and would ignore the key, leaving the data open to anyone; run the current stores/supabase.sql in it');
          return me;
        });
        circled.then(null, function () { circled = null; });   // a project that did not answer is asked again next time
        return circled.then(function (me) { return fn === 'me' ? me : plain(fn, args, what); });
      }
      return plain(fn, args, what);
    }
    function plain(fn, args, what) {
      var wait = fn === 'list' ? 120000 : 30000, rpc = '/rest/v1/rpc/persistable_' + fn;
      /* With a token from the page's own site, nobody signs in: the token says the space and the person, and goes with
         the publishable key alone, so a refusal (401) can only be the token's, and the site is asked for another. */
      if (tix) {
        var go = function (refused) {
          return tix.get(refused).then(function (t) {
            return ask(rpc, {}, Object.assign({ space: t.space, token: t.token }, args), wait).then(function (r) {
              return tix.heard(t, r.status, refused) ? go(t.token) : r;
            });
          });
        };
        return go().then(function (r) { if (!r.ok) throw refused(what, r); return r.json; });
      }
      /* the whole request is one value, which the function measures before it looks inside */
      var send = function (s) { return ask(rpc, { Authorization: 'Bearer ' + s.access }, Object.assign(kit.key() ? { space: space, key: kit.key() } : { space: space }, args), wait); };
      return signedIn().then(send).then(function (r) {
        /* the project no longer takes this token though it had time left (a signing key changed, say): renew it once and ask again */
        if (r.status !== 401 || !session) return r;
        session.until = 0; return signedIn().then(send);
      }).then(function (r) { if (!r.ok) throw refused(what, r); return r.json; });
    }
    /* ---- live changes, over Supabase Realtime: a private channel named by persistable_me, joined with the
       publishable key (the Phoenix protocol, JSON, no SDK), on which only the database can send. It says which object
       changed, never what it now holds: a create or an update is fetched, a delete is told as it is, and a clear has
       the collection read again.
       While Realtime cannot be had (no WebSocket, a project on an older stores/supabase.sql, Realtime turned off, the
       line down), the client asks pulse() every few seconds instead, says so once in the console, and goes on trying
       Realtime, less often each time. ---- */
    var Socket = opt.WebSocket === undefined ? root.WebSocket : opt.WebSocket;
    function listen(ear) {
      var ws = null, off = false, timer = null, beat = null, wait = 2000, polling = null, said = false, ref = 0, owed = null;
      /* while the live line is down, ask instead; it stops once the line is up again */
      function ask(why) {
        if (off || polling) return;
        if (!said && root.console) { said = true; root.console.info('persistable supabase: live changes are not available (' + why + '); asking every few seconds until they are'); }
        polling = kit.poll(ear);
      }
      function quiet() { if (polling) { var p = polling; polling = null; p(); } }
      function retry(why) {
        if (off) return;
        ask(why);
        clearTimeout(timer); timer = setTimeout(open, wait); wait = Math.min(wait * 2, 300000);
      }
      function open() {
        if (off) return;
        call('me', {}, 'whoami').then(function (me) {
          if (off) return;
          if (!me || typeof me.topic !== 'string') { ask('the project is on an older stores/supabase.sql'); return; }   // asked for good: there is no channel to wait for
          var mine, topic = 'realtime:' + me.topic, up = false;
          try { mine = ws = new Socket(url.replace(/^http/, 'ws') + '/realtime/v1/websocket?apikey=' + encodeURIComponent(apiKey) + '&vsn=1.0.0'); } catch (_) { retry('no connection to Realtime'); return; }
          var say = function (o) { try { mine.send(JSON.stringify(o)); } catch (_) { /* closing */ } };
          var end = function () { try { mine.close(); } catch (_) { /* gone */ } };
          /* a line that opens and never answers the join is closed, so the page asks instead of hearing nothing */
          var joining = null;
          mine.onopen = function () { joining = setTimeout(end, 10000); say({ topic: topic, event: 'phx_join', payload: { config: { broadcast: { self: false, ack: false }, presence: { key: '' }, private: true } }, ref: String(++ref), join_ref: '1' }); };
          mine.onmessage = function (e) {
            if (mine !== ws) return;
            var m = null; try { m = JSON.parse(String(e.data)); } catch (_) { return; }
            if (!m) return;
            if (m.topic === 'phoenix') { if (m.ref === owed) owed = null; return; }   // a heartbeat answered
            if (m.event === 'phx_reply' && !up) {
              if (!m.payload || m.payload.status !== 'ok') { end(); return; }   // refused (Realtime turned off, say)
              clearTimeout(joining); up = true; wait = 2000; quiet(); mark(true); ear.state(true);
              /* a line can stay open and carry nothing (a network that dropped it without saying): a heartbeat still
                 unanswered when the next is due means it is gone, so it is closed, and opened again */
              beat = setInterval(function () {
                if (owed) { end(); return; }
                owed = String(++ref); say({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: owed });
              }, 25000);
              return;
            }
            if (m.event === 'phx_error' || m.event === 'phx_close') { end(); return; }
            if (m.event !== 'broadcast' || !m.payload || m.payload.event !== 'change') return;
            var w = m.payload.payload;
            if (!w || typeof w.collection !== 'string') return;
            /* a create or update names its object, which the client fetches; a delete is as it says; a clear is "read it again" */
            if ((w.op === 'create' || w.op === 'update' || w.op === 'delete') && typeof w.id === 'string') ear.change(w.collection, { collection: w.collection, op: w.op, id: w.id });
            else ear.change(w.collection);
          };
          mine.onclose = function () {
            if (mine !== ws) return;
            clearInterval(beat); clearTimeout(joining); beat = null; ws = null; owed = null;
            if (up) ear.state(false);
            retry(up ? 'the line to Realtime closed' : 'Realtime did not take the channel');
          };
          mine.onerror = end;
        }, function () { retry('the project did not answer'); });
      }
      if (!Socket) ask('this page has no WebSocket'); else open();
      return function () {
        off = true; clearTimeout(timer); clearInterval(beat); quiet();
        var old = ws; ws = null;
        try { if (old) old.close(); } catch (_) { /* not open */ }
      };
    }

    return {
      listen: listen,
      keys: true,   // the key goes with every request, and the project names the circle from it
      token: true,   // and so does a token: the project checks it as worker.js does
      told: tix ? function () { return tix.get(); } : undefined,
      says: tix ? tix.says : undefined,
      /* with a token, the person's name is the one the site put in it, as with the Worker */
      me: function () { return call('me', {}, 'whoami').then(function (me) { var h = tix && tix.held(); if (me && h && h.name !== null) me.name = h.name; return me; }); },
      /* a collection comes a page at a time (about a megabyte), so that a big one is never held whole by the database */
      list: function (name) {
        var all = [], turn = function (after, left) {
          return call('list', after ? { collection: name, after: after } : { collection: name }, 'list').then(function (page) {
            /* an answer that is not a page (a project still on an older stores/supabase.sql, a gateway's own page) is
               an error, never an empty collection: "nothing there" must only ever mean nothing is there */
            if (!page || !Array.isArray(page.rows)) throw new Error('persistable: list failed: the project did not answer with a page (has the current stores/supabase.sql been run in it?)');
            if (page.next != null && !Array.isArray(page.next)) throw new Error('persistable: list failed: the project did not answer with a page');
            var rows = page.rows, next = page.next || null;
            for (var i = 0; i < rows.length; i++) all.push(rows[i]);
            if (!next) return all;
            /* every page with more to come has at least one object and moves on from the last, so a collection is at
               most as many pages as it has objects; anything else is a project that is not making sense */
            if (!rows.length || left <= 0 || (after && next[0] === after[0] && next[1] === after[1])) throw new Error('persistable: list failed: the project sent the same page again');
            return turn(next, left - 1);
          });
        };
        return turn(null, 2000);
      },
      get: function (name, id) { return call('get', { collection: name, id: id }, 'get'); },   // the function answers null for "no such object"
      create: function (name, body) { return call('create', { collection: name, body: body }, 'create'); },
      patch: function (name, id, parts) { return call('patch', { collection: name, id: id, parts: parts }, 'update'); },
      remove: function (name, id) { return call('remove', { collection: name, id: id }, 'remove').then(function () { return null; }); },
      pulse: function () { return call('pulse', {}, 'pulse'); }
    };
  };
})(typeof window !== 'undefined' ? window : globalThis);
