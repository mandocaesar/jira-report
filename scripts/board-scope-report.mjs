#!/usr/bin/env node
/**
 * Board scope report — mid-sprint additions and keyword counts across every squad.
 *
 *   node scripts/board-scope-report.mjs [--sprints=6] [--keywords=Support,DRP,SIT] [--out=DIR]
 *
 * Two questions, one pass over the data:
 *
 *   1. How much work gets added after a sprint starts — average and max per sprint,
 *      per board.
 *   2. How many Story / Task / Chore issues mention "Support", "DRP" or "SIT".
 *
 * Both are measured over the last N *closed* sprints of each board (default 6);
 * open sprints are excluded because their numbers are still moving.
 *
 * The added-mid-sprint rule is the same one the app uses
 * (lib/sprint-performance-metrics.ts analyzeIssueChangelog): an issue counts as
 * added if it was created after the sprint's first day, or if its Sprint field
 * changed to include this sprint after that point. Team filtering mirrors
 * JIRA_BOARD_TEAM_MAP so the numbers line up with the dashboard.
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';

// ─── Config ────────────────────────────────────────────────────────────────────

function loadEnv(file = '.env.local') {
    try {
        for (const line of readFileSync(file, 'utf8').split('\n')) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const eq = trimmed.indexOf('=');          // split on the FIRST '=' only:
            if (eq === -1) continue;                  // API tokens contain '=' themselves
            const key = trimmed.slice(0, eq).trim();
            // Values may be quoted ("postgresql://…"); strip one matching pair.
            const value = trimmed.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
            if (!process.env[key]) process.env[key] = value;
        }
    } catch { /* no .env.local — rely on the ambient environment */ }
}
loadEnv();

const args = Object.fromEntries(
    process.argv.slice(2)
        .filter(a => a.startsWith('--'))
        .map(a => { const [k, v] = a.slice(2).split('='); return [k, v ?? 'true']; }),
);

const SPRINT_COUNT = parseInt(args.sprints ?? '6', 10);
const KEYWORDS = (args.keywords ?? 'Support,DRP,SIT').split(',').map(k => k.trim()).filter(Boolean);
const OUT_DIR = args.out ?? '.';
// Story / Task / Chore as asked. Sub-task and Sub-Chore are reported separately
// under "other types" rather than folded in, so nothing is silently merged.
const PRIMARY_TYPES = ['Story', 'Task', 'Chore'];
const CONCURRENCY = 3;

const { JIRA_DOMAIN, JIRA_EMAIL, JIRA_API_TOKEN, JIRA_BOARD_TEAM_MAP } = process.env;
if (!JIRA_DOMAIN || !JIRA_EMAIL || !JIRA_API_TOKEN) {
    console.error('Missing JIRA_DOMAIN / JIRA_EMAIL / JIRA_API_TOKEN (checked .env.local and the environment).');
    process.exit(1);
}

const AUTH = 'Basic ' + Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString('base64');
const BASE = `https://${JIRA_DOMAIN}/rest/agile/1.0`;

const boardTeamMap = new Map(
    (JIRA_BOARD_TEAM_MAP ?? '').split(',').filter(Boolean).map(pair => {
        const [boardId, teamId] = pair.split(':');
        return [parseInt(boardId, 10), teamId];
    }),
);

// ─── Jira ──────────────────────────────────────────────────────────────────────

async function jira(endpoint) {
    const res = await fetch(`${BASE}${endpoint}`, {
        headers: { Authorization: AUTH, Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`Jira ${res.status} on ${endpoint}: ${(await res.text()).slice(0, 200)}`);
    return res.json();
}

async function getClosedSprints(boardId, limit) {
    const all = [];
    let startAt = 0;
    for (;;) {
        const page = await jira(`/board/${boardId}/sprint?state=closed&maxResults=50&startAt=${startAt}`);
        all.push(...(page.values ?? []));
        if (page.isLast !== false) break;
        startAt += 50;
    }
    return all
        .filter(s => s.startDate && s.endDate)
        .sort((a, b) => new Date(b.startDate) - new Date(a.startDate))
        .slice(0, limit);
}

async function getSprintIssues(sprintId, boardId) {
    const fields = 'summary,issuetype,status,parent,created,customfield_10001,customfield_10036,customfield_10052';
    const { issues = [] } = await jira(`/sprint/${sprintId}/issue?fields=${fields}&expand=changelog&maxResults=1000`);

    const teamId = boardTeamMap.get(boardId);
    if (!teamId) return issues;

    // Same two-pass filter the app uses: direct team match, or a sub-task whose
    // parent belongs to the team.
    const teamByKey = new Map();
    for (const i of issues) {
        const t = i.fields['customfield_10001'];
        if (t?.id) teamByKey.set(i.key, t.id);
    }
    return issues.filter(i => {
        if (i.fields['customfield_10001']?.id === teamId) return true;
        const parentKey = i.fields.parent?.key;
        return parentKey ? teamByKey.get(parentKey) === teamId : false;
    });
}

// ─── Analysis ──────────────────────────────────────────────────────────────────

const SPRINT_FIELD = 'customfield_10020';

/** Mirrors analyzeIssueChangelog: created after day one, or moved into the sprint later. */
function isAddedMidSprint(issue, sprint, startDayEnd) {
    if (issue.fields.created && Date.parse(issue.fields.created) > startDayEnd) return true;
    for (const h of issue.changelog?.histories ?? []) {
        if (Date.parse(h.created) <= startDayEnd) continue;
        for (const item of h.items ?? []) {
            if (item.field !== 'Sprint' && item.fieldId !== SPRINT_FIELD) continue;
            const toIds = (item.to ?? '').split(',').map(s => s.trim());
            if (toIds.includes(String(sprint.id))) return true;
            if (item.toString?.includes(sprint.name)) return true;
        }
    }
    return false;
}

function storyPoints(issue) {
    const f = issue.fields;
    return Number(f.customfield_10036 ?? f.customfield_10052 ?? 0) || 0;
}

/** Whole-word match. "SIT" must not fire on "visit", "sitemap" or "situation". */
const keywordPatterns = KEYWORDS.map(k => ({
    keyword: k,
    re: new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i'),
}));

function endOfFirstDay(sprint) {
    const d = new Date(sprint.startDate);
    d.setHours(23, 59, 59, 999);
    return d.getTime();
}

async function mapLimit(items, limit, fn) {
    const out = [];
    for (let i = 0; i < items.length; i += limit) {
        out.push(...await Promise.all(items.slice(i, i + limit).map(fn)));
    }
    return out;
}

async function analyseBoard(team) {
    const { boardId, name } = team;
    const sprints = await getClosedSprints(boardId, SPRINT_COUNT);
    if (sprints.length === 0) {
        return { name, boardId, sprints: 0, perSprint: [], keywords: newKeywordTally(), skipped: 'no closed sprints' };
    }

    const keywords = newKeywordTally();
    const perSprint = [];

    await mapLimit(sprints, CONCURRENCY, async sprint => {
        let issues;
        try {
            issues = await getSprintIssues(sprint.id, boardId);
        } catch (err) {
            console.warn(`  ! ${name} sprint ${sprint.id}: ${err.message}`);
            return;
        }
        const startDayEnd = endOfFirstDay(sprint);

        let addedCount = 0, addedPoints = 0;
        for (const issue of issues) {
            if (isAddedMidSprint(issue, sprint, startDayEnd)) {
                addedCount += 1;
                addedPoints += storyPoints(issue);
            }
            tallyKeywords(keywords, issue);
        }

        perSprint.push({
            sprintId: sprint.id,
            name: sprint.name,
            startDate: sprint.startDate,
            totalIssues: issues.length,
            addedCount,
            addedPoints: Math.round(addedPoints * 10) / 10,
        });
    });

    perSprint.sort((a, b) => new Date(a.startDate) - new Date(b.startDate));
    return { name, boardId, sprints: perSprint.length, perSprint, keywords };
}

function newKeywordTally() {
    const tally = {};
    for (const { keyword } of keywordPatterns) {
        tally[keyword] = { total: 0, byType: {}, otherTypes: {} };
    }
    return tally;
}

function tallyKeywords(tally, issue) {
    const summary = issue.fields.summary ?? '';
    const type = issue.fields.issuetype?.name ?? 'Unknown';
    for (const { keyword, re } of keywordPatterns) {
        if (!re.test(summary)) continue;
        const bucket = tally[keyword];
        bucket.total += 1;
        if (PRIMARY_TYPES.includes(type)) {
            bucket.byType[type] = (bucket.byType[type] ?? 0) + 1;
        } else {
            bucket.otherTypes[type] = (bucket.otherTypes[type] ?? 0) + 1;
        }
    }
}

// ─── Presentation ──────────────────────────────────────────────────────────────

const avg = xs => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);
const n1 = x => (Math.round(x * 10) / 10).toFixed(1);

function renderTable(rows, columns) {
    const widths = columns.map(c =>
        Math.max(c.header.length, ...rows.map(r => String(c.value(r)).length)));
    const line = (cells, pad = ' ') =>
        '| ' + cells.map((c, i) => (columns[i].align === 'right'
            ? String(c).padStart(widths[i], pad)
            : String(c).padEnd(widths[i], pad))).join(' | ') + ' |';
    return [
        line(columns.map(c => c.header)),
        '|' + widths.map((w, i) => (columns[i].align === 'right' ? '-'.repeat(w + 1) + ':' : ':' + '-'.repeat(w + 1))).join('|') + '|',
        ...rows.map(r => line(columns.map(c => c.value(r)))),
    ].join('\n');
}

function buildReport(results) {
    const active = results.filter(r => r.sprints > 0);

    const scopeRows = active.map(r => {
        const counts = r.perSprint.map(s => s.addedCount);
        const points = r.perSprint.map(s => s.addedPoints);
        const peak = r.perSprint.reduce((a, b) => (b.addedCount > a.addedCount ? b : a), r.perSprint[0]);
        const totalIssues = r.perSprint.reduce((s, x) => s + x.totalIssues, 0);
        const totalAdded = counts.reduce((s, x) => s + x, 0);
        return {
            name: r.name,
            boardId: r.boardId,
            sprints: r.sprints,
            avgAdded: avg(counts),
            maxAdded: Math.max(...counts),
            maxSprint: peak.name,
            avgAddedSp: avg(points),
            maxAddedSp: Math.max(...points),
            sharePct: totalIssues ? (totalAdded / totalIssues) * 100 : 0,
        };
    }).sort((a, b) => b.avgAdded - a.avgAdded);

    const keywordRows = [];
    for (const r of active) {
        for (const keyword of KEYWORDS) {
            const k = r.keywords[keyword];
            if (k.total === 0) continue;
            keywordRows.push({
                name: r.name,
                keyword,
                story: k.byType.Story ?? 0,
                task: k.byType.Task ?? 0,
                chore: k.byType.Chore ?? 0,
                other: Object.values(k.otherTypes).reduce((s, x) => s + x, 0),
                otherDetail: Object.entries(k.otherTypes).sort((a, b) => b[1] - a[1])
                    .map(([t, c]) => `${t} ${c}`).join(', ') || '—',
                total: k.total,
            });
        }
    }
    keywordRows.sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));

    const keywordTotals = KEYWORDS.map(keyword => {
        const rows = keywordRows.filter(r => r.keyword === keyword);
        return {
            keyword,
            story: rows.reduce((s, r) => s + r.story, 0),
            task: rows.reduce((s, r) => s + r.task, 0),
            chore: rows.reduce((s, r) => s + r.chore, 0),
            other: rows.reduce((s, r) => s + r.other, 0),
            total: rows.reduce((s, r) => s + r.total, 0),
            boards: rows.length,
        };
    });

    return { scopeRows, keywordRows, keywordTotals, active };
}

// ─── Main ──────────────────────────────────────────────────────────────────────

async function main() {
    const prisma = new PrismaClient();
    const teams = await prisma.team.findMany({
        where: { isActive: true },
        select: { name: true, boardId: true },
        orderBy: { name: 'asc' },
    });
    await prisma.$disconnect();

    if (teams.length === 0) {
        console.error('No active squads in the database — nothing to report on.');
        process.exit(1);
    }

    console.log(`Scanning ${teams.length} boards × last ${SPRINT_COUNT} closed sprints …\n`);
    const results = [];
    for (const team of teams) {
        process.stdout.write(`  ${team.name} (board ${team.boardId}) … `);
        try {
            const r = await analyseBoard(team);
            results.push(r);
            console.log(r.sprints ? `${r.sprints} sprints` : 'no closed sprints');
        } catch (err) {
            console.log(`failed: ${err.message}`);
            results.push({ name: team.name, boardId: team.boardId, sprints: 0, perSprint: [], keywords: newKeywordTally(), skipped: err.message });
        }
    }

    const { scopeRows, keywordRows, keywordTotals, active } = buildReport(results);

    const out = [];
    out.push('# Board scope report');
    out.push('');
    out.push(`Generated ${new Date().toISOString().slice(0, 10)} · last **${SPRINT_COUNT} closed sprints** per board · ${active.length} of ${teams.length} boards had data.`);
    out.push('');
    out.push('## 1. Work added after sprint start');
    out.push('');
    out.push('Counted per sprint, then averaged. "Added" means created after the sprint\'s first day, or moved into the sprint after it started — the same rule the dashboard uses.');
    out.push('');
    out.push(renderTable(scopeRows, [
        { header: 'Squad', value: r => r.name },
        { header: 'Board', value: r => r.boardId, align: 'right' },
        { header: 'Sprints', value: r => r.sprints, align: 'right' },
        { header: 'Avg added', value: r => n1(r.avgAdded), align: 'right' },
        { header: 'Max added', value: r => r.maxAdded, align: 'right' },
        { header: 'Worst sprint', value: r => r.maxSprint },
        { header: 'Avg SP', value: r => n1(r.avgAddedSp), align: 'right' },
        { header: 'Max SP', value: r => n1(r.maxAddedSp), align: 'right' },
        { header: '% of sprint', value: r => n1(r.sharePct) + '%', align: 'right' },
    ]));
    out.push('');
    if (scopeRows.length) {
        const allAvg = avg(scopeRows.map(r => r.avgAdded));
        const worst = scopeRows.reduce((a, b) => (b.maxAdded > a.maxAdded ? b : a));
        out.push(`**Across all boards:** ${n1(allAvg)} issues added per sprint on average; the single worst sprint was ${worst.maxSprint} (${worst.name}) at ${worst.maxAdded}.`);
        out.push('');
    }

    out.push(`## 2. Issues mentioning ${KEYWORDS.map(k => `"${k}"`).join(', ')}`);
    out.push('');
    out.push('Whole-word, case-insensitive match on the issue summary — so "SIT" does not match "visit" or "sitemap". Types outside Story / Task / Chore are listed separately rather than folded in.');
    out.push('');
    out.push('### Totals');
    out.push('');
    out.push(renderTable(keywordTotals, [
        { header: 'Keyword', value: r => r.keyword },
        { header: 'Story', value: r => r.story, align: 'right' },
        { header: 'Task', value: r => r.task, align: 'right' },
        { header: 'Chore', value: r => r.chore, align: 'right' },
        { header: 'Other types', value: r => r.other, align: 'right' },
        { header: 'Total', value: r => r.total, align: 'right' },
        { header: 'Boards', value: r => r.boards, align: 'right' },
    ]));
    out.push('');
    out.push('### By squad');
    out.push('');
    out.push(keywordRows.length
        ? renderTable(keywordRows, [
            { header: 'Squad', value: r => r.name },
            { header: 'Keyword', value: r => r.keyword },
            { header: 'Story', value: r => r.story, align: 'right' },
            { header: 'Task', value: r => r.task, align: 'right' },
            { header: 'Chore', value: r => r.chore, align: 'right' },
            { header: 'Other', value: r => r.otherDetail },
            { header: 'Total', value: r => r.total, align: 'right' },
        ])
        : '_No issues matched._');
    out.push('');

    const skipped = results.filter(r => r.skipped);
    if (skipped.length) {
        out.push('## Boards with no data');
        out.push('');
        for (const s of skipped) out.push(`- **${s.name}** (board ${s.boardId}) — ${s.skipped}`);
        out.push('');
    }

    const markdown = out.join('\n');
    console.log('\n' + markdown);

    mkdirSync(OUT_DIR, { recursive: true });
    const mdPath = join(OUT_DIR, 'board-scope-report.md');
    writeFileSync(mdPath, markdown);

    const csvPath = join(OUT_DIR, 'board-scope-sprints.csv');
    const csvRows = [['squad', 'boardId', 'sprintId', 'sprint', 'startDate', 'totalIssues', 'addedCount', 'addedPoints']];
    for (const r of active) {
        for (const s of r.perSprint) {
            csvRows.push([r.name, r.boardId, s.sprintId, s.name, s.startDate.slice(0, 10), s.totalIssues, s.addedCount, s.addedPoints]);
        }
    }
    writeFileSync(csvPath, csvRows.map(row =>
        row.map(c => (/[",\n]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : c)).join(',')).join('\n'));

    console.log(`\nWrote ${mdPath} and ${csvPath}`);
}

main().catch(err => { console.error(err); process.exit(1); });
