#!/usr/bin/env tsx
// CLI: print contribution ledger from event log.
// Usage: npm run cli -- ledger [--team|--member|--task]

import { Store } from '../hub/store.ts';
import { buildLedger, buildTeamLedger, formatLedger, formatTeamLedger } from '../hub/ledger.ts';
import { parseConfig } from '../hub/config.ts';

function main() {
  const args = process.argv.slice(2);
  const dbPath = args[0] && !args[0].startsWith('--') ? args[0] : 'hub.db';
  const showTeam = args.includes('--team');
  const showMember = args.includes('--member') || (!args.includes('--team') && !args.includes('--task'));
  
  const cfg = parseConfig({ db: dbPath });
  const store = new Store(cfg.db);
  
  try {
    const ledger = buildLedger(store);
    
    if (showMember) {
      console.log('=== Member Ledger ===\n');
      console.log(formatLedger(ledger));
    }
    
    if (showTeam) {
      // For now, assume all members are in one team. Future: read from teams table.
      const teams = new Map<string, string[]>();
      teams.set('all', [...ledger.keys()]);
      
      const teamLedger = buildTeamLedger(ledger, teams);
      
      console.log('\n=== Team Ledger ===\n');
      console.log(formatTeamLedger(teamLedger));
    }
  } finally {
    store.close();
  }
}

main();