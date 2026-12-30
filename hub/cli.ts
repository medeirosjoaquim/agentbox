import { ensureVm, listVms, removeVm } from './agents.ts';
import { CONFIG_PATH, loadConfig } from './config.ts';
import { duration } from './format.ts';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { restoreSpawned } from './fleet.ts';
import { freeName, login, pickStrategies, providerStates, RECORD_NOTE, secretNames, STRATEGIES } from './login.ts';
import { openPr } from './github.ts';
import { buildImage } from './image.ts';
import { NOT_RUNNING, operator, type OperatorCommand } from './operator.ts';
import { tellLead } from './notify.ts';
import { Repo } from './repo.ts';
import { missingKeys, removeSecret, secretUses, setSecret } from './secrets.ts';
import { Store } from './store.ts';

const USAGE = `usage:
  chat                                  talk to the orchestrator
  ask <text>                            send it one message; replies go to your inbox
  ask --reply <id> <text>              answer its message <id>; only this resumes an agent waiting for you

  login [provider...]      sign in and store the token or key; shows a menu without a name
  login status                          which providers are recorded as stored, or signed in with Pi
  secret set <name>                     store or replace a key (asks for it, or reads stdin)
  secret rm <name>                      delete a stored key
  secret ls                             which agents use which key
  build                                 build the VM template
  up [agent...]                         create missing VMs
  rm <agent...>                         delete VMs and any work not collected by the hub

  spawn <harness> <role> [--wait]       create an agent from a harness; --wait until it is ready
  agents                                the agents of the running hub: state, task, unread mail
  pause <agent> [--now]                 no new turns; --now cuts off a running turn. Mail waits
  resume <agent>                        let a paused agent work again; its mail is delivered
  drain <agent>                         let it finish its turn, then pause it
  remove <agent>                        delete a spawned agent and its VM, when it is idle
  send <agent> <text>                   message an agent; it reads this before its next step
  cancel <id> <reason>                  stop an open task; what was committed is kept

  add <role> <title> <spec> [dep,dep] [--agent name]   queue a task, for one agent only with --agent
  status                                list tasks, with what each one cost
  log                                   recent messages
  inbox                                 messages addressed to you
  notes                                 the notes board: id, author, title
  note show <id>                        print one note in full
  note rm <id>                          delete a note (only the human can)
  send <agent> [--reply <id>] <text>   message an agent; --reply answers its message <id>
  mcp                                   how to connect your own MCP client
  retry <id>                            requeue a failed task
  pr <id> [--allow-workflows]           push a finished task and open a PR

spawn, agents, pause, resume, drain, remove, cancel and send go through the running hub: start it first (npm start).`;

const cfg = loadConfig(CONFIG_PATH);
const store = new Store(cfg.db);
restoreSpawned(cfg, store);
const lead = cfg.agents.find((a) => a.orchestrator)?.name;
const [cmd, ...args] = process.argv.slice(2);
const die = (msg: string): never => { console.error(msg); process.exit(1); };

process.on('uncaughtException', (e: Error & { stderr?: string }) => die(e.stderr?.trim() || e.message));

/** Terminal escape sequences, 7- or 8-bit: CSI (`ESC [` … a letter) and OSC (`ESC ]` … BEL or `ESC \`). */
const ESCAPE_SEQUENCE = /(?:\x1b\[|\x9b)[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/gu;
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
  for (const m of store.takeUnread('human')) {
    console.log(`[${m.id}] ${m.sender}${m.task_id ? ` (task ${m.task_id})` : ''}${m.reply_to ? ` (re: ${m.reply_to})` : ''}: ${printable(m.body)}${howToReply(m)}`); // a question to the human says how to answer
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

switch (cmd) {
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
          // Harnesses of this kind without any key get this one, instead of a second of the kind beside them.
          const keyless = Object.entries(cfg.harnesses).filter(([, h]) => h.kind === kind && !h.command && !Object.keys(h.secrets).length);
          for (const [name, h] of keyless) {
            const more = { ...(model && !h.model ? { model } : {}),
              ...(Object.keys(env ?? {}).some((k) => !(k in h.env)) ? { env: { ...env, ...h.env } } : {}),
              secrets: { [variable]: { store: names[0], hosts } } };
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
  case 'build':
    await buildImage(cfg);
    break;
  case 'up': {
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
    const pinned = args.indexOf('--agent');
    const rest = pinned < 0 ? args : args.filter((_, i) => i !== pinned && i !== pinned + 1);
    const [role, title, spec, deps] = rest;
    if (!role || !title || !spec || (pinned >= 0 && !args[pinned + 1])) die(USAGE);
    const dependsOn = deps ? deps.split(',').map(Number) : [];
    const agent = pinned < 0 ? undefined : args[pinned + 1];
    if (agent ? !cfg.agents.some((a) => a.name === agent && a.role === role) : !cfg.agents.some((a) => a.role === role)) {
      die(agent ? `No agent "${agent}" with role "${role}"` : `No agent has the role "${role}"`);
    }
    const id = store.createTask({ role: role!, title: title!, spec: spec!, assignee: agent, createdBy: 'human', dependsOn });
    tellLead(cfg, store, `The human queued task ${id} "${title}" for role ${role}${agent ? `, pinned to ${agent}` : ''}.`, id);
    console.log(`task ${id}`);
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
  case 'status': {
    const metrics = new Map(store.taskMetrics().map((m) => [m.task_id, m]));
    console.table(store.tasks().map(({ id, status, role, owner, title, commit_sha }) => {
      // A task created after the metrics were read has no row yet.
      const m = metrics.get(id) ?? { harness: null, agents: null, turns: 0, active_ms: null, wall_ms: null, outcome: null };
      return { id, status, role, owner, title: printable(title), commit: commit_sha, agents: m.agents,
        harness: m.harness, turns: m.turns, time: duration(m.active_ms), wall: duration(m.wall_ms), outcome: m.outcome };
    }));
    break;
  }
  case 'log':
    for (const m of store.recentMessages()) console.log(`${m.sender} -> ${m.recipient}: ${printable(m.body)}`);
    break;
  case 'inbox':
    showInbox();
    break;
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
    break;  }
  case 'pr': {
    const id = Number(args[0]);
    if (!Number.isInteger(id)) die(USAGE);
    if (!cfg.repo) die('Set "repo" in the config first');
    console.log(await openPr(cfg, store, new Repo(cfg.repo!, store), id, { allowWorkflows: args.includes('--allow-workflows') }));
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
