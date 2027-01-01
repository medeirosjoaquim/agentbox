// The fake agent's QUOTA marker (#394): the first agent of a hub that runs QUOTA dies on a 429, later ones succeed.
// It is kept per hub port, so every test that runs QUOTA removes it before and after (#560): a leftover from an
// earlier test whose hub had the same port would keep the quota from ever being hit.
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const quotaMarker = (port: number | string) => join(tmpdir(), `agentbox-quota-${port}`);
