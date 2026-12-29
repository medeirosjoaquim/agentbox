# Spec: using Pi's sign-ins from agent VMs

For [#10](https://github.com/medeirosjoaquim/agentbox/issues/10) and
[#11](https://github.com/medeirosjoaquim/agentbox/issues/11). Written 29 December 2026. **No code yet.**

Every claim is marked:

- **[V]** verified: read in this repository, in `--help` output, in installed package files or on the linked page.
  It does not mean it was run end to end. **Nothing in this spec was run against a VM or a provider.**
- **[I]** inferred: my reasoning from verified facts, or a guess that needs a test.

## 1. Recommendation

1. **Build this for ChatGPT only**, through OpenAI's [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source)
   (Pi's `openai` sign-in). OpenAI documents it for open-source, locally hosted apps. [V]
2. **Do not build it for Claude subscriptions.** Anthropic's terms say third parties may not intermediate
   Claude.ai tokens (section 9.1). Keep today's `claude setup-token` path.
3. **Keep API keys (Z.ai, MiniMax, Moonshot, OpenAI, Anthropic) on `msb` secrets.** They already work. [V]
4. **Before writing the proxy, run one spike** (phase 0). `msb` may be able to do the whole job by swapping a
   refreshed token in on the way out. Then no proxy is needed and no safety rule changes (section 8, A). [I]
   Build the proxy of sections 3 to 6 if that fails, or if you want per-request limits and counts.

## 2. What Pi gives us

| Fact | Mark |
|---|---|
| `pi auth print-bearer-token --provider <p>` prints an OAuth access token and refreshes it if needed. `--min-expiry` sets the lifetime it must still have; the default is 30 minutes. | [V] `pi auth --help`, `dist/cli/auth-command.js` |
| It works only for OAuth sign-ins. `print-api-key` is for stored keys. | [V] same source |
| Credentials live in `~/.pi/agent/auth.json`. The command writes the secret to stdout. | [V] `pi auth --help`, `docs/cli.md` |
| `openai` signs in with a ChatGPT plan (Go, Plus, Pro, Business) and calls `api.openai.com/v1`. | [V] `docs/subscriptions.md`, `providers/openai.js` |
| `openai-codex` is a second ChatGPT sign-in that calls `chatgpt.com/backend-api`. | [V] `docs/subscriptions.md`, `api/openai-codex-responses.js` |
| Pi also has OAuth sign-ins for Anthropic, Copilot, Kimi Code, xAI, Meta, Google AI Ultra and others. | [V] `docs/subscriptions.md`, `dist/auth/oauth/` |

Read from Pi 1.11.0, the version on this machine. The VM image pins 1.12.0 [V]; it was not compared.

## 3. Design of the proxy

```
VM (agent CLI) --HTTP + proxy token--> hub proxy on 127.0.0.1:<proxyPort> --HTTPS + real token--> provider
                                            |
                                            `-- pi auth print-bearer-token (host, memory only)
```

- New `hub/proxy.ts`: a second listener, separate from the MCP server, on `127.0.0.1` only.
- The VM reaches it as `host.microsandbox.internal:<proxyPort>`, like the hub today [V]. Add
  `allow@host:tcp:<proxyPort>` only for agents whose harness uses a sign-in.
- Plain HTTP, as the hub's MCP already uses [V]. The traffic stays between the VM and the host. [I]
- A harness opts in with a new field that only the human sets, for example `"signin": "openai"`. The orchestrator
  picks harnesses, never sign-ins, hosts or models.
- `signin` is an enum in code. Each value fixes the Pi provider, the upstream URL and the allowed paths. Nothing in a
  request or in the config can name another host.

### Request handling

1. Check the proxy token. No match: 401.
2. Allow only `POST /v1/responses` and `GET /v1/models`. Anything else: 404.
3. Check the limits (section 5).
4. Parse the body. Require `stream: true` and `store: false`. Check `model` against the harness's list. Delete the
   fields [ChatGPT plan usage rejects](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations):
   `max_output_tokens`, `prompt_cache_retention`, `temperature`, `top_p`, `metadata`, `user` and the rest of that
   list. [V]
5. Build the outgoing headers from nothing: `content-type`, `accept` and `authorization`. Never forward the client's
   `authorization` or cookies.
6. Send to the fixed upstream. Never follow redirects. Stream the answer back without storing it.

Step 4 is needed for Pi: it leaves out rejected fields only when its base URL is exactly
`https://api.openai.com/v1` [V] `isChatGPTSignIn` in `api/openai-responses.js`. Behind a proxy it would send them.

### Getting the token

- `execFile('pi', ['auth', 'print-bearer-token', '--provider', 'openai', '--min-expiry', '10m'])`, never a shell.
- Kept in memory only, never in the database, logs, VM arguments or errors. Node's `execFile` errors carry stdout
  [I]: replace them with a fixed message.
- One refresh at a time. ChatGPT access tokens last one hour; refresh tokens last 30 days and are replaced on each
  use ([token reference](https://developers.openai.com/siwc/token-sharing-open-source/token-reference)) [V].
- On a 401 from the provider, pass it on and tell the human to run `pi auth login openai`.

## 4. How agents authenticate to the proxy

- One random token per agent, from a second `Tokens` instance: in memory only, new on each hub start [V for the
  existing class]. It is not the MCP token, so a client that logs its "API key" does not leak hub access.
- It goes into the VM on stdin, as `HUB_TOKEN` does today (`launchSpec` in `hub/agents.ts`) [V]. The wrapper reads a
  second line, `PROXY_TOKEN`. Never `msb exec -e`, which shows in the host's process list.
- Identity comes from the token only. Removing an agent removes its token.
- A stolen proxy token is useless off this machine and dies with the hub. [I] Inside the VM, any code the agent runs
  can read it and use the plan up to the limits.

## 5. Limits, enforced in code

| Limit | Proposed default | Why |
|---|---|---|
| Requests only while the hub is running a turn for that agent | on | Code left running in the VM cannot use the plan later |
| Requests in flight per agent / in total | 2 / 4 | Stops fan-out |
| Requests per agent per hour | 300 | `maxTurnsPerHour` counts turns, not model calls [V] |
| Request body | 10 MB | |
| Upstream time | `turnTimeoutMs` | |
| Models | list in the harness | The agent cannot pick a costlier one |

The defaults are guesses [I]; tune them from real runs. Store one row per request (agent, time, status, token counts)
through `hub/store.ts`, and no bodies or headers. Pass a provider's 429 or usage-limit error through unchanged.

Also set a per-app cap in ChatGPT settings. OpenAI says users
[can set limits for partner tools](https://help.openai.com/en/articles/20001410-sign-in-with-chatgpt) [V]. On Plus the
five-hour limit is shared by all apps
([accounts and sessions](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions)) [V].

## 6. Safety rules in AGENTS.md that change

| Rule today | With the proxy |
|---|---|
| "The hub handles store references only; `msb` reads the values itself." | **Broken on purpose** for sign-ins: the hub holds short-lived access tokens in memory. It never reads `auth.json` or a refresh token. |
| "Secret values never go into VM arguments, files, logs or the database." | Unchanged. Say that it covers access tokens. |
| "An agent's identity comes from its bearer token, never from tool input." | Extended to the proxy. |
| "VM egress stays deny-by-default. The hub listens on `127.0.0.1` only." | Unchanged, but there is a second port, and model traffic for sign-ins leaves through the host, not through `msb`'s egress rules. |
| "The orchestrator ... must not be able to choose keys, hosts, VM size or runner." | Add sign-ins and models. |

New rules to add:

- The proxy sends a sign-in only to the upstream fixed in code, over HTTPS, without following redirects.
- The proxy never logs or stores request bodies, response bodies or `authorization` headers.
- `runner: "local"` agents can read `auth.json` themselves. The proxy protects nothing there.

The README's "A ChatGPT Plus or Pro plan cannot be used yet" changes too.

With alternative A, none of these rules change.

## 7. Feasibility per agent kind

Can each CLI be pointed at another base URL?

| Kind | How | Base URL | ChatGPT plan | Claude plan |
|---|---|---|---|---|
| codex | A custom `model_providers` entry with `base_url`, `env_key`, `wire_api="responses"`, `requires_openai_auth=false`, `supports_websockets=false`. There is also `openai_base_url`. | [V] [advanced config](https://developers.openai.com/codex/config-advanced), [app-server setup](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server) | Feasible [I] | No |
| pi | `~/.pi/agent/models.json`: `providers.openai.baseUrl` and `apiKey: "$PROXY_TOKEN"` | [V] `docs/models.md` | Feasible with body filtering [I] | Not to be built |
| claude | `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` | [V] [gateway docs](https://code.claude.com/docs/en/llm-gateway-connect) | No | Technically possible [I]; terms forbid it |
| kimi | `KIMI_MODEL_BASE_URL`, `KIMI_MODEL_PROVIDER_TYPE` (`kimi`, `anthropic`, `openai`), `KIMI_MODEL_API_KEY` | [V] [env vars](https://moonshotai.github.io/kimi-code/en/configuration/env-vars.html) | Unlikely: no Responses type is listed [I] | No |

Not yet proven:

- `codex-acp` reads `CODEX_CONFIG` and `MODEL_PROVIDER` [V] its README, version 2.18.0. Whether that is enough to
  skip its own sign-in step is untested.
- OpenAI says tools must be grouped in namespaces or `additional_tools`, and Responses `tool_search` fails [V].
  Whether Codex 0.180 and Pi 1.12 in our setup comply is untested.
- The codex `setup` command (`codex login --with-api-key`) must be skipped for sign-in harnesses. [I]

### ChatGPT Plus and Pro (issue 11)

**Feasible through the `openai` sign-in; not yet tested.**

- OpenAI's docs say open-source apps may ask to use the user's plan for Responses API requests, and that paid or
  remotely hosted apps must [apply first](https://openai.com/form/sign-in-with-chatgpt-interest/) [V]
  ([overview](https://developers.openai.com/siwc/token-sharing-open-source)). agentbox runs locally. [I]
- The same docs cover [self-hosted VMs](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms),
  by copying the credentials into the VM. We would not do that (section 8, C).
- **Do not use `openai-codex`.** That flow's docs say not to point Sign in with ChatGPT at `backend-api`
  ([models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)) [V].
  Pi's `openai-codex` also needs a JWT holding a ChatGPT account id [V] `extractAccountId`, so a proxy token in the
  VM would not work.
- Claude and Kimi agents cannot use a ChatGPT plan.

## 8. Alternatives

| | What | For | Against |
|---|---|---|---|
| **A** | **No proxy.** The VM holds a placeholder for `api.openai.com`. The host runs `pi auth print-bearer-token \| msb secret set --value-stdin agentbox/chatgpt` before a turn when the token is near expiry. | No rule change: the value is piped to `msb` as `copyFromPi` does today [V]. Pi keeps its real base URL, so no body filtering. | Untested: whether a running or restarted VM picks up the new value. No per-request limits. |
| B | API keys only (today) | Nothing to build [V] | Pay per use; no plan |
| C | Copy the sign-in into each VM, or sign in inside each VM | Documented by OpenAI [V] | Refresh tokens in VMs running untrusted code; rotating tokens shared between VMs would break [I]. **Rejected.** |
| D | [Codex access tokens](https://learn.chatgpt.com/docs/enterprise/access-tokens) | Official automation path [V] | Not on Plus or Pro: Business and Enterprise per our README, OpenAI's auth page names Enterprise [V] |
| E | A third-party gateway such as LiteLLM | Less code | New dependency that holds sign-ins |

Notes on A: the README says a rotated secret needs `msb restart` [V for the README]. `msb modify --secret` rotates a
running sandbox, but from a host environment variable, and open connections keep the old value [V] `msb modify --help`
(0.8.7). The hub already stops idle VMs, so restarting between turns is cheap. [I]

## 9. Provider terms

This is a reading of public pages, not legal advice. Pages were read on 29 December 2026.

### 9.1 Anthropic (Claude Pro, Max): do not proxy

[Claude Code, Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) [V]:

> Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route
> requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users. Moreover, developers may not
> collect, store, or intermediate Claude.ai credentials or session tokens — sign-in to a Claude account must complete
> through Anthropic's own flow.

The same page allows an end user to sign in to the unmodified Claude Code binary with their own subscription, "including
where a platform hosts Claude Code". [V]

[Help Center](https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account) [V]:

> Use of third-party tools that misrepresent their identity to Anthropic's servers, attempt to route third-party
> traffic against subscription limits, or otherwise violate applicable terms or policies is prohibited

- A proxy that adds a Claude token intermediates it. [I]
- Pi's Anthropic sign-in sends Claude Code's user agent and system prompt [V] `api/anthropic-messages.js`. Reusing
  its token is the worst case. [I]
- [Consumer Terms](https://www.anthropic.com/legal/consumer-terms) (effective 8 October 2025) forbid automated access
  "Except when you are accessing our Services via an Anthropic API Key or where we otherwise explicitly permit it" [V].
  The Help Center says `claude -p` and Agent SDK use still
  [draws from subscription limits](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) [V].

**Not confirmed:** whether agentbox's current setup (your own `setup-token` token in `msb`'s store, the Claude Code
binary run through `claude-agent-acp`) is within these rules. The legal page also tells developers using the Agent SDK
to use API keys, and says running Claude Code in a product requires the Commercial Terms [V]. For personal use it looks
allowed [I]; if agentbox is offered to others, ask Anthropic.

### 9.2 OpenAI (ChatGPT): allowed through Sign in with ChatGPT

- Official docs: see section 7 [V].
- [Terms of Use](https://openai.com/policies/terms-of-use/) (effective 1 January 2026) [V]: "You may not share your
  account credentials or make your account available to anyone else". They also forbid circumventing rate limits.
  A proxy for your own agents shares with no one. [I]

**Not confirmed:**

- I found no separate legal terms for ChatGPT plan usage, only developer docs.
- Pi's token belongs to a registration made for "Pi" [V] `AGENT_NAME_HINT`. Whether agentbox may send Codex's
  requests with it is not addressed. The clean option is for agentbox to register its own client, which makes it hold
  a refresh token itself [I].

### 9.3 Z.ai (GLM Coding Plan)

No sign-in involved; listed because the shipped config uses it.

- [Usage policy](https://docs.z.ai/devpack/usage-policy) [V]: "GLM Coding Plan may only be used within officially
  supported tools and products". Pi, Codex and Claude Code are on the
  [list](https://docs.z.ai/devpack/tool/others) [V]; Kimi Code was not in the part I read.
- [Subscription terms](https://docs.z.ai/legal-agreement/subscription-terms) [V]: you may not "proxy or otherwise
  provide the GLM Coding Plan to any third party". Do not put Z.ai behind our proxy; there is no need.

**Not confirmed:** whether an orchestrator driving Pi counts as "bulk or automated usage on behalf of others". For your
own work it should not [I].

### 9.4 Kimi (Kimi Code membership)

[Community guidelines](https://www.kimi.com/code/docs/en/kimi-code/community-guidelines.html) [V]:

> Kimi Code subscriptions are for personal interactive use only.

> Sharing your account with others through a reverse proxy is a violation.

They also forbid altering the client's identity. **Agents that a hub drives unattended may not count as interactive
[I]. Do not add a Kimi membership sign-in** without asking Moonshot. agentbox's `kimi` login takes a Moonshot platform
key, which is pay-as-you-go [V] `hub/login.ts`.

### 9.5 MiniMax (M Plan)

The [FAQ](https://platform.minimax.io/docs/token-plan/faq) says the plan key works in "Any AI tool that supports the
OpenAI-compatible or Anthropic-compatible protocol" [V]. **Not confirmed:** the
[Terms of Service](https://platform.minimax.io/protocol/terms-of-service) text could not be read.

### Not checked

Copilot, xAI, Meta, Google AI Ultra and Qwen: Pi can sign in to some of them, but nothing here allows or forbids
proxying them. Each needs its own terms check before it is added.

## 10. Tasks, in order

**Phase 0: prove it, by hand, before code** (you run it; it uses your plan)

1. `pi auth login openai` and choose Sign in with ChatGPT.
2. In a throwaway VM, run codex with the custom provider and a placeholder secret for `api.openai.com`, filled by the
   pipe in alternative A. One prompt with a tool call must finish.
3. Do the same with Pi's `openai` provider and `OPENAI_API_KEY` set to the placeholder.
4. Set the secret again. Check that the next request uses the new value: without restart, then after `msb restart`.
5. Check that the run shows up under the Pi app in ChatGPT settings.

**Phase 1A, if 2 to 4 pass**

1. `signin` field in `hub/config.ts`; refuse it for kinds other than `codex` and `pi`.
2. Refresh before a turn when the token may expire within `turnTimeoutMs`, restarting the VM if step 4 needs it.
3. Provider settings for codex and pi in `hub/agents.ts`.
4. A "ChatGPT plan (from Pi)" entry in the `login` menu. No new flags.
5. Tests with a stand-in `pi` and `msb`; README; one real VM run.

**Phase 1P, if A fails or per-request limits are wanted**

1. Agree the rule changes in section 6 and edit `AGENTS.md` first.
2. `signin` field, proxy tokens, second stdin line.
3. `hub/proxy.ts` with the allowlist, body filter and header rebuild.
4. Limits and the request table (delete `hub.db*`; there are no migrations).
5. `createArgs` rule and per-kind base URL settings.
6. Tests with a fake upstream and a stand-in `pi`: wrong token, other path, other host, redirect, limits, no token in
   logs or errors.
7. README, `login` menu, one real VM run.

## 11. Decisions for you

1. Accept that Claude sign-ins stay on `setup-token`? Issue 10 hoped to remove that paste step. **Proposed: yes.**
2. If A works, is it enough, without per-request limits? **Proposed: yes.**
3. Reuse Pi's ChatGPT registration, or give agentbox its own? **Proposed: Pi's, for a personal tool.**
4. Is agentbox only for you? If others will use it, ask Anthropic (9.1) and use OpenAI's interest form if hosted.
5. Limits and allowed models (section 5).
