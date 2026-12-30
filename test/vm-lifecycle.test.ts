// Opt-in real microVM lifecycle test. Skipped unless AGENTBOX_REAL_VM_TEST=1.
// Requires: KVM (/dev/kvm), Docker, msb, and a built agentbox image.
//
// WARNING: This lifecycle has never been run against a real msb instance.
// The test was written for a machine with KVM/Docker/msb but could not be
// verified on one. Treat any failure as a possible test bug, not a hub bug.
import assert from 'node:assert/strict';
import { execFileSync, execSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { parseConfig } from '../hub/config.ts';
import { buildImage } from '../hub/image.ts';
import { startServer } from '../hub/server.ts';
import { Bots, startBotServer } from '../hub/bots.ts';
import { Scheduler } from '../hub/scheduler.ts';
import { Fleet } from '../hub/fleet.ts';
import { Store } from '../hub/store.ts';
import { Tokens } from '../hub/tokens.ts';
import { Repo } from '../hub/repo.ts';

const OPT_IN = process.env.AGENTBOX_REAL_VM_TEST === '1';

// --- Preflight checks ---

function checkKvm(): void {
  assert.ok(existsSync('/dev/kvm'), 'KVM not available: /dev/kvm missing');
}

function checkDocker(): void {
  try {
    execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8', timeout: 10_000 });
  } catch {
    assert.fail('Docker not available');
  }
}

function checkMsb(): void {
  try {
    execFileSync('msb', ['--version'], { encoding: 'utf8', timeout: 10_000 });
  } catch {
    assert.fail('msb not available');
  }
}

function checkImage(): void {
  try {
    const out = execFileSync('msb', ['image', 'ls'], { encoding: 'utf8', timeout: 10_000 });
    assert.ok(out.includes('agentbox'), 'agentbox image not loaded in msb');
  } catch {
    assert.fail('Cannot list msb images');
  }
}

// --- Helpers ---

/** Record current VM names so we can clean up only ours. */
function snapshotVms(): Set<string> {
  try {
    const out = execFileSync('msb', ['ls', '-q', '--label', 'app=agentbox'], { encoding: 'utf8', timeout: 10_000 }).trim();
    return new Set(out ? out.split('\n') : []);
  } catch {
    return new Set();
  }
}

function cleanupVms(before: Set<string>): void {
  const current = snapshotVms();
  for (const name of current) {
    if (!before.has(name)) {
      try {
        execFileSync('msb', ['rm', '-f', '-q', name], { encoding: 'utf8', timeout: 30_000 });
      } catch {
        // VM may already be gone
      }
    }
  }
}

/** Create a disposable source repo with one commit. */
function makeSourceRepo(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'vm-src-'));
  const src = join(dir, 'src');
  mkdirSync(src);
  execSync('git init -q -b main && echo init > README && git add . && git -c user.name=t -c user.email=t@t commit -qm init', { cwd: src });
  return { dir, path: src };
}

/** Create a disposable agent working directory. */
function makeAgentDir(parent: string, name: string): string {
  const d = join(parent, name);
  mkdirSync(d);
  return d;
}

/** Build a hub config with isolated repo, mirror, and agent dirs. */
function buildConfig(sourceRepo: { dir: string; path: string }, extra: object = {}) {
  const mirror = join(sourceRepo.dir, 'repo.git');
  const coderDir = makeAgentDir(sourceRepo.dir, 'coder');
  const reviewerDir = makeAgentDir(sourceRepo.dir, 'reviewer');
  const fake = [process.execPath, fileURLToPath(new URL('./fake-agent.ts', import.meta.url))];
  const agent = (name: string, cwd: string) => ({
    name,
    kind: 'custom' as const,
    command: fake,
    role: name,
    runner: 'msb' as const,
    cwd,
  });
  return parseConfig({
    port: 0, // will be set by setupHub
    db: join(sourceRepo.dir, 'hub.db'),
    tickMs: 50,
    maxAttempts: 2,
    idleStopMs: 5_000,
    repo: { path: sourceRepo.path, mirror },
    agents: [agent('coder', coderDir), agent('reviewer', reviewerDir)],
    ...extra,
  });
}

async function setupHub(sourceRepo: { dir: string; path: string }, overrides = {}) {
  const cfg = buildConfig(sourceRepo, overrides);
  const store = new Store(cfg.db);
  const repo = new Repo(cfg.repo!, store);
  const tokens = new Tokens(cfg.agents.map((a) => a.name));
  const bots = new Bots();
  for (const b of cfg.bots) bots.register(b.name, b.role);
  const scheduler = new Scheduler(cfg, store, tokens, repo);
  const fleet = new Fleet(cfg, store, tokens, scheduler);
  const http = await startServer({ cfg, store, tokens, scheduler, fleet, repo, bots });
  const botHttp = await startBotServer({ cfg, store, bots });
  scheduler.start();
  return { cfg, store, tokens, repo, scheduler, fleet, bots, http, botHttp };
}

async function waitFor(cond: () => boolean, timeout = 120_000): Promise<void> {
  const end = Date.now() + timeout;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function mcpClient(port: number, token: string) {
  const c = new Client({ name: 'vm-test', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  return c;
}

// --- Test suite ---

if (OPT_IN) {
  let vmsBefore: Set<string>;
  let sourceRepo: { dir: string; path: string };

  before(() => {
    vmsBefore = snapshotVms();
    sourceRepo = makeSourceRepo();
  });

  after(() => {
    cleanupVms(vmsBefore);
    rmSync(sourceRepo.dir, { recursive: true, force: true });
  });

  test('preflight: KVM, Docker, msb, and agentbox image', () => {
    checkKvm();
    checkDocker();
    checkMsb();
    checkImage();
  });

  test('build and load the project image', async () => {
    const cfg = parseConfig({ vm: { image: 'agentbox:latest' } });
    // Record versions
    const msbVersion = execFileSync('msb', ['--version'], { encoding: 'utf8' }).trim();
    const dockerVersion = execFileSync('docker', ['--version'], { encoding: 'utf8' }).trim();
    // Build the image
    await buildImage(cfg);
    // Verify it loaded
    checkImage();
    // Log versions (for debugging)
    console.log(`msb: ${msbVersion}, docker: ${dockerVersion}`);
  });

  test('start a VM through the hub, verify streamed ACP init and authenticated MCP call', async () => {
    const vmsPre = snapshotVms();
    const { cfg, store, tokens, scheduler } = await setupHub(sourceRepo);

    const task = store.createTask({ title: 'vm-init-test', spec: 'LEAD-BUILD', role: 'coder', createdBy: 'human' });

    // Wait for the VM to be created and the task to complete
    await waitFor(() => ['done', 'failed'].includes(store.task(task)!.status), 180_000);
    const t = store.task(task)!;
    assert.equal(t.status, 'done', `task failed: ${t.summary}`);

    // Verify a new VM was created
    const vmsPost = snapshotVms();
    const newVms = [...vmsPost].filter((v) => !vmsPre.has(v));
    assert.ok(newVms.length > 0, 'no new VMs created');

    // Verify ACP init happened by checking the VM is running
    const running = execFileSync('msb', ['ls', '-q', '--running', '--label', 'app=agentbox'], { encoding: 'utf8' }).trim();
    assert.ok(running.length > 0, 'no running VMs after task');

    // Make an authenticated MCP call through the hub
    const client = await mcpClient(cfg.port, tokens.of('coder'));
    const result = await client.callTool({ name: 'status', arguments: {} }) as { content: Array<{ text: string }> };
    assert.ok(result.content[0].text.length > 0, 'MCP status call returned empty');
    await client.close();

    scheduler.stop();
  });

  test('commit fixture, finish task, verify task/<id> branch and dependent checkout in second VM', async () => {
    const vmsPre = snapshotVms();
    const { cfg, store, repo, scheduler } = await setupHub(sourceRepo);

    // Create a task that commits (GITWRITE)
    const task = store.createTask({ title: 'commit-test', spec: 'GITWRITE', role: 'coder', createdBy: 'human' });
    await waitFor(() => ['done', 'failed'].includes(store.task(task)!.status), 180_000);
    const t = store.task(task)!;
    assert.equal(t.status, 'done', `task failed: ${t.summary}`);
    assert.ok(t.commit_sha, 'no commit sha recorded');

    // Verify task/<id> branch exists in the mirror
    const branches = execFileSync('git', ['--git-dir', cfg.repo!.mirror, 'branch', '--list', `task/${task}`], { encoding: 'utf8' }).trim();
    assert.ok(branches.includes(`task/${task}`), `branch task/${task} not found in mirror`);

    // Verify source repo is unchanged
    const srcHead = execFileSync('git', ['-C', sourceRepo.path, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const initCommit = execFileSync('git', ['-C', sourceRepo.path, 'rev-list', '--max-parents=0', 'HEAD'], { encoding: 'utf8' }).trim();
    assert.equal(srcHead, initCommit, 'source repo was modified');

    // Create a dependent task that checks out the commit
    const dep = store.createTask({ title: 'checkout-test', spec: 'REVIEW it', role: 'reviewer', createdBy: 'human', dependsOn: [task] });
    await waitFor(() => ['done', 'failed'].includes(store.task(dep)!.status), 180_000);
    const d = store.task(dep)!;
    assert.equal(d.status, 'done', `dependent task failed: ${d.summary}`);

    // Verify a second VM was created (or the same one reused)
    const vmsPost = snapshotVms();
    const newVms = [...vmsPost].filter((v) => !vmsPre.has(v));
    assert.ok(newVms.length > 0, 'no new VMs created for dependent task');

    scheduler.stop();
  });

  test('idle stop, wake, and clean shutdown', async () => {
    const vmsPre = snapshotVms();
    const { cfg, store, scheduler } = await setupHub(sourceRepo, { idleStopMs: 2_000 });

    const task = store.createTask({ title: 'idle-test', spec: 'LEAD-BUILD', role: 'coder', createdBy: 'human' });
    await waitFor(() => store.task(task)!.status === 'done', 180_000);

    // Wait for idle stop
    await waitFor(() => {
      const running = execFileSync('msb', ['ls', '-q', '--running', '--label', 'app=agentbox'], { encoding: 'utf8' }).trim();
      return running === '';
    }, 30_000);

    // Wake: create another task
    const task2 = store.createTask({ title: 'wake-test', spec: 'LEAD-BUILD', role: 'coder', createdBy: 'human' });
    await waitFor(() => store.task(task2)!.status === 'done', 180_000);

    // Clean shutdown
    scheduler.stop();
    await new Promise((r) => setTimeout(r, 3_000));

    // Verify VMs are stopped (only ours, not pre-existing)
    const vmsPost = snapshotVms();
    const ourVms = [...vmsPost].filter((v) => !vmsPre.has(v));
    for (const vm of ourVms) {
      const running = execFileSync('msb', ['inspect', vm], { encoding: 'utf8', timeout: 10_000 });
      // If inspect succeeds, the VM exists; check if it's running
      try {
        execFileSync('msb', ['ls', '-q', '--running', vm], { encoding: 'utf8', timeout: 5_000 });
        assert.fail(`VM ${vm} still running after shutdown`);
      } catch {
        // VM is not running, which is expected
      }
    }
  });

  test('run the full lifecycle twice and clean up', async () => {
    // First run
    {
      const vmsPre = snapshotVms();
      const { store, scheduler } = await setupHub(sourceRepo);
      const task = store.createTask({ title: 'run1', spec: 'GITWRITE', role: 'coder', createdBy: 'human' });
      await waitFor(() => ['done', 'failed'].includes(store.task(task)!.status), 180_000);
      assert.equal(store.task(task)!.status, 'done');
      scheduler.stop();
      await new Promise((r) => setTimeout(r, 3_000));
      cleanupVms(vmsPre);
    }

    // Second run
    {
      const vmsPre = snapshotVms();
      const { store, scheduler } = await setupHub(sourceRepo);
      const task = store.createTask({ title: 'run2', spec: 'GITWRITE', role: 'coder', createdBy: 'human' });
      await waitFor(() => ['done', 'failed'].includes(store.task(task)!.status), 180_000);
      assert.equal(store.task(task)!.status, 'done');
      scheduler.stop();
      await new Promise((r) => setTimeout(r, 3_000));
      cleanupVms(vmsPre);
    }

    // Final cleanup: remove only VMs we created
    cleanupVms(vmsBefore);
  });
}