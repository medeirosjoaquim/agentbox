import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './agents.ts';
import type { HubConfig } from './config.ts';
import { duration } from './format.ts';

/** How long any one step of a build may take, so a hung Docker or `msb` cannot hold `build` forever. Milliseconds. */
export const BUILD_TIMEOUT_MS = 60 * 60_000;

const sh = (cmd: string, args: string[], timeoutMs: number) => new Promise<void>((resolve, reject) => {
  const step = `${cmd} ${args[0]}`;
  const p = spawn(cmd, args, { stdio: 'inherit', timeout: timeoutMs });
  p.on('error', reject)
    .on('close', (code, signal) => {
      if (code === 0) return resolve();
      // Only the timeout kills a step from here.
      reject(new Error(p.killed ? `${step} took longer than ${duration(timeoutMs)} and was ended` : `${step} failed (${signal ?? code})`));
    });
});

/** Build with Docker, then hand the image to microsandbox. No registry involved. `timeoutMs` bounds each step. */
export async function buildImage(cfg: HubConfig, timeoutMs = BUILD_TIMEOUT_MS) {
  const docker = (args: string[]) => sh('docker', args, timeoutMs);
  await docker(['build', '-t', 'agentbox-base', fileURLToPath(new URL('../template', import.meta.url))]);
  const project = cfg.vm.dockerfile;
  await docker(project
    ? ['build', '-t', cfg.vm.image, '-f', project, cfg.repo?.path ?? '.']
    : ['tag', 'agentbox-base', cfg.vm.image]);
  // Saved and loaded one at a time, so each can be ended on its own. The folder goes after either way.
  const dir = await tempDir();
  try {
    const file = join(dir, 'image.tar');
    await docker(['save', cfg.vm.image, '-o', file]);
    await sh('msb', ['load', '-i', file, '-t', cfg.vm.image], timeoutMs);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
