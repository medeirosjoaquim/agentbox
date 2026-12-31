# Git: branches, the mirror and pull requests

## How commits travel

The hub keeps a bare mirror (`repo.git`) and runs git through `msb exec`, so VMs need no git credentials.
Each task gets a branch `task/<id>`, starting from the task it depends on, or from your main branch.
A cancelled or given-up task keeps on it what its agent had committed. To read it, the hub starts the agent's VM if it
was stopped, by a failed turn or an idle stop, and stops it again; a VM that is gone, or does not start, adds nothing:
a new branch is where the task started, and the branch of a retried task keeps what an earlier run left.
Starting a stopped VM to read it is tested against a stand-in `msb` only.
Your own working copy is only read.
Before anything starts, at `npm start` and at every `up`, the hub checks `repo.path`: it must be a directory that is a git
checkout with the configured branch, or the hub refuses to start with the path, the reason and the fix, and no VM is made.
If the repository becomes unreachable while the hub runs, the mirror keeps serving what it has, the human is told once
with git's own error, and the fetch is tried again five minutes later, not on every turn.

An agent that finishes a task as `done` with uncommitted changes in its working tree is refused once and told to
commit or stash them. If it finishes `done` again anyway, the task ends without those changes, and you and the
orchestrator are told.

## Pull requests

Needs the GitHub CLI, signed in as you (`gh auth login`), and `git push` working from your machine.
Agents never see that login.

With `"github": { "autoPrAfter": "reviewer" }`, a task with the role `reviewer` that finishes as done pushes the
code it reviewed to `agentbox/task-<id>` and opens a draft PR. Results show up in `npm run cli -- inbox`.
Remove `autoPrAfter` to turn this off. To do it by hand for any finished task: `npm run cli -- pr <id>`, from the host,
where your `gh` login is; the VMs never hold a GitHub credential. `--base <branch>` and `--title <text>` override the
project's branch and the task's title. With `--print`, or `"open": false` under `github`, the branch is only pushed and
the exact `gh pr create` command is printed for you to run. If the project's origin is not on GitHub and `github.repo`
is not set, nothing can be opened: the push and `gh` commands are printed instead. `status` shows `PR #n` once a pull
request exists and `branch pushed` when only the branch was pushed.

The hub refuses to publish when:

- your local main branch has commits that are not on GitHub, because the PR would include them;
- files under `.github/` changed. Review them, then run `pr <id> --allow-workflows`.

An AI reviewer is not a security check. If your CI runs on branches or PRs, it runs agent-written code
(tests, package scripts) as soon as the PR opens. Limit which secrets those jobs can read.
