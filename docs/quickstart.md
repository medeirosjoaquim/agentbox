# Quick start: a first swarm on one machine

From a clean Ubuntu machine with KVM and Docker to a hub running two agents on one task, in under 30 minutes.
This page is a walkthrough; the reference is the README: [Set up on Ubuntu](../README.md#set-up-on-ubuntu),
[Secrets](../README.md#secrets), [Run the team yourself](../README.md#run-the-team-yourself).
To watch a full run with no key and no VM first, see [Try it without a key](../README.md#try-it-without-a-key).

The example uses the shipped `zai` harness (Pi on Z.ai). Another provider works the same way with its own `login`
name; [More than one model](../README.md#more-than-one-model) lists them. Every hub command below is in the CLI's
usage (`npm run cli` without arguments prints it) or in the scripts of `package.json`.

## 1. Install

You need Node 22.18+ (what `engines` in `package.json` asks for), git and Docker (only to build the image).
Then:

    npm install -g microsandbox
    msb doctor                      # checks KVM; if /dev/kvm is not accessible:
    sudo usermod -aG kvm "$USER"    # then log out and back in

On a headless host with no keyring (a server), keys need a file store. Set this in **every** terminal that runs
`msb` or the hub, the one running `npm start` included:

    export MSB_SECRET_STORE=file    # files readable by your user only, but not encrypted

## 2. Configure

    npm install

Edit `hub.config.json` (the shipped one is a starting point; keep the rest of it as it is):

- `repo.path`: a git repository you own. The hub only fetches from it, never writes to it; the default
  `../my-project` is a placeholder.
- `orchestrator`: the name of one harness, here `zai`.
- `harnesses`: keep only the harnesses you have a key for. The hub needs a key for every harness in the config
  and refuses to make a VM for one without it, so remove `claude` and `minimax` for this walkthrough.

## 3. Store a key

    npm run cli -- login zai
    npm run cli -- login status

`login` asks msb for the key: you paste it into msb's own prompt. Never put a key on the command line. If Pi on
this machine is already signed in to Z.ai, the key is copied and there is nothing to paste.
`login status` prints a table of `provider`, `state` and `secrets`; `zai` should read `stored`.

## 4. Build the image

    pgrep -af 'cli.ts build|docker build'   # if a build is already running, wait for it to finish
    npm run cli -- build

This is a Docker build followed by an `msb load`: the slowest step of the setup.

## 5. Start

    npm run cli -- up      # creates the missing VMs, after checking that every key is recorded
    npm start              # the hub, in its own terminal; creates the orchestrator's VM on first run

## 6. Two agents, one task

In a second terminal, in the same folder:

    npm run cli -- spawn zai coder --wait
    npm run cli -- spawn zai reviewer --wait
    npm run cli -- add coder "Add a health endpoint" "Add GET /health that returns 200, with a test for it." --agent coder-1
    npm run cli -- add reviewer "Review the health endpoint" "Review the work of task 1 and report problems." 1 --agent reviewer-1
    npm run cli -- agents
    npm run cli -- status
    npm run cli -- log

- `spawn` names each agent after its role and a number: `coder-1`, `reviewer-1`. `--wait` returns once its VM is
  ready; if the VM cannot be created the command fails, and the hub says why in its log and in your inbox.
  A second coder instead of a reviewer is fine too: skip the review task.
- `add <role> <title> <spec> [dep,dep] [--agent name]` prints `task <id>`. `--agent` pins the task to that one
  agent; without it any agent with the role may take it. The `1` before `--agent` on the second line makes the
  review depend on task 1, so it starts on the branch of task 1 when task 1 is done.
- `agents` shows every agent of the running hub with its state, task and unread mail.
- `status` lists the tasks with `status`, `owner`, `commit` and what each cost. When it works you see task 1 go
  `ready`, `running`, `done` with a commit, then task 2 `waiting` until task 1 is `done`, then `running` and `done`.
- `log` prints recent messages as `sender -> recipient: text`.

The orchestrator is told about each task you queue and may add work of its own; what you pinned stays with the
agent you named. `npm run cli -- inbox` reads what it sends you.

## 7. Troubleshooting

| Message | Fix |
|---|---|
| `/dev/kvm: Permission denied` (what `msb doctor` shows when KVM is not accessible) | `sudo usermod -aG kvm "$USER"`, then log out and back in |
| `microsandbox: runtime not installed` | npm left the platform package out; see [If setup fails](../README.md#if-setup-fails) |
| `catalog ancestor ~/.microsandbox permits path substitution` | `chmod -R go-w ~/.microsandbox`, then `npm run cli -- build` again |
| msb cannot reach the secret service, e.g. `The name org.freedesktop.secrets was not provided by any .service files` | no keyring on this host: `export MSB_SECRET_STORE=file` for every `msb` and hub command |
| `harness zai: key "zai" for ZAI_API_KEY is not stored by this hub. Run: npm run cli -- login zai` | `npm run cli -- login zai`, then `npm run cli -- login status` |
| `harness codex: no key configured. codex reads OPENAI_API_KEY. Run: npm run cli -- login openai, then add the "secrets" it prints to harness codex` | run the `login` it names and add the `"secrets"` it prints to that harness, or remove the harness from the config |
| `` `agentbox/zai` was not found `` | msb does not hold the key under that name: `npm run cli -- login zai` (see [Secrets](../README.md#secrets)) |
| `Could not create a VM: ...` | the text after it comes from `msb`: run `msb doctor` and `msb image ls` (is `agentbox:latest` loaded?) |

This page follows the README, the CLI's usage and `hub/secrets.ts`; it has not been walked through end to end on a
clean machine.
