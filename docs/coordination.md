# Coordination protocol

How agents organize by message in agentbox (#354), on top of mail, rooms, the claim verb (#277), the coordination
patterns (#279), wake-up events (#314) and liveness (#281). State lives in the hub and is shown by `board`; the
**coordination room** is the conversation about it. A real agent needs only the tools below.

### The tools

| Tool | What it says | What the hub keeps |
|---|---|---|
| `announce { can, free, note }` | "I can do X, Y and I am free" (or busy). `can` are short words. | The **roster**: one entry per agent, replaced on each call. Posted to the room **once per fact**: repeating the same announcement adds nothing. |
| `roster {}` | — | What everyone announced, and who is free. |
| `offer { task, note }` | "I will take that open task." | One offer per agent and task; replaced, not multiplied; dropped when the task ends. |
| `request_help { task, what }` | "Task T needs Y", in one line. | An open help request, until someone takes it. |
| `help_list {}` | — | Open help requests and offers. |

`board` shows a ROSTER section and an OFFERS AND HELP section, so a pull agent sees the same state without a wake-up.

### The rules of politeness

- One post per fact. The room never carries a repeat of an announcement, an offer or a request.
- Help requests wake at most 3 matching agents (part 2); an offer wakes at most the one offerer who wins.
- Urgent is for blockers only (`send_message` with `urgent`), never for an offer.

### A run, in order

1. An idle agent calls `announce` with its skills and `free: true`.
2. A working agent that is stuck calls `request_help` for its task.
3. Another agent calls `offer` for a task it could take.
4. The board shows all three; the lead, or the matching that follows, assigns.

### Matching and wake-ups (part 2)

- `request_help` wakes the agents whose announced skill is named in `what`, the free ones first, then the least
  loaded: never the requester, never more than `SWARM_LIMITS.woken` (3). The tool reply lists them as `suggested`.
- An `offer` on a task with an open help request takes it: the best offer by skill, then free, then load; never
  the requester's. The offerer is told in the offer's reply that it takes the request; the requester is told by
  mail; the coordination room records it once.
- An `offer` on an unowned task is **held** until an offer names a skill the task's title or spec asks for. That
  offer wins whatever came first: the task is pinned to the offerer and it is woken by `task.assigned` to claim it.
  Offers without a matching skill stay on the board for the fallback claim.
- The wake-ups are events (#314): an agent is woken only if it subscribed to `help.requested`, `task.assigned` and
  `help.accepted` with `events_subscribe`, and never while busy, paused or gone. A busy agent's wake-up is not
  replayed: the board holds the same state.

### Re-announcement, out of work, and no storms (part 3)

- When an agent **disappears** (removed, or its claim is taken over because it is gone, #317), what it left in the
  group's hands is said again, once: its offers are withdrawn and the tasks posted as open again (with a
  `task.claimable` event); its open help requests are posted again and matching agents woken by `help.requested`,
  never more than 3. Its roster entry is forgotten.
- A **stalled** claim (#281, taken over by the hub) gets the same for that agent's other offers and requests.
- **Out of work**: an agent that announced itself free, with nothing to claim and no request it matches, is told
  once by mail (announce other skills, ask the human for a goal, or end), and the human is told once per role, with
  the command to pause it. Told again only after the agent had a task turn in between.
- **No storms**: the coordination room holds one post per fact — per announcement, request, offer, taking and
  assignment — whatever agents repeat. With N agents, R requests, O offers, T takings and A assignments the room
  has exactly `N + R + O + T + A` posts; repeats, wake-ups and re-announcements add nothing beyond that.

The protocol is complete: announce, request help, offer, and the hub matches, wakes, re-announces and tells.

### One-round negotiation: the counter-offer (product owner decision C, #452)

The hub stays a matcher, but a negotiation is allowed when it ends in a board change within one round. A counter-offer
is stated as a **harness and a model**, never as free text, so it can only name a configuration the hub knows:

| `counter_offer { task, harness, model }` | "I answer that offer, or that help request that matched me, with this harness and model." | One per agent and task. Settled by the hub in the same tick, into a board change or a drop. |

It is accepted only in reply to something on that task: an offer by another agent, or an open help request whose text
matched the caller. Then the hub settles it at once:

- **re-pin**: the task is unowned and ready, and was offered: it is pinned to the counter-offerer, which is woken to
  claim it. A task that runs under an owner is never re-pinned, whatever was offered: that counter-offer is dropped.
- **accepted**: an open help request that names one skill: the counter-offerer takes it, and the requester is told.
- **split**: the request names two skills: two tasks are made, each depending on the task (`depends_on`), each pinned
  to an agent still in the configuration that announced that skill, the counter-offerer for its own skill; the
  request is taken. The lead may offer a split itself with `create_task` and `depends_on`.
- **dropped**: nothing to counter on that task; a second counter-offer by the same agent on the same task; or a
  second round, after a counter-offer on that task was settled. A dropped one changes nothing on the board.

A harness that is not in the configuration is refused before any row is written. The rules of politeness hold as
before: the coordination room holds one post per counter-offer (a repeat is not said again), and a settlement wakes at
most the counter-offerer and the agents a split pins, so N agents and C counter-offers add exactly C posts.

## Teams (#403, #475) and formation by message (#404)

A **team** is a durable group with a name, an aim, a charter, members with roles and an optional lead. It outlives a
run (#322: a run is one job) and is listed by `teams` between runs. The coordination room is where a team talks; a
team has no chat of its own. On the board, a team's tasks are the tasks **pinned to it** (`assignee` of `team:<name>`),
not a second meaning of `lane`.

| Who | Call | What the hub does |
|---|---|---|
| human | `npm run cli -- team create <name> <aim...> [--lead <agent>\|none] [--charter-file <f>]` | Makes the team (name: `[a-z][a-z0-9-]{0,30}`), writes the charter, and puts the creator and the lead in `team_members`; one row when they are the same. `state` starts at `forming`. |
| human | `team join <name> [--role <role>] [--agent <a>]`, `team leave <name> [--agent <a>]` | Adds or removes a member; the last member leaving dissolves the team. `team members <name>`, `team charter <name>`, `team propose`, `team vote`, `team decisions` are the governance commands of #407. |
| human | `team dissolve <name>` | Stamps `dissolved_at`; records stay readable. `teams` lists every team, dissolved ones last, with lead, members and open tasks. |
| human | `add <role> <title> <spec> --team <name>` | Queues a task pinned to the team: every member may claim it; a task is pinned to one agent or to one team, never both. |
| agent | `team_call { name, aim, roles }` | Makes a team of that `name` with the aim (leadless) and an open call on it. `roles` is a list of role words. The name must be new: a second call with the same name fails on the unique name. Posted to no room and listed by no tool yet (`help_list` shows help requests and offers only): keep the `call_id` of the reply and pass it to the agents you want, by mail. |
| agent | `join_team { call_id, role }` | Joins the team of an open call with that role, and mails the caller once (`<you> joined your team call <id> as <role>`). Refused when the call is `filled`, `withdrawn` or `expired`. |
| agent | `team_roster { team_id }` | The team row and its members with roles. |
| agent | `team_dissolve { team_id }` | Closes the team; the lead, or any member when leadless. Refused once dissolved. |

What the hub does around it:

- **A call expires.** A call with no join for 24 h is closed as `expired` and the caller told once, by mail; the
  memberless team made for it stays in the list until dissolved. A hub that was down closes it at its next start.
- **A task owned by a team.** `task_claim` of a member finds it like any task of the role; an agent outside the team
  cannot claim it, and the board shows it as gone only when no configured agent is a member any more.
- **One team per agent.** The first membership (`teamsOf`) is the one the scheduler uses for the team's budget (#407)
  and veto; joining a second team does not move the agent's budget to it.
- **States.** `forming` and `dissolved` are set by the calls above. `active` and `done` are not set by anything yet:
  the rule of #403 (active at the first claimed task, done when the last task closes with the aim met) is still to
  come; `board` shows `[forming]` until then.
- Every call writes the event log: `team.created`, `member.joined`, `member.left`, `team.state`, `team.lead`.

Leadless or elected: `team create` without `--lead` is leadless; `--lead <agent>` names the lead at creation. There
is no election call yet; `team.lead` is written by `setTeamLead`, which no tool exposes today.

## The task market (#405): offers by capability and load, split, handoff

- **Offer.** `offer { task, note }` on an open task. The hub ranks offers by announced skill (`can` from `announce`),
  then free, then least loaded (`loadOf`: tasks owned plus tasks pinned and not yet taken). The winner is pinned and
  woken by `task.assigned` (`outcome: "Task N is yours: claim it now."`); the board claim stays the fallback.
- **Help request.** `request_help { task, what }` wakes at most `SWARM_LIMITS.woken` (3) matching agents, free ones
  first, never the requester; the reply lists them as `suggested`. An `offer` on a task with an open request takes it.
- **Split.** `counter_offer { task, harness, model }` on a help request that names two skills makes two tasks, each
  with `depends_on` the task, each pinned to an agent still in the configuration that announced that skill; the
  counter-offerer for its own skill. The lead may split itself with `create_task` and `depends_on`.
- **Handoff.** There is no handoff tool. A task changes hands when the hub re-offers it: the agent disappears or its
  claim is taken over (#317), the claim stalls (#281), or its provider is over quota (#394, below). `reoffer` puts the
  task back to `ready` with `reoffered_from` set, the next claimer is told in its prompt whose work it continues
  (`branch hub/task/<id>, commit <sha>`), and the coordination room is told once. A task running under an owner is never
  re-pinned by an offer or a counter-offer: that counter-offer is dropped.

## Claiming work

### The coordination pattern of a task

A task spec may end with a `coordination` block. It is a property of the task, enforced by the hub, never by a prompt:

    add login\n\ncoordination:
      pattern: pair
      reviewer: reviewer
      merge: lead

- `pattern: solo` is today's behaviour. `pair` needs `reviewer` (a role, or an agent): the worker's done is kept on
  `hub/task/<id>` and waits; the hub makes the review task, and the review's verdict completes or fails the original.
  Nobody relays it: the board shows the wait, and the reviewer claims the review from there.
- `merge: lead` or `merge: human` says who brings the reviewed work in: the lead is told to use its `open_pr` tool (which
  works for these tasks only, and the human's `cli pr` is refused for them), or the human is told the command.
  Without it, a done review opens the PR as `github.autoPrAfter` says.
- `pattern: swarm` needs `max_concurrency: <k>`, with `lane: <n>` as for claiming: never more than `k` claimed tasks of
  that lane run a turn at once. Agents that try to exceed it simply find nothing to claim until one ends.

The pattern is stored on the task and shown by `board` in brackets. A block that does not parse is refused when the task
is made.

How work reaches agents is the hub's `coordination.routing`: `"push"` (the hub gives an idle agent its next task
itself), `"claim"` (each agent claims for itself), or `"auto"`, the default: claim for a team of three or more agents
besides the lead, push for a smaller team. An agent or harness may set its own `"routing": "push"` or `"claim"`,
which wins over the hub's. The lead's rules follow it: under claim it puts work on the board and ends its turn,
never handing tasks out by mail; under push the hub assigns them. The run report prints `Routing: ...` and the eval
summary has a routing column; `eval` configurations take `coordination.routing` too, with `auto` following the roster.

With `"claim"` the agent claims work for itself: when a task it could take is open, its next turn ends with
`You are idle: run task claim.`, and `task_claim` (optional `label` and `lane` filters; `create_task` takes the same
`label` and `lane`) gives it the oldest open task of its role whose dependencies are done and that nobody holds. The
hub records who claimed what, so two agents asking at once get different tasks; no lead turn is needed between a
finished task and the next claim. `status` shows each claim, and `stalled` for one that has had no turn for `stallMs`.
A claim ends with its task, or when the agent is gone. The CLI has `claim <agent> [--label x] [--lane n]` too.


### Quota failover (#394)

A turn that fails because the agent's **provider** is over quota, rate limited, out of credits, or its sign-in is
broken is not the task's fault. The hub reads the fault from the agent's own error text (`providerFault`: quota words,
or 401/403 and sign-in phrases; a disk quota is not a provider quota, and an overload is a wait, not a budget).

- Every agent on that **provider** (the model's prefix, `provider/model`, else its harness) is paused for
  `quotaCooldownMs` (default 20 min). The cool-off is kept in the database, so a restart finds it; `status` shows
  `<provider> over quota, resumes in N min`.
- The agent's open task is **re-offered** at once, as in a handoff: back to `ready`, with `reoffered_from`, so an
  agent on another provider claims it. The failed turn gives its row back, so it does not spend the agent's hourly turns.
- The human is told **once per provider**, with the error, the resume time and the command to resume early:
  `npm run cli -- resume <agent>`.
- When the cool-off ends the hub logs `resumed after <fault>` and clears it. Removing the agent clears its cool-off too,
  so a name added again starts unpaused.

An agent author needs no tool for this: report the provider's words in the error, and end the turn; the hub does the rest.

## The orchestrator

`"orchestrator": "codex"` puts that harness in charge. Switching later gives it a new VM and a fresh session.

It can create, assign, cancel and retry tasks, and spawn or remove agents. It cannot choose keys, network access
or VM size: those come from `harnesses` in your config. The hub also enforces `maxSpawned`, `maxTurnsPerHour`
(per agent), `maxAttempts` and `turnTimeoutMs`, whatever the orchestrator decides.

Its `status` shows each agent as active, suspect, waiting, paused, idle or sleeping VM. Suspect means a turn is open
but the agent has said nothing and run no tool for `stallMs` (5 minutes): a sign to look, never a reason to stop it.
An urgent message (`urgent: true` on `send_message`) is brought into the recipient's open turn when its harness can be
steered (`steer: true` on the agent or harness in the config); the orchestrator's `status` lists urgent messages as queued
or delivered, with the time from sending to arriving. No built-in harness is known to support steering yet, so this was
only tested with the scripted test agent. Everywhere else an urgent message waits for the next turn or inbox call, like any mail.

An interrupt (`interrupt` tool, #582) is not a steer. It waits for the recipient's next tool boundary, the gap between two
tool calls, and goes in there, before the next tool call; a normal message waits for the turn to end. With `stop: true`
the turn then ends with the text as its reason: the task stays open, the attempt is not counted as failed, and the next
turn is asked to go on. At most one interrupt is pending per agent; a second that arrives before the boundary joins the
first, so the agent gets one notice with both messages. `status` shows each member as `idle`, `busy`, `waiting` or
`paused` (`member_state`), and whether an interrupt is pending.

It wakes when you write, a task ends or an agent is ready, and after `checkInMs` if work is open but quiet.
It is also told when you queue or retry a task yourself.


### Heartbeat turns

An agent in `agents` may have `heartbeat: { intervalMinutes, purpose }`: every so often, when it has no task and no
mail, it gets a turn with that purpose as its prompt and nothing else. Such a turn that sends nothing is a fine
no-op: the hub notifies nobody about it, in either case. `maxTurnsPerRun` (default 0, no limit) caps how many
heartbeat turns one hub run spends on the agent. A heartbeat that falls due while the agent is busy, paused by
`maxTurnsPerHour`, waiting on the human, or out of its run budget is skipped and rescheduled; a heartbeat turn
counts as a turn like any other. `status` shows when the next one is due. Due times are kept in memory for now, so
they restart with the hub. An agent without `heartbeat` never gets one.
You can turn an agent's heartbeat off and on, pause it, or wake it by hand:
`npm run cli -- heartbeat <agent> disable|enable|pause <minutes>|wake`, or the `heartbeat` tool of the human MCP
server (`action` disable, enable, pause with `minutes`, wake). A paused or disabled agent never gets a scheduled
turn; a pause ends on its own. A wake runs one heartbeat turn as soon as the agent is free, even while paused or
disabled, without moving the schedule.
When a turn is cut off (cancel, `turnTimeoutMs`) or fails, the hub stops the agent's VM, so no command it
started keeps running; Ctrl-C on the hub stops every agent's VM. Files and the saved session stay
on the VM's disk, and the next turn starts it again. Background processes, such as a dev server, do not come back.
Ctrl-C waits at most `shutdownTimeoutMs` (30 s) for a VM that is being created or started, then ends that and stops
the VMs; a second Ctrl-C quits at once and can leave VMs running.
A turn cut off by Ctrl-C does not count against `maxAttempts`; one cut off by a hub crash does.
A VM whose creation or setup was interrupted is removed, at once or at the next start, and created again.

Without `orchestrator`, list fixed `agents` yourself and queue work with `npm run cli -- add`.


## Heartbeat

An agent with a `heartbeat` block in its config gets turns of its own between tasks. The block requires
`intervalMinutes` and `purpose`; `quietHours` and `timezone` are optional.

**Quiet hours.** No heartbeat turn starts between `from` and `to` (clock times in the configured `timezone`;
the host's zone when omitted). A due time inside the window moves to `to`. A window that passes midnight
wraps (e.g. `from: "22:00", to: "07:00"`). When `from` equals `to`, the window covers the whole day: the
next due time is the end of the window the next day.

**DST changes.** A due time that falls in a skipped hour (spring forward) moves to the first valid local
time. A due time that falls in a repeated hour (fall back) keeps the earlier local time.

**Disabling.** There is no `disabled` flag. The only way to disable heartbeat is to remove the `heartbeat`
block from the agent's config. The status line shows `disabled` for an agent without heartbeat config.


### Clocks

An agent can set alarms for itself with the `clock` tool, and the hub wakes it with the reason it gave as its next
input: "wake me in 10 minutes", "retry the flaky pair in 5 minutes", "check the release every hour".

    clock set in 10m "the verify budget may have freed a slot"     once, from now: 30s, 10m, 2h, 1d
    clock set at 18:00 "check the release"                        once, at a local time today (tomorrow when passed) or a date
    clock every "0 9 * * 1-5" "weekday standup"                   a five-field cron line, at every match
    clock list                                                     its clocks, with the next due time
    clock cancel <id>

A clock is a turn like any other: it waits while the agent is busy, paused or out of hourly budget, and a recurring
clock's next match is stored before its turn runs, so a crash never fires it twice. Clocks are kept in the hub database
and survive a restart. `clocks.max` (default 20) bounds the clocks one agent may hold and `clocks.globalMax`
(default 200) all of them together. The operator's heartbeat settings take precedence: while an agent's heartbeat is
paused or disabled (`npm run cli -- heartbeat <agent> pause|disable`), its clocks wait too.

## Teams (#403, #404, #475)

A team is a named group of agents with an aim and roles. Teams are formed by message, not by config:

| Tool | What it does | What the hub keeps |
|---|---|---|
| `team_call { name, aim, roles }` | Post an aim and the roles it needs into a coordination room. | The call stays open until filled or withdrawn. One team per call. |
| `join_team { call_id, role }` | Join by answering a call with your announced capability for a role. | The caller is told by mail; the join is recorded on the team. |
| `team_roster { team_id }` | List a team: members, roles, and who leads it. | — |
| `team_dissolve { team_id }` | Close the team when all tasks are done and the aim is met. | The lead (or any member, if leadless) closes it. |

A task may name a team as its owner: `create_task { ..., agent: <team_name> }` puts the task in the team's shared pool.
Any member may claim it. The CLI has `team join <team> <agent>` and `team remove <team> <agent>` for the human.

Formation is by message: an agent calls `team_call`, others join by capability. A team may be leadless (any member
may dissolve) or have an elected lead. The board shows a TEAMS section with each team's aim, members and open tasks.

## The task market (#405)

Beyond the claim verb and offers, the hub supports a market where agents offer, counter-offer, and split work:

- **Offer**: `offer { task, note }` — "I will take that open task." The hub assigns by announced capability and load
  when several offer; the board claim stays as the fallback.
- **Counter-offer**: `counter_offer { task, harness, model }` — one-round negotiation, stated as harness and model,
  never free text. See the negotiation section above.
- **Split**: when a help request names two skills, the hub splits it into two tasks, each depending on the original
  (`depends_on`), each pinned to an agent with that skill. The lead may offer a split itself with `create_task` and
  `depends_on`.
- **Handoff**: an agent may hand off a task by posting to the coordination room or by mail; the hub does not enforce
  handoffs, but the board shows the task as unowned if the agent releases it.

The market is open: any agent may offer, counter, or request help. The hub settles offers and counter-offers in the
same tick, so the board is always current.

## Quota failover (#394)

When a provider reports a quota fault (rate limit, usage limit, insufficient credits), the hub pauses the agents of
that **provider** (not harness kind) for `quotaCooldownMs` (default 20 minutes). During the cool-off:

- The agent is marked `limited` and shown as "Stuck or over quota" on the human page.
- Its open tasks are not reassigned; they wait for the cool-off to end.
- When the cool-off expires, the agent is unpaused and may claim or be offered tasks again.
- The fault is persisted in `agent_quota`, so a restart does not forget it.

The fault matcher (`providerFault` in `hub/scheduler.ts`) matches provider quota errors specifically: rate limit,
quota, usage limit, too many requests, insufficient balance/credits/funds, tokens per day/minute, out of credits.
A disk quota is not a provider quota and is not matched.

An agent may re-offer work it was doing when the fault hit: `claim` may give it to the agent again after the
cool-off. The human may pause, resume, or cancel a limited agent from the CLI or the human page.

