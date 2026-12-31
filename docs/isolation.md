# Isolation, runners and what is verified where

## Runners

`"runner": "local"` runs an agent on this machine with your permissions and **no isolation**.
The hub approves every permission request once, so use `local` only for trusted tests.

## Verifying isolation in real VMs

`npm test` runs the hub against a stand-in `msb`; it proves nothing about real VMs. The isolation gate
(`scripts/gate-isolation.ts`, for [#75](https://github.com/medeirosjoaquim/agentbox/issues/75)) does, on this
machine, with two disposable microsandbox VMs, a controlled endpoint on the host and a synthetic credential —
no live key, provider or DNS name is involved:

    npm run gate:isolation            # needs msb + KVM + the built image (see "Set up on Ubuntu")
                                      # and the ability to bind 0.0.0.0:443 (the only port open for
                                      # secret hosts): as an unprivileged user,
                                      # sudo sysctl net.ipv4.ip_unprivileged_port_start=0

It asserts: the permitted endpoint receives the substituted credential (the endpoint answers a boolean) and an
unlisted endpoint on the same host is unreachable; each worker reaches the hub as itself, cannot call lead-only
tools, and has no trace of the human's stdio MCP; after a hub restart the old tokens answer 401 and the workers
run under rotated tokens; and the synthetic value appears in no artifact, log or VM argument (counted, never
printed). The in-VM worker is `scripts/gate-worker.mjs`; both VMs, the probe and the secret are removed again
(`--keep` leaves them for debugging). A pass covers this gate's checks only — provider sign-ins are untouched.

## Working on agentbox

    npm run typecheck && npm test   # no VM, key or network needed

The opt-in real VM lifecycle test (`test/vm-lifecycle.test.ts`) runs only when `AGENTBOX_REAL_VM_TEST=1` is set.
It requires KVM, Docker, `msb` and a loaded `agentbox:latest` image. When the variable is not set, the test
file is skipped and `npm test` stays offline. **Note:** this lifecycle has never been run against a real msb
instance; treat any failure as a possible test bug, not a hub bug.

    AGENTBOX_REAL_VM_TEST=1 npm test   # runs the real VM test (needs KVM, Docker, msb, image)

Coding agents started in this folder find skills in `.agents/skills/` (`.claude/skills` links to it): `run-tests`,
`run-hub-demo` and `run-hub-vm`. Pi loads them only after you trust the project. Open work is in `TODO.SPEC.md`.
What is done and what remains of the roadmap is in `docs/ROADMAP.md`.
