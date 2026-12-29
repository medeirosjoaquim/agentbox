---
name: run-hub-demo
description: Start the real agentbox hub end to end with the scripted agent instead of an LLM (local runner, no API keys, no VM), send it a goal and inspect status, inbox and log. Use when asked to run, demo or try the app, or to confirm a change in hub/ works in the running hub and CLI, beyond the unit tests.
---

# Run the hub with the scripted agent

`runner: "local"` has no isolation. Use it only with `test/fake-agent.ts`, never with a real agent CLI.
Keep `repo` out of the demo config and keep `cwd` a throwaway folder, so no checkout is touched.

Run this as one shell call from the repository root. It puts the config, database and work folder in a
new temp folder, uses a free port (not the default 7777) and stops the hub at the end.

```bash
ROOT=$PWD
DEMO=$(mktemp -d)
mkdir "$DEMO/work"
PORT=$(node -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
cat > "$DEMO/hub.config.json" <<JSON
{
  "port": $PORT,
  "db": "hub.db",
  "orchestrator": "fake",
  "harnesses": {
    "fake": { "kind": "custom", "command": ["$(command -v node)", "$ROOT/test/fake-agent.ts"], "runner": "local", "cwd": "$DEMO/work" }
  }
}
JSON
export HUB_CONFIG="$DEMO/hub.config.json"

node hub/main.ts > "$DEMO/hub.out" 2>&1 &
HUB=$!
trap 'kill $HUB 2>/dev/null' EXIT

node hub/cli.ts ask "LOGIN GOAL"
: > "$DEMO/inbox.txt"
for _ in $(seq 60); do
  node hub/cli.ts inbox >> "$DEMO/inbox.txt"
  grep -q 'all 2 done' "$DEMO/inbox.txt" && break
  kill -0 $HUB || break
  sleep 0.5
done

echo '--- inbox';  cat "$DEMO/inbox.txt"
echo '--- status'; node hub/cli.ts status
echo '--- log';    node hub/cli.ts log
echo '--- hub';    cat "$DEMO/hub.out"
kill $HUB; wait $HUB; trap - EXIT
echo "files kept in $DEMO"
```

## A good run

- inbox: `orchestrator-fake: all 2 done`
- status: task 1 `build` (coder-1) and task 2 `check` (reviewer-1), both `done`
- hub: starts with `hub on 127.0.0.1:<port>: orchestrator-fake`, and no `error:` lines

If the inbox stays empty, read the `hub` output first.

## Trying something else

Each `cli.ts` call needs the same `HUB_CONFIG`, and each shell call may start with a fresh environment.
`inbox` shows a message only once. To drive single tasks, add to the config a fixed agent with
`"kind": "custom"`, the same `command`, `"runner": "local"`, `cwd` and a `role`, then
`node hub/cli.ts add <role> <title> <spec>`, with a keyword from the run-tests skill in the spec.
