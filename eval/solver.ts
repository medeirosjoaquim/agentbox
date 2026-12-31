// The scripted solver of the eval harness: an ACP agent, like test/fake-agent.ts, that solves the eval tasks by name.
// It stands in for a real harness on the stand-in msb, so the harness itself (runs, metrics, summary) can be checked
// without a model. It is no measure of anything: a real evaluation uses the harnesses and keys of the config.
import { execSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const send = (m: object) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
let hub: { url: string; headers: { name: string; value: string }[] };
async function call(name: string, args: Record<string, unknown> = {}) {
  const client = new Client({ name: 'solver', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(hub.url.replace('host.microsandbox.internal', '127.0.0.1')), {
    requestInit: { headers: Object.fromEntries(hub.headers.map((h) => [h.name, h.value])) },
  }));
  const r = await client.callTool({ name, arguments: args });
  await client.close();
  return r;
}

/** The known solutions: files per task. Exported so a test can run each against its check.sh, and so the harness can skip what the solver cannot do. */
export const FILES: Record<string, Record<string, string>> = {
  'sum-file': { 'sum.js': 'console.log(Number(process.argv[2]) + Number(process.argv[3]));\n' },
  fizzbuzz: { 'fizzbuzz.js': `for (let i = 1; i <= Number(process.argv[2]); i++) console.log(i % 15 === 0 ? 'FizzBuzz' : i % 3 === 0 ? 'Fizz' : i % 5 === 0 ? 'Buzz' : i);\n` },
  reverse: { 'reverse.js': 'console.log([...process.argv[2]].reverse().join(""));\n' },
  vowels: { 'vowels.js': 'console.log((process.argv[2].match(/[aeiou]/gi) ?? []).length);\n' },
  'todo-cli': { 'todo.js': `const fs = require("fs"); const file = "todo.json"; const [cmd, arg] = process.argv.slice(2);
const read = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
const write = (xs) => fs.writeFileSync(file, JSON.stringify(xs));
if (cmd === "add") write([...read(), arg]); else if (cmd === "done") write(read().filter((_, i) => i !== Number(arg) - 1)); else if (cmd === "list") console.log(read().join("\\n"));
` },
  palindrome: { 'palindrome.js': 'const t = process.argv[2].toLowerCase().replace(/ /g, ""); console.log(t === [...t].reverse().join("") ? "yes" : "no");\n' },
};
export const PARTS: Record<string, Record<string, Record<string, string>>> = {
  'api-and-docs': { api: { 'api.js': 'exports.add = (a, b) => a + b; exports.mul = (a, b) => a * b;\nif (require.main === module) console.log(exports.add(Number(process.argv[2]), Number(process.argv[3])), exports.mul(Number(process.argv[2]), Number(process.argv[3])));\n' },
    docs: { 'docs.md': '# API\n\n- `add(a, b)`: returns the sum of two numbers.\n- `mul(a, b)`: returns the product of two numbers.\n' } },
  'fix-and-test': { fix: { 'math.js': 'exports.sum = (xs) => xs.reduce((a, b) => a + b, 0);\nexports.average = (xs) => exports.sum(xs) / xs.length;\n' },
    test: { 'math.test.js': 'const test = require("node:test"); const assert = require("node:assert"); const { sum, average } = require("./math");\ntest("sum", () => assert.equal(sum([1, 2, 3]), 6));\ntest("average", () => assert.equal(average([2, 4]), 3));\n' } },
};


// --- task set (#375) ---
Object.assign(FILES, {
  "docs-quickstart": { "docs/quickstart.md": "# Quickstart\n\n1. Install the tool.\n2. Run `tool init`.\n3. Add a task with `tool add`.\n4. Run `tool list` to see it.\n" },
  "docs-api-table": { "docs/api.md": "# API\n\n| Name | Description |\n|---|---|\n| add | Adds a task. |\n| list | Lists the tasks. |\n| rm | Removes a task. |\n| init | Creates the data file. |\n" },
  "docs-glossary": { "docs/GLOSSARY.md": "# Glossary\n\n## Terms\n\n- **Task**: one item to do.\n- **Board**: the list of tasks.\n- **Claim**: an agent taking a task.\n- **Lead**: the agent that plans.\n- **Worker**: an agent that does a task.\n" },
  "test-math": { "test/math.test.js": "const test = require(\"node:test\");\nconst assert = require(\"node:assert\");\nconst { sum, max } = require(\"../src/math\");\ntest(\"sum\", () => assert.equal(sum([1, 2, 3]), 6));\ntest(\"max\", () => assert.equal(max([1, 5, 3]), 5));\n" },
  "test-string": { "test/str.test.js": "const test = require(\"node:test\");\nconst assert = require(\"node:assert\");\nconst { slug, truncate } = require(\"../src/str\");\ntest(\"slug\", () => assert.equal(slug(\"Hello World\"), \"hello-world\"));\ntest(\"truncate long\", () => assert.equal(truncate(\"abcdef\", 3), \"abc\u2026\"));\ntest(\"truncate short\", () => assert.equal(truncate(\"ab\", 3), \"ab\"));\n" },
  "test-fixture": { "test/cart.test.js": "const test = require(\"node:test\");\nconst assert = require(\"node:assert\");\nconst { add, total } = require(\"../src/cart\");\nconst fixture = [{ name: \"pen\", price: 2, qty: 3 }, { name: \"book\", price: 10, qty: 1 }];\ntest(\"add\", () => assert.equal(add(fixture, { name: \"x\", price: 1, qty: 1 }).length, 3));\ntest(\"total\", () => assert.equal(total(fixture), 16));\ntest(\"total empty\", () => assert.equal(total([]), 0));\n" },
  "fix-off-by-one": { "src/range.js": "exports.range = (n) => { const xs = []; for (let i = 0; i < n; i++) xs.push(i); return xs; }; // 0..n-1\n" },
  "fix-typo-readme": { "README.md": "# Tool\n\nTo install the tool, run `npm i`.\nThen run `tool init`.\n" },
  "fix-case": { "src/shout.js": "exports.shout = (s) => s.toUpperCase(); // SHOUTS the text\n" },
  "fix-divide": { "src/stats.js": "exports.mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;\n" },
  "fix-exit-code": { "bin/check.js": "#!/usr/bin/env node\n// Exits 1 when no file name is given, 0 otherwise.\nconst file = process.argv[2];\nconsole.log(file ? `ok ${file}` : \"usage: check <file>\");\nprocess.exit(file ? 0 : 1);\n" },
  "tools-describe": { "src/tools.js": "/** The hub tools an agent can call. Descriptions are shown to the model. */\nmodule.exports = [\n  { name: \"add_task\", description: \"Queue a new task: a title, a spec and the role that should do it.\" },\n  { name: \"list_tasks\", description: \"List the tasks with their status, owner and waiting state.\" },\n  { name: \"send_message\", description: \"Send a message to another agent or to the human.\" },\n];\n" },
  "tools-schema": { "src/tools.js": "/** The hub tools an agent can call. Descriptions are shown to the model. */\nmodule.exports = [\n  { name: \"add_task\", description: \"Queue a new task.\", inputSchema: { type: \"object\", properties: { title: { type: \"string\" }, spec: { type: \"string\" } }, required: [\"title\", \"spec\"] } },\n  { name: \"list_tasks\", description: \"List the tasks.\", inputSchema: { type: \"object\", properties: {} } },\n  { name: \"send_message\", description: \"Send a message.\", inputSchema: { type: \"object\", properties: { to: { type: \"string\" }, body: { type: \"string\" } }, required: [\"to\", \"body\"] } },\n];\n" },
  "tools-order": { "src/tools.js": "module.exports = [\n  { name: \"add_task\", description: \"Add a task.\", version: 1 },\n  { name: \"list_tasks\", description: \"List the tasks.\", version: 1 },\n  { name: \"send_message\", description: \"Send a message.\", version: 1 },\n];\n" },
  "board-table": { "src/board.js": "const notes = require(\"../notes.json\");\nconst esc = (s) => String(s).replace(/\\|/g, \"\\\\|\");\nconsole.log(\"| Author | Title |\");\nconsole.log(\"|---|---|\");\nfor (const n of [...notes].sort((a, b) => a.author.localeCompare(b.author) || a.title.localeCompare(b.title))) console.log(`| ${esc(n.author)} | ${esc(n.title)} |`);\n" },
  "board-truncate": { "src/board.js": "const notes = require(\"../notes.json\");\nconst cut = (s, n) => s.length > n ? s.slice(0, n) + \"\u2026\" : s;\nfor (const n of notes) console.log(`- ${cut(n.title, 20)}: ${cut(n.body, 40)} (${n.author})`);\n" },
  "board-group": { "src/board.js": "const notes = require(\"../notes.json\");\nconst by = {};\nfor (const n of notes) (by[n.author] ??= []).push(n);\nfor (const a of Object.keys(by).sort()) { console.log(`# ${a}`); for (const n of by[a].sort((x, y) => x.title.localeCompare(y.title))) console.log(`- ${n.title}`); }\n" },
  "help-text": { "bin/app.js": "const [cmd, arg] = process.argv.slice(2);\nconst usage = \"usage: app <add|list|rm> [arg]\";\nif (cmd === \"--help\" || cmd === \"-h\" || !cmd) { console.log(usage); console.log(\"  add <task>   queue a task\"); console.log(\"  list         list the tasks\"); console.log(\"  rm <task>    remove a task\"); }\nelse if (cmd === \"add\") console.log(`added ${arg}`);\nelse if (cmd === \"list\") console.log(\"nothing yet\");\nelse if (cmd === \"rm\") console.log(`removed ${arg}`);\n" },
  "config-validate": { "src/config.js": "// validate(cfg): { ok, errors }. name must be a non-empty string, port an integer from 1 to 65535.\nexports.validate = (cfg) => {\n  const errors = [];\n  if (typeof cfg.name !== \"string\" || !cfg.name.trim()) errors.push(\"name must be a non-empty string\");\n  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) errors.push(\"port must be an integer from 1 to 65535\");\n  return { ok: errors.length === 0, errors };\n};\n" },
});
Object.assign(PARTS, {
  "docs-changelog": { "part-a": { "CHANGELOG.md": "## Unreleased\n\n- Add the add command.\n- Add the list command.\n- Add the rm command.\n" }, "part-b": { "CHANGELOG.md": "## Unreleased\n\n- Add the add command.\n- Add the list command.\n- Add the rm command.\n\n## 1.0.0 - 2026-01-01\n\n- First release.\n- Init command.\n" } },
  "test-cli": { "part-a": { "src/greet.js": "exports.greet = (name) => `Hello, ${name}!`;\n" }, "part-b": { "test/greet.test.js": "const test = require(\"node:test\");\nconst assert = require(\"node:assert\");\nconst { greet } = require(\"../src/greet\");\ntest(\"greet\", () => assert.equal(greet(\"Ada\"), \"Hello, Ada!\"));\ntest(\"greet empty\", () => assert.equal(greet(\"\"), \"Hello, !\"));\n" } },
  "fix-sort": { "part-a": { "src/sort.js": "exports.sort = (xs) => [...xs].sort((a, b) => a - b);\n" }, "part-b": { "test/sort.test.js": "const test = require(\"node:test\");\nconst assert = require(\"node:assert\");\nconst { sort } = require(\"../src/sort\");\ntest(\"sorts\", () => assert.deepEqual(sort([3, 1, 2]), [1, 2, 3]));\ntest(\"empty\", () => assert.deepEqual(sort([]), []));\n" } },
  "tools-short": { "part-a": { "src/tools.js": "module.exports = [\n  { name: \"add_task\", description: \"Queue a task: title, spec and role.\" },\n  { name: \"list_tasks\", description: \"List tasks with status and owner.\" },\n  { name: \"send_message\", description: \"Message another agent or the human.\" },\n];\n" }, "part-b": { "src/tools.js": "module.exports = [\n  { name: \"add_task\", description: \"Queue a task: title, spec and role.\", examples: [\"add_task title=\\\"Fix login\\\" spec=\\\"Add the form\\\"\"] },\n  { name: \"list_tasks\", description: \"List tasks with status and owner.\", examples: [\"list_tasks\"] },\n  { name: \"send_message\", description: \"Message another agent or the human.\", examples: [\"send_message to=human body=\\\"Done\\\"\"] },\n];\n" } },
  "board-stats": { "part-a": { "src/board.js": "const notes = require(\"../notes.json\");\nconst esc = (s) => String(s).replace(/\\|/g, \"\\\\|\");\nconsole.log(\"| Author | Title |\");\nconsole.log(\"|---|---|\");\nfor (const n of notes) console.log(`| ${esc(n.author)} | ${esc(n.title)} |`);\n" }, "part-b": { "src/board.js": "const notes = require(\"../notes.json\");\nconst esc = (s) => String(s).replace(/\\|/g, \"\\\\|\");\nconsole.log(\"| Author | Title |\");\nconsole.log(\"|---|---|\");\nfor (const n of notes) console.log(`| ${esc(n.author)} | ${esc(n.title)} |`);\nconsole.log(\"\");\nconsole.log(\"## Stats\");\nconsole.log(`Notes: ${notes.length}`);\nconsole.log(`Authors: ${new Set(notes.map((n) => n.author)).size}`);\n" } },
});

async function act(prompt: string) {
  const style = process.env.EVAL_STYLE ?? 'solo';
  if (prompt.trimEnd().endsWith('You are idle: run task claim.')) {
    // How work is found depends on the style. The message swarm announces what it can do and offers for a task it
    // reads on the board; the board claim is the fallback everywhere.
    const boardText = async () => { const r = await call('board', {}); return (r.content as { text: string }[])[0]!.text; };
    if (style === 'message-swarm') {
      await call('announce', { can: Object.keys(FILES).concat(Object.keys(PARTS)), free: true, note: 'solves the eval tasks by name' });
      const board = await boardText();
      const open = /#(\d+) "[^"]*" \(coder\)/.exec(board)?.[1];
      if (open) await call('offer', { task: Number(open), note: 'I can take this one' });
    }
    await call('task_claim', {});
    return;
  }
  if (/^Review the work of task \d+/m.test(prompt)) { // the pair's review: the solver's work is right by construction
    const bad = prompt.includes('REVIEW-FAIL');
    return void await call('finish_task', { status: bad ? 'failed' : 'done', summary: bad ? 'tests are missing' : 'looks right' });
  }
  const name = /Eval task: ([a-z-]+)/.exec(prompt)?.[1];
  const part = /Eval part: (part-a|part-b)/.exec(prompt)?.[1]; // the harness cuts a two-part task into part-a and part-b
  if (!name) return; // a wake-up or a notice: nothing to do
  // One agent on a two-part task does both parts in order; with a part, the one named (the first, then the second).
  const both = Object.values(PARTS[name] ?? {});
  const files = part === 'part-a' ? both[0] : part === 'part-b' ? both[1] : (FILES[name] ?? Object.assign({}, ...both));
  if (!files) return;
  for (const [file, body] of Object.entries(files)) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, body); }
  // Only the solution's files: setup.sh leaves files around that are not the work (a buggy math.js, a todo.json).
  execSync(`git add -- ${Object.keys(files).map((f) => JSON.stringify(f)).join(' ')} && git -c user.name=solver -c user.email=solver@eval commit -qm "solve"`);
  const sha = execSync('git rev-parse HEAD').toString().trim();
  await call('finish_task', { status: 'done', summary: `solved ${name}${part ? ` part ${part}` : ''}`, commit: sha });
}

/** The tasks the solver can do by name; a `--solver` run skips the others instead of waiting out its budget (#434). */
export const CAN = [...new Set([...Object.keys(FILES), ...Object.keys(PARTS)])].sort();
/** The files the solver writes for a task (all parts when it has several), or null when it has no solution. */
export function solutionFor(name: string): Record<string, string> | null {
  const both = Object.values(PARTS[name] ?? {});
  return FILES[name] ?? (both.length ? Object.assign({}, ...both) : null);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params } = JSON.parse(line);
  switch (method) {
    case 'initialize': return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } } });
    case 'session/new': case 'session/load': hub = params.mcpServers[0]; return send({ id, result: { sessionId: params.sessionId ?? `s-${process.pid}` } });
    case 'session/prompt': await act(params.prompt[0].text); return send({ id, result: { stopReason: 'end_turn' } });
  }
});
