# Coordination defaults in the config schema

Source: hub/config.ts. `routing: z.enum(['push', 'claim']).default('push')`: the hub pushes tasks to idle agents unless an agent or harness says "claim",
under which an idle agent's turn ends with "You are idle: run task claim." and it claims for itself. `stallMs` (5 minutes)
is how long a turn may be silent before the agent is suspect; a claim with no turn for as long shows as stalled on the board.
