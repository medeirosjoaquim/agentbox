# Auth proxy decisions record

For #11 and #238. Written 30 December 2026.

This record captures the six open decisions from `docs/auth-proxy.md` section 11. Each decision is a choice the owner must make before building the auth proxy.

## 1. Claude sign-ins

**Question**: Accept that Claude sign-ins stay on `setup-token`, although it is not confirmed to be within Anthropic's terms (section 9.1)? The other choice is an Anthropic API key. Issue 10 hoped to remove the paste step.

**Proposed**: Keep `setup-token` for your own use only.

**Status**: OPEN

## 2. Phase 0 spike sufficiency

**Question**: If phase 0 works (swapping a refreshed token on the way out), is it enough? You would give up all per-request limits and the body allowlist: agent code could use any route and model of the token, hosted web search included, also between turns (section 8).

**Proposed**: Yes, only while agentbox is yours alone and you accept that; otherwise build the proxy.

**Status**: OPEN

## 3. ChatGPT registration

**Question**: Which ChatGPT registration? Pi's everyday one is a known deviation from "your app's actual name" and shares its cap.

**Proposed**: A separate registration (9.2) before regular use; Pi's only for the phase 0 spike. If Pi cannot give one, choose between the deviation and agentbox holding its own refresh token.

**Status**: OPEN

## 4. Multi-user deployment

**Question**: Is agentbox only for you? If others will use it, ask Anthropic (9.1) and use OpenAI's interest form if hosted.

**Proposed**: Owner decision required.

**Status**: OPEN

## 5. Limits, models, reasoning effort

**Question**: What are the limits (requests per hour, per agent), allowed models and highest `reasoning.effort` (section 5)?

**Proposed**: Start with the proposed defaults in section 5 and tune based on observed usage.

**Status**: OPEN

## 6. MiniMax and Z.ai plan keys

**Question**: Keep the MiniMax and Z.ai plan keys for hub-driven agents, given 9.3 and 9.5, or move to pay-as-you-go keys?

**Proposed**: Owner decision required.

**Status**: OPEN

---

**Next step**: Owner must decide these before building the auth proxy. Once decided, update this document with the choices and close issue #238.