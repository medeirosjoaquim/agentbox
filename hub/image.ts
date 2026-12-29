import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { HubConfig } from './config.ts';

const sh = (cmd: string, args: string[]) => new Promise<void>((resolve, reject) => {
  spawn(cmd, args, { stdio: 'inherit' })
    .on('error', reject)
    .on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} ${args[0]} failed (${code})`))));
});

/** Build with Docker, then hand the image to microsandbox. No registry involved. */
export async function buildImage(cfg: HubConfig) {
  await sh('docker', ['build', '-t', 'agentbox-base', fileURLToPath(new URL('../template', import.meta.url))]);
  const project = cfg.vm.dockerfile;
  await sh('docker', project
    ? ['build', '-t', cfg.vm.image, '-f', project, cfg.repo?.path ?? '.']
    : ['tag', 'agentbox-base', cfg.vm.image]);
  await sh('sh', ['-c', 'set -e; t=$(mktemp); trap \'rm -f "$t"\' EXIT; docker save "$1" -o "$t"; msb load -i "$t" -t "$1"', 'sh', cfg.vm.image]);
}
