// npm run eval -- <config.json> [more.json ...] [--tasks a,b] [--repetitions N] [--solver]
// --solver runs the scripted solver on the stand-in msb instead of real harnesses: it checks the harness, not a model.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EVAL_ROOT, loadEvalConfig, runEval, standInMsb } from './harness.ts';

const args = process.argv.slice(2);
const opt = (flag: string) => { const i = args.indexOf(flag); return i === -1 ? undefined : args[i + 1]; };
const files = args.filter((a) => a.endsWith('.json'));
if (!files.length) { console.error('usage: npm run eval -- eval/configs/<config>.json [more.json ...] [--tasks a,b] [--repetitions N] [--solver]'); process.exit(2); }
const configs = files.map((f) => loadEvalConfig(resolve(f)));
if (args.includes('--solver')) process.env.PATH = `${standInMsb(resolve(EVAL_ROOT, '../.eval-msb'))}:${process.env.PATH}`;
const out = await runEval(configs, {
  tasks: opt('--tasks')?.split(',').map((s) => s.trim()), repetitions: opt('--repetitions') ? Number(opt('--repetitions')) : undefined,
  command: args.includes('--solver') ? [process.execPath, fileURLToPath(new URL('./solver.ts', import.meta.url))] : undefined,
});
console.log(`\n${out.summary}\nresults: ${out.dir}`);
