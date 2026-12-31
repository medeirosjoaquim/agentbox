#!/usr/bin/env node
// A pi-durable worker: runs as a pi-durable Harness conversation with durable tools and signals.
// Speaks the protocol in hub/durable.ts (JSON-RPC over stdio) and uses @earendil-works/pi-durable for durable execution.

import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const send = (m: object) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');

// Read hub connection from environment, as a Pi worker reads its own mcp.json.
const hub = {
  url: process.env.HUB_URL!,
  headers: [{ name: 'Authorization', value: `Bearer ${process.env.HUB_TOKEN}` }]
};

async function callTool(name: string, args: Record<string, unknown> = {}) {
  const client = new Client({ name: 'pi-durable-worker', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(hub.url), {
    requestInit: { headers: Object.fromEntries(hub.headers.map(h => [h.name, h.value])) },
  }));
  const result = await client.callTool({ name, arguments: args });
  await client.close();
  return result;
}

// State for the current conversation and run.
type Run = {
  id: string;
  prompt: string;
  conversationId: string;
  steps: Map<string, { state: 'running' | 'done'; attempt: number }>;
  status?: 'done' | 'aborted';
  reason?: string;
};

const runs = new Map<string, Run>();

function open() {
  // In a real implementation, this would open the pi-durable storage.
  // For now, we start fresh.
  runs.clear();
  return { pending: 0 };
}

function conversationNew() {
  const conversationId = `conv-${process.pid}-${Date.now()}`;
  return { conversationId };
}

function conversationOpen(conversationId: string) {
  // Check if we have this conversation in storage.
  const found = [...runs.values()].some(r => r.conversationId === conversationId);
  return { found };
}

async function submit(conversationId: string, requestId: string, prompt: string[]) {
  // Check if we already have this request.
  const existing = runs.get(requestId);
  if (existing) {
    return { submissionId: requestId, reused: true };
  }

  // Create a new run.
  const run: Run = {
    id: requestId,
    prompt: prompt.map(p => p.type === 'text' ? p.text : '').join(''),
    conversationId,
    steps: new Map(),
  };
  runs.set(requestId, run);

  return { submissionId: requestId, reused: false };
}

async function wait(submissionId: string) {
  const run = runs.get(submissionId);
  if (!run) {
    return { status: 'error', reason: 'not found' };
  }

  // In a real implementation, this would wait for the pi-durable run to complete.
  // For now, we simulate a simple run with one step.
  if (!run.steps.has('main')) {
    run.steps.set('main', { state: 'running', attempt: 1 });
    
    // Simulate some work.
    const text = `Worker ${process.pid} processed: ${run.prompt.slice(0, 100)}`;
    send({ method: 'entry', params: { submissionId, kind: 'text', text } });
    
    run.steps.set('main', { state: 'done', attempt: 1 });
    run.status = 'done';
  }

  return { status: run.status ?? 'running', reason: run.reason };
}

function abort() {
  // Abort all running runs.
  let aborted = 0;
  for (const run of runs.values()) {
    if (!run.status) {
      run.status = 'aborted';
      run.reason = 'aborted by hub';
      aborted++;
    }
  }
  return { aborted };
}

// Main loop: read JSON-RPC messages from stdin and respond.
createInterface({ input: process.stdin }).on('line', async (line) => {
  try {
    const { id, method, params } = JSON.parse(line);
    
    const reply = (result: unknown) => send({ id, result });
    const fail = (message: string) => send({ id, error: { code: -32000, message } });

    switch (method) {
      case 'open':
        return reply(open());
      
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
    // If we can't parse the message, we can't respond with an id.
    console.error('Failed to parse message:', e);
  }
});

// Keep the process alive.
setInterval(() => {}, 1000);