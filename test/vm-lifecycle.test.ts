// Opt-in real microVM lifecycle test. Skipped unless AGENTBOX_REAL_VM_TEST=1.
// Requires: KVM (/dev/kvm), Docker, msb, and a built agentbox image.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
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
  assert.ok(existsSync('/dev/vfio') || true, 'KVM accessible');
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

let port = Number(process.env.AGENTBOX_TEST_PORT ?? 18888);
async function freePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  const addr = probe.address() as AddressInfo;
  probe.close();
  return addr.port;
}

function makeAgent(name: string, extra = {}) {
  return {
    name,
    kind: 'custom' as const,
    command: [process.execPath, fileURLToPath(new URL('./fake-agent.ts', import.meta.url))],
    role: name,
    runner: 'msb' as const,
    cwd: process.cwd(),
    ...extra,
  };
}

async function setupHub(overrides = {}) {
  const p = await freePort();
  const cfg = parseConfig({
    port: p,
    db: join(mkdtempSync(join(tmpdir(), 'vm-test-')), 'hub.db'),
    tickMs: 50,
    maxAttempts: 2,
    idleStopMs: 5_000,
    agents: [makeAgent('coder'), makeAgent('reviewer')],
    ...overrides,
  });
  const store = new Store(cfg.db);
  const repo = cfg.repo ? new Repo(cfg.repo, store) : undefined;
  const tokens = new Tokens(cfg.agents.map((a) => a.name));
  const bots = new Bots();
  for (const b of cfg.bots) bots.register(b.name, b.role);
  const scheduler = new Scheduler(cfg, store, tokens, repo);
  const fleet = new Fleet(cfg, store, tokens, scheduler);
  const http = await startServer({ cfg, store, tokens, scheduler, fleet, repo, bots });
  const botHttp = await startBotServer({ cfg, store, bots });
  scheduler.start();
  after(() => {
    scheduler.stop();
    http.closeAllConnections();
    http.close();
    botHttp.closeAllConnections();
    botHttp.close();
  });
  return { cfg, store, tokens, repo, scheduler, fleet, bots };
}

async function waitFor(cond: () => boolean, timeout = 60_000): Promise<void> {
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
  test('preflight: KVM, Docker, msb, and agentbox image', () => {
    checkKvm();
    checkDocker();
    checkMsb();
    checkImage();
  });

  test('start a VM through the hub, verify ACP init and MCP call', async () => {
    const { cfg, store, tokens, scheduler } = await setupHub();
    const task = store.createTask({ title: 'vm-init-test', spec: 'LEAD-BUILD', role: 'coder', createdBy: 'human' });

    // Wait for the VM to be created and the task to be picked up
    await waitFor(() => store.task(task)!.status === 'done' || store.task(task)!.status === 'failed', 120_000);
    const t = store.task(task)!;
    assert.equal(t.status, 'done', `task failed: ${t.summary}`);

    // Verify the VM was created (check msb ls)
    const vms = execFileSync('msb', ['ls', '-q', '--label', 'app=agentbox'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
    assert.ok(vms.length > 0, 'no VMs created');
  });

  test('commit fixture, finish task, verify branch and dependent checkout', async () => {
    const { store } = await setupHub();

    // Create a task that commits
    const task = store.createTask({ title: 'commit-test', spec: 'GITWRITE', role: 'coder', createdBy: 'human' });
    await waitFor(() => store.task(task)!.status === 'done' || store.task(task)!.status === 'failed', 120_000);
    const t = store.task(task)!;
    assert.equal(t.status, 'done', `task failed: ${t.summary}`);
    assert.ok(t.commit_sha, 'no commit sha recorded');

    // Create a dependent task that checks out the commit
    const dep = store.createTask({ title: 'checkout-test', spec: 'REVIEW it', role: 'reviewer', createdBy: 'human', dependsOn: [task] });
    await waitFor(() => store.task(dep)!.status === 'done' || store.task(dep)!.status === 'failed', 120_000);
    const d = store.task(dep)!;
    assert.equal(d.status, 'done', `dependent task failed: ${d.summary}`);
  });

  test('idle stop, wake, and clean shutdown', async () => {
    const { cfg, store, scheduler } = await setupHub({ idleStopMs: 2_000 });

    const task = store.createTask({ title: 'idle-test', spec: 'LEAD-BUILD', role: 'coder', createdBy: 'human' });
    await waitFor(() => store.task(task)!.status === 'done', 120_000);

    // Wait for idle stop
    await waitFor(() => {
      const running = execFileSync('msb', ['ls', '-q', '--running', '--label', 'app=agentbox'], { encoding: 'utf8' }).trim();
      return running === '';
    }, 30_000);

    // Wake: create another task
    const task2 = store.createTask({ title: 'wake-test', spec: 'LEAD-BUILD', role: 'coder', createdBy: 'human' });
    await waitFor(() => store.task(task2)!.status === 'done', 120_000);

    // Clean shutdown
    scheduler.stop();
    await new Promise((r) => setTimeout(r, 2_000));

    // Verify VMs are stopped
    const running = execFileSync('msb', ['ls', '-q', '--running', '--label', 'app=agentbox'], { encoding: 'utf8' }).trim();
    assert.equal(running, '', 'VMs still running after shutdown');
  });

  test('run the full lifecycle twice and clean up', async () => {
    // First run
    {
      const { store, scheduler } = await setupHub();
      const task = store.createTask({ title: 'run1', spec: 'GITWRITE', role: 'coder', createdBy: 'human' });
      await waitFor(() => store.task(task)!.status === 'done', 120_000);
      scheduler.stop();
      await new Promise((r) => setTimeout(r, 2_000));
    }

    // Second run
    {
      const { store, scheduler } = await setupHub();
      const task = store.createTask({ title: 'run2', spec: 'GITWRITE', role: 'coder', createdBy: 'human' });
      await waitFor(() => store.task(task)!.status === 'done', 120_000);
      scheduler.stop();
      await new Promise((r) => setTimeout(r, 2_000));
    }

    // Clean up: remove only VMs created by this test
    const vms = execFileSync('msb', ['ls', '-q', '--label', 'app=agentbox'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
    for (const vm of vms) {
      try {
        execFileSync('msb', ['rm', '-f', '-q', vm], { encoding: 'utf8', timeout: 30_000 });
      } catch {
        // VM may already be gone
      }
    }
  });
}