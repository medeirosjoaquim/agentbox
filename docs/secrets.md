# Secrets: keys, the store and what a VM may reach

## Secrets

    "secrets": { "OPENAI_API_KEY": { "store": "openai", "hosts": ["api.openai.com"] } }

- `OPENAI_API_KEY` is the variable the agent sees. It holds a placeholder.
- `store` names the real key in microsandbox's host secret store. Agents spawned from the same harness share it.
  To separate keys, define two harnesses, for example `claude-lead` and `claude-coder`.
- `hosts` are the only places the real key is sent, over HTTPS. All other outbound traffic is denied, except
  DNS, the hub, and hosts in `allow`.

Keys go into your system keyring. On a server without one, set `MSB_SECRET_STORE=file` for every `msb` and hub
command; those files are readable only by your user but **not encrypted**.

`login status` and the `login` checklist mark each provider:

| state | meaning |
|---|---|
| `stored` | stored by this hub's `login` or `secret set` |
| `partly stored` | your config uses several names for it, and only some were stored that way |
| `not recorded, Pi has it` | no record here, but Pi on this machine is signed in, so `login` copies the key |
| `not recorded` | no record here, and Pi does not have it |

`msb secret` cannot list its keys, so the hub records the names (never the values) in its database. It is a record,
not a check of msb's store:

- A key stored with `msb` directly, by a hub with another database, or before this record existed shows as not
  recorded, though msb may hold it. For Z.ai and MiniMax, `npm run cli -- login zai minimax` records them again with
  nothing to paste, if Pi on this machine is signed in to them.
- A key removed with `msb secret remove` still shows as stored until `npm run cli -- secret rm <name>` clears the
  record, or a command fails because msb does not find the key.
- The record does not say which msb backend holds the key. One stored with `MSB_SECRET_STORE=file` shows as stored
  in a shell without it, where VM creation does not find it.
- It does not say which variable the key was for. If you change the variable a name is used for, store it again.
- Deleting `hub.db*` clears the records, not the keys.

The hub and `up` go by these records. Before they make a VM, they name each harness that has no key and each key
without a record, with the variable and the `login` command to run, and stop until it is stored. A key that msb holds
without a record, after a `msb secret set` or a deleted database, must be stored again with `login` or `secret set`.

To rotate a key, run `secret set` again, then `msb restart <agent>`. Revoke the old one at the provider.

- `npm run cli -- login` offers: Claude subscription, Anthropic, OpenAI and Moonshot keys, and Z.ai and MiniMax for Pi. Each is one entry in
  `hub/login.ts`; add a provider there.
- A ChatGPT Plus or Pro plan cannot be used yet. Codex and Pi keep that sign-in in a file with a refresh token, and
  the hub never puts secrets into a VM. Codex access tokens exist only for ChatGPT Business and Enterprise.
- kimi: `env.KIMI_MODEL_NAME` is required with the key. The printed harness has one; change it, and the host, if your
  key belongs to another model or endpoint.
- pi: use the key variable of the provider you choose.

Substitution works for HTTPS only. Something like a database password would be a real value in the VM, so use
throwaway test databases.

Agents identify themselves to the hub with tokens that exist only in memory and change on every hub start.
