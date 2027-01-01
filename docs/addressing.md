# Addressing: the cheat sheet (#604)

Every send names its recipients the same way — from an agent's `send_message`, from `npm run cli -- send`, or from the
human's own MCP client. The grammar and the resolver are `hub/address.ts` (FLOW-1, #580); this page is the quick
reference: the kinds, the canonical form, and the exact messages a bad address is refused with.

## Kinds

| Address | Reaches | Canonical form |
|---|---|---|
| `member:<name>` (or a bare `<name>`) | one agent or bot by name | `member:<name>` |
| `human` | the operator | `human` |
| `team:<id\|name>` | the team's current members, by id or by name | `team:<id\|name>` |
| `ch:<name>` | the members of a channel (a room), by its exact name | `ch:<name>` |
| `coop:` | every other active member, bounded by `maxCoopFanout` (default 20) | `coop:` |

Only those four prefixes are addresses. A word that is not one of them is a member name, never a guess at another
kind: `chan:findings` means the member named `chan:findings`. A bare name is `member:<name>`.

Resolution never guesses, and nothing is delivered partly: the recipients are resolved completely before the first
message is written. The sender is left out of every group, so a send never messages its own author, and a duplicate
member is listed once. Team and channel names are compared as identifiers are (lowercase, runs of spaces or dashes as
one dash); a name that matches more than one is refused, so use the id or the exact room name.

## The `resolve` command

    npm run cli -- resolve <address>

It prints the canonical form and the members an address reaches right now, as the human, or the error:

    $ npm run cli -- resolve '  reviewer '
    member:reviewer -> reviewer
    $ npm run cli -- resolve coop:
    coop: -> coder, reviewer, planner
    $ npm run cli -- resolve team:1
    team:1 -> coder, reviewer
    $ npm run cli -- resolve human
    human -> nobody          # the operator does not write to itself
    $ npm run cli -- resolve member:nobody
    Unknown member "nobody". Use list_agents for the names.   # on stderr, exit 1

## Resolver error messages

These are the exact strings `resolveAddress` returns (and the `resolve` command and a refused send print); the value in
`<angle brackets>` is the one from the request.

| Case | Message |
|---|---|
| Empty address (empty or whitespace) | `Empty address: use member:<name>, team:<id\|name>, ch:<name>, coop: or human.` |
| `member:` with no name | `Empty member address: member: needs a name.` |
| `team:` with no id or name | `Empty team address: team: needs a team id or name.` |
| `ch:` with no name | `Empty channel address: ch: needs a name.` |
| `coop:` with anything after the colon | `coop: takes nothing after the colon (got "<text>"); it means every active member.` |
| A member that is not active | `Unknown member "<name>". Use list_agents for the names.` |
| No team with that id or name | `Unknown team "<key>". No team has that id or name.` |
| A name that matches more than one team | `Ambiguous team "<key>": #<id> "<name>", #<id> "<name>". Use the id.` |
| A dissolved team | `Team "<name>" (#<id>) is dissolved; it has no members to write to.` |
| No room with that name | `Unknown channel "<name>". No room has that name.` |
| A name that matches more than one room | `Ambiguous channel "<name>": "<name>", "<name>". Use the exact room name.` |
| `coop:` with nobody else active | `coop: nobody else is active.` |
| `coop:` over the config limit | `coop: expands to <n> members, over the limit of <maxCoopFanout> (maxCoopFanout). Write to a team or a channel instead.` |

A group that is only the sender is not an error the resolver returns; `resolve` prints it as `nobody`, and a `send`
tells the sender it reaches only itself.
