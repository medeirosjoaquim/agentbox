// Live status panel (#651, UI-2 of #649): members, their states and queues, bus health, watchdog incidents,
// budget banners and mainframe status. Plain browser script, no build step: it registers with window.agentboxUI
// (#650) and refetches the hub's own `ui_status` operator read (status + health + watchdog + budget + mainframe +
// page) on a timer and whenever the shared /events stream fires. No second source of truth, no new numbers.
(function () {
  'use strict';
  var ui = typeof window !== 'undefined' && window.agentboxUI;
  if (!ui || typeof ui.register !== 'function') return;

  function esc(v) {
    return String(v === null || v === undefined ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function age(ms) {
    if (ms === null || ms === undefined) return 'none';
    var s = Math.max(0, Math.floor(Number(ms) / 1000));
    if (s < 60) return s + 's';
    if (s < 3600) return Math.floor(s / 60) + 'm';
    if (s < 86400) return Math.floor(s / 3600) + 'h' + String(Math.floor((s % 3600) / 60)).padStart(2, '0') + 'm';
    return Math.floor(s / 86400) + 'd';
  }

  function usd(n) {
    if (n === null || n === undefined) return 'unknown';
    return '$' + Number(n).toFixed(6);
  }

  // Busy / idle / waiting / paused / suspect from the hub's own status fields (member_state + state).
  function stateOf(a) {
    var s = String((a && a.state) || '');
    var ms = String((a && a.member_state) || '');
    if (s === 'suspect') return 'suspect';
    if (s.indexOf('paused') === 0 || ms === 'paused') return 'paused';
    if (ms === 'busy' || s === 'active') return 'busy';
    if (ms === 'waiting' || s === 'waiting') return 'waiting';
    return 'idle';
  }

  function memberRows(d) {
    var agents = (d.status && d.status.agents) || [];
    var byWatchdog = {};
    ((d.watchdog && d.watchdog.members) || []).forEach(function (m) { byWatchdog[m.name] = m; });
    var byQueue = {};
    ((d.health && d.health.queues) || []).forEach(function (q) { if (q.kind === 'member') byQueue[q.name] = q; });
    return agents.map(function (a) {
      var m = byWatchdog[a.name] || { team: null, tokens_in: 0, tokens_out: 0, cost_usd: null, unpriced: 0, priced: 0, turns: 0, cost_limit: null, turn_limit: null };
      var q = byQueue[a.name] || { depth: 0, oldest_ms: null };
      return {
        name: a.name, role: a.role || '', team: m.team || null, state: stateOf(a),
        task: a.task === null || a.task === undefined ? null : a.task,
        unread: q.depth || 0, oldest_ms: q.oldest_ms === undefined ? null : q.oldest_ms,
        last_activity_at: a.last_activity_at === undefined ? null : a.last_activity_at,
        last_progress: a.last_progress || null,
        model: (d.models && d.models[a.name]) || a.harness || a.kind || '',
        tokens_in: m.tokens_in || 0, tokens_out: m.tokens_out || 0, cost_usd: m.cost_usd, unpriced: m.unpriced || 0,
      };
    });
  }

  function healthStrip(d) {
    var h = d.health || { queues: [], alerts: [], worst: [], oldest_stuck: null, slowest: null };
    var incidents = (d.watchdog && d.watchdog.incidents) || [];
    var total = (h.queues || []).reduce(function (n, q) { return n + (q.depth || 0); }, 0);
    var out = [];
    out.push('<div class="ab-health" data-queues="' + (h.queues || []).length + '" data-stuck="' + (h.alerts || []).length
      + '" data-unread-depth="' + total + '" data-watchdog-open="' + incidents.length + '">');
    out.push('<h4>Bus health</h4>');
    out.push('<div class="ab-line">' + esc((h.queues || []).length + ' queues, ' + (h.alerts || []).length + ' stuck; unread depth ' + total
      + '; oldest stuck ' + (h.oldest_stuck ? h.oldest_stuck.queue.name + ' ' + age(h.oldest_stuck.age_ms) + ' (' + h.oldest_stuck.why + ')' : 'none')
      + '; slowest delivery ' + (h.slowest ? h.slowest.queue + ' ' + h.slowest.ms + ' ms' : 'none') + '.') + '</div>');
    (h.worst || []).forEach(function (q) {
      out.push('<div class="ab-queue" data-queue="' + esc(q.name) + '" data-depth="' + (q.depth || 0)
        + '" data-p50="' + (q.delivered_p50 == null ? '' : q.delivered_p50) + '" data-p90="' + (q.delivered_p90 == null ? '' : q.delivered_p90) + '">'
        + esc(q.name + ': ' + (q.depth || 0) + ' unread' + (q.oldest_ms != null ? ', oldest ' + age(q.oldest_ms) : '')
          + ', p50 ' + (q.delivered_p50 == null ? 'n/a' : q.delivered_p50 + ' ms') + ', p90 ' + (q.delivered_p90 == null ? 'n/a' : q.delivered_p90 + ' ms')
          + (q.stuck ? ' STUCK: ' + q.why : '')) + '</div>');
    });
    out.push('<div class="ab-line" data-incidents="' + incidents.length + '">Watchdog open incidents: ' + incidents.length
      + (incidents.length ? ' — ' + incidents.map(function (i) { return '[' + i.kind + '] ' + i.evidence; }).join(' | ') : '') + '</div>');
    var b = d.budget;
    if (b) {
      out.push('<div class="ab-line" data-budget-paused="' + esc(b.paused_reason || '') + '">Run budget: ' + (b.turns_used || 0)
        + (b.turns_limit != null ? '/' + b.turns_limit : '') + ' turns, ' + usd(b.cost_used || 0)
        + (b.cost_limit != null ? ' of $' + Number(b.cost_limit).toFixed(2) : '') + (b.paused_reason ? ' PAUSED: ' + b.paused_reason : '') + '</div>');
      if (b.paused_reason) out.push('<div class="ab-banner" data-banner="budget">BUDGET: run paused: ' + esc(b.paused_reason) + '</div>');
    } else {
      out.push('<div class="ab-line">Run budget: none open.</div>');
    }
    incidents.filter(function (i) { return i.kind === 'budget'; }).forEach(function (i) {
      out.push('<div class="ab-banner ab-overrun" data-banner="overrun">OVERRUN: ' + esc(i.evidence) + '</div>');
    });
    if (d.page && d.page.counts) {
      out.push('<div class="ab-line" data-page-counts="' + d.page.counts.waiting + ',' + d.page.counts.stuck + ',' + d.page.counts.inflight + '">Page: waiting on you '
        + d.page.counts.waiting + ', stuck ' + d.page.counts.stuck + ', in flight ' + d.page.counts.inflight + '.</div>');
    }
    out.push('</div>');
    return out.join('');
  }

  function membersTable(d) {
    var now = d.now || Date.now();
    var rows = memberRows(d);
    if (!rows.length) return '<div class="ab-line">No members.</div>';
    var out = ['<table class="ab-members"><thead><tr><th>Name</th><th>Role / team</th><th>State</th><th>Task</th><th>Unread</th><th>Oldest</th><th>Last activity</th><th>Model</th><th>Tokens</th><th>Cost</th></tr></thead><tbody>'];
    rows.forEach(function (r) {
      var cost = r.cost_usd == null ? (r.unpriced ? 'unknown (' + r.unpriced + ' unpriced)' : 'unknown') : usd(r.cost_usd);
      var oldest = r.oldest_ms == null ? 'none' : age(r.oldest_ms);
      var last = r.last_activity_at == null ? 'none' : age(now - r.last_activity_at) + (r.last_progress ? ' (' + r.last_progress + ')' : '');
      out.push('<tr class="ab-member" data-member="' + esc(r.name) + '" data-state="' + esc(r.state) + '" data-task="' + (r.task == null ? '' : r.task)
        + '" data-unread="' + r.unread + '" data-oldest-ms="' + (r.oldest_ms == null ? '' : r.oldest_ms)
        + '" data-tokens-in="' + r.tokens_in + '" data-tokens-out="' + r.tokens_out + '" data-cost="' + (r.cost_usd == null ? '' : r.cost_usd)
        + '" data-unpriced="' + r.unpriced + '" data-model="' + esc(r.model) + '">'
        + '<td>' + esc(r.name) + '</td>'
        + '<td>' + esc([r.role, r.team].filter(Boolean).join(' / ') || 'none') + '</td>'
        + '<td><span class="ab-state ab-state-' + esc(r.state) + '">' + esc(r.state) + '</span></td>'
        + '<td>' + (r.task == null ? 'none' : 'task ' + esc(r.task)) + '</td>'
        + '<td>' + r.unread + '</td>'
        + '<td>' + esc(oldest) + '</td>'
        + '<td>' + esc(last) + '</td>'
        + '<td>' + esc(r.model || 'unknown') + '</td>'
        + '<td>' + r.tokens_in + ' in / ' + r.tokens_out + ' out</td>'
        + '<td>' + esc(cost) + '</td></tr>');
    });
    out.push('</tbody></table>');
    return out.join('');
  }

  function mainframePanel(d) {
    var mf = d.mainframe;
    if (!mf || !mf.active) return '';
    var out = ['<div class="ab-mainframe" data-mainframe="active"><h4>Mainframe</h4>'];
    (mf.roles || []).forEach(function (r) {
      out.push('<div class="ab-mf-role" data-role="' + esc(r.role) + '" data-up="' + (r.up ? 'true' : 'false') + '">'
        + esc(r.name + ' (' + r.role + '): ' + (r.up ? 'up' : 'down') + ' ' + age(r.age_ms) + (r.age_ms == null ? ' (never)' : '')
          + (r.paused ? ' PAUSED' : '') + (r.task != null ? ' task ' + r.task : '')
          + (r.pending && r.pending.length ? ' pending ' + r.pending.map(function (p) { return 'run ' + p.run + ' step ' + p.step; }).join(', ') : '')
          + (r.channels && r.channels.length ? ' in ' + r.channels.join(', ') : '')) + '</div>');
    });
    var diff = mf.diff || [];
    out.push('<div class="ab-mf-diff" data-drift="' + diff.length + '">' + (diff.length ? 'Kit drift: ' + diff.map(esc).join(' | ') : 'Kit matches config (no drift).') + '</div>');
    out.push('</div>');
    return out.join('');
  }

  function renderStatus(d, error) {
    var out = ['<div class="ab-status">'];
    if (error) out.push('<div class="ab-error">status error: ' + esc(error) + '</div>');
    if (!d) {
      out.push('<div class="ab-line">Loading status...</div></div>');
      return out.join('');
    }
    out.push('<h3>Live status</h3>');
    out.push(healthStrip(d));
    out.push('<h4>Members</h4>');
    out.push(membersTable(d));
    out.push(mainframePanel(d));
    out.push('</div>');
    return out.join('');
  }

  // The shell's ctx.fetchJSON(cmd, args) calls the hub operator/MCP read and returns its data (unwrapping {ok, data}).
  function fetchStatus(ctx) {
    if (!ctx || typeof ctx.fetchJSON !== 'function') return Promise.reject(new Error('ctx.fetchJSON is not available'));
    return Promise.resolve(ctx.fetchJSON('ui_status', {})).then(function (r) {
      return r && r.ok !== undefined && Object.prototype.hasOwnProperty.call(r, 'data') ? r.data : r;
    });
  }

  function subscribe(target, fire) {
    if (!target) return function () {};
    try {
      if (typeof target === 'function') {
        var off = target(fire);
        return typeof off === 'function' ? off : function () {};
      }
      if (typeof target.on === 'function') {
        target.on('event', fire);
        target.on('message', fire);
        return function () { if (typeof target.off === 'function') { target.off('event', fire); target.off('message', fire); } };
      }
      if (typeof target.subscribe === 'function') {
        var unsubscribe = target.subscribe(fire);
        return typeof unsubscribe === 'function' ? unsubscribe : function () {};
      }
      if (typeof target.addEventListener === 'function') {
        target.addEventListener('event', fire);
        target.addEventListener('message', fire);
        return function () { target.removeEventListener('event', fire); target.removeEventListener('message', fire); };
      }
    } catch (e) { /* the timer still refreshes */ }
    return function () {};
  }

  function mount(el, ctx) {
    var data = null, error = null, disposed = false, loading = false, again = false;
    function paint() { el.innerHTML = renderStatus(data, error); }
    function load() {
      if (disposed) return Promise.resolve();
      if (loading) { again = true; return Promise.resolve(); }
      loading = true;
      return fetchStatus(ctx).then(function (d) {
        if (disposed) return;
        data = d; error = null; paint();
      }, function (e) {
        if (disposed) return;
        error = String((e && e.message) || e); paint();
      }).then(function () {
        loading = false;
        if (again && !disposed) { again = false; return load(); }
        return undefined;
      });
    }
    paint();
    load();
    var timer = typeof setInterval === 'function' ? setInterval(load, 2000) : null;
    var offEvents = subscribe(ctx && ctx.events, load);
    var offStream = subscribe(ctx && ctx.stream, load);
    return function () {
      disposed = true;
      if (timer) clearInterval(timer);
      offEvents();
      offStream();
    };
  }

  ui.register('status', { title: 'Status', order: 10, mount: mount });

  // Pure helpers for tests and other panels; harmless in the page.
  if (typeof window !== 'undefined') {
    window.agentboxStatusPanel = { stateOf: stateOf, renderStatus: renderStatus, healthStrip: healthStrip, membersTable: membersTable, mainframePanel: mainframePanel };
  }
})();
