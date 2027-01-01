// Push wake-ups (#314, from the design in #276): an agent that subscribes to event classes is woken at once when one
// fires for it, with a new turn whose prompt is the event; an agent that does not subscribe keeps today's behaviour
// and sees things on its next turn (pull).
//
// The event is a turn, not a message on a wire: the agents here take turns through ACP, and an idle one has no stream
// open to the hub's MCP endpoint. The subscription is made through the hub's `events_subscribe` tool, so it is the
// agent's own choice and recorded with its name from its token.
//
// Payloads are one short line of plain text with the id to act on; details come from the ordinary tools.
// An event never wakes the agent that caused it, and a busy or paused agent is left alone: it will read the board or
// its mail on its next turn, as a pull agent does. No event is fired from inside an event turn's own delivery.

export const EVENT_CLASSES = ['task.claimable', 'task.verdict', 'mail.arrived', 'lead.stalled', 'verify.finished',
  'help.requested', 'task.assigned', 'help.accepted', 'comms.mail', 'comms.channel'] as const;
export type EventClass = (typeof EVENT_CLASSES)[number];

/**
 * Pushed to every agent that is not on pull (#396), subscribed or not: the two classes that name who should act.
 * A verdict (`task.verdict`) is not pushed by default: one wake per finished task for every agent is the storm #396 warns about.
 */
export const DEFAULT_PUSH: EventClass[] = ['help.requested', 'task.assigned', 'comms.mail', 'comms.channel']; // comms (#574): mail wakes its addressee, a post its readers

export type HubEvent = {
  class: EventClass;
  /** One short line: what happened and the id to act on. No body, prompt or secret. */
  text: string;
  /** The agent that caused it, if any. It is never woken by its own event. */
  by: string | null;
  /** When set, only this agent is woken (mail: its reader). */
  only?: string;
  /** The task the woken agent helps with: its turn is booked on that task, not as overhead (#396). */
  task?: number;
};

/** What the woken agent reads first. */
export function eventPrompt(e: HubEvent): string {
  return `Event ${e.class}: ${e.text}\n\nThis is a wake-up, not a task. If it concerns you, act with the hub tools (board, task_claim, get_task, inbox); `
    + 'then end your turn. If nothing is yours to do, end your turn at once.';
}
