// The human mirror (#577, epic #572): a channel's posts are copied to a human-facing sink as a one-line envelope.
// One-way and best-effort: a failing sink never fails the post, it is logged as a single `mirror` event. Only the
// subject's first line, capped at 80 characters, is ever mirrored; the body (secrets, private briefs) never leaves.
import type { HubConfig } from './config.ts';
import type { Mailbox } from './comms.ts';
import { SlackMirrorSink } from './mirror-slack.ts';
import type { MirrorSink } from './mirror-sink.ts';

/** The one-line envelope mirrored for a post (#577): the subject's first line, capped at 80 characters. Never the body. */
export const mirrorEnvelope = (subject: string): string => subject.split('\n')[0]!.trim().slice(0, 80);

/** The sink the hub config names, or null when the human mirror is off (#577): only `slack` has a built-in sink. */
export function mirrorSink(cfg: HubConfig): MirrorSink | null {
  if (cfg.repo?.humanMirror?.kind !== 'slack') return null;
  return new SlackMirrorSink({ tokenEnv: cfg.mirror?.slack?.tokenEnv ?? 'SLACK_BOT_TOKEN', channel: cfg.mirror?.slack?.channel, baseUrl: cfg.mirror?.slack?.baseUrl });
}

/**
 * Mirrors a channel's posts to its human mirror. `mirrorOf` names the destination a channel mirrors to (the
 * channel's `human_mirror_id`), or null for a channel that does not mirror. A failure is reported once through
 * `onFailure`; it is never thrown, so the post that triggered it is unaffected.
 */
export class HumanMirror {
  private readonly sink: MirrorSink | null;
  private readonly mirrorOf: (channelId: string) => string | null;
  private readonly onFailure: (channelId: string, target: string, error: string) => void;
  constructor(
    sink: MirrorSink | null,
    mirrorOf: (channelId: string) => string | null,
    onFailure: (channelId: string, target: string, error: string) => void,
  ) {
    this.sink = sink;
    this.mirrorOf = mirrorOf;
    this.onFailure = onFailure;
  }

  /** Mirrors one post's envelope, best-effort. Resolves always, whether or not the sink accepted it. */
  async post(channelId: string, subject: string): Promise<void> {
    const target = this.mirrorOf(channelId);
    if (!this.sink || !target) return;
    try { await this.sink.post(mirrorEnvelope(subject), target); }
    catch (error) { this.onFailure(channelId, target, (error as Error).message); }
  }
}

/**
 * A mailbox that also mirrors each created channel post to its channel's human mirror (#577). The post is written
 * first and the mirror attempted after, so a sink that is down never blocks it. `settle` awaits the mirrors a test
 * just triggered.
 */
export function mirroringMailbox(mailbox: Mailbox, mirror: HumanMirror): Mailbox & { settle: () => Promise<void> } {
  let pending: Promise<void> = Promise.resolve();
  return {
    ...mailbox,
    post: (m) => {
      const out = mailbox.post(m);
      if (out.created) pending = pending.then(() => mirror.post(m.channelId, m.subject));
      return out;
    },
    settle: () => pending,
  };
}

/** The human mirror a hub runs (#577): off unless the config names a sink; a failure is one `mirror` event. */
export const mirrorFor = (cfg: HubConfig, store: { channel: (id: string) => { human_mirror_id: string | null } | null; event: (kind: string, agent: string | null, summary: string) => unknown }): HumanMirror =>
  new HumanMirror(mirrorSink(cfg), (channelId) => store.channel(channelId)?.human_mirror_id ?? null,
    (channelId, target, error) => { store.event('mirror', null, `channel ${channelId}: the human mirror to ${target} failed: ${error}`); });
