// Contribution ledger: who proposed, did, reviewed and helped.
// Reads the event log (#321) and builds per-member and per-team contribution tables.
// Nothing is self-reported: only hub-recorded events count.

import type { Store } from './store.ts';

export type MemberCredit = {
  member: string;
  tasksClaimed: number;
  tasksCompleted: number;
  reviewsGiven: number;
  fixesAfterChanges: number;
  handoffsTaken: number;
};

export type TeamCredit = {
  team: string;
  members: MemberCredit[];
  totalTasks: number;
  totalReviews: number;
  fairness: number; // spread of completed tasks and reviews across members
};

/** Extract member contribution from the event log. */
export function buildLedger(store: Store): Map<string, MemberCredit> {
  const ledger = new Map<string, MemberCredit>();
  
  // Read events in bounded batches (no run filter, get everything)
  const lastSeq = store.lastSeq();
  let seq = 0;
  const BATCH_SIZE = 500;
  
  while (seq <= lastSeq) {
    const events = store.eventsAfter(seq, BATCH_SIZE);
    if (events.length === 0) break;
    
    for (const event of events) {
      const { kind, agent, task_id, summary } = event;
      
      if (!agent) continue; // hub events without agent attribution
      
      // Get or create member credit
      if (!ledger.has(agent)) {
        ledger.set(agent, {
          member: agent,
          tasksClaimed: 0,
          tasksCompleted: 0,
          reviewsGiven: 0,
          fixesAfterChanges: 0,
          handoffsTaken: 0,
        });
      }
      
      const credit = ledger.get(agent)!;
      
      // Use event kind fields instead of parsing summary
      if (kind === 'claim') {
        credit.tasksClaimed++;
      } else if (kind === 'result') {
        // Check if task completed successfully
        if (summary.includes(' done') || summary.includes(' done (')) {
          credit.tasksCompleted++;
        }
      } else if (kind === 'review') {
        // Review events: check verdict
        if (summary.includes('APPROVE')) {
          credit.reviewsGiven++;
        } else if (summary.includes('CHANGES')) {
          credit.fixesAfterChanges++;
        }
      } else if (kind === 'handoff') {
        credit.handoffsTaken++;
      }
    }
    
    seq = events[events.length - 1].seq + 1;
  }
  
  return ledger;
}

/** Group members into teams and calculate team fairness. */
export function buildTeamLedger(
  ledger: Map<string, MemberCredit>,
  teams: Map<string, string[]> // team name -> member names
): TeamCredit[] {
  const teamLedger: TeamCredit[] = [];
  
  for (const [teamName, members] of teams) {
    const memberCredits = members
      .map((m) => ledger.get(m))
      .filter((c): c is MemberCredit => c !== undefined);
    
    const totalTasks = memberCredits.reduce((sum, c) => sum + c.tasksCompleted, 0);
    const totalReviews = memberCredits.reduce((sum, c) => sum + c.reviewsGiven, 0);
    
    // Fairness: spread of completed tasks and reviews (Gini-like)
    // 0 = perfectly fair, 1 = one member does everything
    const fairness = calculateFairness(memberCredits);
    
    teamLedger.push({
      team: teamName,
      members: memberCredits,
      totalTasks,
      totalReviews,
      fairness,
    });
  }
  
  return teamLedger;
}

/** Calculate fairness: how evenly tasks and reviews are spread across members. */
function calculateFairness(members: MemberCredit[]): number {
  if (members.length === 0) return 0;
  if (members.length === 1) return 0;
  
  const totalTasks = members.reduce((sum, m) => sum + m.tasksCompleted, 0);
  const totalReviews = members.reduce((sum, m) => sum + m.reviewsGiven, 0);
  
  if (totalTasks === 0 && totalReviews === 0) return 0;
  
  // Calculate standard deviation / mean ratio
  const avgTasks = totalTasks / members.length;
  const avgReviews = totalReviews / members.length;
  
  const taskVariance = members.reduce((sum, m) => sum + Math.pow(m.tasksCompleted - avgTasks, 2), 0) / members.length;
  const reviewVariance = members.reduce((sum, m) => sum + Math.pow(m.reviewsGiven - avgReviews, 2), 0) / members.length;
  
  const taskStdDev = Math.sqrt(taskVariance);
  const reviewStdDev = Math.sqrt(reviewVariance);
  
  // Normalize: 0 = perfectly even, 1 = max spread
  const taskFairness = avgTasks > 0 ? Math.min(taskStdDev / avgTasks, 1) : 0;
  const reviewFairness = avgReviews > 0 ? Math.min(reviewStdDev / avgReviews, 1) : 0;
  
  return (taskFairness + reviewFairness) / 2;
}

/** Format ledger as a table for printing. */
export function formatLedger(ledger: Map<string, MemberCredit>): string {
  const lines: string[] = [];
  lines.push('Member          | Tasks | Done | Reviews | Fixes | Handoffs');
  lines.push('----------------|-------|------|---------|-------|--------');
  
  for (const credit of ledger.values()) {
    lines.push(
      `${credit.member.padEnd(15)} | ${String(credit.tasksClaimed).padStart(5)} | ${String(credit.tasksCompleted).padStart(4)} | ${String(credit.reviewsGiven).padStart(7)} | ${String(credit.fixesAfterChanges).padStart(5)} | ${String(credit.handoffsTaken).padStart(7)}`
    );
  }
  
  return lines.join('\n');
}

/** Format team ledger with fairness. */
export function formatTeamLedger(teamLedger: TeamCredit[]): string {
  const lines: string[] = [];
  lines.push('Team             | Members | Tasks | Reviews | Fairness');
  lines.push('-----------------|---------|-------|---------|--------');
  
  for (const team of teamLedger) {
    const fairnessStr = (team.fairness * 100).toFixed(1) + '%';
    lines.push(
      `${team.team.padEnd(17)} | ${String(team.members.length).padStart(7)} | ${String(team.totalTasks).padStart(5)} | ${String(team.totalReviews).padStart(7)} | ${fairnessStr.padStart(8)}`
    );
    
    // List members
    for (const member of team.members) {
      lines.push(`  - ${member.member}: ${member.tasksCompleted} tasks, ${member.reviewsGiven} reviews`);
    }
  }
  
  return lines.join('\n');
}