import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { apiSuccess, apiError } from '@/lib/api-helpers';
import { createJiraClient } from '@/lib/jira-client';
import { getSprintFactsBatch } from '@/lib/sprint-facts';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  try {
    const url = new URL(request.url);
    const boardId = parseInt(url.searchParams.get('boardId') || '');
    const maxSprints = parseInt(url.searchParams.get('maxSprints') || '10');
    const refresh = url.searchParams.get('refresh') === 'true';

    if (isNaN(boardId)) {
      return apiError('boardId is required', 400);
    }

    // Only used when a sprint has no capacity record to count members from.
    let fallbackMemberCount = 0;
    if (prisma) {
      const team = await prisma.team.findUnique({
        where: { boardId },
        include: { members: true },
      });
      fallbackMemberCount = team?.members.length ?? 0;
    }

    const jiraClient = createJiraClient();
    const allSprints = await jiraClient.getSprints(boardId);

    // Closed sprints, most recent first
    const closedSprints = allSprints
      .filter(s => s.state === 'closed' && s.startDate && s.endDate)
      .sort((a, b) => new Date(b.startDate).getTime() - new Date(a.startDate).getTime())
      .slice(0, maxSprints);

    // Shared with /api/planning/sprint-velocity — closed sprints come from the
    // SprintSnapshot cache, so whichever route runs first pays Jira and the
    // other reads the database.
    const facts = await getSprintFactsBatch(closedSprints, boardId, { refresh, fallbackMemberCount });
    const history = facts.map(f => f.historyRow);

    return apiSuccess({ history }, {
      headers: { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' },
    });
  } catch (error) {
    console.error('Error in sprint history API:', error);
    return apiError(error instanceof Error ? error.message : 'Failed to fetch sprint history', 500);
  }
}
