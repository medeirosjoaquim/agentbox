#!/usr/bin/env node
/**
 * The one product command: `agentbox` (alias `ab`). It forwards to hub/cli.ts, which stays the internal entry
 * so existing scripts and tests that call `node hub/cli.ts` keep working unchanged.
 *
 * The alias and the flags naming this file are removed from argv before cli.ts runs, because cli.ts reads
 * process.argv the same way and would otherwise see them as a command.
 */
const argv = process.argv.slice(2).filter((a) => a !== 'ab');
if (argv[0] === '--help' || argv[0] === '-h') argv[0] = 'help';
process.argv = [process.argv[0], process.argv[1], ...argv];

await import('../hub/cli.ts');
