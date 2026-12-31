// The scripted solver of the eval harness: an ACP agent, like test/fake-agent.ts, that solves the eval tasks by name.
// It stands in for a real harness on the stand-in msb, so the harness itself (runs, metrics, summary) can be checked
// without a model. It is no measure of anything: a real evaluation uses the harnesses and keys of the config.
import { execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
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

/** The known solutions: files per task. */
const FILES: Record<string, Record<string, string>> = {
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
const PARTS: Record<string, Record<string, Record<string, string>>> = {
  'api-and-docs': { api: { 'api.js': 'exports.add = (a, b) => a + b; exports.mul = (a, b) => a * b;\nif (require.main === module) console.log(exports.add(Number(process.argv[2]), Number(process.argv[3])), exports.mul(Number(process.argv[2]), Number(process.argv[3])));\n' },
    docs: { 'docs.md': '# API\n\n- `add(a, b)`: returns the sum of two numbers.\n- `mul(a, b)`: returns the product of two numbers.\n' } },
  'fix-and-test': { fix: { 'math.js': 'exports.sum = (xs) => xs.reduce((a, b) => a + b, 0);\nexports.average = (xs) => exports.sum(xs) / xs.length;\n' },
    test: { 'math.test.js': 'const test = require("node:test"); const assert = require("node:assert"); const { sum, average } = require("./math");\ntest("sum", () => assert.equal(sum([1, 2, 3]), 6));\ntest("average", () => assert.equal(average([2, 4]), 3));\n' } },
};

async function act(prompt: string) {
  const name = /Eval task: ([a-z-]+)/.exec(prompt)?.[1];
  const part = /Eval part: (\w+)/.exec(prompt)?.[1];
  if (!name) return; // not an eval task: nothing to do
  const files = part ? PARTS[name]?.[part] : FILES[name];
  if (!files) return;
  for (const [file, body] of Object.entries(files)) writeFileSync(file, body);
  execSync('git add -A && git -c user.name=solver -c user.email=solver@eval commit -qm "solve"');
  const sha = execSync('git rev-parse HEAD').toString().trim();
  await call('finish_task', { status: 'done', summary: `solved ${name}${part ? ` part ${part}` : ''}`, commit: sha });
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params } = JSON.parse(line);
  switch (method) {
    case 'initialize': return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } } });
    case 'session/new': case 'session/load': hub = params.mcpServers[0]; return send({ id, result: { sessionId: params.sessionId ?? `s-${process.pid}` } });
    case 'session/prompt': await act(params.prompt[0].text); return send({ id, result: { stopReason: 'end_turn' } });
  }
});
