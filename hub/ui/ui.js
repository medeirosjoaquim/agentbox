// The agentbox live UI shell (#650, epic #649). No build step and no dependency: this plain script defines
// window.agentboxUI.register(id, { title, order, mount(el, ctx) }), mounts the registered panels and keeps one
// /events stream with reconnect from the last sequence. Panels are separate plain scripts under hub/ui/.
(function (root) {
  'use strict';

  var panels = new Map();
  var mounted = new Map();
  var ctx = null;

  function readOnlyMessage() {
    return 'Read-only: add ?key=<operator key from <db>.operator> to the URL to connect and act.';
  }

  function parseSSEBlock(block) {
    var event = 'message', id = null, data = [];
    for (var line of String(block).split(/\r?\n/)) {
      if (!line || line.charAt(0) === ':') continue;
      var i = line.indexOf(':');
      var field = i < 0 ? line : line.slice(0, i);
      var value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '');
      if (field === 'event') event = value;
      else if (field === 'id') id = value;
      else if (field === 'data') data.push(value);
    }
    if (!data.length) return null;
    var raw = data.join('\n');
    var parsed;
    try { parsed = JSON.parse(raw); } catch (_) { parsed = raw; }
    return { event: event, id: id, data: parsed };
  }

  function streamUrl(opts) {
    var base = (opts && opts.origin) || '';
    var path = (opts && opts.path) || '/events';
    var params = [];
    if (opts && opts.key) params.push('key=' + encodeURIComponent(opts.key));
    if (opts && opts.since !== null && opts.since !== undefined) params.push('since=' + encodeURIComponent(String(opts.since)));
    var query = params.length ? '?' + params.join('&') : '';
    if (opts && opts.ws) {
      var wsBase = base.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
      return (wsBase || '') + path + query;
    }
    return base + path + query;
  }

  /** Fetch the finite backlog from GET /events?since=... and stop once the server's ready last_seq is reached. */
  async function fetchBacklog(key, origin, since) {
    if (!key) throw new Error(readOnlyMessage());
    var from = Number.isInteger(since) ? since : 0;
    var url = new URL('/events', origin || 'http://localhost');
    url.searchParams.set('key', key);
    url.searchParams.set('since', String(from));
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var res = await fetch(url.toString(), { headers: { Authorization: 'Bearer ' + key }, signal: controller ? controller.signal : undefined });
    if (!res.ok) throw new Error(res.status + ' ' + res.statusText);
    var items = [];
    var seen = new Set();
    var head = null;
    var finish = function () {
      if (controller) { try { controller.abort(); } catch (_) { /* already done */ } }
    };
    if (!res.body || typeof res.body.getReader !== 'function') {
      var all = await res.text();
      for (var block of String(all).split(/\n\n/)) {
        var parsed = parseSSEBlock(block);
        if (parsed && parsed.data && typeof parsed.data === 'object' && typeof parsed.data.seq === 'number' && !seen.has(parsed.data.seq)) {
          seen.add(parsed.data.seq); items.push(parsed.data);
        }
      }
      return items;
    }
    var reader = res.body.getReader();
    var decoder = new TextDecoder();
    var buffer = '';
    var idle = null;
    var arm = function () {
      if (idle) clearTimeout(idle);
      idle = setTimeout(finish, 250);
    };
    arm();
    try {
      for (;;) {
        var chunk = await reader.read();
        if (chunk.done) break;
        arm();
        buffer += decoder.decode(chunk.value, { stream: true });
        var at;
        while ((at = buffer.indexOf('\n\n')) >= 0) {
          var block = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          var parsed = parseSSEBlock(block);
          if (!parsed) continue;
          if (parsed.event === 'ready') {
            head = parsed.data && typeof parsed.data.last_seq === 'number' ? parsed.data.last_seq : null;
            if (head !== null && head <= from) { finish(); return items; }
            continue;
          }
          var item = parsed.data;
          if (item && typeof item === 'object' && typeof item.seq === 'number' && !seen.has(item.seq)) {
            seen.add(item.seq);
            items.push(item);
            if (head !== null && item.seq >= head) { finish(); return items; }
          }
        }
      }
    } catch (e) {
      if (!(e && (e.name === 'AbortError' || /abort/i.test(String(e && e.message || e))))) throw e;
    } finally {
      if (idle) clearTimeout(idle);
      finish();
      try { await reader.cancel(); } catch (_) { /* already closed */ }
    }
    return items;
  }

  function connectionText(snapshot) {
    if (!snapshot) return 'connecting…';
    if (snapshot.state === 'connected') return 'connected seq=' + snapshot.lastSeq;
    if (snapshot.state === 'read-only') return 'read-only (add ?key= to connect)';
    if (snapshot.state === 'reconnecting') return 'reconnecting since seq=' + snapshot.lastSeq;
    if (snapshot.state === 'unauthorized') return 'unauthorized: check ?key=';
    if (snapshot.state === 'error') return 'disconnected' + (snapshot.error ? ': ' + snapshot.error : '');
    return snapshot.state || 'connecting…';
  }

  /**
   * The live stream state machine. SSE first (EventSource), WebSocket when EventSource is unavailable; a disconnect
   * reconnects with since=<last seq>, so the server's own backlog catches the page up with no gap.
   */
  function createConnection(opts) {
    opts = opts || {};
    var key = opts.key || '';
    var Events = opts.EventSource || (typeof EventSource !== 'undefined' ? EventSource : null);
    var WS = opts.WebSocket || (typeof WebSocket !== 'undefined' ? WebSocket : null);
    var setT = opts.setTimeout || setTimeout;
    var clearT = opts.clearTimeout || clearTimeout;
    var origin = opts.origin || (typeof location !== 'undefined' ? location.origin : '');
    var initialSince = Number.isInteger(opts.since) ? opts.since : null;
    var lastSeq = initialSince === null ? 0 : initialSince;
    var serverHead = lastSeq;
    var requestedSince = initialSince;
    var started = false;
    var source = null;
    var timer = null;
    var attempts = 0;
    var stopped = false;
    var state = key ? 'connecting' : 'read-only';
    var error = null;
    var firstReady = true;

    function snapshot() {
      return { state: state, lastSeq: lastSeq, serverHead: serverHead, since: started ? lastSeq : requestedSince, attempts: attempts, error: error };
    }
    function emit() { if (opts.onChange) opts.onChange(snapshot()); }
    function closeSource() {
      var old = source;
      source = null;
      if (!old) return;
      try { old.close(); } catch (_) { /* already closed */ }
    }
    function fail(err) {
      error = err ? String(err.message || err) : null;
      if (error && /unauthori[sz]ed/i.test(error)) {
        state = 'unauthorized';
        stopped = true;
        closeSource();
        emit();
        return;
      }
      state = 'reconnecting';
      emit();
      schedule();
    }
    function schedule() {
      if (stopped || timer || !key) return;
      var delay = Math.min(5000, 500 * Math.pow(2, Math.min(attempts, 4)));
      attempts += 1;
      timer = setT(function () {
        timer = null;
        open();
      }, delay);
    }
    function handleReady(data) {
      if (data && typeof data.last_seq === 'number') {
        serverHead = data.last_seq;
        if (firstReady && initialSince === null) lastSeq = data.last_seq;
      }
      firstReady = false;
      state = 'connected';
      error = null;
      attempts = 0;
      emit();
      if (opts.onReady) opts.onReady(data || {});
    }
    function handleEvent(item) {
      if (!item || typeof item !== 'object') return;
      if (typeof item.seq === 'number') {
        if (item.seq <= lastSeq) return;
        lastSeq = item.seq;
        serverHead = Math.max(serverHead, lastSeq);
      }
      state = 'connected';
      error = null;
      emit();
      if (opts.onEvent) opts.onEvent(item);
    }
    function open() {
      if (stopped) return;
      if (!key) { state = 'read-only'; emit(); return; }
      var since = started ? lastSeq : requestedSince;
      started = true;
      requestedSince = null;
      closeSource();
      state = attempts && !timer ? 'reconnecting' : 'connecting';
      emit();
      if (Events) {
        var es;
        try { es = new Events(streamUrl({ origin: origin, key: key, since: since })); }
        catch (e) { fail(e); return; }
        source = es;
        es.addEventListener('ready', function (ev) {
          if (source !== es) return;
          try { handleReady(JSON.parse(ev.data)); } catch (_) { handleReady({}); }
        });
        es.onmessage = function (ev) {
          if (source !== es) return;
          try { handleEvent(JSON.parse(ev.data)); } catch (_) { /* ignore malformed line */ }
        };
        es.onerror = function () {
          if (source !== es) return;
          closeSource();
          fail('connection lost');
        };
        return;
      }
      if (WS) {
        var ws;
        try { ws = new WS(streamUrl({ origin: origin, key: key, since: since, ws: true })); }
        catch (e) { fail(e); return; }
        source = ws;
        ws.onmessage = function (msg) {
          if (source !== ws) return;
          var data;
          try { data = JSON.parse(String(msg.data)); } catch (_) { return; }
          if (data && data.ready) return handleReady({ last_seq: data.last_seq });
          if (data && data.error) return fail(data.error);
          handleEvent(data);
        };
        ws.onclose = function () {
          if (source !== ws) return;
          source = null;
          fail('connection lost');
        };
        ws.onerror = function () {
          if (source !== ws) return;
          try { ws.close(); } catch (_) { /* already closed */ }
        };
        return;
      }
      fail('no SSE or WebSocket support');
    }

    if (!key) emit();
    return {
      start: function () { stopped = false; if (!key) { state = 'read-only'; emit(); return; } open(); },
      disconnect: function () { stopped = true; if (timer) { clearT(timer); timer = null; } closeSource(); state = 'disconnected'; emit(); },
      reconnect: function (since) { if (timer) { clearT(timer); timer = null; } closeSource(); requestedSince = Number.isInteger(since) ? since : lastSeq; started = false; stopped = false; attempts = 0; state = 'connecting'; open(); },
      state: snapshot,
    };
  }

  function register(id, def) {
    if (typeof id !== 'string' || !id) throw new Error('agentboxUI.register needs an id');
    if (!def || typeof def.mount !== 'function') throw new Error('agentboxUI.register needs a mount(el, ctx) function');
    panels.set(id, { title: def.title || id, order: Number(def.order) || 0, mount: def.mount });
    if (ctx) mountPanel(id);
    return api;
  }

  function mountPanel(id) {
    if (!ctx || !document || !document.getElementById) return;
    var host = document.getElementById('panels');
    if (!host || mounted.has(id)) return;
    var def = panels.get(id);
    if (!def) return;
    var section = document.createElement('section');
    section.className = 'panel';
    section.id = 'panel-' + id;
    section.dataset.panel = id;
    var header = document.createElement('header');
    var h2 = document.createElement('h2');
    h2.textContent = def.title;
    header.appendChild(h2);
    var body = document.createElement('div');
    body.className = 'panel-body';
    section.appendChild(header);
    section.appendChild(body);
    host.appendChild(section);
    mounted.set(id, section);
    var fail = function (e) {
      var p = document.createElement('p');
      p.className = 'err';
      p.textContent = 'Panel failed: ' + (e && e.message ? e.message : String(e));
      body.appendChild(p);
    };
    try {
      var result = def.mount(body, ctx);
      if (result && typeof result.then === 'function') result.then(null, fail);
    } catch (e) { fail(e); }
  }

  function mountAll() {
    var list = Array.from(panels.keys()).sort(function (a, b) {
      var x = panels.get(a), y = panels.get(b);
      return (x.order - y.order) || x.title.localeCompare(y.title) || a.localeCompare(b);
    });
    for (var id of list) mountPanel(id);
  }

  function makeFetchJSON(key, backlogFn) {
    return async function fetchJSON(command, args) {
      if (!key) throw new Error(readOnlyMessage());
      if (typeof command !== 'string' || !command) throw new Error('fetchJSON needs an operator command or a URL');
      var origin = root.location && root.location.origin ? root.location.origin : 'http://localhost';
      var res;
      if (command.charAt(0) === '/') {
        var url = new URL(command, origin);
        if (url.pathname === '/events' && backlogFn) {
          var rawSince = url.searchParams.get('since');
          return await backlogFn(rawSince !== null && /^\d+$/.test(rawSince) ? Number(rawSince) : 0);
        }
        url.searchParams.set('key', key);
        res = await fetch(url.toString(), { headers: { Authorization: 'Bearer ' + key } });
      } else {
        res = await fetch(new URL('/operator', origin).toString(), {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + key },
          body: JSON.stringify({ cmd: command, args: args || {} }),
        });
      }
      if (!res.ok) {
        var reason = '';
        try { reason = await res.text(); } catch (_) { /* no body */ }
        throw new Error(res.status + ' ' + res.statusText + (reason ? ': ' + reason : ''));
      }
      var text = await res.text();
      var body;
      try { body = text ? JSON.parse(text) : null; } catch (_) { body = text; }
      if (body && typeof body === 'object' && body.ok === false) throw new Error(body.error || 'The hub refused the request.');
      if (body && typeof body === 'object' && 'ok' in body && 'data' in body) return body.data;
      return body;
    };
  }

  function start() {
    var params = new URLSearchParams(root.location.search || '');
    var key = params.get('key') || '';
    var sinceRaw = params.get('since');
    var since = sinceRaw !== null && /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : null;
    var listeners = new Set();
    var streamListeners = new Map();
    var eventBuffer = [];
    var conn = null;
    var keepTimer = null;
    var emitStream = function (type, payload) {
      var set = streamListeners.get(type);
      if (!set) return;
      for (var fn of Array.from(set)) { try { fn(payload); } catch (_) { /* one panel never stops the stream */ } }
    };
    var setKeepalive = function (on) {
      if (keepTimer) { clearInterval(keepTimer); keepTimer = null; }
      if (on && typeof setInterval === 'function') keepTimer = setInterval(function () { emitStream('keepalive', stream.seq); }, 15_000);
    };
    var origin = root.location && root.location.origin ? root.location.origin : 'http://localhost';
    var backlog = function (s) { return fetchBacklog(key, origin, s); };
    var stream = {
      get lastSeq() { return conn ? conn.state().lastSeq : 0; },
      get since() { return conn ? conn.state().lastSeq : 0; },
      get seq() { return conn ? conn.state().lastSeq : 0; },
      get connected() { return !!conn && conn.state().state === 'connected'; },
      backlog: backlog,
      fetchBacklog: backlog,
      on: function (type, fn) {
        if (typeof fn !== 'function') return function () {};
        var set = streamListeners.get(type);
        if (!set) { set = new Set(); streamListeners.set(type, set); }
        set.add(fn);
        return function () { set.delete(fn); };
      },
      off: function (type, fn) { var set = streamListeners.get(type); if (set) set.delete(fn); },
      connect: function () { if (conn) conn.start(); },
      disconnect: function () { if (conn) conn.disconnect(); },
      reconnect: function (s) { if (conn) conn.reconnect(s); },
    };
    var notifyEvent = function (item) {
      eventBuffer.push(item);
      if (eventBuffer.length > 5000) eventBuffer.shift();
      for (var fn of Array.from(listeners)) { try { fn(item); } catch (_) { /* one panel never stops the stream */ } }
      emitStream('event', item);
    };
    // The panels call ctx.events(handler) (costs, tasks), ctx.events.on(handler) (comm-feed) or
    // ctx.events.forEach(handler) for the backlog (blinkenlights). One callable object serves all three.
    var events = function (fn) {
      if (typeof fn !== 'function') return function () {};
      listeners.add(fn);
      return function () { listeners.delete(fn); };
    };
    events.on = function (fn) { return events(fn); };
    events.forEach = function (fn, thisArg) { eventBuffer.slice().forEach(function (item, i) { fn.call(thisArg, item, i, eventBuffer); }); };
    events.slice = function (a, b) { return eventBuffer.slice(a, b); };
    events.at = function (i) { return eventBuffer.at(i); };
    Object.defineProperty(events, 'length', { get: function () { return eventBuffer.length; } });
    if (typeof Symbol !== 'undefined' && Symbol.iterator) events[Symbol.iterator] = function* () { yield* eventBuffer; };
    conn = createConnection({
      key: key,
      since: since,
      onChange: function (snapshot) {
        var el = document.getElementById('connection');
        if (el) {
          el.textContent = connectionText(snapshot);
          el.className = 'pill ' + snapshot.state;
        }
        var auth = document.getElementById('auth-status');
        if (auth) auth.textContent = key ? 'Operator key accepted: actions enabled.' : readOnlyMessage();
        emitStream('state', snapshot.state);
        if (snapshot.state === 'connected') setKeepalive(true);
        else if (snapshot.state === 'read-only' || snapshot.state === 'disconnected' || snapshot.state === 'unauthorized') setKeepalive(false);
      },
      onReady: function (data) { emitStream('connect', data || {}); emitStream('ready', data || {}); emitStream('keepalive', data && data.last_seq); },
      onEvent: function (item) { notifyEvent(item); emitStream('keepalive', item && item.seq); },
    });
    ctx = {
      events: events,
      fetchJSON: makeFetchJSON(key, backlog),
      stream: stream,
      recordEvent: function (item) {
        if (!item || typeof item !== 'object') return;
        eventBuffer.push(item);
        if (eventBuffer.length > 5000) eventBuffer.shift();
      },
      readOnly: !key,
      key: key || null,
    };
    mountAll();
    conn.start();
  }

  var api = {
    register: register,
    panels: panels,
  };
  var shell = {
    createConnection: createConnection,
    connectionText: connectionText,
    streamUrl: streamUrl,
    parseSSEBlock: parseSSEBlock,
    readOnlyMessage: readOnlyMessage,
  };
  root.agentboxUI = api;
  root.agentboxShell = shell;
  if (typeof document !== 'undefined' && document.addEventListener) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
  }
})(typeof window !== 'undefined' ? window : globalThis);
