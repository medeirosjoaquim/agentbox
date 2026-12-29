---
name: run-hub-vm
description: Set up and operate agentbox with real agents in microsandbox microVMs - msb install and KVM check, VM image build, key storage, npm start, up and rm, and troubleshooting VM, network, key or image errors. Use for real runs or msb problems. Not for tests (run-tests) or a demo without keys (run-hub-demo).
---

# Run the hub in real VMs

Full setup and config reference: `README.md`.

## Keys: the user types them

- Never read, print, log or search for a key value: no keyring tools, no `echo` of key variables,
  no files of the secret store, no `.env` files.
- Do not run `login` or `secret set` yourself (`login` prints a subscription token on screen). Ask the user to
  run `npm run cli -- login` (Claude subscription) or `npm run cli -- secret set <name>` in their own terminal.
- You may run `npm run cli -- secret ls` (names, agents, variables and hosts, taken from the config)
  and `msb secret status` (which store is in use).

## Check the machine

```bash
msb --version
msb doctor
docker info --format '{{.ServerVersion}}'
```

Install with `npm install -g microsandbox`. If `msb` then fails because the platform package was left
out (seen on this machine, Linux x64), add it, with the same version as `microsandbox`:

```bash
npm install -g @superradcompany/microsandbox-linux-x64-gnu@0.8.7
```

If `/dev/kvm` is not accessible, the user runs `sudo usermod -aG kvm "$USER"` and logs in again.

## Run

1. In `hub.config.json`, set `repo.path`, `orchestrator`, and keep only the `harnesses` that have a key.
2. The user stores each key listed by `npm run cli -- secret ls`.
3. Build the image (Docker, then `msb load`; slow). Check first that no build is already running:
   `pgrep -af 'cli.ts build|docker build'`. Then `npm run cli -- build`.
4. `npm start` in its own terminal or in the background. It creates missing VMs. This and later steps
   spend money on the user's keys, so start only when the user asked for a real run.
5. `npm run cli -- ask "<goal>"`, then `status`, `inbox`, `log`.

`npm run cli -- up [agent...]` creates VMs without starting the hub.
`npm run cli -- rm <agent...>` deletes VMs **and any work the hub has not collected**; ask the user first.
After rebuilding the image, VMs keep the old one until they are removed and created again.

## Troubleshooting

```bash
msb ls --label app=agentbox      # VMs made by agentbox
msb image ls                     # is agentbox:latest loaded?
```

For one VM: `msb logs <agent> --source all --tail 50`, `msb inspect <agent>`,
`msb exec --no-stdin <agent> -- <command>`.

| Symptom | Cause and fix |
|---|---|
| `catalog ancestor ~/.microsandbox permits path substitution` | the folder is group-writable (umask 0002): `chmod -R go-w ~/.microsandbox` |
| `Key "x" is not stored yet` | the user runs `npm run cli -- secret set x` |
| `Could not create a VM: ...` | the text after it is from `msb`; check `msb doctor` and `msb image ls` |
| Agent cannot reach a host | egress is deny-by-default, HTTPS only; add the host to `allow` or `vm.allow`, then recreate the VM. Ask the user before widening access |
| Changed key is not used | `msb restart <agent>` |
| No system keyring (server) | set `MSB_SECRET_STORE=file` for every `msb` and hub command (unencrypted files) |
| `[agent] error: initialize timed out`, or git relay hangs | `msb exec` without `--stream` returns output only when the command exits (msb 0.8.7). The hub passes `--stream`; keep it |
| `429 ... Token Plan usage limit reached` from MiniMax | the plan's quota is used up; the user tops it up or waits |
| `[agent] error: ...` in hub output | the turn failed and is retried; read `msb logs` for that agent |

To test a provider without the hub (costs one model call): `msb exec --no-stdin <agent> -- pi -p "Reply OK"`.

`msb` is beta. Confirm a flag with `msb <command> --help` before relying on it.
