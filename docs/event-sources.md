# Event sources: GitHub releases and checks become tasks

## Event sources

The hub itself polls GitHub and turns a change into an event; no agent polls. `npm run cli -- monitor add github-release OWNER/REPO [--tag-pattern v.*]`
watches releases, `monitor add github-check OWNER/REPO --branch main` watches the check runs of a branch, each once
per `--interval-ms` (a minute by default), read with your own `gh` login. A new release emits `source.release`; checks
that stop passing emit `source.ci-red`, and pass again `source.ci-green`. The first reading counts as a change.
A rule says what an event does: `rule add source.ci-red task coder "CI red" "Fix the build: {url}. Seen: {detail}."`
creates a task from the template (`{url}`, `{repo}`, `{branch}`, `{detail}`) and tells the lead; `rule add
source.ci-green wake coder` sends a named agent a message; `rule add source.ci-green unblock coder` resumes the tasks
waiting on it. `monitor list` and `rule list` show them, `monitor rm <id>` and `rule rm <id>` remove them; the same is
in your MCP client as `monitor_add`, `rule_add` and friends. A source that cannot be read is logged and tried again at
its next interval. Verified with a file-based `fake-ci` source in the tests; the GitHub sources were not run against
GitHub here.
