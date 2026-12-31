# Setup, keys and the image

From a clean machine to a running hub. A step-by-step walkthrough of the setup is in [quickstart.md](quickstart.md).

## Set up on Ubuntu

A step-by-step walkthrough of this setup, with the first two agents and one task, is in
[docs/quickstart.md](docs/quickstart.md).

You need Node 22.18+, git and Docker (only to build the image).

    npm install -g microsandbox
    msb doctor                      # checks KVM; if /dev/kvm is not accessible:
    sudo usermod -aG kvm "$USER"    # then log out and back in

    npm install && npm test

The shipped `hub.config.json` runs Claude on a **Pro or Max subscription**, with no API key, plus Pi on Z.ai and
MiniMax. The hub needs a key for every harness in the config: sign in to each, or remove the ones you do not use.
Set `repo.path` in it to your project (the default, `../my-project`, is a placeholder). Then:

    npm run cli -- login                 # checklist; Pi keys are copied for you
    npm run cli -- login status          # which providers are recorded as stored, or signed in with Pi

This needs Claude Code installed on this machine. To use an API key instead, replace `CLAUDE_CODE_OAUTH_TOKEN` with
`ANTHROPIC_API_KEY` in the config and run `npm run cli -- secret set claude`. On that config, `login claude` keeps your
API key: it stores the subscription token as `claude-2` and prints the harness to add.

    npm run cli -- build
    npm start                            # creates the orchestrator's VM on first run

In a second terminal:

    npm run cli -- chat                  # or: npm run cli -- ask "Add login with email and password"
    npm run cli -- status

`status` also shows what each task cost, to compare team setups:

| column | meaning |
|---|---|
| `agents` | agent names that worked on it, so two setups of the same harness can be told apart |
| `harness` | harness that worked on it (the `kind` for agents listed in `agents`) |
| `turns` | agent turns, retries included |
| `time` | time spent in those turns, including VM start and branch setup |
| `wall` | first turn to finish (or now), including waiting, gaps before a retry and hub downtime |
| `outcome` | `done`, `failed` (the agent said so), `gave_up` (too many attempts) or `cancelled` |

Under the table, every `ready` or `waiting` task gets a `blocked_by` line (the orchestrator sees the same text as `blocked_by`
in its `status` tool): the prerequisites it waits for, with their states, and what a failed one needs (`retry` or cancel);
a missing role, or an agent it is pinned to that no longer exists; or capacity, marked as temporary. The CLI cannot see what
the agents are doing, so for capacity it only lists who has the role.

A turn that helps another task, such as answering a message, is counted on the helper's own task, the one it owns.

To see what happened, in order, run `npm run cli -- timeline` (the newest run of the hub, or one by its id, as
`timeline <id>`). Each hub process is one run. It lists, with a time and an agent, every dispatch, wait, delivery,
retry, decision (cancelled, given up, paused by the hourly limit), result and turn, including the orchestrator's and
turns without a task. It keeps message bodies, prompts and summaries out: a delivery says who wrote to whom, about
which task, nothing more. A run that was cut off (crash, kill) shows as never stopped.

Every event is one row of an append-only log with a sequence number (`event_log`; `timeline` is a view of it), so a
run can be followed without polling for deltas: `npm run cli -- inspect --after-seq <n>` prints what came after
`n` and ends with `next: <cursor>`; the next call with that cursor returns exactly what came since, disjoint and
complete. `--wait-idle` first lets the running hub finish the turns it has (a hub that is down is idle), `--limit`
bounds the page. The same is the `inspect` tool on your own MCP client.
`npm run cli -- replay <run> --to-seq <n>` folds the log up to a sequence number into the board as it was then:
who owned what, and what was open, without running an agent (also the `replay` tool).
An older database has a `timeline` table where the log now goes: delete `hub.db*` after this change.
Mail turns without a task are not counted. The orchestrator's own turns are not part of any task either.

`status` also lists, per agent, when the hub last saw it do something (`last_activity_at`: any ACP update or hub tool
call, `unknown` when never, also after a hub restart) and what that was (`last_progress`, `acp: <text>` or
`tool: <name>`). The hub's own timers do not count: an agent whose turn hangs shows a `last_activity_at` that falls
behind while its `time` keeps growing.
### If setup fails

Run the preflight first; it checks, one line each, git, `repo.path`, the keys, msb and its image, `/dev/kvm`, `gh` when
`github` is on, and a push to the remote, and prints the fix under every red line. Exit code 1 while any is red.

    npm run cli -- doctor

When `npm start` refuses to start, it names the first red line of that preflight and its fix. For a message it does
not cover:

| Message | Fix |
|---|---|
| `microsandbox: runtime not installed` | npm left the platform package out. On Linux x64: `npm install -g @superradcompany/microsandbox-linux-x64-gnu@<version of microsandbox>` |
| `catalog ancestor ~/.microsandbox permits path substitution` | The folder is group-writable: `chmod -R go-w ~/.microsandbox`, then `build` again |
| `harness codex: key "openai" for OPENAI_API_KEY is not stored by this hub` | `npm run cli -- login openai` |
| `harness kimi: no key configured` | `npm run cli -- login kimi`, then add to harness `kimi` the `"secrets"` it prints |

The image uses Node 22, and the build warns that Kimi Code wants 24.15 or newer. `kimi --version` runs in the VM,
but no task has been run with it.

## More than one model

The shipped config has three harnesses: `claude`, and Pi on `zai` and on `minimax`. The hub needs a key for every
harness in the config: sign in to each, or remove the ones you do not use. For the Pi ones:

    npm run cli -- login zai         # copies the key from Pi on this machine if it is signed in
    npm run cli -- login minimax

A Pi harness picks its model with `"model": "provider/model"`. To add another provider, for example:

    "codex": { "kind": "codex", "secrets": { "OPENAI_API_KEY": { "store": "openai", "hosts": ["api.openai.com"] } } }

Then `npm run cli -- secret set openai`. The orchestrator is told to spread coders over the harnesses it has.

Checked in real VMs with Pi 1.12.0 and msb 0.8.7: `zai/glm-5.4` answers, and runs a hub task, with `api.z.ai` as its only
host. `minimax/MiniMax-M4` contacts only `api.minimax.io`, but the test account had used up its MiniMax Token Plan
(HTTP 429), so no MiniMax answer has been seen yet. The Claude subscription sign-in is not verified either.

## Your project's tools

Put a Dockerfile in your project and point `vm.dockerfile` at it (paths in the config are relative to the config file).
The build context is `repo.path`. Example for a pnpm project:

    FROM agentbox-base
    RUN corepack enable
    COPY package.json pnpm-lock.yaml ./
    RUN pnpm install --frozen-lockfile

Dependencies installed here live in the image. Keep them git-ignored so checkouts leave them alone.
After changing it: `build`, then `rm` the VMs. The hub creates missing ones when it starts.

Each step of `build` (Docker build, save, `msb load`) is ended after an hour. Creating a VM may take `vmCreateTimeoutMs`
(30 minutes), which leaves room to pull a large image; raise it in the config if `msb create` is cut short.
