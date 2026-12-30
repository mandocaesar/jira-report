import { apiSuccess, apiError } from '@/lib/api-helpers';
import { createJiraClient } from '@/lib/jira-client';
import { getSprintFactsBatch } from '@/lib/sprint-facts';
import { SprintVelocityEntry, SprintVelocityData } from '@/types';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

// The commitment math used to live here as a private copy of
// lib/sprint-performance-metrics.computeVelocity. The two had already drifted —
// this copy excluded mid-sprint additions from each category's committed total
// while the shared one did not — so the same Trends tab could show two different
// definitions of "committed". There is now one implementation, behind
// getSprintFacts, which also shares its Jira fetch with the history route.

export async function GET(request: Request) {
    try {
        const { searchParams } = new URL(request.url);
        const boardId = searchParams.get('boardId');
        const countParam = searchParams.get('count') || '8';
        const refresh = searchParams.get('refresh') === 'true';

        if (!boardId) {
            return apiError('Missing boardId', 400);
        }

        const bId = parseInt(boardId, 10);
        const count = Math.min(parseInt(countParam, 10) || 8, 20);

        const client = createJiraClient();
        const allSprints = await client.getSprints(bId);

        // Most-recent N closed/active sprints, oldest-first for display
        const eligible = allSprints
            .filter(s => (s.state === 'closed' || s.state === 'active') && s.startDate)
            .sort((a, b) => new Date(b.startDate).getTime() - new Date(a.startDate).getTime())
            .slice(0, count)
            .reverse();

        const facts = await getSprintFactsBatch(eligible, bId, { refresh });
        const rawEntries = facts.map(f => f.velocity);

        // Deltas are relative to the previous sprint, so they belong here rather
        // than in the per-sprint (and cached) facts.
        const entries: SprintVelocityEntry[] = rawEntries.map((e, i) => ({
            ...e,
            committedDelta: i === 0 ? null : e.committedPoints - rawEntries[i - 1].committedPoints,
            actualDelta: i === 0 ? null : e.actualPoints - rawEntries[i - 1].actualPoints,
        }));

        const data: SprintVelocityData = { boardId: bId, sprints: entries };
        return apiSuccess(data);

    } catch (error) {
        console.error('[velocity] Route error:', error);
        return apiError(error instanceof Error ? error.message : 'Failed to compute sprint velocity', 500);
    }
}
