// The hub's Mailbox over the store (#574): envelopes in comms_envelopes, channels as rooms. One adapter, so the
// mailbox tables of #573 can replace it without touching the tools.
import type { Mailbox } from './comms.ts';
import type { Store } from './store.ts';

export const mailboxOf = (store: Store): Mailbox => ({
  send: (m) => ({ msgId: m.msgId, created: store.commsSend(m) }),
  post: (m) => ({ msgId: m.msgId, ...store.commsPost(m) }),
  check: (bot, now) => store.commsCheck(bot, now),
  read: (msgId, bot, now) => store.commsRead(msgId, bot, now),
});
