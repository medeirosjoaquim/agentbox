#!/usr/bin/env node
// pi-durable worker runtime: durable worker using pi-durable Harness APIs
// (refs #513)

import { Harness, createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const send = (m: object) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');

// Read hub connection from environment
const hub = {
  url: process.env.HUB_URL!,
  headers: [{ name: 'Authorization', value: `Bearer ${process.env.HUB_TOKEN}` }]
};

async function callHubTool(name: string, args: Record<string, unknown> = {}) {
  const client = new Client({ name: 'pi-durable-worker', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(hub.url), {
    requestInit: { headers: Object.fromEntries(hub.headers.map(h => [h.name, h.value])) },
  }));
  const result = await client.callTool({ name, arguments: args });
  await client.close();
  return result;
}

// Agentbox tools as pi-durable tools
const AgentboxExtension = defineExtension({
  name: "agentbox",
  tools: [
    defineTool({
      name: "board",
      description: "Read the agentbox board",
      parameters: { type: "object", properties: {} },
      replay: "safe",
      execute: async () => {
        const result = await callHubTool("board");
        return { output: [{ type: "text", text: JSON.stringify(result) }] };
      },
    }),
    defineTool({
      name: "claim",
      description: "Claim a task",
      parameters: { type: "object", properties: { taskId: { type: "string" } }, required: ["taskId"] },
      replay: "unsafe", // External effect, needs idempotency
      execute: async (args, api, context) => {
        // Use msgId for idempotency (from #512)
        const msgId = await api.memo("claim.msgId", crypto.randomUUID(), context);
        const result = await callHubTool("claim", { taskId: args.taskId, msgId });
        return { output: [{ type: "text", text: JSON.stringify(result) }] };
      },
    }),
    defineTool({
      name: "task_get",
      description: "Get task details",
      parameters: { type: "object", properties: { taskId: { type: "string" } }, required: ["taskId"] },
      replay: "safe",
      execute: async (args) => {
        const result = await callHubTool("task_get", { taskId: args.taskId });
        return { output: [{ type: "text", text: JSON.stringify(result) }] };
      },
    }),
    defineTool({
      name: "task_report",
      description: "Report task completion",
      parameters: { type: "object", properties: { taskId: { type: "string" }, status: { type: "string" } }, required: ["taskId", "status"] },
      replay: "unsafe", // External effect
      execute: async (args, api, context) => {
        // Use msgId for idempotency
        const msgId = await api.memo("report.msgId", crypto.randomUUID(), context);
        const result = await callHubTool("task_report", { taskId: args.taskId, status: args.status, msgId });
        return { output: [{ type: "text", text: JSON.stringify(result) }] };
      },
    }),
  ],
});

// State for the current conversation
type Run = {
  id: string;
  prompt: string;
  conversationId: string;
  harness: Harness;
  root: any;
};

const runs = new Map<string, Run>();

async function open() {
  // Open pi-durable storage (SQLite for durability)
  const storagePath = process.env.PI_DURABLE_STORAGE || "./pi-durable-worker.sqlite";
  const storage = await openNodeSqliteStorage(storagePath);
  
  const models = createModels();
  // In production, configure the actual model provider
  // models.setProvider(openaiProvider()); // reads OPENAI_API_KEY
  
  const registry = createRegistry();
  registry.install(AgentboxExtension);
  
  const harness = await Harness.open(storage, { models, registry }, BACKGROUND_CONTEXT);
  const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "openai", modelId: "gpt-4" } } });
  
  runs.clear();
  return { pending: 0 };
}

function conversationNew() {
  const conversationId = `conv-${process.pid}-${Date.now()}`;
  return { conversationId };
}

function conversationOpen(conversationId: string) {
  // Check if we have this conversation in storage
  const found = [...runs.values()].some(r => r.conversationId === conversationId);
  return { found };
}

async function submit(conversationId: string, requestId: string, prompt: string[]) {
  // Check if we already have this request (idempotency)
  const existing = runs.get(requestId);
  if (existing) {
    return { submissionId: requestId, reused: true };
  }

  // Get the harness from the first run (in production, manage multiple conversations)
  const run = Array.from(runs.values())[0];
  if (!run) {
    throw new Error("No active harness");
  }

  // Use pi-durable submit with requestId for idempotency
  const submission = await run.root.submit({ type: "input", content: prompt.map(p => p.type === 'text' ? p.text : '').join(''), requestId }, BACKGROUND_CONTEXT);

  const newRun: Run = {
    id: requestId,
    prompt: prompt.map(p => p.type === 'text' ? p.text : '').join(''),
    conversationId,
    harness: run.harness,
    root: run.root,
  };
  runs.set(requestId, newRun);

  return { submissionId: submission.id, reused: false };
}

async function wait(submissionId: string) {
  const run = runs.get(submissionId);
  if (!run) {
    return { status: 'error', reason: 'not found' };
  }

  // Use pi-durable submission.wait()
  const submission = run.harness.submission(submissionId);
  const settled = await submission.wait(BACKGROUND_CONTEXT);

  if (settled.status === "done" && settled.type === "input") {
    return { status: 'completed', reason: null };
  } else {
    return { status: 'failed', reason: settled.reason || 'Unknown error' };
  }
}

function abort() {
  // Abort all running runs
  let aborted = 0;
  for (const run of runs.values()) {
    // In a real implementation, this would abort the harness
    aborted++;
  }
  return { aborted };
}

// Main loop: read JSON-RPC messages from stdin and respond
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', async (line) => {
  try {
    const { id, method, params } = JSON.parse(line);
    
    const reply = (result: unknown) => send({ id, result });
    const fail = (message: string) => send({ id, error: { code: -32000, message } });

    switch (method) {
      case 'open':
        return reply(await open());
      
      case 'conversation/new':
        return reply(conversationNew());
      
      case 'conversation/open':
        return reply(conversationOpen(params.conversationId));
      
      case 'submit':
        return reply(await submit(params.conversationId, params.requestId, params.prompt));
      
      case 'wait':
        return reply(await wait(params.submissionId));
      
      case 'abort':
        return reply(abort());
      
      default:
        return fail(`Method not found: ${method}`);
    }
  } catch (e) {
    console.error('Failed to process message:', e);
  }
});

// Keep the process alive
setInterval(() => {}, 1000);