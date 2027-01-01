// One end-to-end request to OpenRouter, to check the key, the model slug and the error mapping.
//
//   OPENROUTER_API_KEY=...  node scripts/openrouter-check.ts [--model <slug>] [--max-tokens N] [--json] [prompt]
//   OPENROUTER_API_KEY_FILE=~/.config/openrouter/key  node scripts/openrouter-check.ts
//
// Exit codes: 0 ok, 1 the request failed, 2 the key is missing, 3 usage.
// The key is never printed: the script names it only by length and last four characters.
import { openRouterChat, openRouterKey, OpenRouterError, DEFAULT_OPENROUTER_MODEL } from '../hub/openrouter.ts';

function usage(): never {
  console.error('usage: node scripts/openrouter-check.ts [--model <slug>] [--max-tokens N] [--json] [--no-retry] ["prompt"]');
  process.exit(3);
}

const argv = process.argv.slice(2);
let model = process.env.OPENROUTER_MODEL?.trim() || DEFAULT_OPENROUTER_MODEL;
let maxTokens: number | undefined;
let asJson = false;
let retries: number | undefined;
const words: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i]!;
  if (arg === '--model') { model = argv[++i] ?? usage(); }
  else if (arg === '--max-tokens') { maxTokens = Number(argv[++i] ?? usage()); }
  else if (arg === '--json') asJson = true;
  else if (arg === '--no-retry') retries = 0;
  else if (arg === '--help' || arg === '-h') usage();
  else words.push(arg);
}
const prompt = words.join(' ').trim() || 'Reply with the single word READY.';

let keyLength = 0;
try {
  const key = openRouterKey();
  keyLength = key.length;
} catch (error) {
  if (error instanceof OpenRouterError && error.code === 'missing_key') {
    console.error(error.message);
    process.exit(2);
  }
  throw error;
}

try {
  const started = Date.now();
  const result = await openRouterChat({
    model,
    messages: [{ role: 'user', content: prompt }],
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(retries !== undefined ? { retries } : {}),
  });
  const elapsed = Date.now() - started;
  if (asJson) {
    console.log(JSON.stringify({ ok: true, model: result.model, text: result.text, usage: result.usage, finishReason: result.finishReason, elapsedMs: elapsed }, null, 2));
  } else {
    console.log(`model:  ${result.model}`);
    console.log(`answer: ${result.text.trim().replace(/\s+/g, ' ').slice(0, 400)}`);
    console.log(`usage:  ${result.usage.promptTokens ?? '?'} in / ${result.usage.completionTokens ?? '?'} out` +
      `${result.usage.costUsd !== null ? ` / $${result.usage.costUsd.toFixed(6)}` : ''}  (${elapsed} ms, key ${keyLength} chars)`);
  }
  process.exit(0);
} catch (error) {
  if (error instanceof OpenRouterError) {
    console.error(`OpenRouter error [${error.code}]${error.status ? ` HTTP ${error.status}` : ''}: ${error.message}`);
    if (error.code === 'invalid_key') console.error('Check the key at https://openrouter.ai/keys.');
    if (error.code === 'insufficient_credits') console.error('Add credits at https://openrouter.ai/settings/credits.');
    if (error.code === 'rate_limited' && error.retryAfterMs !== null) console.error(`Retry after about ${Math.ceil(error.retryAfterMs / 1000)} s.`);
    process.exit(1);
  }
  console.error(`Unexpected error: ${(error as Error).message}`);
  process.exit(1);
}
