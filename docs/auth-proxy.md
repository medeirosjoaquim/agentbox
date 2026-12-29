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
   Claude.ai tokens (section 9.1). Keep today's `claude setup-token` path. **It is not confirmed that today's path is
   within those terms either** (9.1).
3. **Keep API and plan keys (Z.ai, MiniMax, Moonshot, OpenAI, Anthropic) on `msb` secrets.** Nothing to build: the
   shipped config and `login` already use this path [V]. It was not run for this spec. Z.ai and MiniMax are plan keys
   with their own limits on use (9.3, 9.5).
4. **Before writing the proxy, run one spike** (phase 0). `msb` may be able to do the whole job by swapping a
   refreshed token in on the way out. Then no proxy is needed and no rule in AGENTS.md changes, but agent code gets
   far more of your account than through the proxy (section 8, A). [I] Build the proxy of sections 3 to 6 if that
   fails, or if you do not accept what A gives up.

## 2. What Pi gives us

| Fact | Mark |
|---|---|
| `pi auth print-bearer-token --provider <p>` prints an OAuth access token and refreshes it if needed. `--min-expiry` sets the lifetime it must still have; the default is 30 minutes. | [V] `pi auth --help`; default: `DEFAULT_BEARER_TOKEN_MIN_EXPIRY_MS` in `dist/cli/credential-print.js` |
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
2. Allow only `POST /v1/responses` and `GET /v1/models`, matched on the path. Anything else: 404. A query string is
   accepted on `GET /v1/models` and never forwarded.
3. Check the limits (section 5) and record the request.
4. Refuse any `Content-Encoding`. Parse the body as JSON and check it against the allowlist below. Require
   `stream: true` and `store: false`.
5. Forward the **re-serialized parsed object**, never the raw bytes, so both sides read the same JSON.
6. Build the outgoing headers from nothing: `content-type`, `accept` and `authorization`. Never forward the client's
   `authorization` or cookies.
7. Send to the fixed upstream. Never follow redirects. Stream the answer back without storing it. Return only the
   response headers `content-type`, `retry-after` and `x-request-id`.

### Body allowlist: hosted tools would bypass egress rules

Hosted tools and remote URLs make OpenAI, not the VM, contact outside hosts. That is a way to send data out past
deny-by-default egress. [I, not tested] OpenAI says web search is allowed, subject to model and workspace policy
([preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)) [V].
So the proxy allows what it knows and nothing else:

| Part | Allowed | Otherwise |
|---|---|---|
| Top-level fields | `model`, `input`, `instructions`, `tools`, `tool_choice`, `parallel_tool_calls`, `reasoning`, `include`, `text`, `stream`, `store`, `prompt_cache_key` | deleted |
| `model` | the harness's list | 400 |
| `reasoning.effort` | up to the harness's maximum | 400 |
| `tools[].type` | `function`, `custom`, `namespace` (containing only `function` and `custom`) | 400 |
| `tool_choice` | `auto`, `none`, `required`, or a named `function` or `custom` tool | 400 |
| `include` | `reasoning.encrypted_content` | 400 |
| `input` item types | `message` (also written as `role` and `content` without a type), `reasoning`, `function_call`, `function_call_output`, `custom_tool_call`, `custom_tool_call_output`, `additional_tools` (its tools checked like `tools`) | 400 |
| Content parts, also inside tool outputs | `input_text`, `output_text`, `refusal`; `input_image` and `input_file` with inline `data:` content only | 400: remote URLs and `file_id` |

So no hosted web search, file search, image generation, code interpreter, computer use, hosted MCP or `tool_search`,
no `item_reference`, and no `configuration_update`. Deleting unknown fields covers the ones
[ChatGPT plan usage rejects](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) [V],
and `service_tier`, which changes how fast the plan is used [I]. The lists come from that page and Pi's request
builder; whether Codex and Pi work within them is untested.

**Today's API-key harnesses have the same exposure**: code in the VM can call the provider with any body, hosted
tools included, where the provider and the key allow them. [I] This design does not fix that.

### What the clients must be told

- Codex enables web search by default [V] [config basics](https://developers.openai.com/codex/config-basic). Set
  `web_search = "disabled"`, or its requests are refused. [I]
- Pi leaves out some fields only when its base URL is exactly `https://api.openai.com/v1` [V] `isChatGPTSignIn` in
  `api/openai-responses.js`. The same test stops it sending `configuration_update` **input items**
  (`getConfigurationUpdateEffort`) [V]. The `gpt-6` models on Pi's `openai` provider set `supportsMidConvoEffort`
  [V] `providers/data/openai.json`, so behind a proxy Pi can send them. Deleting top-level fields does not help.
  Set `compat.supportsMidConvoEffort: false` in `modelOverrides`, so Pi sends `reasoning.effort` [I, from the same
  function].
- Pi also gates `prompt_cache_options` this way [V]. It is not on OpenAI's rejected list; the allowlist deletes it.
  Test it in alternative A, where it is not sent.

### Getting the token

- `execFile('pi', ['auth', 'print-bearer-token', '--provider', 'openai', '--min-expiry', '10m'])`, never a shell.
- Kept in memory only, never in the database, logs, VM arguments or errors. Node's `execFile` errors carry stdout
  [I]: replace them with a fixed message.
- One refresh at a time. ChatGPT access tokens last one hour (Pi counts 3 minutes less [V] `EXPIRY_MARGIN_MS`); refresh tokens last 30 days and are replaced on each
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

Per-agent limits alone do not work: `spawn_agent` and `remove_agent` make new names (never reused [V]), each with a
fresh allowance, and `maxSpawned` caps only how many exist at once [V]. So the caps that matter are **global**.

| Limit | Proposed default | Why |
|---|---|---|
| Requests per hour, all agents together | 600 | Spawning and removing agents cannot reset it |
| Requests per 24 hours, all agents together | 3000 | Bounds an unattended run |
| Requests per agent per hour | 300 | `maxTurnsPerHour` counts turns, not model calls [V] |
| Requests in flight per agent / in total | 2 / 4 | Stops fan-out |
| Requests only while the hub is running a turn for that agent | on | Code left running in the VM cannot use the plan later |
| Request body | 10 MB | |
| Upstream time | `turnTimeoutMs` | |
| Models and highest `reasoning.effort` | in the harness | The agent cannot pick a costlier one |
| `service_tier` | always deleted | |

- **Abort the upstream request** when the turn ends, the task is cancelled, the agent is removed, the client
  disconnects or the hub stops.
- Counts come from one row per request (agent, time, status, token counts) written through `hub/store.ts` **before**
  forwarding; no bodies or headers. Rows stay when an agent is removed, so the global counts survive removal and hub
  restarts. Deleting `hub.db*`, which only you can do, resets them.
- All limits come from your config. No hub tool changes them.
- Pass a provider's 429 or usage-limit error through unchanged.

The defaults are guesses [I]; tune them from real runs. They count requests, not tokens.

Also set a cap for the app in ChatGPT settings: a weekly limit per app, as a share of your plan
([help article](https://help.openai.com/articles/20001542)) [V]. On Plus the five-hour limit is shared by all apps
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
- The proxy forwards only allowlisted body content (section 3). Adding a tool or item type is a safety change.
- Global limits are counted in the database, not per agent name.
- `runner: "local"` agents can read `auth.json` themselves. The proxy protects nothing there.

The README's "A ChatGPT Plus or Pro plan cannot be used yet" changes too.

With alternative A, none of these rules change. That does not make A as safe as the proxy (section 8).

## 7. Feasibility per agent kind

Can each CLI be pointed at another base URL?

| Kind | How | Base URL | ChatGPT plan | Claude plan |
|---|---|---|---|---|
| codex | A custom `model_providers` entry with `base_url`, `env_key`, `wire_api="responses"`, `requires_openai_auth=false`, `supports_websockets=false`. There is also `openai_base_url`. | [V] [advanced config](https://developers.openai.com/codex/config-advanced), [app-server setup](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server) | Feasible [I] | No |
| pi | `~/.pi/agent/models.json`: `providers.openai.baseUrl` and `apiKey: "$PROXY_TOKEN"` | [V] `docs/models.md` | Feasible with body filtering and a `compat` override [I] | Not to be built |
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
| **A** | **No proxy.** The VM holds a placeholder for `api.openai.com`. The host runs `pi auth print-bearer-token \| msb secret set --value-stdin agentbox/chatgpt`, then (re)starts the VM. | No AGENTS.md rule change: the value is piped to `msb` as `copyFromPi` does today [V]. Pi keeps its real base URL, so no body filtering. | Restarts VMs. No per-request limits, no body allowlist. See below. |
| B | API keys only (today) | Nothing to build [V] | Pay per use; no plan |
| C | Copy the sign-in into each VM, or sign in inside each VM | Documented by OpenAI [V] | Refresh tokens in VMs running untrusted code; rotating tokens shared between VMs would break [I]. **Rejected.** |
| D | [Codex access tokens](https://learn.chatgpt.com/docs/enterprise/access-tokens) | Official automation path [V] | ChatGPT Business and Enterprise only, not Plus or Pro [V], same page |
| E | A third-party gateway such as LiteLLM | Less code | New dependency that holds sign-ins |

### A: a new token does not reach a running VM

The [microsandbox secrets docs](https://github.com/zerocore-ai/microsandbox/blob/main/docs/sandboxes/secrets.mdx)
say a store reference "resolves from the host secret store when the sandbox starts or the modification applies" [V]
(main branch; not checked against 0.8.7 and not run). So `msb secret set` alone does not update a running VM. [I]

- `msb modify --secret` (0.8.7) rotates a running sandbox, but takes the value from a host environment variable, not
  from the store [V] `msb modify --help`. The hub would have to hold the token, which A is meant to avoid. So A uses
  `msb restart`.
- `connect()` in `hub/scheduler.ts` calls `startVm` only when no agent process is running [V]. A must track when each
  VM's value expires, and before a turn stop the agent process and restart the VM if that is earlier than now +
  `turnTimeoutMs`. The session is reopened as after an idle stop. [I]
- A token lasts 1 hour, and nothing can refresh it during a turn. `turnTimeoutMs` near or above that cannot work:
  refuse more than about 50 minutes for sign-in harnesses. The default, 30 minutes, is fine. [I]
- Pi treats a key as a ChatGPT sign-in only if it does not start with `sk-` [V] `isChatGPTSignIn`. The default
  placeholder, `$MSB_OPENAI_API_KEY`, does not [V] secrets docs. Keep it that way and test it.

### A: what you give up

- Code in the VM can call **any `api.openai.com` route the token's scope allows**, with any model of the account,
  with hosted web search and remote URLs where allowed. That bypasses egress rules as in section 3. [I]
- It can do so **between turns** while the VM is up (`idleStopMs`, 5 minutes by default, or longer if it stays busy
  with turns). [I]
- **None of the section 5 limits apply.** What is left: the hub's turn limits and your cap in ChatGPT settings.
- With `MSB_SECRET_STORE=file`, the access token is written to an unencrypted file [V] README, secrets docs.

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

The same Help Center section also says [V]:

> The preferred way to access Anthropic services using third-party software, tools, or services (“third-party tools”),
> including open-source projects, is through API key authentication through Claude Console or a supported cloud
> provider, or through linked billing in apps that offer it. Anthropic may at its discretion allow paid subscribers
> who have enabled usage credits to use certain third-party tools to access Anthropic services included in paid
> subscription plans, but reserves the right to draw use of such third-party tools from usage credits rather than
> subscription limits.

`claude-agent-acp`, and agentbox itself, may count as third-party tools. Then use could be billed to usage credits. [I]

- A proxy that adds a Claude token intermediates it. [I] **The same test applies to today's path**: agentbox stores
  your subscription token in `msb`'s store, and `msb`'s TLS interceptor on the host inserts it into requests. [I]
- Pi's Anthropic sign-in sends Claude Code's user agent and system prompt [V] `api/anthropic-messages.js`. Reusing
  its token is the worst case. [I]
- [Consumer Terms](https://www.anthropic.com/legal/consumer-terms) (effective 8 October 2025) forbid automated access
  "Except when you are accessing our Services via an Anthropic API Key or where we otherwise explicitly permit it" [V].
  The Help Center says `claude -p` and Agent SDK use still
  [draws from subscription limits](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) [V].

**Not confirmed:** whether agentbox's current setup (your own `setup-token` token in `msb`'s store, the Claude Code
binary run through `claude-agent-acp`) is within these rules. The legal page also tells developers using the Agent SDK
to use API keys, and says running Claude Code in a product requires the Commercial Terms [V]. For personal use of the
unmodified binary it may be allowed under the end-user sign-in sentence [I], but the two points above cut against it.
An API key removes the doubt. If agentbox is offered to others, ask Anthropic.

### 9.2 OpenAI (ChatGPT): allowed through Sign in with ChatGPT

- Official docs: see section 7 [V].
- [Terms of Use](https://openai.com/policies/terms-of-use/) (effective 1 January 2026) [V]: "You may not share your
  account credentials or make your account available to anyone else". They also forbid circumventing rate limits.
  A proxy for your own agents shares with no one. [I]

**Not confirmed:**

- I found no separate legal terms for ChatGPT plan usage, only developer docs.
- **App name.** OpenAI says to set `agent_name_hint` to "your app's actual name"
  ([sign-in](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)) [V]. Pi sends `"Pi"` [V]
  `AGENT_NAME_HINT`. Sending Codex's requests, or agentbox's, under Pi's registration goes against that. [I]
- Limits and usage are per app (section 5) [V]. With your everyday Pi registration, agentbox cannot be capped,
  counted or disconnected separately from your own Pi use. [I]
- A possible way to a separate registration without agentbox holding a refresh token: sign in with
  `pi --agent-dir <agentbox dir> auth login openai` and rename the app to "agentbox" before approving. The page says
  the user can edit the name, which "is display metadata, not identity" [V]. That this creates a separate app entry
  is untested [I], and Pi still sends "Pi" as the hint. Pi's login code accepts another name, but I found no CLI
  option for it [V] `dist/auth/oauth/openai-chatgpt.js`.

### 9.3 Z.ai (GLM Coding Plan)

No sign-in involved; listed because the shipped config uses it.

- [Usage policy](https://docs.z.ai/devpack/usage-policy) [V]: "GLM Coding Plan may only be used within officially
  supported tools and products". Pi, Codex and Claude Code are on the
  [list](https://docs.z.ai/devpack/tool/others) [V]. **Kimi Code is not on it** [V].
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

The shipped config uses it. The [FAQ](https://platform.minimax.io/docs/token-plan/faq) says the plan key works in "Any
AI tool that supports the OpenAI-compatible or Anthropic-compatible protocol" [V]. It also says [V]:

> M Plan is designed for individual, interactive developer use, with higher tiers offering higher usage limits.
> Pay-as-you-go is recommended for production use.

This is the same concern as for Kimi (9.4), in weaker words: **agents that a hub drives unattended may not count as
interactive** [I]. A pay-as-you-go key avoids the question.

**Not confirmed:** whether this use is permitted; the
[Terms of Service](https://platform.minimax.io/protocol/terms-of-service) text could not be read.

### Not checked

Copilot, xAI, Meta, Google AI Ultra and Qwen: Pi can sign in to some of them, but nothing here allows or forbids
proxying them. Each needs its own terms check before it is added.

## 10. Tasks, in order

**Phase 0: prove it, by hand, before code** (you run it; it uses your plan)

1. `pi auth login openai` and choose Sign in with ChatGPT.
2. In a throwaway VM, run codex with the custom provider and a placeholder secret for `api.openai.com`, filled by the
   pipe in alternative A, with `web_search = "disabled"`. One prompt with a tool call must finish.
3. Do the same with Pi's `openai` provider and `OPENAI_API_KEY` set to the placeholder. Check that Pi treats it as a
   ChatGPT sign-in (no rejected-field errors), also on a `gpt-6` model after changing the thinking level.
4. Set the secret again. Check that the next request uses the new value after `msb restart`. Also check without
   restart; the docs say it will not.
5. Check which app the run shows up under in ChatGPT settings. Try the separate registration of 9.2.

**Phase 1A, if 2 to 4 pass**

1. `signin` field in `hub/config.ts`; refuse it for kinds other than `codex` and `pi`.
2. Before a turn, when the VM's token expires within `turnTimeoutMs`: refresh, stop the agent process and restart the
   VM. Refuse a `turnTimeoutMs` the token cannot cover.
3. Provider settings for codex and pi in `hub/agents.ts`.
4. A "ChatGPT plan (from Pi)" entry in the `login` menu. No new flags.
5. Tests with a stand-in `pi` and `msb`; README; one real VM run.

**Phase 1P, if A fails or per-request limits are wanted**

1. Agree the rule changes in section 6 and edit `AGENTS.md` first.
2. `signin` field, proxy tokens, second stdin line.
3. `hub/proxy.ts` with the path, body and header allowlists, and aborting upstream requests.
4. Global and per-agent limits and the request table (delete `hub.db*`; there are no migrations).
5. `createArgs` rule and per-kind base URL settings.
6. Tests with a fake upstream and a stand-in `pi`: wrong token, other path, other host, redirect, hosted tool,
   remote URL, unknown item, `Content-Encoding`, global limit across spawn and remove, abort on turn end, no token in
   logs or errors.
7. README, `login` menu, one real VM run.

## 11. Open decisions for the owner

None of these is decided. "Proposed" is my suggestion only.

1. Accept that Claude sign-ins stay on `setup-token`, although it is not confirmed to be within Anthropic's terms
   (9.1)? The other choice is an Anthropic API key. Issue 10 hoped to remove the paste step. **Proposed: keep
   `setup-token` for your own use only.**
2. If A works, is it enough? You would give up all per-request limits and the body allowlist: agent code could use
   any route and model of the token, hosted web search included, also between turns (section 8). **Proposed: yes,
   only while agentbox is yours alone and you accept that; otherwise build the proxy.**
3. Which ChatGPT registration? Pi's everyday one is a known deviation from "your app's actual name" and shares its
   cap. **Proposed: a separate registration (9.2) before regular use; Pi's only for the phase 0 spike.** If Pi cannot
   give one, choose between the deviation and agentbox holding its own refresh token.
4. Is agentbox only for you? If others will use it, ask Anthropic (9.1) and use OpenAI's interest form if hosted.
5. Limits, allowed models and highest reasoning effort (section 5).
6. Keep the MiniMax and Z.ai plan keys for hub-driven agents, given 9.3 and 9.5, or move to pay-as-you-go keys?
