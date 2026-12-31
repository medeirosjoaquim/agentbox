// `doctor` (#395): one preflight before any VM is made. One line per check, each red line with its fix; it only calls
// what is already there: the `repo.path` check of #346, the key records of `login status`, msb and the image, /dev/kvm,
// `gh` when `github` is on, and `git push` to the remote. `npm start` names the first red line when it refuses to start.
import { spawnSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { keyUsers, missingKeys } from './secrets.ts';
import type { HubConfig } from './config.ts';
import { repoProblem } from './repo.ts';

export type Check = { check: string; status: 'ok' | 'red' | 'skipped'; detail: string; fix: string };
export type DoctorOptions = {
  /** Run the checks that spawn nothing and touch no network: for `npm start`, before it refuses to start. */
  quick?: boolean;
  kvmPath?: string;
};

/** Runs `cmd` with `args` and a timeout; `null` when it is not on this machine. */
function run(cmd: string, args: string[], timeoutMs = 15_000, env: NodeJS.ProcessEnv = process.env) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, input: '' });
  if (r.error && (r.error as NodeJS.ErrnoException).code === 'ENOENT') return null;
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim().split('\n')[0] ?? '' };
}
const line = (s: string, n = 160) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The checks, in the order a new user meets them. Every check ends, none throws: a red line is the failure. */
export async function doctor(cfg: HubConfig, stored: Set<string>, opts: DoctorOptions = {}): Promise<Check[]> {
  const checks: Check[] = [];
  const usesVms = cfg.agents.some((a) => a.runner === 'msb') || Object.values(cfg.harnesses).some((h) => h.runner === 'msb');
  const skip = (check: string, why: string) => checks.push({ check, status: 'skipped', detail: why, fix: '' });

  // 1. git: the version the mirror needs, then the repository path.
  const git = run('git', ['--version']);
  checks.push(!git ? { check: 'git', status: 'red', detail: 'git is not on this machine', fix: 'Install git 2.25 or newer.' }
    : (() => { const m = /(\d+)\.(\d+)/.exec(git.out); const ok = git.code === 0 && !!m && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 25));
      return { check: 'git', status: ok ? 'ok' : 'red', detail: line(git.out || git.err), fix: ok ? '' : 'Install git 2.25 or newer.' }; })());
  if (!cfg.repo) skip('repo.path', 'no "repo" in the config: the hub runs without a mirror');
  else {
    const problem = await repoProblem(cfg.repo);
    checks.push({ check: 'repo.path', status: problem ? 'red' : 'ok', detail: problem ?? `${cfg.repo.path} is a git checkout with branch "${cfg.repo.branch ?? 'main'}"`,
      fix: problem ? 'Fix "repo.path" in the config (or remove "repo" to run without a mirror).' : '' });
  }

  // 2. Keys: what the VMs will read, as `up` and the hub's start check see it.
  const missing = missingKeys(keyUsers(cfg), stored);
  checks.push({ check: 'keys', status: missing.length ? 'red' : 'ok', detail: missing.length ? missing.join('\n') : 'every key a VM reads is stored by this hub',
    fix: missing.length ? 'Run the "npm run cli -- login ..." of each line, then add the "secrets" it prints to the agent or harness.' : '' });

  if (opts.quick) return checks;

  // 3. msb, its image, and the KVM device a VM needs.
  if (!usesVms) { skip('msb', 'no agent or harness uses the msb runner'); skip('image', 'no VM is made'); skip('/dev/kvm', 'no VM is made'); }
  else {
    const msb = run('msb', ['--version']);
    checks.push(!msb ? { check: 'msb', status: 'red', detail: 'msb is not on PATH', fix: 'Install the microsandbox CLI (msb) and put it on PATH.' }
      : { check: 'msb', status: msb.code === 0 ? 'ok' : 'red', detail: line(msb.out || msb.err), fix: msb.code === 0 ? '' : 'msb itself failed: reinstall it, or read its error above.' });
    // Run msb doctor to check KVM and other prerequisites.
    const msbDoctor = msb?.code === 0 ? run('msb', ['doctor'], 30_000) : null;
    if (msbDoctor?.code !== 0) {
      checks.push({ check: 'msb doctor', status: 'red', detail: line(msbDoctor?.err || 'msb doctor failed'), fix: 'Run: msb doctor and fix the reported issues.' });
    } else {
      checks.push({ check: 'msb doctor', status: 'ok', detail: 'msb doctor passed', fix: '' });
    }
    const images = msb?.code === 0 ? run('msb', ['image', 'list'], 30_000) : null;
    // Tolerant image match: log what was compared, and match case-insensitively.
    const imageList = images?.code === 0 ? images.out.split('\n').map((l) => l.trim().toLowerCase()).filter(Boolean) : [];
    const imageToCheck = cfg.vm.image.toLowerCase();
    const listed = imageList.includes(imageToCheck);
    const compared = images?.code === 0 ? `checked against: ${imageList.slice(0, 3).join(', ')}${imageList.length > 3 ? '...' : ''}` : 'msb image list failed';
    checks.push(!msb || msb.code !== 0 ? { check: 'image', status: 'red', detail: 'not checked: msb did not run', fix: 'Fix msb first.' }
      : listed ? { check: 'image', status: 'ok', detail: `${cfg.vm.image} is loaded in msb (${compared})`, fix: '' }
        : { check: 'image', status: 'red', detail: images?.code === 0 ? `${cfg.vm.image} is not loaded in msb (${compared})` : line(images?.err || 'msb image list failed'), fix: 'Run: npm run cli -- build' });
    const kvm = opts.kvmPath ?? '/dev/kvm';
    let readable = true;
    try { accessSync(kvm, constants.R_OK | constants.W_OK); } catch { readable = false; }
    checks.push({ check: '/dev/kvm', status: readable ? 'ok' : 'red', detail: readable ? `${kvm} is readable and writable` : `${kvm} is not usable by this user`,
      fix: readable ? '' : 'Give this user access to /dev/kvm (the kvm group), or enable nested virtualization on the machine.' });
    // The two rows of the setup failure table doctor did not check (#451): the msb home must not be writable by
    // others (msb refuses a "catalog ancestor ... permits path substitution"), and the secret store must be
    // reachable (a headless host has no keyring, so MSB_SECRET_STORE has to name a store).
    const home = process.env.MSB_HOME ?? `${process.env.HOME ?? ''}/.microsandbox`;
    let writableByOthers: string | null = null;
    try {
      const st = statSync(home);
      if (st.mode & 0o022) writableByOthers = home;
    } catch { /* no msb home yet: build will make it, nothing to check */ }
    checks.push({ check: 'msb home', status: writableByOthers ? 'red' : 'ok',
      detail: writableByOthers ? `${writableByOthers} is writable by group or others` : home ? `${home} is not writable by others` : 'no msb home to check',
      fix: writableByOthers ? 'The folder is group- or world-writable, which msb refuses: chmod -R go-w ' + home : '' });
    const storeKind = process.env.MSB_SECRET_STORE?.trim() || 'keyring';
    const secretOk = storeKind !== 'keyring' || msbDoctor?.code === 0;
    checks.push({ check: 'secret store', status: secretOk ? 'ok' : 'red',
      detail: storeKind === 'keyring' ? 'MSB_SECRET_STORE is unset: msb uses the system keyring' : `MSB_SECRET_STORE=${storeKind}`,
      fix: secretOk ? '' : 'This host has no keyring (a server): export MSB_SECRET_STORE=file for every msb and hub command.' });
  }

  // 4. What the hub does beside the VMs: GitHub, and pushing to the remote.
  // `github` is always present (an empty object); it is on when it names a repository or opens PRs by itself.
  if (!cfg.github.repo && !cfg.github.autoPrAfter) skip('gh', '"github" is off in the config');
  else {
    const gh = run('gh', ['auth', 'status']);
    checks.push(!gh ? { check: 'gh', status: 'red', detail: 'gh is not on this machine', fix: 'Install the GitHub CLI (gh).' }
      : { check: 'gh', status: gh.code === 0 ? 'ok' : 'red', detail: line(gh.out || gh.err || 'not signed in'), fix: gh.code === 0 ? '' : 'Run: gh auth login' });
  }
  if (!cfg.repo) skip('git push', 'no "repo" in the config');
  else {
    const remotes = run('git', ['-C', cfg.repo.path, 'remote']);
    const names = remotes?.code === 0 ? remotes.out.split('\n').filter(Boolean) : [];
    if (!names.length) skip('git push', 'the checkout has no remote');
    else {
      const target = names.includes('origin') ? 'origin' : names[0]!;
      // A branch with no upstream makes `git push --dry-run` fail for a reason that is not credentials (#451):
      // name that separately and give the `push -u` fix instead of telling the user to sign in.
      // Ask git whether the branch has an upstream rather than reading its error text: that text is localised.
      const upstream = run('git', ['-C', cfg.repo.path, 'rev-parse', '--symbolic-full-name', '@{upstream}']);
      const push = run('git', ['-C', cfg.repo.path, 'push', '--dry-run', target], 30_000);
      const ok = push?.code === 0;
      const why = push?.err || push?.out || `git push to ${target} failed`;
      const noUpstream = !ok && upstream?.code !== 0;
      checks.push({ check: 'git push', status: ok ? 'ok' : 'red',
        detail: ok ? `a push to ${target} would be accepted` : noUpstream ? `this branch has no upstream on ${target}, so a push cannot be checked` : line(why),
        fix: ok ? '' : noUpstream
          ? `No upstream, push -u: git -C ${cfg.repo.path} push -u ${target} $(git -C ${cfg.repo.path} branch --show-current)`
            + ' (after that a dry-run push checks the credentials as usual)'
          : `Sign in to ${target}, or give this user its credentials: git push --dry-run ${target}` });
    }
  }
  return checks;
}

/** The table `doctor` prints; one line per check, the fix under each red line. */
export function doctorText(checks: Check[]) {
  const rows = checks.map((c) => ({ check: c.check, status: c.status, detail: line(c.detail, 120).replace(/\n/g, ' | '), fix: c.fix }));
  return { rows, red: checks.filter((c) => c.status === 'red').length };
}
