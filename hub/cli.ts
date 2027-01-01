import { resolveAddress, type Address } from './address.ts';
import { spawn } from 'node:child_process';
import { ensureVm, listVms, removeVm } from './agents.ts';
import { CONFIG_PATH, budgetLimits, loadConfig, profileSummaries } from './config.ts';
import { KITS, MAINFRAME_ROLES, startLiveRun } from './lifecycle.ts';
import { createServer, type AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { duration, oneLine } from './format.ts';
import { fileURLToPath } from 'node:url';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { restoreSpawned } from './fleet.ts';
import { freeName, login, pickStrategies, providerStates, RECORD_NOTE, secretNames, STRATEGIES } from './login.ts';
import { openPr } from './github.ts';
import { MAINFRAME, bootMainframe, mainframeConfigPatch, mainframeStatus, statusLine, mainframeDiff } from './mainframe.ts';
import { buildImage } from './image.ts';
import { buildReport, reportHtml, reportMarkdown } from './report.ts';
import { boardFrom, boardText } from './board.ts';
import { NOT_RUNNING, operator, OPERATOR_FILE, type OperatorCommand } from './operator.ts';
import { uiUrl } from './ui.ts';
import { pageText, type Page } from './page.ts';
import { inspect, inspectText } from './inspect.ts';
import { replayRun, replayText } from './replay.ts';
import { tellLead } from './notify.ts';
import { Repo, repoProblem } from './repo.ts';
import { exportRunJson } from './export.ts';
import { relativeRoots, writeTraces } from './traces.ts';
import { cancelRun, decideRun, retryRun, runView, runsSummary, showRun } from './runs.ts';
import { heartbeatControlLine, heartbeatStatus } from './scheduler.ts';
import { isKeyed, missingKeys, removeSecret, secretUses, setSecret } from './secrets.ts';
import { Meter, usd } from './metering.ts';
import { doctor, doctorText } from './doctor.ts';
import { Store, prLabel, type WorkerState } from './store.ts';
import { WorkflowWatcher, workflowPath } from './workflow.ts';
import { busHealth, healthText } from './health.ts';
import { knownMembers, lazyModule, lazyText } from './lazy-cli.ts';
import { watch } from './watch.ts';
import { syncMerges } from './tracker.ts';
import { buildLedger, buildTeamLedger, formatLedger, formatTeamLedger, taskLedger } from './ledger.ts';

const USAGE = `usage:
  agentbox <command> [options]

RUN
  live --goal <text> --agents <harness[:model[=n]],...> [--kit team|chat|review] [--budget-usd X] [--seconds Y]
         [--stop-when-idle] [--runs-root DIR] [--port N]
                                         one call, one run: a directory with a hub in it, the agents of the kit, the goal as the first task
  add <role> <title> <spec> [dep,dep] [--agent name | --team name]   queue a task, for one agent or one team only
  spawn <harness> <role> [--wait]       create an agent from a harness; --wait until it is ready
  build                                 build the VM template
  up [agent...]                         create missing VMs
  mainframe up [--repo <path>] [--tracker <label,...>]
                                         boot the AMP mainframe (#575): the team with the supervisor as lead, the three
                                         shared channels and the eight roles as durable workers, each in its own workspace
                                         with its own tools; written into the config, so restart the hub to run them
  mainframe status                      one line per role: up or down from its last event and its age, pending runs,
                                         its channels and its paused state (#618)
  mainframe diff                        the kit against the config: every drift, one per line; exits 1 on a difference (#618)
  rm <agent...>                         delete VMs and any work not collected by the hub

TALK
  chat                                  talk to the orchestrator
  ask <text>                            send it one message; replies go to your inbox
  ask --reply <id> <text>              answer its message <id>; only this resumes an agent waiting for you
  send <agent> [--reply <id>] <text>   message an agent; --reply answers its message <id>

SEE STATE
  status                                list tasks, with what each one cost and why one is not running
  board                                 one read: unowned, claimed and stalled tasks, findings, notes, decisions
  health                                bus health: queue depth, oldest unread, open claims, delivery latency, stuck envelopes
  resolve <address>                     who an address reaches right now: member:<name>, team:<id|name>, ch:<name>, coop: or human
  lazy <member> [--busreq]              a member's start state (running, idle, reset pending); --busreq asks the hub to
                                        start an idle one, once
  ui [--port N]                         the live web UI; reuses a running hub, or starts its HTTP surface on port N
  watch [--kind a,b] [--member x] [--task n] [--since seq] [--ws]
                                       the live event stream, in order, from a sequence; read-only
  agents                                the agents of the running hub: state, task, unread mail
  report [run|latest|all] [--out DIR] [--live [--for MS]]
                                         the run report from the event log: agents, task timeline, who talked to whom,
                                         claims, stalls, cost and the rubric; --out writes report.md and report.html there,
                                         --live prints it, then streams new events until Ctrl-C (or --for)
  timeline [run]                        what happened, in order: the newest run, or one by its id
  workflow                              the workflow policy from WORKFLOW.md: what applies now, and why a bad edit was refused
  inspect [--after-seq n] [--limit k] [--wait-idle]   the append-only event log after a sequence number; next: is the cursor
  replay <run> --to-seq <n>              the board as it was at a sequence number
  runs                                  every goal run: current step, blockers, next action
  run <id>                              one run in full

BUDGET
  budget                                the budget of the run: turns and time used against the limits, cost, and whether it is paused
  budget resume                            let a run paused at a limit go on
  budget limits [--turns N] [--minutes N] [--cost X]   raise or lower the limits; what you leave out stays
  budget new                               end this run; the next turn opens one with a fresh budget

MAINTAIN
  login [provider...]      sign in and store the token or key; shows a menu without a name
  login status                          which providers are recorded as stored, or signed in with Pi
  doctor                                one preflight: git, repo.path, keys, msb, msb doctor, the image, /dev/kvm, the msb home and secret store, gh, git push; each red line with its fix
  secret set <name>                     store or replace a key (asks for it, or reads stdin)
  secret rm <name>                      delete a stored key
  secret ls                             which agents use which key
  pause <agent> [--now]                 no new turns; --now cuts off a running turn. Mail waits
  resume <agent>                        let a paused agent work again; its mail is delivered
  drain <agent>                         let it finish its turn, then pause it
  interrupt <member> [--stop] <text>    bring text into its turn at the next tool call; --stop ends the turn
  remove <agent>                        delete a spawned agent and its VM, when it is idle
  cancel <id> <reason>                  stop an open task; what was committed is kept
  claim <agent> [--label x] [--lane n]   claim a task for an agent, as its task_claim does
  monitor add <source> <repo> [--branch b] [--tag-pattern p] [--interval-ms n]
                                         an event source the hub polls: github-release, github-check, fake-ci
  monitor list | rm <id>
  rule add <event> task <role> <title> <spec> | rule add <event> wake|unblock <agent>
                                         what source.release, source.ci-red or source.ci-green does
  rule list | rm <id>
  heartbeat <agent> disable             no scheduled heartbeat turns for the agent
  heartbeat <agent> enable              scheduled heartbeat turns again
  heartbeat <agent> pause <minutes>     none until then; it resumes on its own
  heartbeat <agent> wake                one heartbeat turn now, whatever its state
  log                                   recent messages
  inbox                                 messages addressed to you
  notes                                 the notes board: id, author, title
  note show <id>                        print one note in full
  note rm <id>                          delete a note (only the human can)
  findings <task_id>                    active findings for a task
  finding promote <task_id> <topic> <body>  promote an observation into a finding
  finding search [--all] [--task <id>] [text]  findings, archived ones only with --all; the retention policy is shown
  mcp                                   how to connect your own MCP client
  team charter <name> [text]             the team's charter note, set or shown
  team members <name> [agent ...]        the team's members, listed or set (role 'lead' with --lead <agent>)
  team propose <name> <title> <spec> [--deadline <iso>]  propose a decision the team votes on
  team vote <id> yes|no                  cast your vote on a proposal
  team budget <name> [--turns N] [--cost X]  show or set the team's hourly budget
  team decisions [name]                  the team's decisions, or every team's
  veto [reason]                          stop every team; with --team <name>, that team only
  veto list                              the vetoes recorded, with which still stand
  veto lift <id>                        lift a veto: the teams it stopped may work again
  retry <id>                            requeue a failed task
  tracker sync [--label #N]             read the pull request of each task from the tracker: mark it merged or closed (#619)
  ledger [--member|--team|--task <id>]  contribution per member and team; one task's state and merged credit (#619)
  run decide <id> <answer>              answer the step that waits for you
  run retry <id> [step]                 queue a failed step again; without a step, every failed one
  run cancel <id>                       stop a run
  run export <id> [file]               a redacted export of the run, as JSON: no message bodies or secrets
  export-traces [run|latest|all] --out DIR
                                         the run as AutoSaddler traces: one case per task, one session per agent
                                         turn, a normalized trace per case; credentials and project paths scrubbed
  pr <id> [--base <branch>] [--title <text>] [--allow-workflows] [--print]
                                         push a finished task and open a PR from the host, with your gh login;
                                         --print (or github.open off) pushes only and prints the gh command
spawn, agents, pause, resume, drain, interrupt, remove, cancel and send go through the running hub: start it first (npm start).`;

const cfg = loadConfig(CONFIG_PATH);
const store = new Store(cfg.db);
restoreSpawned(cfg, store);
const lead = cfg.agents.find((a) => a.orchestrator)?.name;
const [cmd, ...args] = process.argv.slice(2);
function die(msg: string): never { console.error(msg); process.exit(1); }

process.on('uncaughtException', (e: Error & { stderr?: string }) => die(e.stderr?.trim() || e.message));

/** Terminal escape sequences, 7- or 8-bit: CSI (`ESC [` … a letter) and OSC (`ESC ]` … BEL or `ESC \`). */
const ESCAPE_SEQUENCE = /(?:\x1b\[|\x9b)[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/gu;
/** The canonical form of a parsed address: `member:<name>`, `team:<id|name>`, `ch:<name>`, `coop:` or `human` (#604). */
const addressText = (a: Address): string => a.kind === 'member' ? `member:${a.name}`
  : a.kind === 'team' ? `team:${a.key}`
  : a.kind === 'channel' ? `ch:${a.name}`
  : a.kind === 'coop' ? 'coop:' : 'human';
/**
 * Text from an agent (notes, messages, task titles): escape sequences are removed and other control or invisible
 * characters are shown as escapes, so none of it reaches the terminal as a command. Newlines and tabs stay.
 */
const printable = (s: string) => s.replace(ESCAPE_SEQUENCE, '')
  .replace(/\p{C}/gu, (c) => (c === '\n' || c === '\t' ? c : `\\u{${c.codePointAt(0)!.toString(16)}}`));
const record = async (name: string, ok: boolean) => {
  if (ok) return store.recordSecret(name);
  store.forgetSecret(name);
  await removeSecret(name);
};
const showInbox = () => {
  // Envelope display: sender, subject (msg_id or empty), body summary; full body fetched on demand (refs #511).
  const envelopes = store.envelopes('human', 20);
  for (const env of envelopes) {
    console.log(`[${env.msg_id ?? 'no-id'}] ${env.sender}${env.task_id ? ` (task ${env.task_id})` : ''}: ${printable(env.body_summary)}`);
  }
};
/** Sends for the human, as an answer to message `replyTo` if given. Only an answer resumes an agent that waits for the human. */
const say = (to: string, body: string, replyTo?: number) => {
  if (replyTo !== undefined) {
    const asked = store.message(replyTo);
    if (!asked || asked.recipient !== 'human' || asked.sender !== to) die(`Message ${replyTo} is not a message you got from "${to}".`);
  }
  waitingForAnswer(to, store.send({ from: 'human', to, body, taskId: store.currentTask(to)?.id ?? null, replyTo: replyTo ?? null }), replyTo);
};
/** Where the agent is waiting for the human, say how to answer. `sent` is the message just sent to it. */
const waitingForAnswer = (to: string, sent: number, replyTo?: number) => {
  const open = store.waitingOn('human').filter((t) => t.owner === to);
  if (open.length && !open.some((t) => t.waiting_for === sent || t.waiting_for === replyTo)) {
    console.log(`${to} is waiting for your answer to message ${open[0]!.waiting_for}. To give it: npm run cli -- ${cmd === 'send' ? `send ${to}` : 'ask'} --reply ${open[0]!.waiting_for} <text>`);
  }
};
const askLead = (text: string) => {
  if (!lead) die('Set "orchestrator" in the config first');
  say(lead!, text);
};
/** Where a message is an open question to the human, how to answer it. */
const howToReply = (m: { id: number; sender: string }) => {
  const t = store.waitingOn('human').find((x) => x.waiting_for === m.id);
  return t ? `\n  (it waits for your answer: npm run cli -- send ${m.sender} --reply ${m.id} <text>)` : '';
};
/** One command for the running hub. It says so when that hub is down. */
const through = async (cmd: OperatorCommand, args: unknown) => {
  try { return await operator(cfg, cmd, args); }
  catch (e) { die((e as Error).message); }
};
const stateOf = (s: { name: string; state: string }) => `${s.name}: ${s.state}`;

// No command: the human's page, the three sections with their actions (#398). The running hub knows the agents'
// states; without it the board says what the database alone knows, and that the hub is down.
if (cmd === undefined) {
  try {
    console.log(printable(pageText((await operator(cfg, 'page', {})) as unknown as Page)));
  } catch (e) {
    if (!(e as Error).message.startsWith(NOT_RUNNING)) die((e as Error).message);
    console.log(printable(`The hub is not running: start it with npm start. ${boardText(boardFrom(store, cfg))}`));
  }
  store.close();
  process.exit(0);
}

switch (cmd) {
  case 'help':
    console.log(USAGE);
    break;
  case 'chat': {
    if (!lead) die('Set "orchestrator" in the config first');
    console.log(`Talking to ${lead}. The hub must be running. Ctrl+C to leave.`);
    showInbox();
    const poll = setInterval(showInbox, 1000);
    for await (const line of createInterface({ input: process.stdin, output: process.stdout })) if (line.trim()) askLead(line);
    clearInterval(poll);
    break;
  }
  case 'ask': {
    const replyTo = args[0] === '--reply' ? Number(args[1]) : undefined;
    if (args[0] === '--reply' && (!Number.isInteger(replyTo) || args.length < 3)) die(USAGE);
    if (!(replyTo === undefined ? args : args.slice(2)).length) die(USAGE);
    askLead((replyTo === undefined ? args : args.slice(2)).join(' '));
    break;
  }
  case 'login': {
    if (args.length === 1 && args[0] === 'status') {
      const states = await providerStates(secretUses(cfg), store.storedSecrets());
      console.table(states.map(({ strategy, state, names }) => ({ provider: strategy.id, state, secrets: names.join(', ') })));
      console.log(RECORD_NOTE);
      break;
    }
    const unknown = args.filter((a) => !STRATEGIES.some((s) => s.id === a));
    if (unknown.length) die(`Choose from: ${STRATEGIES.map((s) => s.id).join(', ')}`);
    const chosen = args.length ? STRATEGIES.filter((s) => args.includes(s.id)) : await pickStrategies(secretUses(cfg), store.storedSecrets());
    if (!chosen.length) die('Nothing selected.');
    const results: string[] = [];
    const add: string[] = [];
    const into: string[] = [];
    const stale = new Set<string>();
    const harnesses = Object.keys(cfg.harnesses);
    const vms = new Set(await listVms().catch(() => []));
    // One failure must not stop the others.
    for (const s of chosen) {
      const { variable, hosts, kind, model, env, store: fallback } = s;
      const all = secretUses(cfg);
      const uses = all.filter((u) => u.variable === variable);
      const names = secretNames(s, all);
      if (!uses.length && names[0] !== fallback) {
        console.log(`"${fallback}" holds another key in your config, so this one goes to "${names[0]}".`);
      }
      try {
        await login(s, names, setSecret, record);
        results.push(`ok      ${s.label}`);
        if (!uses.length) {
          // Harnesses of this kind without the key they read get it, instead of a second of the kind beside them (same rule as the hub's start check).
          const keyless = Object.entries(cfg.harnesses).filter(([, h]) => h.kind === kind && !h.command && !isKeyed(h));
          for (const [name, h] of keyless) {
            const more = { ...(model && !h.model ? { model } : {}),
              ...(Object.keys(env ?? {}).some((k) => !(k in h.env)) ? { env: { ...env, ...h.env } } : {}),
              secrets: { ...h.secrets, [variable]: { store: names[0], hosts } } };
            into.push(`To use it, add to harness "${name}" in your config:\n\n  ${Object.entries(more).map(([k, v]) => `"${k}": ${JSON.stringify(v)}`).join(',\n  ')}`);
          }
          if (!keyless.length) {
            const harness = freeName(s.id, harnesses); // pasting it must not replace a harness you have
            harnesses.push(harness);
            add.push(`"${harness}": ${JSON.stringify({ kind, model, env, secrets: { [variable]: { store: names[0], hosts } } })}`);
          }
        }
        for (const u of uses) if (vms.has(u.agent)) stale.add(u.agent);
      } catch (e) {
        results.push(`failed  ${s.label}: ${(e as Error).message}`);
        process.exitCode = 1;
      }
    }
    console.log(`\n${results.join('\n')}`);
    if (add.length) console.log(`\nTo use them, add under "harnesses" in your config:\n\n${add.join(',\n')}`);
    if (into.length) console.log(`\n${into.join('\n')}`);
    if (stale.size) console.log(`\nThese VMs keep the old value until restarted: msb restart ${[...stale].join(' ')}`);
    break;
  }
  case 'secret': {
    const [action, name] = args;
    const uses = secretUses(cfg);
    if (action === 'ls') { console.table(uses); break; }
    if (!name || (action !== 'set' && action !== 'rm')) die(USAGE);
    if (action === 'rm') { await removeSecret(name!); store.forgetSecret(name!); break; }
    const users = uses.filter((u) => u.secret === name).map((u) => u.agent);
    if (!users.length) die(`No agent in the config uses "${name}"`);
    await setSecret(name!);
    store.recordSecret(name!);
    const vms = (await listVms()).filter((vm) => users.includes(vm));
    if (vms.length) console.log(`These VMs keep the old key until restarted: msb restart ${vms.join(' ')}`);
    break;
  }
  case 'doctor': {
    // One table, one line per check; a red line carries its fix. Exit 1 when any is red, so a script can tell.
    const checks = await doctor(cfg, store.storedSecrets());
    const { rows, red } = doctorText(checks);
    console.table(rows);
    for (const c of checks.filter((x) => x.status === 'red')) console.log(`${c.check}: ${c.fix}`);
    console.log(red ? `${red} red line${red === 1 ? '' : 's'}: fix the first, then run doctor again.` : 'All green.');
    if (red) process.exitCode = 1;
    break;
  }
  case 'build':
    await buildImage(cfg);
    break;
  case 'up': {
    // A wrong repository path is refused before any VM is made (#338).
    if (cfg.repo) { const problem = await repoProblem(cfg.repo); if (problem) die(`${problem}\nFix "repo.path" in the config.`); }
    const vms = cfg.agents.filter((a) => a.runner === 'msb');
    for (const n of args) if (!vms.some((a) => a.name === n)) die(`Unknown VM agent "${n}"`);
    const wanted = vms.filter((a) => (!args.length || args.includes(a.name)));
    // Each problem once, however many agents have it.
    const problems = () => [...new Set(missingKeys(wanted, store.storedSecrets()))];
    // Names only, and before any VM is made: a missing key would otherwise fail inside the VM.
    const missing = problems();
    if (missing.length) die(missing.join('\n'));
    // A signal ends the creation, which then removes its half-made VM and temporary files.
    const abort = new AbortController();
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => abort.abort());
    for (const a of wanted) {
      if (abort.signal.aborted) die('Interrupted.');
      const made = await ensureVm(a, cfg, store, abort.signal).catch(async (e: Error) => {
        await sleep(100); // Ctrl-C also reaches `msb`, whose exit can be seen before our own signal
        if (abort.signal.aborted) die('Interrupted.');
        // A creation that found a key gone forgot its record, so the same lines as above name the fix.
        const missing = problems();
        if (missing.length) die(missing.join('\n'));
        throw e;
      });
      console.log(`${a.name}: ${made ? 'created' : 'already exists'}`);
    }
    break;
  }
  case 'rm':
    if (!args.length) die(USAGE);
    for (const n of args) {
      if (!cfg.agents.some((a) => a.name === n && a.runner === 'msb')) die(`Unknown VM agent "${n}"`);
      await removeVm(n);
      store.dropCreation(n);
      console.log(`${n}: removed`);
    }
    break;
  case 'add': {
    // --agent <name> pins the task to one agent; --team <name> (#475) to a team, whose members may all claim it.
    const flag = (f: string) => { const i = args.indexOf(f); return i < 0 ? undefined : args[i + 1]; };
    const agent = flag('--agent'), team = flag('--team');
    if ((args.includes('--agent') && !agent) || (args.includes('--team') && !team)) die(USAGE);
    const rest = args.filter((_, i) => !['--agent', '--team'].includes(args[i]!) && !['--agent', '--team'].includes(args[i - 1] ?? ''));
    const [role, title, spec, deps] = rest;
    if (!role || !title || !spec) die(USAGE);
    if (agent && team) die('A task is pinned to one agent or to a team, not both.');
    if (team) {
      if (!store.teamByName(team)) die(`No team ${team}`);
      // The team needs a member with the role, or the task would wait for nobody.
      const members = store.teamMembers(store.teamByName(team)!.id).map((m) => m.agent);
      if (!cfg.agents.some((a) => a.role === role && members.includes(a.name))) die(`No member of team ${team} has the role "${role}". Add one: npm run cli -- team join ${team} --agent <name>`);
    } else if (agent ? !cfg.agents.some((a) => a.name === agent && a.role === role) : !cfg.agents.some((a) => a.role === role)) {
      die(agent ? `No agent "${agent}" with role "${role}"` : `No agent has the role "${role}"`);
    }
    const dependsOn = deps ? deps.split(',').map(Number) : [];
    const id = store.createTask({ role: role!, title: title!, spec: spec!, assignee: team ? `team:${team}` : agent, createdBy: 'human', dependsOn });
    tellLead(cfg, store, `The human queued task ${id} "${title}" for role ${role}${agent ? `, pinned to ${agent}` : team ? `, for team ${team}` : ''}.`, id);
    console.log(`task ${id}${team ? ` (team ${team})` : ''}`);
    break;
  }
  case 'spawn': {
    const [harness, role] = args;
    if (!harness || !role) die(USAGE);
    const made = await through('spawn', { harness, role, wait: args.includes('--wait') }) as { name: string; state: string };
    console.log(made.state === 'waiting for its VM' ? `${made.name}: being created. Run \`agents\` to see when it is ready.` : stateOf(made));
    break;
  }
  case 'agents': {
    const { agents, creating, capacity } = await through('status', {}) as { agents: { name: string; harness: string | null; role: string; state: string; task: number | null; unread: boolean; last_error: string | null }[]; creating: string[]; capacity: { used: number; max: number } };
    console.table(agents.map(({ name, ...a }) => ({ name, ...a, error: a.last_error })));
    if (creating.length) console.log(`Still being created: ${creating.join(', ')}`);
    console.log(`Spawned agents: ${capacity.used} of ${capacity.max}.`);
    break;
  }
  case 'pause':
    if (!args[0]) die(USAGE);
    console.log(stateOf(await through('pause', { name: args[0], now: args.includes('--now') }) as { name: string; state: string }));
    break;
  case 'resume': {
    if (!args[0]) die(USAGE);
    const back = await through('resume', { name: args[0] }) as { name: string; state: string; unread: boolean };
    console.log(stateOf(back) + (back.unread ? ', reading the mail that waited' : ''));
    break;
  }
  case 'drain':
    if (!args[0]) die(USAGE);
    console.log(stateOf(await through('drain', { name: args[0] }) as { name: string; state: string }));
    break;
  case 'interrupt': {
    const [member, ...rest] = args;
    const stop = rest.includes('--stop');
    const text = rest.filter((a) => a !== '--stop').join(' ').trim();
    if (!member || !text) die(USAGE);
    const r = await through('interrupt', { name: member, text, stop }) as { id: number; status: string; note?: string };
    console.log(`Interrupt ${r.id} for ${member}: ${r.status}. ${r.note ?? ''}`.trim());
    break;
  }
  case 'live': {
    // One call, one run: a directory, a hub in it, the agents of a kit, and the goal as the first task.
    const opt = (flag: string) => { const i = args.indexOf(flag); return i === -1 ? undefined : args[i + 1]; };
    const goal = opt('--goal'), roster = opt('--agents'), kit = (opt('--kit') ?? 'team') as 'team' | 'chat' | 'review';
    if (!goal || !roster) { die(USAGE); throw new Error(); } // die never returns; this is for the types
    if (!(kit in KITS)) die(`Choose a kit from: ${Object.keys(KITS).join(', ')}`);
    const runsRoot = resolve(opt('--runs-root') ?? 'runs');
    const r = await startLiveRun({ goal, agents: roster, kit, budgetUsd: opt('--budget-usd') ? Number(opt('--budget-usd')) : undefined,
      seconds: opt('--seconds') ? Number(opt('--seconds')) : undefined, stopWhenIdle: args.includes('--stop-when-idle'),
      base: cfg, runsRoot, port: Number(opt('--port') ?? 0) || await (async () => {
        const probe = createServer(); probe.listen(0, '127.0.0.1'); await new Promise((r) => probe.once('listening', r));
        const { port } = probe.address() as AddressInfo; probe.close(); return port;
      })() });
    console.log(`${r.id}\n  directory: ${r.dir}\n  hub pid:   ${r.pid}\n  summary:   ${join(r.dir, 'summary.json')} once the run ends\n  stop it:   npm run cli -- run cancel ${r.id}` + (args.includes('--stop-when-idle') ? '' : ' (or wait: it does not stop by itself)'));
    break;
  }
  case 'monitor': {
    const [action, ...rest] = args;
    if (action === 'list') { console.table(await through('monitor_list', {})); break; }
    if (action === 'rm') { if (!rest[0]) die(USAGE); console.log(await through('monitor_remove', { id: Number(rest[0]) })); break; }
    if (action !== 'add' || rest.length < 2) die(USAGE);
    const opts: { branch?: string; tag_pattern?: string; interval_ms?: number } = {};
    for (let i = 2; i < rest.length; i++) {
      if (rest[i] === '--branch' && rest[i + 1]) opts.branch = rest[++i];
      else if (rest[i] === '--tag-pattern' && rest[i + 1]) opts.tag_pattern = rest[++i];
      else if (rest[i] === '--interval-ms' && rest[i + 1]) opts.interval_ms = Number(rest[++i]);
      else die(USAGE);
    }
    console.log(await through('monitor_add', { source: rest[0]!, repo: rest[1]!, ...opts }));
    break;
  }
  case 'rule': {
    const [action, ...rest] = args;
    if (action === 'list') { console.table(await through('rule_list', {})); break; }
    if (action === 'rm') { if (!rest[0]) die(USAGE); console.log(await through('rule_remove', { id: Number(rest[0]) })); break; }
    // rule add <event> task <role> <title> <spec> | rule add <event> wake|unblock <agent>
    if (action !== 'add' || rest.length < 3) die(USAGE);
    const body = rest[1] === 'task'
      ? (rest.length < 5 ? die(USAGE) : { action: 'task', role: rest[2], title: rest[3], spec: rest.slice(4).join(' ') })
      : { action: rest[1], agent: rest[2] };
    console.log(await through('rule_add', { event: rest[0]!, ...body } as never));
    break;
  }
  case 'remove':
    if (!args[0]) die(USAGE);
    console.log(await through('remove', { name: args[0] }));
    break;
  case 'cancel': {
    const [raw, ...why] = args;
    if (!raw || !why.length) die(USAGE);
    console.log(await through('cancel', { id: Number(raw), reason: why.join(' ') }));
    break;
  }
  case 'claim': {
    const [who, ...rest] = args;
    const filter: { label?: string; lane?: number } = {};
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--label' && rest[i + 1]) filter.label = rest[++i];
      else if (rest[i] === '--lane' && rest[i + 1]) filter.lane = Number(rest[++i]);
      else die(USAGE);
    }
    console.log(await through('claim', { agent: who ?? '', ...filter }));
    break;
  }
  case 'report': {
    const arg = args.find((a) => !a.startsWith('--') && !['out', 'live', 'for'].includes(a)) ?? 'latest';
    const opt = (flag: string) => { const i = args.indexOf(flag); return i === -1 ? undefined : args[i + 1]; };
    const out = opt('--out');
    const render = (to: string | null) => { const r = buildReport(store, to); return { md: reportMarkdown(r), html: reportHtml(r), r }; };
    const run = arg === 'all' ? null : arg;
    if (!args.includes('--live')) {
      const { md, html } = render(run);
      if (!out) { process.stdout.write(md); break; }
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, 'report.md'), md);
      writeFileSync(join(out, 'report.html'), html);
      console.log(`Report written to ${join(out, 'report.md')} and ${join(out, 'report.html')}`);
      break;
    }
    // Live: the report now, then every new event as it is logged, then the report again at the end.
    const id = run && run !== 'latest' ? run : store.hubRuns().at(-1)?.id;
    process.stdout.write(render(run).md + '\n## Live: new events\n');
    const until = opt('--for') ? Date.now() + Number(opt('--for')) : Infinity;
    let cursor = store.lastSeq();
    while (Date.now() < until) {
      const fresh = store.eventsAfter(cursor, 200, id);
      for (const e of fresh) { console.log(`${new Date(e.at).toLocaleTimeString('en-GB')} #${e.seq} ${e.kind} ${e.agent ?? 'hub'}${e.task_id ? ` task ${e.task_id}` : ''}: ${e.summary}`); cursor = e.seq; }
      await sleep(1000);
    }
    process.stdout.write('\n' + render(run).md);
    break;
  }
  case 'ui': {
    const flag = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
    const rawPort = flag('--port');
    let port = cfg.port;
    if (rawPort !== undefined) {
      if (!/^\d+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) die('--port takes a number from 1 to 65535');
      port = Number(rawPort);
    }
    const up = await operator(cfg, 'status', {}).then(() => true, () => false);
    if (up) {
      if (port !== cfg.port) die(`The hub is already running on port ${cfg.port}; use that UI or stop it first.`);
      console.log(`ui on ${uiUrl(cfg.port)} (read-only without the operator key; key file: ${OPERATOR_FILE(cfg.db)})`);
      break;
    }
    const child = spawn(process.execPath, [fileURLToPath(new URL('./main.ts', import.meta.url)), ...(port !== cfg.port ? ['--port', String(port)] : [])],
      { detached: true, stdio: 'ignore', env: { ...process.env, HUB_CONFIG: CONFIG_PATH } });
    child.unref();
    const end = Date.now() + 20_000;
    let running = false;
    while (Date.now() < end) {
      if (child.exitCode !== null) break;
      try { const r = await fetch(`http://127.0.0.1:${port}/ui`); if (r.ok) { running = true; break; } } catch { /* not listening yet */ }
      await sleep(100);
    }
    if (!running) die(`The hub did not start on port ${port}.`);
    console.log(`ui on ${uiUrl(port)} (read-only without the operator key; key file: ${OPERATOR_FILE(cfg.db)})`);
    break;
  }
  case 'watch': {
    const flag = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
    const num = (v: string | undefined, what: string) => { if (v === undefined) return undefined; if (!/^\d+$/.test(v)) die(`${what} takes a number`); return Number(v); };
    await watch(cfg, { kinds: flag('--kind')?.split(',').map((k) => k.trim()).filter(Boolean), member: flag('--member'), task: num(flag('--task'), '--task'), since: num(flag('--since'), '--since'), ws: args.includes('--ws') });
    break;
  }
  case 'lazy': {
    // One member's start state (#601). The running hub knows what it is doing; when it is not up, the records answer.
    const member = args[0];
    if (!member) die('usage: agentbox lazy <member> [--busreq]');
    const live = await operator(cfg, 'status', {}).then((s) => new Map(s.agents.map((a) => [a.name, a.member_state])), () => new Map<string, string>());
    const known = knownMembers(store, cfg);
    const lazy = lazyModule({ store, known, live: (name) => live.get(name) ?? null });
    const answered = args.includes('--busreq') ? lazy.busreq(member, 'human') : { member, state: lazy.state(member), requested: false, why: 'read only' };
    console.log(printable(lazyText(answered, known)));
    if (!answered.state) process.exitCode = 1;
    break;
  }
  case 'health':
    console.log(printable(healthText(busHealth(store, cfg.bus))));
    break;
  case 'ledger': {
    // The contribution ledger (#619 for `--task`): merged work per member, team and task, from the event log.
    const ledger = buildLedger(store);
    const taskFlag = args.indexOf('--task');
    if (taskFlag >= 0) {
      const id = Number(args[taskFlag + 1]);
      const t = Number.isInteger(id) ? taskLedger(store, id) : null;
      if (!t) die(`No task ${args[taskFlag + 1] ?? ''}.`);
      const when = t.merged_at ? `, merged ${new Date(t.merged_at).toISOString()}` : t.closed_at ? `, closed ${new Date(t.closed_at).toISOString()}` : '';
      console.log(`task ${t.task_id} "${printable(t.title)}": ${t.state}${t.owner ? `, ${t.owner}` : ', unowned'}${when}`);
      if (t.member) console.log(`  ${t.member.member}: ${t.member.tasksCompleted} done, ${t.member.tasksMerged} merged, ${t.member.reviewsGiven} reviews`);
      break;
    }
    if (args.includes('--team')) {
      const teams = new Map<string, string[]>([['all', [...ledger.keys()]]]);
      console.log(formatTeamLedger(buildTeamLedger(ledger, teams)));
      break;
    }
    console.log(formatLedger(ledger));
    break;
  }
  case 'tracker': {
    // The tracker is the source of truth for a pull request's outcome (#619): read it on the host, with the user's own gh.
    const [action] = args;
    if (action !== 'sync') die(USAGE);
    const labelFlag = args.indexOf('--label');
    const label = labelFlag >= 0 ? args[labelFlag + 1] : undefined;
    if (labelFlag >= 0 && (!label || !label.startsWith('#'))) die('--label takes an issue label, e.g. --label #619');
    const synced = await syncMerges(store, label ? { label } : {});
    const ids = (xs: number[]) => (xs.length ? xs.map((i) => `#${i}`).join(', ') : 'none');
    console.log(`Tracker sync: ${synced.merged.length} merged (${ids(synced.merged)}), ${synced.closed.length} closed (${ids(synced.closed)}), ${synced.open.length} still open.`);
    break;
  }
  case 'resolve': {
    // #604: the human's preview - the canonical address and the members it reaches right now; a bad one is refused.
    const [to, ...rest] = args;
    if (to === undefined || rest.length) die(USAGE);
    const r = resolveAddress(to, 'human', {
      members: [...cfg.agents.map((a) => a.name), ...cfg.bots.map((b) => b.name)],
      store,
      maxCoopFanout: cfg.maxCoopFanout,
    });
    if ('problem' in r) die(printable(r.problem));
    console.log(`${printable(addressText(r.address))} -> ${r.members.length ? printable(r.members.join(', ')) : 'nobody'}`);
    break;
  }
  case 'board': {
    // Verification runs are known to the running hub only; without it, the board says so.
    const live = await operator(cfg, 'status', {}).then((s) => (s as { verify?: { running: number; waiting: number; budget: number } | null }).verify ?? undefined, () => undefined);
    console.log(printable(boardText(boardFrom(store, cfg, live ? { verify: live } : {}))));
    break;
  }
  case 'teams': {
    const teams = store.teams();
    if (!teams.length) { console.log('No teams.'); break; }
    const all = store.tasks();
    console.table(teams.map((t) => {
      const owned = all.filter((task) => task.owner === t.name && task.status !== 'done' && task.status !== 'failed');
      const stalled = owned.filter((task) => store.claimState(task, cfg.stallMs) === 'stalled').length;
      const members = store.teamMembers(t.id).map((m) => m.agent).join(', ') || 'none';
      return { id: t.id, name: t.name, state: t.state, lead: t.lead ?? '', aim: printable(t.aim), members, open: owned.length, stalled };
    }));
    break;
  }
  case 'status': {
    const metrics = new Map(store.taskMetrics().map((m) => [m.task_id, m]));
    console.table(store.tasks().map(({ id, status, role, owner, title, commit_sha, claimed_by }) => {
      // A task created after the metrics were read has no row yet.
      const m = metrics.get(id) ?? { harness: null, agents: null, turns: 0, active_ms: null, wall_ms: null, outcome: null };
      const pr = store.prOf(id);
      return { id, status, role, owner, title: printable(title), commit: commit_sha, agents: m.agents,
        harness: m.harness, turns: m.turns, time: duration(m.active_ms), wall: duration(m.wall_ms), outcome: m.outcome,
        pr: pr ? (pr.url ? prLabel(pr.url) : 'branch pushed') : '-',
        claim: claimed_by ? `${claimed_by}${store.claimState(store.task(id)!, cfg.stallMs) === 'stalled' ? ' (stalled)' : ''}` : '-' };
    }));
    // What each agent is doing lives in the running hub, which the CLI does not ask; the VM record is all it can see.
    // Spawned agents whose harness left the config are not restored into it, but may still be named by a task.
    const workers: WorkerState[] = [
      ...cfg.agents.map((a) => ({ name: a.name, role: a.role, harness: a.harness ?? null })),
      ...store.spawned().filter((s) => !cfg.agents.some((a) => a.name === s.name)).map((s) => ({ ...s })),
    ].map((a) => ({ name: a.name, role: a.role, state: store.creation(a.name) ? 'waiting for its VM' : 'unknown' }));
    const open = store.tasks().filter((t) => t.status === 'ready' || t.status === 'waiting');
    const ctx = open.length ? store.blockerContext(workers, Object.keys(cfg.harnesses)) : undefined;
    for (const t of open) {
      for (const line of store.blockers(t, ctx!)) console.log(`#${t.id} blocked_by: ${printable(line)}`);
    }
    // The meter (#320): per task and per agent, the priced calls and the ones with no price (unknown, never free).
    const spend = new Meter(store, cfg.prices).sums();
    const cost = (s: { cost_usd: number; unpriced: number; calls: number } | undefined) => !s ? '-' : `${usd(s.cost_usd)}${s.unpriced ? ` (+${s.unpriced} unpriced)` : ''}`;
    const byTask = new Map(spend.by_task.map((t) => [Number(t.key), t]));
    console.table(store.tasks().map((t) => ({ id: t.id, title: printable(t.title), calls: byTask.get(t.id)?.calls ?? 0, cost: cost(byTask.get(t.id)) })));
    console.table(spend.by_agent.map((a) => ({ agent: a.key, calls: a.calls, tokens_in: a.tokens_in, tokens_out: a.tokens_out, cost: cost(a) })));
    console.log(`Run spend: ${spend.calls} calls, ${usd(spend.cost_usd)}, ${spend.unpriced} unpriced (unknown, not free).`);
    const activity = new Map(store.activity().map((a) => [a.name, a]));
    console.table(cfg.agents.map((ag) => {
      const a = activity.get(ag.name);
      const at = a?.last_activity_at == null ? 'unknown' : new Date(a.last_activity_at).toLocaleString();
      return { agent: ag.name, last_activity: at, last_progress: printable(a?.last_progress ?? 'unknown'),
        heartbeat: heartbeatControlLine(store.heartbeatControl(ag.name), ag.heartbeat?.timezone, Date.now()) ?? heartbeatStatus(ag) };
    }));
    break;
  }
  case 'heartbeat': {
    const [name, action, ...rest] = args;
    if (!cfg.agents.some((a) => a.name === name)) die(`Unknown agent "${name ?? ''}"`);
    if (action === 'disable') { store.setHeartbeatControl(name!, 'disabled', null); console.log(`${name}: heartbeat disabled`); }
    else if (action === 'enable') { store.setHeartbeatControl(name!, 'on', null); console.log(`${name}: heartbeat on`); }
    else if (action === 'pause') {
      const minutes = Number(rest[0]);
      if (!Number.isInteger(minutes) || minutes <= 0) die('npm run cli -- heartbeat <agent> pause <minutes>');
      store.setHeartbeatControl(name!, 'paused', Date.now() + minutes * 60_000);
      console.log(`${name}: heartbeat paused for ${minutes} min`);
    } else if (action === 'wake') { store.requestHeartbeatWake(name!); console.log(`${name}: one heartbeat turn runs when the hub next sees it`); }
    else die(USAGE);
    break;
  }
  case 'timeline': {
    const runs = store.hubRuns();
    const run = args[0] ? runs.find((r) => r.id === args[0] || r.id.startsWith(args[0]!)) : runs.at(-1);
    if (!run) die(args[0] ? `No run "${args[0]}".${runs.length ? ` Runs: ${runs.map((r) => r.id).join(', ')}` : ''}` : 'No run yet.');
    const clock = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour12: false });
    const shown = run!;
    console.log(`run ${shown.id}: ${clock(shown.started_at)}${shown.stopped_at ? ` to ${clock(shown.stopped_at)}` : ' (still open, or the hub crashed)'}`);
    for (const { at, agent, kind, summary } of store.timeline(shown.id)) console.log(`${clock(at)}  ${(agent ?? 'hub').padEnd(20)} ${kind.padEnd(9)} ${printable(summary)}`);
    break;
  }
  case 'inspect': {
    const flag = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
    const afterSeq = flag('--after-seq');
    if (afterSeq !== undefined && !/^\d+$/.test(afterSeq ?? '')) die('--after-seq takes a sequence number');
    const limit = flag('--limit');
    if (limit !== undefined && !/^\d+$/.test(limit ?? '')) die('--limit takes a number');
    const { events, next } = await inspect(cfg, store, { afterSeq: afterSeq === undefined ? undefined : Number(afterSeq), limit: limit === undefined ? undefined : Number(limit), waitIdle: args.includes('--wait-idle') });
    console.log(inspectText({ events, next }));
    break;
  }
  case 'replay': {
    const runArg = args[0], to = args.indexOf('--to-seq');
    if (!runArg || to < 0 || !/^\d+$/.test(args[to + 1] ?? '')) die(USAGE);
    const runs = store.hubRuns();
    const run = runs.find((r) => r.id === runArg || r.id.startsWith(runArg))?.id ?? runArg;
    console.log(replayText(replayRun(store, run, Number(args[to + 1]))));
    break;
  }
  case 'workflow': {
    const w = new WorkflowWatcher(workflowPath(cfg));
    const what = w.check();
    const err = w.error();
    const p = w.current().policy;
    console.table([{ pattern: p.pattern, reviewer: p.reviewer ?? '-', kit: p.kit ?? '-', concurrency: p.concurrency ? JSON.stringify(p.concurrency) : '-',
      retry_backoff_seconds: p.retry_backoff_seconds, stall_minutes: p.stall_minutes, tracker_scope: p.tracker_scope ?? '-', hooks: p.hooks ? JSON.stringify(p.hooks) : '-',
      template: w.current().template ? `${w.current().template.length} chars` : 'none', file: workflowPath(cfg), state: what }]);
    if (w.current().template) console.log(`Template:\n${w.current().template}`);
    if (err) { console.log(`REFUSED (${err.kind}): ${err.message}\nThe last good policy stays active until the file is fixed.`); process.exitCode = 1; }
    break;
  }
  case 'profiles':
    if (!Object.keys(cfg.profiles).length) console.log('No profiles in the config. Add them under "profiles" to give agents a mission besides their role.');
    console.table(profileSummaries(cfg));
    break;
  case 'log':
    for (const m of store.recentMessages()) console.log(`${m.sender} -> ${m.recipient}: ${printable(m.body)}`);
    break;
  case 'inbox':
    showInbox();
    break;
  case 'mail': {
    // Envelope/body split for mail (refs #511): list envelopes or fetch full body.
    const [action, msgIdOrId] = args;
    if (action === 'tail') {
      const n = msgIdOrId ? Number(msgIdOrId) : 20;
      const envelopes = store.envelopes('human', n);
      if (!envelopes.length) console.log('No unread mail.');
      else for (const env of envelopes) {
        console.log(`[${env.msg_id ?? 'no-id'}] ${env.sender}${env.task_id ? ` (task ${env.task_id})` : ''}: ${printable(env.body_summary)}`);
      }
    } else if (action === 'read' && msgIdOrId) {
      // Try as number first, then as msg_id string.
      const idOrMsgId = /^\d+$/.test(msgIdOrId) ? Number(msgIdOrId) : msgIdOrId;
      const message = store.mailRead('human', idOrMsgId);
      if (!message) die(`Message "${msgIdOrId}" not found or already read.`);
      console.log(`[${message!.id}] from ${message!.sender}${message!.task_id ? ` (task ${message!.task_id})` : ''}:\n${printable(message!.body)}`);
    } else {
      die(USAGE);
    }
    break;
  }
  case 'notes': {
    const notes = store.noteTitles();
    if (!notes.length) console.log('No notes.');
    else console.table(notes.map(({ id, author, title }) => ({ id, author, title: printable(title) })));
    break;
  }
  case 'note': {
    const [action, raw] = args;
    const id = Number(raw);
    if (!Number.isInteger(id) || (action !== 'show' && action !== 'rm')) die(USAGE);
    if (action === 'show') {
      const note = store.note(id);
      if (!note) die(`No note ${id}`);
      console.log(`#${note!.id} by ${note!.author}\n${printable(note!.title)}\n\n${printable(note!.body)}`);
    } else {
      if (!store.deleteNote(id)) die(`No note ${id}`);
      console.log(`removed note ${id}`);
    }
    break;
  }
  case 'findings': {
    const taskId = Number(args[0]);
    if (!Number.isInteger(taskId)) die(USAGE);
    const findings = store.findingsFor(taskId);
    if (!findings.length) console.log('No findings.');
    else console.table(findings.map(({ id, author, topic, created_at }) => ({ id, author, topic, created_at })));
    break;
  }
  case 'finding': {
    const [action, ...rest] = args;
    if (action === 'search') {
      const all = rest.includes('--all');
      const task = rest.indexOf('--task');
      const text = rest.filter((a, i) => !a.startsWith('--') && i !== task + 1).join(' ');
      const found = store.searchFindings({ text: text || undefined, taskId: task >= 0 ? Number(rest[task + 1]) : undefined })
        .filter((f) => all || f.archived_at === null);
      console.log(`Findings retention: ${cfg.findingsRetentionDays ? `${cfg.findingsRetentionDays} days, then archived` : 'never archived'}. ${store.openFindingCount()} current of at most ${cfg.maxFindings}.`);
      if (!found.length) console.log(all ? 'No findings.' : 'No current findings. --all includes archived ones.');
      else console.table(found.map(({ id, author, task_id, topic, archived_at }) =>
        ({ id, author, task: task_id, topic: printable(topic), archived: archived_at ? new Date(archived_at * 1000).toISOString().slice(0, 10) : '' })));
      break;
    }
    if (action !== 'promote') die(USAGE);
    const [taskIdRaw, topic, ...bodyParts] = rest;
    const taskId = Number(taskIdRaw);
    if (!Number.isInteger(taskId) || !topic || !bodyParts.length) die(USAGE);
    const id = store.addFinding({
      author: 'human',
      taskId,
      topic,
      body: bodyParts.join(' '),
    }, cfg.maxFindings);
    console.log(`Finding ${id} created.`);
    break;
  }
  case 'send': {
    let [to, ...text] = args;
    let replyTo: number | undefined;
    if (text[0] === '--reply') { replyTo = Number(text[1]); text = text.slice(2); }
    if (!Number.isInteger(replyTo) && replyTo !== undefined) die(USAGE);
    if (!to || !text.length) die(USAGE);
    if (!cfg.agents.some((a) => a.name === to)) die(`Unknown agent "${to}"`);
    // An answer goes as before: it may resume an agent that waits for the human.
    if (replyTo !== undefined) { say(to!, text.join(' '), replyTo); break; }
    // Any other message goes through the hub while it runs, so an agent it is still creating is found and a paused one is named.
    try {
      console.log(await operator(cfg, 'send', { to, body: text.join(' ') }));
      waitingForAnswer(to!, store.lastMessageId());
    } catch (e) {
      if ((e as Error).message !== NOT_RUNNING) die((e as Error).message);
      say(to!, text.join(' '));
      console.log(`Sent to ${to}. ${NOT_RUNNING}`);
    }
    break;
  }
  case 'runs': {
    const runs = runsSummary(store);
    if (!runs.length) { console.log('No runs.'); break; }
    console.table(runs.map(({ id, goal, status, version, current, blockers, next_action }) => ({
      id, goal: printable(oneLine(goal)), status, version,
      current: current.map((c) => printable(c)).join(' | ') || '-',
      blockers: blockers.map((b) => printable(b)).join(' | ') || '-',
      next: printable(next_action.replaceAll('\n', ' | ')),
    })));
    break;
  }
  case 'run': {
    const [action, raw, ...rest] = args;
    const shown = Number(action);
    if (Number.isInteger(shown) && store.getRun(shown)) { console.log(printable(showRun(runView(store, store.getRun(shown)!)))); break; }
    const id = Number(raw);
    const one = () => { if (!Number.isInteger(id) || !store.getRun(id)) die(`No run ${raw ?? ''}`); return store.getRun(id)!; };
    if (action === 'retry' && Number.isInteger(Number(rest[0]))) { retryRun(store, cfg, one().id, Number(rest[0])); console.log(`step ${rest[0]} of run ${id} queued again.`); break; }
    if (action === 'retry') { retryRun(store, cfg, one().id); console.log(`failed steps of run ${id} queued again.`); break; }
    if (action === 'decide') {
      if (!rest.length) die(USAGE);
      decideRun(store, cfg, one().id, rest.join(' '));
      console.log(`recorded for run ${id}.`);
      break;
    }
    if (action === 'cancel') { await cancelRun(store, cfg, one().id); console.log(`run ${id} cancelled.`); break; }
    if (action === 'export') {
      const text = exportRunJson(store, one().id);
      const file = rest[0];
      if (!file) { process.stdout.write(text); break; }
      writeFileSync(file, text, { mode: 0o600 });
      console.log(`Run ${id} exported to ${file}: structure, times and counts only.`);
      break;
    }
    if (!['retry', 'decide', 'cancel', 'export'].includes(action ?? '')) die(Number.isInteger(shown) ? `No run ${action}` : USAGE);
    one(); // a command with a run that is not there
    break;
  }
  case 'export-traces': {
    const arg = args.find((a) => !a.startsWith('--') && a !== 'out') ?? 'latest';
    const i = args.indexOf('--out');
    const out = (i === -1 ? undefined : args[i + 1]) || die('export-traces needs --out DIR');
    const m = writeTraces(store, resolve(out), arg, relativeRoots(cfg.repo?.path, cfg.repo?.mirror, process.cwd(), process.env.HOME));
    console.log(`Traces of ${m.run?.id ?? arg} written to ${resolve(out)}: ${m.cases.length} case(s), ${m.sessions.length} session(s); `
      + `${m.sources.raw_calls} of ${m.sources.model_calls} model calls had prompts and tool calls.`);
    break;
  }
  case 'pr': {
    const id = Number(args[0]);
    if (!Number.isInteger(id)) die(USAGE);
    if (!cfg.repo) die('Set "repo" in the config first');
    const flag = (name: string) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
    console.log(await openPr(cfg, store, new Repo(cfg.repo!, store), id, {
      allowWorkflows: args.includes('--allow-workflows'), base: flag('--base'), title: flag('--title'), open: !args.includes('--print') }));
    break;
  }
  case 'mcp': {
    const server = fileURLToPath(new URL('./mcp.ts', import.meta.url));
    const q = (s: string) => (/^[\w./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);
    const run = `${q(process.execPath)} ${q(server)}`;
    console.log(`Claude Code   claude mcp add --scope user agentbox -- ${run}
Codex         codex mcp add agentbox -- ${run}
Pi            pi mcp add agentbox -- ${run}

Kimi (~/.kimi-code/mcp.json), Cursor, Claude Desktop and others:
${JSON.stringify({ mcpServers: { agentbox: { command: process.execPath, args: [server] } } }, null, 2)}`);
    break;
  }
  case 'mainframe': {
    if (!['up', 'status', 'diff'].includes(args[0] ?? '')) die(USAGE);
    const opt = (flag: string) => { const i = args.indexOf(flag); return i === -1 ? undefined : args[i + 1]; };
    const repo = opt('--repo'), tracker = opt('--tracker');
    const labels = tracker?.split(',').map((x) => x.trim()).filter(Boolean);
    if (args.includes('--tracker') && !labels?.length) die('--tracker takes a scope: one or more labels, comma-separated');
    if (args[0] === 'status') {
      for (const s of mainframeStatus(store, cfg)) console.log(statusLine(s));
      break;
    }
    if (args[0] === 'diff') {
      const out = mainframeDiff(cfg);
      if (out.length) { for (const l of out) console.log(l); process.exitCode = 1; }
      break;
    }
    const booted = await bootMainframe(cfg, store, { root: opt('--root') });
    const patch = mainframeConfigPatch(cfg, booted, booted.root, { repo, tracker: labels });
    const file = CONFIG_PATH;
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...raw, ...patch }, null, 2) + '\n');
    console.log(`Mainframe booted: team "${MAINFRAME.team}" #${booted.team}${booted.created ? ' (new)' : ''}, lead mainframe-supervisor.`);
    for (const c of booted.channels) console.log(`  channel ${c.name} (#${c.id})${c.created ? ' created' : ''}`);
    for (const w of booted.workspaces) console.log(`  workspace ${w} created`);
    console.log(`Eight members with their tools are in ${file}; restart the hub to run them.`);
    break;
  }
  case 'team': {
    const [action, name, ...rest] = args;
    if (!action || !name || !['create', 'join', 'leave', 'dissolve', 'charter', 'members', 'propose', 'vote', 'decisions', 'budget'].includes(action)) die(USAGE);
    if (action === 'create') {
      const kitFlag = rest.indexOf('--kit');
      const kit = kitFlag >= 0 ? rest[kitFlag + 1] : null;
      const charterFlag = rest.indexOf('--charter-file');
      const charter = charterFlag >= 0 ? readFileSync(rest[charterFlag + 1]!, 'utf8') : null;
      const leadFlag = rest.indexOf('--lead');
      const leadRaw = leadFlag >= 0 ? rest[leadFlag + 1] : undefined;
      const lead = leadRaw === 'none' ? null : leadRaw ?? null;
      const skip = new Set<number>();
      if (kitFlag >= 0) { skip.add(kitFlag); skip.add(kitFlag + 1); }
      if (charterFlag >= 0) { skip.add(charterFlag); skip.add(charterFlag + 1); }
      if (leadFlag >= 0) { skip.add(leadFlag); skip.add(leadFlag + 1); }
      const aim = printable(rest.filter((_, i) => !skip.has(i)).join(' '));
      const id = store.createTeam(name, aim, charter, lead, 'human');
      // Mainframe kit (#514): spawn one member per role, supervisor is lead.
      if (kit === 'mainframe') {
        const supervisor = `mainframe-supervisor`;
        store.setTeamLead(id, supervisor);
        for (const r of MAINFRAME_ROLES) {
          const agentName = `mainframe-${r.role}`;
          store.joinTeam(id, agentName, r.role);
        }
        console.log(`Team ${name} created (#${id}) with mainframe kit: ${MAINFRAME_ROLES.map(r => r.role).join(', ')}. Supervisor ${supervisor} is lead.`);
      } else {
        console.log(`Team ${name} created (#${id}).`);
      }
      break;
    }
    if (action === 'join') {
      const roleFlag = rest.indexOf('--role');
      const role = roleFlag >= 0 ? rest[roleFlag + 1]! : 'coder';
      const agentFlag = rest.indexOf('--agent');
      const who = agentFlag >= 0 ? rest[agentFlag + 1]! : 'human';
      if (agentFlag >= 0 && !cfg.agents.some((a) => a.name === who)) die(`No agent "${who}" in the config. Known: ${cfg.agents.map((a) => a.name).join(', ')}`);
      const t = store.teamByName(name);
      if (!t) die(`No team ${name}`);
      store.joinTeam(t!.id, who, role);
      console.log(`${who} joined ${name} as ${role}.`);
      break;
    }
    if (action === 'leave') {
      const agentFlag = rest.indexOf('--agent');
      const who = agentFlag >= 0 ? rest[agentFlag + 1]! : 'human';
      if (agentFlag >= 0 && !cfg.agents.some((a) => a.name === who)) die(`No agent "${who}" in the config. Known: ${cfg.agents.map((a) => a.name).join(', ')}`);
      const t = store.teamByName(name);
      if (!t) die(`No team ${name}`);
      store.leaveTeam(t!.id, who);
      console.log(`${who} left ${name}.`);
      break;
    }
    if (action === 'dissolve') {
      const t = store.teamByName(name);
      if (!t) die(`No team ${name}`);
      store.dissolveTeam(t!.id);
      console.log(`Team ${name} dissolved; its records remain readable.`);
      break;
    }
    if (action === 'charter') {
      if (!rest.length) {
        const c = store.getTeamCharter(name);
        if (!c) die(`No charter for team ${name}`);
        console.log(c);
        break;
      }
      store.setTeamCharter(name, printable(rest.join(' ')));
      console.log(`Charter of ${name} set.`);
      break;
    }
    if (action === 'members') {
      const members = store.getTeamMembers(name);
      if (!rest.length) {
        if (!members.length) console.log(`No members in team ${name}.`);
        else console.table(members.map(({ member, role }) => ({ member, role })));
        break;
      }
      const leadFlag = rest.indexOf('--lead');
      const lead = leadFlag >= 0 ? rest[leadFlag + 1] : undefined;
      const others = rest.filter((a, i) => i !== leadFlag && a !== lead);
      for (const m of others) store.addTeamMember(name, m, 'member');
      if (lead) store.addTeamMember(name, lead, 'lead');
      console.log(`Team ${name}: ${others.concat(lead ? [lead] : []).join(', ')}`);
      break;
    }
    if (action === 'propose') {
      const [title, ...spec] = rest;
      if (!title || !spec.length) die(USAGE);
      const deadlineFlag = spec.indexOf('--deadline');
      const deadline = deadlineFlag >= 0 ? Date.parse(spec[deadlineFlag + 1]) : undefined;
      if (deadline !== undefined && Number.isNaN(deadline)) die('--deadline needs a time like 2026-12-31T18:00');
      const id = store.proposeDecision(name, `${title}: ${spec.filter((_, i) => i !== deadlineFlag - 1 && i !== deadlineFlag).join(' ')}`, 'human', deadline);
      console.log(`Proposal ${id} on team ${name}. Vote with: npm run cli -- team vote ${id} yes|no`);
      break;
    }
    if (action === 'vote') {
      const id = Number(name);
      const answer = rest[0];
      if (!Number.isInteger(id) || !['yes', 'no'].includes(answer)) die(USAGE);
      store.voteDecision(id, 'human', answer === 'yes');
      const d = store.getDecision(id)!;
      const yes = d.accepted_by ? (JSON.parse(d.accepted_by) as string[]).length : 0;
      const no = d.rejected_by ? (JSON.parse(d.rejected_by) as string[]).length : 0;
      console.log(`Vote recorded on ${id}: ${yes} yes, ${no} no.`);
      break;
    }
    if (action === 'budget') {
      const flag = (name: string) => {
        const i = rest.indexOf(name);
        if (i < 0) return undefined;
        const n = Number(rest[i + 1]);
        if (!rest[i + 1] || !Number.isFinite(n) || n < 0) die(`${name} needs a number of 0 or more`);
        return n;
      };
      const turns = flag('--turns');
      const cost = flag('--cost');
      if (turns !== undefined || cost !== undefined) {
        const now = store.getTeamBudget(name);
        store.setTeamBudget(name, turns ?? now?.turns_limit ?? undefined, cost ?? now?.cost_limit ?? undefined);
      }
      const teamBudget = store.getTeamBudget(name);
      if (!teamBudget) { die(`No budget set for team ${name}.`); break; }
      console.log(`Team ${name} budget:`);
      console.log(`  Turns limit: ${teamBudget.turns_limit ?? 'unlimited'}`);
      console.log(`  Cost limit: $${teamBudget.cost_limit ?? 'unlimited'}`);
      break;
    }
    const list = name === 'all' ? store.decisionsFor() : store.decisionsFor(name);
    if (!list.length) console.log(name === 'all' ? 'No decisions.' : `No decisions for team ${name}.`);
    else console.table(list.map((d: { id: number; team: string; proposal: string; created_by: string; status: string; deadline: number | null }) => ({ id: d.id, team: d.team, proposal: printable(d.proposal), by: d.created_by, status: d.status, deadline: d.deadline ? new Date(d.deadline).toISOString() : '' })));
    break;
  }
  case 'veto': {
    const [action, ...rest] = args;
    if (action === 'list') {
      const vetoes = store.getVetoes();
      if (!vetoes.length) console.log('No vetoes.');
      else console.table(vetoes.map((v) => ({ id: v.id, by: v.by, team: v.team ?? 'all', reason: v.reason ?? '', state: v.lifted_at ? `lifted by ${v.lifted_by}` : 'standing' })));
      break;
    }
    if (action === 'help') { console.log(USAGE); break; }
    if (!action) die(USAGE);
    const teamFlag = args.indexOf('--team');
    const team = teamFlag >= 0 ? args[teamFlag + 1] : undefined;
    if (teamFlag >= 0 && !team) die(USAGE); // never widen a veto to every team by mistake
    const reason = args.filter((_, i) => teamFlag < 0 || (i !== teamFlag && i !== teamFlag + 1)).join(' ') || undefined;
    if (args[0] === 'lift') {
      const id = Number(args[1]);
      if (!Number.isInteger(id)) die(USAGE);
      if (!store.liftVeto(id, 'owner')) die(`No standing veto ${id}.`);
      console.log(`Veto ${id} lifted.`);
      break;
    }
    const id = store.addVeto('owner', team, reason);
    console.log(`Veto ${id} recorded${team ? ` for team ${team}` : ' for every team'}. Lift it with: npm run cli -- veto lift ${id}`);
    break;
  }
  case 'budget': {
    const shown = store.openBudget(budgetLimits(cfg));
    const human = (ms: number | null) => (ms === null ? '-' : duration(ms));
    const row = (r: typeof shown) => ({
      run: r.id,
      turns: r.turns_limit === null ? `${r.turns_used}` : `${r.turns_used} of ${r.turns_limit}`,
      time: r.time_limit_ms === null ? human(r.active_ms) : `${human(r.active_ms)} of ${human(r.time_limit_ms)}`,
      cost: `${usd(r.cost_used)} of ${r.cost_limit ?? 'no limit'}`,
      paused: r.paused_reason ?? 'no',
    });
    const [action, ...rest] = args;
    if (!action) { console.table([row(shown)]); break; }
    if (action === 'resume') { store.resumeBudget(); console.log('Resumed.'); break; }
    if (action === 'new') { store.endBudget(); console.log('This run is ended. The next turn opens a new one.'); break; }
    if (action !== 'limits') die(USAGE);
    const of = (flag: string) => { const i = rest.indexOf(flag); return i < 0 ? undefined : Number(rest[i + 1]); };
    const turns = of('--turns'), minutes = of('--minutes'), cost = of('--cost');
    for (const [flag, v] of [['--turns', turns], ['--minutes', minutes], ['--cost', cost]] as const) {
      if (v !== undefined && !(v > 0)) die(`${flag} needs a positive number`);
    }
    store.setBudgetLimits({ turns: turns ?? shown.turns_limit, timeMs: minutes === undefined ? shown.time_limit_ms : Math.round(minutes * 60_000), cost: cost ?? shown.cost_limit });
    const now = store.currentBudget()!;
    console.log('Limits set. ' + (now.paused_reason ? 'The run is still paused: npm run cli -- budget resume' : ''));
    break;
  }
  case 'retry': {
    const id = Number(args[0]);
    if (!store.retry(id)) die('No failed task with that id');
    tellLead(cfg, store, `The human queued task ${id} "${store.task(id)!.title}" again (retry).`, id);
    break;
  }
  default:
    die(USAGE);
}
store.close();
