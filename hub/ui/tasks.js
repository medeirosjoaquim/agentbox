// UI-4 (#653, epic #649): the live task board, teams and channels, with inline actions. A plain browser script, no
// build step and no dependency: on load it registers one panel with the shell's registry (#650) and exposes its pure
// parts for the tests. Everything it shows comes from the hub: the live /events stream through `ctx.events`, and the
// hub's own structured data through `ctx.fetchJSON`. Nothing is a second source of truth.
(function (global) {
  'use strict';

  /** The board columns, in the order the UI shows them. */
  var COLUMNS = ['queued', 'running', 'waiting', 'stalled', 'done'];

  /** Which column a task belongs to: waiting on a human is its own column, a claim past the limit is stalled. */
  function columnOf(task, opts) {
    var now = opts.now, stalledMs = opts.stalledMs || 0;
    if (task.status === 'done' || task.status === 'failed') return 'done';
    if (task.status === 'waiting') return task.waiting_on === 'human' ? 'waiting' : 'stalled';
    if (task.owner) return task.claimed_at && now - task.claimed_at > stalledMs ? 'stalled' : 'running';
    return 'queued';
  }

  /** Why a stalled card is stalled, as the reason class the issue names; null for a card that is not stalled. */
  function stalledReason(task, opts) {
    var now = opts.now, stalledMs = opts.stalledMs || 0;
    if (task.status === 'waiting' && task.waiting_on !== 'human') return 'waiting for ' + (task.waiting_on || 'another member');
    if (task.owner && task.claimed_at && now - task.claimed_at > stalledMs) return 'claim past the limit';
    if (task.status !== 'done' && task.status !== 'failed' && task.status !== 'waiting' && !task.owner) return 'unowned';
    return null;
  }

  /** The last stream event about a task, or null. */
  function lastFor(events, id) {
    for (var i = (events || []).length - 1; i >= 0; i--) if (events[i].task === id) return events[i];
    return null;
  }

  /** A card: id, title, owner, claim age, deps, the last event and, for a stalled card, why. */
  function cardOf(task, opts) {
    var last = task.lastEvent !== undefined ? (task.lastEvent === null ? null : { text: task.lastEvent }) : lastFor(opts.events, task.id);
    return {
      id: task.id, title: task.title, role: task.role, owner: task.owner || null,
      state: columnOf(task, opts),
      claimAgeMs: task.claimed_at ? Math.max(0, opts.now - task.claimed_at) : null,
      deps: task.deps || task.depends_on || [],
      lastEvent: last ? last.text : null,
      reason: stalledReason(task, opts),
      waitingOn: task.status === 'waiting' ? (task.waiting_on || null) : null,
      waitingFor: task.status === 'waiting' ? (task.waiting_for || null) : null,
    };
  }

  /** The board as columns of cards. */
  function columnsOf(tasks, opts) {
    var out = {};
    for (var i = 0; i < COLUMNS.length; i++) out[COLUMNS[i]] = [];
    for (var j = 0; j < tasks.length; j++) out[columnOf(tasks[j], opts)].push(cardOf(tasks[j], opts));
    return out;
  }

  /**
   * The live index folded from the stream: the state and last event of each task, and the last sequence seen. Pure,
   * so the panel's live state is the same object whether events arrive from SSE or a test.
   */
  function reduce(index, event) {
    var next = { lastSeq: Math.max(index.lastSeq || 0, event.seq || 0), states: index.states || {} };
    if (event.task === null || event.task === undefined) return next;
    var id = event.task;
    var s = next.states[id] || { id: id, state: 'queued', owner: null, last: null, at: 0 };
    var kind = event.kind || '';
    if (kind === 'task' || kind === 'retry') s = Object.assign({}, s, { state: 'queued', last: event.text, at: event.at });
    else if (kind === 'claim' || kind === 'dispatch' || kind === 'turn') s = Object.assign({}, s, { state: 'running', owner: event.member || s.owner, last: event.text, at: event.at });
    else if (kind === 'result' || kind === 'merged' || kind === 'closed') s = Object.assign({}, s, { state: 'done', last: event.text, at: event.at });
    else if (kind === 'nudge' || kind === 'stall') s = Object.assign({}, s, { state: 'stalled', last: event.text, at: event.at });
    else s = Object.assign({}, s, { last: event.text, at: event.at });
    next.states = Object.assign({}, next.states);
    next.states[id] = s;
    return next;
  }

  /** The board's tasks with the live state applied: the fetched details plus the last event from the stream. */
  function merge(tasks, index) {
    var states = (index && index.states) || {};
    return tasks.map(function (t) {
      var live = states[t.id];
      if (!live) return t;
      return Object.assign({}, t, { lastEvent: live.last, liveState: live.state, owner: live.owner || t.owner });
    });
  }

  /** The inline actions a card offers, as calls to the hub's own tools; destructive ones ask first. */
  function actionsFor(card) {
    var a = [];
    if (card.waitingOn === 'human' && card.waitingFor) a.push({ id: 'reply', label: 'Reply', tool: 'send', args: { to: card.owner, reply_to: card.waitingFor }, input: 'text', confirm: false });
    if (card.owner) {
      a.push({ id: 'send', label: 'Message', tool: 'send', args: { to: card.owner }, input: 'text', confirm: false });
      if (card.state === 'running') a.push({ id: 'interrupt', label: 'Interrupt', tool: 'interrupt', args: { name: card.owner, stop: false }, input: 'text', confirm: true });
      a.push({ id: 'pause', label: 'Pause', tool: 'pause', args: { name: card.owner }, confirm: true });
      a.push({ id: 'drain', label: 'Drain', tool: 'drain', args: { name: card.owner }, confirm: false });
    }
    if (card.state === 'done') a.push({ id: 'retry', label: 'Retry', tool: 'retry_task', args: { id: card.id }, confirm: false });
    a.push({ id: 'cancel', label: 'Cancel', tool: 'cancel', args: { id: card.id }, input: 'text', confirm: true });
    return a;
  }

  /** The age in one short word, as the board says it. */
  function age(ms) {
    if (ms === null || ms === undefined) return '';
    var s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) return s + 's';
    if (s < 3600) return Math.floor(s / 60) + 'm';
    if (s < 86400) return Math.floor(s / 3600) + 'h' + String(Math.floor((s % 3600) / 60)).padStart(2, '0') + 'm';
    return Math.floor(s / 86400) + 'd';
  }

  /** The panel as an HTML string: the columns, then teams and channels. Pure, so a test can read it. */
  function html(state) {
    var opts = { now: state.now || Date.now(), stalledMs: state.stalledMs || 0 };
    var cols = columnsOf(merge(state.tasks || [], state.index), opts);
    var esc = function (s) { return String(s === null || s === undefined ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };
    var card = function (c) {
      var actions = actionsFor(c).map(function (x) { return '<button data-tool="' + esc(x.tool) + '" data-args="' + esc(JSON.stringify(x.args)) + '" data-input="' + esc(x.input || '') + '" data-confirm="' + (x.confirm ? '1' : '') + '">' + esc(x.label) + '</button>'; }).join('');
      return '<div class="card" data-task="' + esc(c.id) + '"><b>#' + esc(c.id) + '</b> ' + esc(c.title)
        + '<div class="meta">' + esc(c.owner || 'unowned') + (c.claimAgeMs !== null ? ', claimed ' + age(c.claimAgeMs) + ' ago' : '')
        + (c.deps.length ? ', deps ' + esc(c.deps.join(',')) : '') + (c.reason ? ', ' + esc(c.reason) : '') + '</div>'
        + (c.lastEvent ? '<div class="last">' + esc(c.lastEvent) + '</div>' : '')
        + '<div class="actions">' + actions + '</div></div>';
    };
    var col = COLUMNS.map(function (name) { return '<section class="col" data-col="' + name + '"><h3>' + name + ' (' + cols[name].length + ')</h3>' + cols[name].map(card).join('') + '</section>'; }).join('');
    var teams = (state.teams || []).map(function (t) {
      return '<div class="team">' + esc(t.name) + ' [' + esc(t.state || '') + ']: ' + esc(t.aim || '') + (t.members ? ' — ' + esc(t.members) : '') + (t.ledger ? ' — ' + esc(t.ledger) : '') + '</div>';
    }).join('');
    var channels = (state.channels || []).map(function (c) {
      return '<div class="channel">' + esc(c.channel_id || c.name) + ' [' + esc(c.policy || 'all') + ']: ' + esc((c.subscribers || c.members || []).join(', ')) + ' — ' + esc(c.history || 0) + ' messages</div>';
    }).join('');
    return '<div class="tasks">' + col + '</div>'
      + '<section class="teams"><h3>Teams</h3>' + (teams || '<i>none</i>') + '</section>'
      + '<section class="channels"><h3>Channels</h3>' + (channels || '<i>none</i>') + '</section>'
      + (state.error ? '<p class="error">' + esc(state.error) + '</p>' : '');
  }

  /** Runs one action through the hub: confirm when it is destructive, ask for text when it needs one, show the result. */
  function runAction(el, ctx, tool, args, needsInput, destructive) {
    var a = Object.assign({}, args);
    if (needsInput) {
      var text = global.prompt ? global.prompt('Text for ' + tool) : '';
      if (text === null) return;
      if (tool === 'send') a.body = text; else if (tool === 'interrupt') a.text = text; else if (tool === 'cancel') a.reason = text || 'cancelled from the UI';
    }
    if (destructive && global.confirm && !global.confirm(tool + ' ' + JSON.stringify(a) + '?')) return;
    Promise.resolve(ctx.fetchJSON(tool, a)).then(function (r) {
      var out = el.querySelector ? el.querySelector('.result') : null;
      if (out) out.textContent = typeof r === 'string' ? r : JSON.stringify(r);
    }).catch(function (e) {
      var out = el.querySelector ? el.querySelector('.result') : null;
      if (out) out.textContent = String(e.message || e);
    });
  }

  /** Mount the panel: fetch the details, subscribe to the stream, render, and wire the inline actions. */
  function mount(el, ctx) {
    var state = { tasks: [], teams: [], channels: [], index: { lastSeq: 0, states: {} }, now: Date.now(), stalledMs: 0 };
    var render = function () { if (el) el.innerHTML = html(state); };
    var refresh = function () {
      return Promise.all([ctx.fetchJSON('board'), ctx.fetchJSON('teams'), ctx.fetchJSON('channels')]).then(function (r) {
        state.tasks = r[0].tasks || r[0]; state.teams = r[1] || []; state.channels = r[2] || []; render();
      }).catch(function (e) { state.error = String(e.message || e); render(); });
    };
    var off = ctx.events(function (event) { state.index = reduce(state.index, event); state.now = event.at || Date.now(); render(); });
    if (el && el.addEventListener) el.addEventListener('click', function (ev) {
      var b = ev.target && ev.target.closest ? ev.target.closest('button[data-tool]') : null;
      if (!b) return;
      runAction(el, ctx, b.getAttribute('data-tool'), JSON.parse(b.getAttribute('data-args') || '{}'), !!b.getAttribute('data-input'), b.getAttribute('data-confirm') === '1');
    });
    refresh();
    return function () { if (off) off(); };
  }

  var api = { COLUMNS: COLUMNS, columnOf: columnOf, stalledReason: stalledReason, cardOf: cardOf, columnsOf: columnsOf, reduce: reduce, merge: merge, actionsFor: actionsFor, html: html, mount: mount };
  if (global.agentboxUI && global.agentboxUI.register) global.agentboxUI.register('tasks', { title: 'Tasks, teams and channels', order: 30, mount: mount });
  global.agentboxTasks = api; // the shell may reach the pure parts; the tests always do
})(typeof window !== 'undefined' ? window : globalThis);
