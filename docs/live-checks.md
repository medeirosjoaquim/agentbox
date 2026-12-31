# Live checks: five harnesses against the real thing

`npm test` never needs a VM, a key or the network. Each live check below verifies one harness against the real thing: a real ACP command in a real microVM, driven over ACP and the hub MCP tools. Each is opt-in: it spends a key and starts VMs only when its variable is set. With a small turn and time budget (one VM per configuration, a few short tasks, one turn per task, a minutes-long turn cap, idle stop on) each checks that a session opens over ACP, the model calls `list_agents`, sends a unique message to the human and finishes a small task whose commit is collected in the mirror; that a task waiting on the human resumes after the idle stop (recording whether the session reopened or a fresh one fell back; the VM was down in between); and that a second task starts on a fresh session. Pull-request creation is off: the live plan has no `github` section. Each run needs operator-provisioned store references and writes a sanitized report, pass/fail/blocked per check with the image, adapter and `msb` versions, no credentials and no transcripts. Exit code 0 means every check passed; 2 means skipped (not opted in). Each live hub starts with a fresh database and copies the records of the keys it runs, by name only, from the project's `hub.db`, so `login status` of the test hub agrees with the project hub for those keys; the source is `<CHECK>_PROVISION_FROM`, by default the `db` of `hub.config.json`. A BLOCKED setup check says how to provision: run the `login` named below in the checkout, or point that variable at a `hub.db` that has the record.


## Live Claude Code check

`npm test` never needs a VM, a key or the network. To verify the Claude Code harness against the real thing — a real
`claude-agent-acp` in a real microVM, driven over ACP and the hub MCP tools — run the opt-in live check:

    npm run cli -- login claude        # subscription sign-in, and/or: npm run cli -- login anthropic
    AGENTBOX_CLAUDE_LIVE=1 npm run test:claude-live

It is written for issue #76. Each configuration (the Claude Pro/Max subscription token, an Anthropic API key) runs on
its own hub and VM with only its own store reference, so the two results stand alone and neither can fall back to the
other. With a small turn and time budget (one VM per configuration, a few short tasks, one turn per task, minutes-long
turn cap, idle stop on) it checks, per configuration, that:

- ACP initializes, a session opens, and the model calls `list_agents`, sends a unique message to the human and finishes
  a small task whose commit is collected in the mirror;
- a task waiting on the human resumes after the idle stop (recording whether the session reopened or a fresh one fell
  back; the VM was down in between, so this is also a model request after a VM restart without interactive login), and a
  second task starts on a fresh session.

Pull-request creation is off (the live plan has no `github` section). The run needs operator-provisioned store
references (`AGENTBOX_CLAUDE_LIVE_STORE_SUBSCRIPTION`, default `claude`; `AGENTBOX_CLAUDE_LIVE_STORE_APIKEY`, default
`anthropic`) and writes a sanitized report — pass/fail/blocked per check and configuration with the image, adapter and
`msb` versions, no credentials and no transcripts — to `AGENTBOX_CLAUDE_LIVE_REPORT` (default
`claude-live-results.json`). Exit code 0 means every check passed; 2 means skipped (not opted in). The live hub
starts with a fresh database and copies the records of the keys it runs, by name, from the project's `hub.db`
(`AGENTBOX_CLAUDE_LIVE_PROVISION_FROM`, default the `db` of `hub.config.json`), so `login status` of the test hub
agrees with the project hub for those keys (see the Pi check below).

## Live sign-in check

`login claude` runs `claude setup-token`, which is interactive, and stores the token you paste. To verify that storing
half against the real `msb` secret store with a real credential, opt in and give the credential from the environment
(so nothing is pasted into a test):

    AGENTBOX_LOGIN_LIVE=1 AGENTBOX_CLAUDE_SETUP_TOKEN=<the token setup-token printed> npm run test:login-live
    AGENTBOX_LOGIN_LIVE=1 ANTHROPIC_API_KEY=<your key> npm run test:login-live

For each credential that is present it stores it under every store name a harness of that kind reads, records it as
`login` does, and checks that `login status` then says "stored" and that the hub's check before any VM work no longer
names one of those keys as missing. A credential that is absent is reported as skipped, never as failed. Exit code 0
means every present credential passed, 2 means nothing was opted in or present. The value never enters the report
(`AGENTBOX_LOGIN_LIVE_REPORT`, default `login-live-results.json`). It does not spend model turns; the model call from a
VM that proves the token works is the Claude live check above, which this one feeds.

## Live Kimi check

`npm test` never needs a VM, a key or the network. To verify the kimi harness against the real thing — a real
`kimi acp` in a real microVM, driven over ACP and the hub MCP tools — run the opt-in live check:

    npm run cli -- login kimi          # store the Moonshot key and build the image first
    AGENTBOX_KIMI_LIVE=1 npm run test:kimi-live

It is written for issue #78 and covers the model-selection regression of #39. With a small turn and time budget
(one VM, a few short tasks, one turn per task, minutes-long turn cap, idle stop on) it checks that:

- the generated `KIMI_MODEL_NAME` and the allowed host work with the stored key, and that the same key without
  a model name still fails the turn with the clean "Authentication required" diagnostic, naming no credential;
- a session opens over ACP and the model calls `list_agents`, sends a unique message to the human and finishes a
  small task whose commit is collected in the mirror;
- a task waiting on the human resumes after the idle stop (recording whether the session reopened or a fresh one
  fell back), and a second task starts on a fresh session.

Pull-request creation is off (the live plan has no `github` section). The run needs an operator-provisioned store
reference (`AGENTBOX_KIMI_STORE`, default `kimi`) and writes a sanitized report — pass/fail/blocked per check with
the image, adapter and model versions, no credentials and no transcripts — to `AGENTBOX_KIMI_LIVE_REPORT`
(default `kimi-live-results.json`). Exit code 0 means every check passed. The live hub starts with a fresh database and
copies the record of its key, by name, from the project's `hub.db` (`AGENTBOX_KIMI_LIVE_PROVISION_FROM`, default the
`db` of `hub.config.json`), so `login status` of the test hub agrees with the project hub for that key (see the Pi check).

## Live Codex check

`npm test` never needs a VM, a key or the network. To verify the Codex harness against the real thing — a real
`codex-acp` in a real microVM, driven over ACP and the hub MCP tools — run the opt-in live check:

    npm run cli -- login openai    # store the OpenAI key and build the image first
    AGENTBOX_CODEX_LIVE=1 npm run test:codex-live

It is written for issue #77, with the shared body of the live checks (`test/live-harness.ts`, see the Claude Code
check above). The one configuration, the OpenAI API key, is set up in a clean VM by the hub's
`codex login --with-api-key` from the host store reference, so no interactive login is needed. With a small turn and
time budget (one VM, a few short tasks, one turn per task, minutes-long turn cap, idle stop on) it checks that:

- ACP initializes, a session opens, and the model calls `list_agents`, sends a unique message to the human and finishes
  a small task whose commit is collected in the mirror;
- a task waiting on the human resumes after the idle stop (recording whether the session reopened or a fresh one fell
  back; the VM was down in between, so this is also a model request after a VM restart without interactive login), and a
  second task starts on a fresh session.

Pull-request creation is off (the live plan has no `github` section). The run needs the operator-provisioned store
reference (`AGENTBOX_CODEX_LIVE_STORE_APIKEY`, default `openai`) and writes a sanitized report — pass/fail/blocked per
check with the image, adapter and `msb` versions, no credentials and no transcripts — to `AGENTBOX_CODEX_LIVE_REPORT`
(default `codex-live-results.json`). Exit code 0 means every check passed; 2 means skipped (not opted in). The ChatGPT
subscription sign-in is not covered here (tracked in #11). The live hub copies the records of the keys it runs, by name,
from the project's `hub.db` (`AGENTBOX_CODEX_LIVE_PROVISION_FROM`, default the `db` of `hub.config.json`), so
`login status` of the test hub agrees with the project hub for those keys (see the Pi check below).

## Live Pi check

`npm test` never needs a VM, a key or the network. To verify the Pi harness against the real thing — a real
`pi-acp` in a real microVM, driven over ACP and the hub MCP tools — run the opt-in live check:

    npm run cli -- login zai           # store the Z.ai key
    npm run cli -- login minimax       # store the MiniMax key
    AGENTBOX_PI_LIVE=1 npm run test:pi-live

It is written for issue #79. Pi reads the hub from its own `~/.pi/agent/mcp.json`, written when the VM is created, and
picks its starting model from `AGENT_MODEL`, so the check covers model selection as the plan sets it. Each
configuration (the Z.ai coding plan, MiniMax) runs on its own hub and VM with only its own store reference, so the two
results stand alone and neither can fall back to the other. With a small turn and time budget (one VM per
configuration, a few short tasks, one turn per task, minutes-long turn cap, idle stop on) it checks, per
configuration, that:

- the model the plan sets is what the Pi agent starts with, and its key works with the allowed host;
- a session opens over ACP and the model calls `list_agents`, sends a unique message to the human and finishes a
  small task whose commit is collected in the mirror;
- a task waiting on the human resumes after the idle stop (recording whether the session reopened or a fresh one
  fell back; the VM was down in between, so this is also a model request after a VM restart without interactive
  login), and a second task starts on a fresh session.

Pull-request creation is off (the live plan has no `github` section). The run needs operator-provisioned store
references (`AGENTBOX_PI_LIVE_STORE_ZAI`, default `zai`; `AGENTBOX_PI_LIVE_STORE_MINIMAX`, default `minimax`) and
writes a sanitized report — pass/fail/blocked per check and configuration with the image, adapter and `msb` versions, no
credentials and no transcripts — to `AGENTBOX_PI_LIVE_REPORT` (default `pi-live-results.json`). Exit code 0 means every
check passed; 2 means skipped (not opted in).

Each live hub starts with a fresh database, so before its setup check it copies the records of the keys it runs from the
project's `hub.db`, the one `npm run cli -- login` records into: names only, the values stay in `msb`, and only the keys
of that configuration, so it still stands alone. The source is `AGENTBOX_PI_LIVE_PROVISION_FROM=<hub.db>`, by default the
`db` of `hub.config.json`: so from a clean checkout, `npm run cli -- login zai` is all it takes, and the records the
test hub holds for those keys, the ones `login status` reads, are the project hub's. A BLOCKED setup check says how to
provision: run the `login` above in the checkout, or point `AGENTBOX_PI_LIVE_PROVISION_FROM` at a `hub.db` that has the
record.
