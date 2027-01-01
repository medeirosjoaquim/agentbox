#!/usr/bin/env tsx
// CLI: print contribution ledger from event log.
// Usage: npm run cli -- ledger [--team|--member|--task]

import { Store } from '../hub/store.ts';
import { buildLedger, buildTeamLedger, formatLedger, formatTeamLedger, taskLedger } from '../hub/ledger.ts';
import { parseConfig } from '../hub/config.ts';

function main() {
  const args = process.argv.slice(2);
  const dbPath = args[0] && !args[0].startsWith('--') ? args[0] : 'hub.db';
  const showTeam = args.includes('--team');
  const showMember = args.includes('--member') || (!args.includes('--team') && !args.includes('--task'));
  const taskFlag = args.indexOf('--task');
  
  const cfg = parseConfig({ db: dbPath });
  const store = new Store(cfg.db);
  
  try {
    const ledger = buildLedger(store);

    // One task's ledger line (#619): its state (merged, closed or its own) and its owner's credit.
    if (taskFlag >= 0) {
      const id = Number(args[taskFlag + 1]);
      const t = Number.isInteger(id) ? taskLedger(store, id) : null;
      if (!t) { console.error(`No task ${args[taskFlag + 1] ?? ''}.`); process.exitCode = 1; return; }
      const when = t.merged_at ? `, merged ${new Date(t.merged_at).toISOString()}` : t.closed_at ? `, closed ${new Date(t.closed_at).toISOString()}` : '';
      console.log(`task ${t.task_id} "${t.title}": ${t.state}${t.owner ? `, ${t.owner}` : ', unowned'}${when}`);
      if (t.member) console.log(`  ${t.member.member}: ${t.member.tasksCompleted} done, ${t.member.tasksMerged} merged, ${t.member.reviewsGiven} reviews`);
      return;
    }
    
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