// One computation per sprint, shared by every history-shaped route.
//
// The Trends tab asks two routes (/api/sprint-performance/history and
// /api/planning/sprint-velocity) for the same N sprints. Each used to fetch every
// sprint's issues-with-changelog from Jira and compute its own numbers, so one
// tab load cost two full passes over the same data (~9.5s each on 8 sprints).
//
// A closed sprint's numbers can never change, so its facts are computed once and
// stored in SprintSnapshot. Whichever route asks first pays Jira; everyone after
// reads the database. Active sprints are always recomputed.

import { Sprint, SprintVelocityEntry } from '@/types';
import { createJiraClient } from './jira-client';
import { loadSprintCapacity } from './capacity-engine';
import { computeAssignment, computeBufferReport } from './sprint-assignment';
import { computeVelocity, calculateSprintKPIs } from './sprint-performance-metrics';
import { getSnapshot, saveSnapshot } from './snapshot';

export interface SprintHistoryRow {
    sprintId: number;
    name: string;
    state: string;
    startDate: string;
    endDate: string;
    workingDays: number;
    committedPoints: number;
    actualPoints: number;
    addedMidSprint: number;
    commitmentAccuracy: number;
    theoreticalMandays: number;
    assignedAtStart: number;
    /** Roster-only trio — same basis as theoreticalMandays/assignedAtStart. */
    deliveredMandays: number;
    deliveredFromCommitted: number;
    addedDuringSprint: number;
    utilization: number;
    completionRate: number;
    avgCycleTime: number | null;
    totalIssues: number;
    completedIssues: number;
    memberCount: number;
}

export interface SprintFacts {
    historyRow: SprintHistoryRow;
    /** Deltas are relative to the neighbouring sprint, so they are added by the caller. */
    velocity: Omit<SprintVelocityEntry, 'committedDelta' | 'actualDelta'>;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

async function computeSprintFacts(sprint: Sprint, boardId: number, fallbackMemberCount: number): Promise<SprintFacts> {
    const jiraClient = createJiraClient();
    const issues = await jiraClient.getSprintIssuesWithChangelog(sprint.id, boardId);

    const velocity = computeVelocity(sprint, issues);
    const kpis = calculateSprintKPIs(issues);

    const [loaded, assignment] = await Promise.all([
        loadSprintCapacity(sprint, { boardId }),
        Promise.resolve(computeAssignment(sprint, issues)),
    ]);
    const capacityDays = loaded?.capacity ?? null;
    const buffer = capacityDays ? computeBufferReport(capacityDays, assignment) : null;

    const theoreticalMandays = buffer?.theoreticalMandays ?? 0;
    const assignedAtStart = buffer?.assignedAtStart ?? 0;
    const utilization = theoreticalMandays > 0
        ? Math.round((assignedAtStart / theoreticalMandays) * 1000) / 10
        : 0;

    return {
        historyRow: {
            sprintId: sprint.id,
            name: sprint.name,
            state: sprint.state,
            startDate: sprint.startDate,
            endDate: sprint.endDate,
            workingDays: capacityDays?.sprintWorkingDays ?? 0,
            committedPoints: velocity.committedPoints,
            actualPoints: velocity.actualPoints,
            addedMidSprint: velocity.addedMidSprintPoints,
            commitmentAccuracy: velocity.commitmentAccuracy,
            theoreticalMandays: round1(theoreticalMandays),
            assignedAtStart: round1(assignedAtStart),
            deliveredMandays: round1(buffer?.delivered ?? 0),
            deliveredFromCommitted: round1(buffer?.deliveredFromCommitted ?? 0),
            addedDuringSprint: round1(buffer?.addedDuringSprint ?? 0),
            utilization,
            completionRate: kpis.completionRate,
            avgCycleTime: kpis.avgCycleTime,
            totalIssues: issues.length,
            completedIssues: issues.filter(i => i.fields.status?.statusCategory?.name === 'Done').length,
            memberCount: capacityDays?.members.length ?? fallbackMemberCount,
        },
        velocity,
    };
}

/**
 * Facts for one sprint, from the snapshot when the sprint is closed.
 *
 * `refresh` recomputes and overwrites. A snapshot write failure is logged inside
 * saveSnapshot and never breaks the response.
 */
export async function getSprintFacts(
    sprint: Sprint,
    boardId: number,
    options: { refresh?: boolean; fallbackMemberCount?: number } = {},
): Promise<SprintFacts> {
    const closed = sprint.state === 'closed';

    if (closed && !options.refresh) {
        const hit = await getSnapshot<SprintFacts>(boardId, sprint.id, 'sprint-facts');
        // A snapshot written before deliveredMandays existed would render blank
        // tiles rather than an error, so treat a payload missing the newer fields
        // as a miss and recompute it.
        if (hit && hit.payload?.historyRow?.deliveredMandays !== undefined) return hit.payload;
    }

    const facts = await computeSprintFacts(sprint, boardId, options.fallbackMemberCount ?? 0);
    if (closed) await saveSnapshot(boardId, sprint.id, 'sprint-facts', facts);
    return facts;
}

/**
 * Facts for many sprints, chunked so a 12-sprint request doesn't open 12
 * simultaneous Jira connections. Sprints that fail are dropped, not fatal.
 */
export async function getSprintFactsBatch(
    sprints: Sprint[],
    boardId: number,
    options: { refresh?: boolean; fallbackMemberCount?: number; chunkSize?: number } = {},
): Promise<SprintFacts[]> {
    const chunkSize = options.chunkSize ?? 3;
    const out: SprintFacts[] = [];
    for (let i = 0; i < sprints.length; i += chunkSize) {
        const chunk = sprints.slice(i, i + chunkSize);
        const results = await Promise.all(chunk.map(async sprint => {
            try {
                return await getSprintFacts(sprint, boardId, options);
            } catch (err) {
                console.warn(`Failed to compute facts for sprint ${sprint.id}:`, err);
                return null;
            }
        }));
        out.push(...results.filter((r): r is SprintFacts => r !== null));
    }
    return out;
}
