---
name: run-tests
description: Run the agentbox typecheck and test suite, run one test by name, or write a test with the scripted ACP agent (test/fake-agent.ts) and its spec keywords. Use when verifying a code change, debugging a failing or hanging test, or adding test coverage. Not for starting a hub by hand (run-hub-demo) or real VMs (run-hub-vm).
---

# Run the tests

From the repository root. No VM, API key or network is needed.

```bash
[ -d node_modules ] || npm install
npm run typecheck
npm test
```

One test (the value is a regular expression matched against test names):

```bash
node --test --test-name-pattern='CRASH' test/hub.test.ts
```

List the test names: `grep -nE "test\(" test/hub.test.ts`

Tests listen on ports from 17777 upwards, so do not run two test runs at the same time.

## Fake agent keywords

`test/fake-agent.ts` looks for these case-sensitive substrings in the whole prompt (rules, title,
spec, messages, dependency summaries). The first row that matches wins. `GITPART` comes first, whatever
else matches: it only commits, and then the first other row that matches decides what happens next.

| Keyword | What the agent does |
|---|---|
| `CRASH` | exits with code 3 |
| `You are the orchestrator` | runs only the lead script (next section) |
| `GITREAD` | finishes `done` if `login.txt` exists, else `failed` |
| `GITWRITE` | commits `login.txt`, checks that a made-up hash is rejected, finishes with the real one |
| `GITPART` | commits `login.txt`, then follows the next matching row: `GITPART HANG` commits and hangs, `GITPART LAZY` commits and ends the turn, `GITPART POLL` commits and waits for mail |
| `WORKFLOW` | commits `.github/workflows/x.yml` and finishes |
| `LEAD-` | finishes `done` |
| `HANG` | never ends the turn |
| `LAZY` | ends the turn without `finish_task` |
| `has not replied` | finishes `done`, "went ahead alone" |
| `SILENT` | asks `planner` and waits; the message says `LAZY`, so no reply comes |
| `You have no task` | sends `use tabs` to `coder` |
| `use tabs` | finishes `done` with commit `abc1234` |
| `ASK` | asks `reviewer` and waits |
| `REVIEW` | finishes `done` only if the prompt contains `abc1234` |

Anything else ends the turn without `finish_task`.

## Lead script

Used when the fake agent is the orchestrator, with a harness that must be called `fake`:
a message containing `LOGIN GOAL` spawns `coder-1`; when it is ready, it creates tasks `build` and
`check` and spawns a reviewer; when task 2 is done, it removes `coder-1` and sends `all 2 done` to `human`.
It expects a fresh database (task 2, `coder-1`).
