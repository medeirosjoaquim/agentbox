# Profiles: a mission and a way of working for an agent

### Profiles

A profile gives an agent a mission and a way of working, besides its role and harness, so two coders can take
different approaches. The orchestrator lists them with `status` (id, name and mission) and picks one when it spawns:
`spawn_agent` with `"profile": "cautious-maintainer"`. You see the same list with `npm run cli -- profiles`.
A listed agent in `agents` takes `"profile"` too. The profile goes into the first prompt of each new session, so a
changed profile applies to the agent's next new task, not to one under way; a profile that is not under `profiles` is
refused when the config is loaded. For a spawned agent the hub records the profile's content hash next to its id
(`npm run cli -- agents` shows both) and says once at start when the profile was edited since the spawn.

    "profiles": {
      "cautious-maintainer": {
        "name": "Cautious maintainer",
        "mission": "Keep the code working; change as little as the task allows.",
        "workingStyle": "Small steps, a test for each, and say what you left out.",
        "communication": "Short reports; name the files you touched.",
        "expertise": ["Legacy code and migrations"]
      },
      "experimental-profiler": {
        "name": "Experimental profiler",
        "mission": "Find out what is slow before changing anything.",
        "workingStyle": "Measure, try boldly, and report numbers."
      }
    }

Each entry is `name`, `mission` and optionally `workingStyle` (also written `working_style`), `communication` and
`expertise`. The key is the id: do not repeat it inside the entry.

A profile is text for the agent's first task prompt and nothing else, with one setting: `delivery`, how mail reaches
the agent during a turn (see [Delivery mode and topology](communication.md#delivery-mode-and-topology)).

## Profiles

A profile is a personality you write, apart from the role and the harness, so two coders can work differently:

```json
"profiles": {
  "cautious": { "name": "Cautious maintainer", "mission": "Keep the code working; change as little as possible.",
                "working_style": "Read the tests first, add one for each change.", "communication": "Short, factual.",
                "expertise": ["legacy code"] },
  "bold": { "name": "Experimental profiler", "mission": "Find the fastest design that passes the tests." }
}
```

An agent in `agents`, or a harness, names one with `"profile": "cautious"`; agents spawned from that harness get it too.
The profile goes into the first prompt of each new session of the agent. A changed profile therefore applies to the
agent's next new task, not to a task under way. A profile that is not under `profiles` is refused when the config is
loaded, with one line per mistake. A profile only shapes how an agent works: it cannot grant tools, secrets, hosts or
change limits.
