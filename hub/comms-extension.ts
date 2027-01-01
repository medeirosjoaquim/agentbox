// The four comms tools (#574) as extensions in the two pi worlds, from the one implementation in comms.ts:
//   - pi-durable: defineTool from `@earendil-works/pi-durable`, replay 'safe' for the readers (mail_check, mail_read
//     is a claim, so 'unsafe' in the tool itself) and 'unsafe' for the writers, made harmless to repeat by the msgId.
//   - plain pi: the same objects for `registerTool`, which ignores `replay`.
// The hub's own MCP registration lives in hub/server.ts; this file is imported by a worker, never by the hub.
import { defineExtension, defineTool as durableTool } from '@earendil-works/pi-durable';
import { defineTool as piTool, type Tool } from './comms.ts';

/**
 * pi-durable: register the four tools as one extension. `bot` is the worker that runs it, so a tool never reads
 * another bot's mailbox through its input. Each call is its own durable task: a `safe` one reruns after a crash, an
 * `unsafe` one is reported interrupted, and the msgId makes the writers idempotent when they rerun.
 */
export function commsDurableExtension(tools: Tool[], bot: string) {
  return defineExtension({
    name: 'comms',
    tools: tools.map((t) => durableTool({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
      replay: t.replay,
      execute: async (args: Record<string, unknown>) => ({
        output: [{ type: 'text' as const, text: JSON.stringify(await t.run(args, bot)) }],
      }),
    })),
  });
}

/**
 * plain pi: the same tools as `registerTool` objects. `call` reaches the one implementation wherever it runs: a worker
 * passes a call that POSTs to the hub's `/comms` (hub/server.ts) under its token, so the hub is the store.
 */
export function commsPiTools(tools: Tool[], call: (name: string, args: Record<string, unknown>) => Promise<unknown>) {
  return tools.map((t) => piTool(t, call));
}
