import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const digest = (s: string) => createHash('sha256').update(s).digest();

/** Per-agent hub tokens. They live in memory only and change every time the hub starts. */
export class Tokens {
  private byAgent = new Map<string, string>();

  constructor(agents: string[]) {
    for (const name of agents) this.add(name);
  }
  add(name: string) { this.byAgent.set(name, randomBytes(32).toString('hex')); }
  remove(name: string) { this.byAgent.delete(name); }
  of(agent: string): string {
    const token = this.byAgent.get(agent);
    if (!token) throw new Error(`Unknown agent ${agent}`);
    return token;
  }
  agentFor(token: string): string | undefined {
    const given = digest(token);
    for (const [name, t] of this.byAgent) if (timingSafeEqual(digest(t), given)) return name;
    return undefined;
  }
}
