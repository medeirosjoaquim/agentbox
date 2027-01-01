// Contribution ledger: who proposed, did, reviewed and helped.
// Reads the event log (#321) and builds per-member and per-team contribution tables.
// Nothing is self-reported: only hub-recorded events count.

import { taskState, type Store } from './store.ts';

export type MemberCredit = {
  member: string;
  tasksClaimed: number;
  tasksCompleted: number;
  /** Tasks whose pull request the tracker saw merged (#619): work that stayed, unlike a task merely marked done. */
  tasksMerged: number;
  reviewsGiven: number;
  fixesAfterChanges: number;
  handoffsTaken: number;
};

export type TeamCredit = {
  team: string;
  members: MemberCredit[];
  totalTasks: number;
  totalMerged: number;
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
          tasksMerged: 0,
          reviewsGiven: 0,
          fixesAfterChanges: 0,
          handoffsTaken: 0,
        });
      }
      
      const credit = ledger.get(agent)!;
      
      // Use event kind fields to count contributions
      if (kind === 'claim') {
        credit.tasksClaimed++;
      } else if (kind === 'result' && task_id !== null) {
        // Count completed tasks (result event means task finished)
        credit.tasksCompleted++;
      } else if (kind === 'merged' && task_id !== null) {
        // Merged work (#619): what stayed, counted apart from a task merely marked done.
        credit.tasksMerged++;
      } else if (kind === 'review' && task_id !== null) {
        // Reviews are recorded as 'review' kind events
        credit.reviewsGiven++;
      } else if (kind === 'handoff') {
        credit.handoffsTaken++;
      }
    }
    
    seq = events[events.length - 1].seq; // eventsAfter is exclusive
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
    const totalMerged = memberCredits.reduce((sum, c) => sum + c.tasksMerged, 0);
    const totalReviews = memberCredits.reduce((sum, c) => sum + c.reviewsGiven, 0);
    
    // Fairness: spread of completed tasks and reviews (Gini-like)
    // 0 = perfectly fair, 1 = one member does everything
    const fairness = calculateFairness(memberCredits);
    
    teamLedger.push({
      team: teamName,
      members: memberCredits,
      totalTasks,
      totalMerged,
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
  lines.push('Member          | Tasks | Done | Merged | Reviews | Fixes | Handoffs');
  lines.push('----------------|-------|------|--------|---------|-------|--------');
  
  for (const credit of ledger.values()) {
    lines.push(
      `${credit.member.padEnd(15)} | ${String(credit.tasksClaimed).padStart(5)} | ${String(credit.tasksCompleted).padStart(4)} | ${String(credit.tasksMerged).padStart(6)} | ${String(credit.reviewsGiven).padStart(7)} | ${String(credit.fixesAfterChanges).padStart(5)} | ${String(credit.handoffsTaken).padStart(7)}`
    );
  }
  
  return lines.join('\n');
}

/** Format team ledger with fairness. */
export function formatTeamLedger(teamLedger: TeamCredit[]): string {
  const lines: string[] = [];
  lines.push('Team             | Members | Tasks | Merged | Reviews | Fairness');
  lines.push('-----------------|---------|-------|--------|---------|--------');
  
  for (const team of teamLedger) {
    const fairnessStr = (team.fairness * 100).toFixed(1) + '%';
    lines.push(
      `${team.team.padEnd(17)} | ${String(team.members.length).padStart(7)} | ${String(team.totalTasks).padStart(5)} | ${String(team.totalMerged).padStart(6)} | ${String(team.totalReviews).padStart(7)} | ${fairnessStr.padStart(8)}`
    );
    
    // List members
    for (const member of team.members) {
      lines.push(`  - ${member.member}: ${member.tasksCompleted} tasks (${member.tasksMerged} merged), ${member.reviewsGiven} reviews`);
    }
  }
  
  return lines.join('\n');
}

export type TaskLedger = {
  task_id: number; title: string; state: string; owner: string | null;
  merged_at: number | null; closed_at: number | null; member: MemberCredit | null;
};
/**
 * One task as the ledger sees it (#619): its state (merged, closed or its own) and its owner's credit, so
 * `ledger --task <id>` can show whether the task's pull request stayed merged, and what that owner is credited with.
 */
export function taskLedger(store: Store, taskId: number): TaskLedger | null {
  const t = store.task(taskId);
  if (!t) return null;
  const member = t.owner ? buildLedger(store).get(t.owner) ?? null : null;
  return { task_id: t.id, title: t.title, state: taskState(t), owner: t.owner, merged_at: t.merged_at, closed_at: t.closed_at, member };
}