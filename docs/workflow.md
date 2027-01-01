# WORKFLOW.md: the workflow policy, versioned in your repository

`WORKFLOW.md` at the root of your project (or the file `workflow` names in `hub.config.json`) is the single source
of truth for how work is coordinated. The hub reads it at start and again between two ticks whenever the file's
mtime or size changed, so a one-line diff changes its behaviour without a restart. Its contract follows sections 5
and 6.2 of the Symphony specification (openai/symphony); only the contract is taken, not its topology: agentbox
keeps its board, claims and teams.

    ---
    pattern: pair            # solo, pair (needs reviewer) or swarm (needs concurrency)
    reviewer: reviewer       # pair: the role that reviews
    kit: team                # team, chat or review: the preset a live run starts with
    concurrency:
      global: 4              # at most 4 tasks of a capped lane run a turn at once
      lanes:
        2: 1                 # lane 2: one at a time
    retry_backoff_seconds: 30
    stall_minutes: 10
    tracker_scope: repo
    hooks:
      after_task: npm test   # kept with the policy, shown by `workflow`; the hub runs none yet
    ---

    Work on {{title}} with care, then report.   # the prompt template of new task specs

- **Keys.** A task whose spec has no `coordination:` block gets the file's pattern, as if its spec said it, so the
  hub enforces it; a task's own block wins. `concurrency.lanes` caps tasks of a lane (their `lane`). `retry_backoff_seconds`
  is the base of the retry backoff, `stall_minutes` how long a turn may be silent before the agent is suspect;
  when a key is left out, the value in `hub.config.json` applies, as before.
- **Template.** The Markdown body is rendered into each new task's spec. Variables: `{{title}}`, `{{spec}}`,
  `{{role}}`, `{{attempt}}`. An unknown variable is refused when the file is read.
- **Front matter.** A small subset of YAML: `key: value`, nested lines, numbers, `true`/`false`, quotes, `#`
  comments. Flow syntax (`[a, b]`) is refused, so a file never means something other than it says. Unknown keys
  are ignored.
- **A bad file never half applies.** A file that cannot be read, parsed or validated is refused with a named error
  (`missing_workflow_file`, `workflow_parse_error`, `workflow_front_matter_not_a_map`,
  `workflow_validation_error`); the last good policy stays active, whole, and the human is told why, once per bad
  version, in `npm run cli -- inbox`. A good edit replaces everything at once and says so.
- **See it.** `npm run cli -- workflow` prints what applies now, the template, and why a bad edit was refused.

Verified with the scripted test agent only (`test/hub-workflow.test.ts`): reload between ticks, last good kept,
the pattern of new tasks, the template, the stall timeout and the CLI.
