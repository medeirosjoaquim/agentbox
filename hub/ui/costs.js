/* The cost panel (#654, epic #649): spend and tokens for the current hub db, per member, task and team, and the run
   budget bar. Plain script, no build step: it registers itself with the shell (#650) on `window.agentboxUI`, paints
   from the operator `costs` command, and refreshes on every metering event (`call`) on the /events stream. The pure
   parts (render, applyEvent, overruns, bar) take no DOM, so they are tested directly. */
(function () {
  'use strict';

  /** Escape anything from the hub before it goes into innerHTML. */
  function esc(value) {
    return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function int(n) { return Number(n || 0).toLocaleString('en-US'); }
  /** A call with no price is unknown, never free (#654). */
  function usd(n) { return n === null || n === undefined ? 'unknown' : '$' + Number(n).toFixed(6); }
  function tokens(row) { return int((row.tokens_in || 0) + (row.tokens_out || 0)); }
  function spend(row) { return usd(row.cost_usd) + (row.unpriced ? ' <span class="unpriced">(' + int(row.unpriced) + ' unpriced)</span>' : ''); }

  /** Every budget over its cost limit: the run, then each member and team by name. */
  function overruns(run, members, teams) {
    var out = [];
    if (run && run.cost && run.cost.limit !== null && run.cost.used > run.cost.limit) out.push({ what: 'run', used: run.cost.used, limit: run.cost.limit });
    (members || []).forEach(function (m) {
      if (m.cost_limit !== null && m.cost_usd !== null && m.cost_usd > m.cost_limit) out.push({ what: m.name, used: m.cost_usd, limit: m.cost_limit });
    });
    (teams || []).forEach(function (t) {
      if (t.cost_limit !== null && t.cost_usd !== null && t.cost_usd > t.cost_limit) out.push({ what: 'team ' + t.team, used: t.cost_usd, limit: t.cost_limit });
    });
    return out;
  }

  /** One budget bar; `over` is what the CSS turns red. */
  function bar(label, used, limit, unpriced) {
    var over = limit !== null && used !== null && used > limit;
    var width = limit === null || limit <= 0 ? (over ? 100 : 0) : Math.min(100, Math.round(((used || 0) / limit) * 100));
    return '<div class="budget' + (over ? ' over' : '') + '" data-over="' + (over ? 'true' : 'false') + '">'
      + '<span class="budget-label">' + esc(label) + '</span>'
      + '<span class="budget-track"><span class="budget-fill" style="width:' + width + '%"></span></span>'
      + '<span class="budget-text">' + (limit === null ? 'no limit' : usd(used) + ' of ' + usd(limit)) + (over ? ' OVER' : '')
      + (unpriced ? ' +' + int(unpriced) + ' unpriced' : '') + '</span></div>';
  }

  function members(rows) {
    if (!rows.length) return '<p class="empty">no members.</p>';
    return '<h3>Per member</h3><table><thead><tr><th>member</th><th>team</th><th>calls</th><th>tokens</th><th>cost</th><th>budget</th></tr></thead><tbody>'
      + rows.map(function (m) {
        var over = m.cost_limit !== null && m.cost_usd !== null && m.cost_usd > m.cost_limit;
        return '<tr class="' + (over ? 'over' : '') + '"><td>' + esc(m.name) + (over ? ' <span class="over-tag">OVER</span>' : '') + '</td>'
          + '<td>' + esc(m.team || '') + '</td><td>' + int(m.calls) + '</td><td>' + tokens(m) + '</td><td>' + spend(m) + '</td>'
          + '<td>' + (m.cost_limit === null ? 'no limit' : usd(m.cost_usd) + ' of ' + usd(m.cost_limit)) + '</td></tr>';
      }).join('') + '</tbody></table>';
  }

  function tasks(rows) {
    if (!rows.length) return '<p class="empty">no task spend.</p>';
    return '<h3>Per task</h3><table><thead><tr><th>task</th><th>calls</th><th>tokens</th><th>cost</th></tr></thead><tbody>'
      + rows.map(function (t) {
        return '<tr><td>' + (t.id === null ? '—' : '#' + esc(t.id)) + (t.title ? ' ' + esc(t.title) : '') + '</td><td>' + int(t.calls) + '</td>'
          + '<td>' + tokens(t) + '</td><td>' + spend(t) + '</td></tr>';
      }).join('') + '</tbody></table>';
  }

  function teams(rows) {
    if (!rows.length) return '';
    return '<h3>Per team</h3><table><thead><tr><th>team</th><th>members</th><th>tokens</th><th>cost</th><th>budget</th></tr></thead><tbody>'
      + rows.map(function (t) {
        var over = t.cost_limit !== null && t.cost_usd !== null && t.cost_usd > t.cost_limit;
        return '<tr class="' + (over ? 'over' : '') + '"><td>' + esc(t.team) + (over ? ' <span class="over-tag">OVER</span>' : '') + '</td><td>' + int(t.members) + '</td>'
          + '<td>' + tokens(t) + '</td><td>' + spend(t) + '</td>'
          + '<td>' + (t.cost_limit === null ? 'no limit' : usd(t.cost_usd) + ' of ' + usd(t.cost_limit)) + '</td></tr>';
      }).join('') + '</tbody></table>';
  }

  /** The whole panel as HTML. No DOM, so a test reads it as a string. */
  function render(state) {
    var d = state && state.data;
    if (state && state.error) return '<div class="panel panel-error">costs: ' + esc(state.error) + '</div>';
    if (!d) return '<div class="panel panel-loading">costs: loading…</div>';
    var total = d.total || {};
    var over = overruns(d.run, d.members, d.teams);
    var h = ['<div class="panel panel-costs">', '<h2>Costs</h2>'];
    h.push('<div class="totals" data-calls="' + int(total.calls) + '">' + int(total.calls) + ' calls, '
      + int((total.tokens_in || 0) + (total.tokens_out || 0)) + ' tokens, ' + spend(total) + '</div>');
    h.push(bar('run', d.run && d.run.cost ? d.run.cost.used : null, d.run && d.run.cost ? d.run.cost.limit : null, d.run && d.run.cost ? d.run.cost.unpriced_calls : 0));
    if (over.length) h.push('<p class="over-banner">over budget: ' + over.map(function (o) { return esc(o.what) + ' (' + usd(o.used) + ' of ' + usd(o.limit) + ')'; }).join(', ') + '</p>');
    h.push(members(d.members || []), tasks(d.tasks || []), teams(d.teams || []));
    h.push('</div>');
    return h.join('');
  }

  function initial() { return { data: null, error: null, dirty: true, lastSeq: 0 }; }

  /** A metering event (or a turn/task event while there is no snapshot yet) asks for one refresh. */
  function applyEvent(state, item) {
    var next = { data: state.data, error: state.error, dirty: state.dirty, lastSeq: state.lastSeq };
    if (item && typeof item.seq === 'number') next.lastSeq = item.seq;
    if (!item || item.kind === 'call' || item.kind === 'turn' || item.kind === 'task' || item.kind === 'result') next.dirty = true;
    return next;
  }

  /**
   * The shell calls this with the element and `ctx = { events, fetchJSON, stream }`. `ctx.fetchJSON(command, args)`
   * runs an operator command; `ctx.events(fn)` subscribes to the /events stream. Only this wiring touches the DOM.
   */
  function mount(el, ctx) {
    var state = initial();
    var paint = function () { if (el) el.innerHTML = render(state); };
    var refresh = function () {
      return ctx.fetchJSON('costs', {}).then(function (data) { state.data = data; state.error = null; state.dirty = false; paint(); })
        .catch(function (e) { state.error = (e && e.message) || String(e); paint(); });
    };
    var onEvent = function (item) { state = applyEvent(state, item); if (state.dirty) refresh(); };
    if (ctx && ctx.events) ctx.events(onEvent);
    else if (ctx && ctx.stream && ctx.stream.on) ctx.stream.on('event', onEvent);
    paint();
    refresh();
    return { refresh: refresh, state: function () { return state; } };
  }

  var panel = { title: 'Costs', order: 40, initial: initial, applyEvent: applyEvent, render: render, mount: mount,
    overruns: overruns, bar: bar, spend: spend, esc: esc };
  if (typeof window !== 'undefined' && window.agentboxUI && typeof window.agentboxUI.register === 'function') window.agentboxUI.register('costs', panel);
  if (typeof module !== 'undefined' && module.exports) module.exports = panel; // node:test reaches the pure parts without a browser
})();
