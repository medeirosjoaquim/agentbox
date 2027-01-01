// UI-6 (#655, epic #649): the blinkenlights ticker, the open-alerts list and the optional browser notification.
// A plain script, no build step: it registers one panel on `window.agentboxUI` (the shell of #650) and keeps every
// decision in pure functions, so node:test drives them without a browser or a hub (test/ui-blinkenlights.test.ts).
//
// ctx shape this panel expects from the shell (documented in the PR for #650 to match):
//   ctx = {
//     events: StreamItem[]                                  // what the shell already has (backlog), oldest first
//     stream: { on(type, fn), seq }                          // type: 'event' | 'ready' | 'keepalive' | 'state'
//     fetchJSON(path, init)                                  // reads (used only for lazy fetches)
//     recordEvent(item)                                      // records one event so a dismissal is on the log
//   }
// Every item is a StreamItem from hub/stream.ts: { seq, at, kind, member, task, text }.
(function () {
  'use strict';

  var STALE_MS = 20000; // silence that turns the keepalive indicator into a warning
  var KEEP = 500; // ticker lines the DOM keeps
  var NOTIFY_KEY = 'agentbox.blinkenlights.notify';

  // --- pure parts, tested in test/ui-blinkenlights.test.ts ---

  /** One event as a ticker row: sequence, time, kind, member, task and a one-line summary. */
  function tickerLine(e) {
    return {
      seq: e.seq == null ? null : e.seq,
      at: e.at == null ? null : e.at,
      kind: String(e.kind == null ? 'event' : e.kind),
      member: e.member == null ? 'hub' : String(e.member),
      task: e.task == null ? null : e.task,
      summary: String(e.text == null ? '' : e.text).replace(/\s+/g, ' ').trim().slice(0, 200),
    };
  }

  /** How long the stream has been silent: `{ ms, seconds, stale, label }`; `stale` past 20 s by default. */
  function keepaliveAge(now, lastAt, staleMs) {
    var limit = staleMs == null ? STALE_MS : staleMs;
    var ms = Math.max(0, now - lastAt);
    var seconds = Math.floor(ms / 1000);
    return { ms: ms, seconds: seconds, stale: ms > limit, label: seconds + 's' };
  }

  /** The incident an event opens, or null when it is not an alert (watchdog, stuck queue, escalation, budget). */
  function incidentFromEvent(e) {
    var kind = String(e.kind == null ? '' : e.kind);
    var text = String(e.text == null ? '' : e.text);
    var member = e.member == null ? null : e.member;
    var task = e.task == null ? null : e.task;
    if (kind === 'escalate') {
      return { key: 'escalate:' + (task == null ? oneLine(text).slice(0, 60) : task), kind: 'escalation', member: member, task: task, text: oneLine(text), at: e.at, open: true };
    }
    if (kind === 'bus.alert') {
      var b = /^bus\.alert:\s*(\S+)\s+([^\s:]+)/.exec(text);
      var what = b ? b[2] : (member == null ? 'bus' : member);
      return { key: 'stuck:' + (b ? b[1] : 'queue') + ':' + what, kind: 'stuck', member: member, task: task, text: oneLine(text), at: e.at, open: true };
    }
    // The watchdog's own alert is a channel post: `ALERT stall [key]: evidence` / `ALERT budget [key]: evidence`.
    var a = /(?:^|\s)ALERT (\S+) \[([^\]]+)\]:\s*([\s\S]*)$/.exec(text);
    if (a) {
      return { key: 'watchdog:' + a[2], kind: a[1] === 'budget' ? 'budget' : 'watchdog', member: member, task: task, text: oneLine(text), at: e.at, open: true };
    }
    return null;
  }

  /** The key an event closes, or null; `CLEAR [key]` (watchdog) and `bus.clear` both close one. */
  function clearedKey(e) {
    var kind = String(e.kind == null ? '' : e.kind);
    var text = String(e.text == null ? '' : e.text);
    var clear = /(?:^|\s)CLEAR \[([^\]]+)\]/.exec(text);
    if (clear) return 'watchdog:' + clear[1];
    if (kind === 'bus.clear') {
      var b = /^bus\.clear:\s*(\S+)\s+([^\s:]+)/.exec(text);
      return 'stuck:' + (b ? b[1] : 'queue') + ':' + (b ? b[2] : 'bus');
    }
    return null;
  }

  /** Fold one event into `{ open, seen, order }`: open incidents by key, dismissals remembered, never deleted. */
  function reduceIncidents(state, e) {
    var open = {};
    for (var k in (state.open || {})) open[k] = state.open[k];
    var seen = state.seen || {};
    var order = (state.order || []).slice();
    var cleared = clearedKey(e);
    if (cleared) { delete open[cleared]; return { open: open, seen: seen, order: order }; }
    var inc = incidentFromEvent(e);
    if (inc && !open[inc.key]) { open[inc.key] = inc; order.push(inc.key); }
    return { open: open, seen: seen, order: order };
  }

  /** Dismiss one incident: it is marked seen (the event that records it) and stays in the list. */
  function dismissIncident(state, key, now) {
    var seen = {};
    for (var k in (state.seen || {})) seen[k] = state.seen[k];
    seen[key] = now;
    var open = state.open || {};
    var inc = open[key] || null;
    var event = { seq: null, at: now, kind: 'ui.dismiss', member: 'human', task: inc ? inc.task : null, text: 'dismissed alert ' + key };
    return { state: { open: open, seen: seen, order: (state.order || []).slice() }, event: event };
  }

  /** Open incidents, newest first, with their age; a dismissed one stays, marked seen. */
  function alertRows(state, now) {
    var open = state.open || {};
    var seen = state.seen || {};
    return (state.order || []).map(function (k) { return open[k]; }).filter(Boolean).map(function (inc) {
      return {
        key: inc.key, kind: inc.kind, member: inc.member, task: inc.task, text: inc.text, at: inc.at,
        age: keepaliveAge(now, inc.at).label,
        seen: Object.prototype.hasOwnProperty.call(seen, inc.key),
        seenAt: seen[inc.key] == null ? null : seen[inc.key],
      };
    }).sort(function (a, b) { return b.at - a.at; });
  }

  /** One complete SSE frame (the text between blank lines) as `{ event, data, id, comment }`. Pure. */
  function parseSseFrame(frame) {
    var out = { event: 'message', data: '', id: null, comment: null };
    var lines = String(frame).split('\n');
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (!line) continue;
      if (line.charAt(0) === ':') { if (out.comment == null) out.comment = line.slice(1).trim(); continue; }
      var colon = line.indexOf(':');
      var field = colon < 0 ? line : line.slice(0, colon);
      var value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'event') out.event = value;
      else if (field === 'data') out.data += (out.data ? '\n' : '') + value;
      else if (field === 'id') out.id = value;
    }
    return out;
  }

  /** One SSE frame as the panel's own message: `ready`, `keepalive` (its sequence) or an event item. */
  function sseMessage(frame) {
    var f = parseSseFrame(frame);
    if (f.event === 'ready') return { type: 'ready', lastSeq: JSON.parse(f.data).last_seq };
    if (f.comment && /^keepalive\b/.test(f.comment)) return { type: 'keepalive', seq: Number(/\d+/.exec(f.comment)) || null };
    if (f.event === 'message' || f.event === 'event') return { type: 'event', item: JSON.parse(f.data) };
    return { type: f.event, raw: f };
  }

  var oneLine = function (s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };

  // --- the panel ---

  function mount(el, ctx) {
    var state = { open: {}, seen: {}, order: [] };
    var lines = [];
    var lastAt = Date.now();
    var connection = 'connecting';

    el.innerHTML = '<div class="blink-head"><span class="blink-conn"></span> <span class="blink-keep"></span>'
      + ' <label class="blink-notify"><input type="checkbox"> browser alerts</label></div>'
      + '<h3>Alerts</h3><ul class="blink-alerts"></ul><h3>Events</h3><ol class="blink-ticker"></ol>';
    var conn = el.querySelector('.blink-conn');
    var keep = el.querySelector('.blink-keep');
    var alerts = el.querySelector('.blink-alerts');
    var ticker = el.querySelector('.blink-ticker');
    var box = el.querySelector('.blink-notify input');

    var live = ctx.stream || {};
    function renderConnection() {
      conn.textContent = connection + (live.seq != null ? ' seq=' + live.seq : '');
      conn.className = 'blink-conn ' + connection;
    }
    function renderKeepalive() {
      var a = keepaliveAge(Date.now(), lastAt);
      keep.textContent = 'keepalive ' + a.label + (a.stale ? ' (no events)' : '');
      keep.className = 'blink-keep' + (a.stale ? ' stale' : '');
    }
    function renderTicker() {
      ticker.innerHTML = lines.slice(-KEEP).reverse().map(function (l) {
        return '<li><span class="seq">' + esc(l.seq) + '</span> <span class="kind">' + esc(l.kind) + '</span>'
          + ' <span class="member">' + esc(l.member) + '</span> <span class="sum">' + esc(l.summary) + '</span></li>';
      }).join('');
    }
    function renderAlerts() {
      alerts.innerHTML = alertRows(state, Date.now()).map(function (r) {
        return '<li class="' + esc(r.kind) + (r.seen ? ' seen' : '') + '" data-key="' + esc(r.key) + '">'
          + esc(r.kind) + ' &middot; ' + esc(r.member || 'hub') + (r.task == null ? '' : ' &middot; task ' + r.task)
          + ' &middot; ' + esc(r.age) + ' &middot; ' + esc(r.text)
          + ' <button class="dismiss">' + (r.seen ? 'seen' : 'dismiss') + '</button></li>';
      }).join('');
    }
    function renderAll() { renderConnection(); renderKeepalive(); renderTicker(); renderAlerts(); }

    function onEvent(item) {
      lastAt = Date.now();
      lines = lines.concat([tickerLine(item)]);
      var had = state.order.length;
      state = reduceIncidents(state, item);
      renderTicker();
      if (state.order.length !== had) renderAlerts(); else renderKeepalive();
      notifyNew(item);
    }

    function notifyNew(item) {
      if (!box || !box.checked || !item) return;
      var inc = incidentFromEvent(item);
      if (!inc || !window.Notification || window.Notification.permission !== 'granted') return;
      try { new window.Notification('agentbox: ' + inc.kind, { body: inc.text }); } catch (_) { /* notifications are best effort */ }
    }

    if (ctx.events && typeof ctx.events.forEach === 'function') ctx.events.forEach(onEvent);
    if (typeof live.on === 'function') {
      live.on('event', onEvent);
      live.on('keepalive', function () { lastAt = Date.now(); renderKeepalive(); });
      live.on('ready', function () { connection = 'connected'; lastAt = Date.now(); renderConnection(); });
      live.on('state', function (s) { connection = s; renderConnection(); });
    }

    alerts.addEventListener('click', function (ev) {
      var btn = ev && ev.target && ev.target.closest ? ev.target.closest('button.dismiss') : null;
      if (!btn) return;
      var row = btn.closest('li');
      var key = row && row.getAttribute('data-key');
      if (!key) return;
      var out = dismissIncident(state, key, Date.now());
      state = out.state;
      lines = lines.concat([tickerLine(out.event)]); // the dismissal is recorded as an event, the alert is not deleted
      if (typeof ctx.recordEvent === 'function') { try { ctx.recordEvent(out.event); } catch (_) { /* keep the local mark */ } }
      renderTicker();
      renderAlerts();
    });

    if (box) box.addEventListener('change', function () {
      try { localStorage.setItem(NOTIFY_KEY, box.checked ? '1' : '0'); } catch (_) { /* no storage, no problem */ }
      if (box.checked && window.Notification && window.Notification.requestPermission) window.Notification.requestPermission();
    });
    if (box) { try { box.checked = localStorage.getItem(NOTIFY_KEY) === '1'; } catch (_) { box.checked = false; } }

    setInterval(renderKeepalive, 1000);
    renderAll();
  }

  var panel = {
    title: 'Blinkenlights',
    order: 60,
    mount: mount,
    // pure parts, exported for node:test (the shell ignores the extras)
    tickerLine: tickerLine,
    keepaliveAge: keepaliveAge,
    incidentFromEvent: incidentFromEvent,
    clearedKey: clearedKey,
    reduceIncidents: reduceIncidents,
    dismissIncident: dismissIncident,
    alertRows: alertRows,
    parseSseFrame: parseSseFrame,
    sseMessage: sseMessage,
  };

  if (typeof window !== 'undefined' && window.agentboxUI && typeof window.agentboxUI.register === 'function') {
    window.agentboxUI.register('blinkenlights', panel);
  }
  if (typeof globalThis !== 'undefined') globalThis.__agentboxBlinkenlights = panel;
})();
