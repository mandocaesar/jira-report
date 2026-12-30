#!/usr/bin/env node
/**
 * Engineer mix report — what each engineer's finished work is made of.
 *
 *   node scripts/engineer-mix-report.mjs [--boards=3816,3817] [--since=2026-01-01]
 *                                        [--states=closed,active] [--cache=FILE] [--out=DIR]
 *
 * Two views per engineer (assignee of the finished ticket):
 *
 *   1. Card type distribution — Sub-task, Task, Story, Chore, Defect, … as Jira names them.
 *   2. Contribution buckets, first match wins:
 *        Ad hoc (unplanned)     — arrived after the sprint's first day and before its planned
 *                                 end, or filed under an "[Adhoc]" bucket ticket
 *        Technical Initiatives  — "technical" in the ticket's, parent's or epic's title, or
 *                                 issue type "Technical Initiative"
 *        Product                — parent ticket is a Story
 *        Other                  — everything else (standalone tasks, defects, no Story parent)
 *
 * Ground rules (same as work-mix-report): leaf tickets only (a parent whose sub-tasks are
 * present is skipped; Epics skipped), Done only, a ticket carried across sprints counted
 * once in its last sprint, team filter from JIRA_BOARD_TEAM_MAP, 1 SP = 1 manday.
 * A sub-task created mid-sprint under a story committed on day one takes the story's
 * timing — it is planned work being broken down, not new scope.
 *
 * Outputs: engineer-mix-report.md and engineer-mix-tickets.csv in --out.
 * Raw data holds internal ticket text: keep the cache and outputs out of the repo.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';

function loadEnv(file = '.env.local') {
    try {
        for (const line of readFileSync(file, 'utf8').split('\n')) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const eq = trimmed.indexOf('=');
            if (eq === -1) continue;
            const key = trimmed.slice(0, eq).trim();
            const value = trimmed.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
            if (!process.env[key]) process.env[key] = value;
        }
    } catch { /* rely on ambient env */ }
}
loadEnv();

const args = Object.fromEntries(
    process.argv.slice(2).filter(a => a.startsWith('--'))
        .map(a => { const [k, ...v] = a.slice(2).split('='); return [k, v.length ? v.join('=') : 'true']; }),
);
const BOARDS = (args.boards ?? '3816,3817').split(',').map(Number).filter(Boolean);
const SINCE = args.since ?? '2026-01-01';
const STATES = (args.states ?? 'closed,active').split(',');
const OUT_DIR = args.out ?? '.';
const CACHE = args.cache ?? null;

const { JIRA_DOMAIN, JIRA_EMAIL, JIRA_API_TOKEN, JIRA_BOARD_TEAM_MAP } = process.env;
const boardTeamMap = new Map((JIRA_BOARD_TEAM_MAP ?? '').split(',').filter(Boolean).map(pair => {
    const [boardId, teamId] = pair.split(':');
    return [Number(boardId), teamId];
}));

// ─── Jira ──────────────────────────────────────────────────────────────────────

const FIELDS = 'summary,issuetype,status,parent,created,resolutiondate,assignee,customfield_10001,customfield_10036,customfield_10052,customfield_10020';

async function fetchRaw() {
    if (!JIRA_DOMAIN || !JIRA_EMAIL || !JIRA_API_TOKEN) {
        throw new Error('Missing JIRA_DOMAIN / JIRA_EMAIL / JIRA_API_TOKEN (checked .env.local and the environment).');
    }
    const auth = 'Basic ' + Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString('base64');
    const base = `https://${JIRA_DOMAIN}/rest/agile/1.0`;
    const jira = async endpoint => {
        const res = await fetch(base + endpoint, { headers: { Authorization: auth, Accept: 'application/json' } });
        if (!res.ok) throw new Error(`Jira ${res.status} on ${endpoint}`);
        return res.json();
    };
    const raw = { fetchedAt: new Date().toISOString(), since: SINCE, boards: {} };
    for (const boardId of BOARDS) {
        const sprints = [];
        for (let startAt = 0; ; startAt += 50) {
            const page = await jira(`/board/${boardId}/sprint?state=${STATES.join(',')}&maxResults=50&startAt=${startAt}`);
            sprints.push(...page.values);
            if (page.isLast !== false) break;
        }
        const inWindow = sprints
            .filter(s => s.startDate && Date.parse(s.startDate) >= Date.parse(SINCE))
            .sort((a, b) => Date.parse(a.startDate) - Date.parse(b.startDate));
        raw.boards[boardId] = { sprints: [] };
        for (const sprint of inWindow) {
            const issues = [];
            for (let startAt = 0; ; startAt += 100) {
                const page = await jira(`/sprint/${sprint.id}/issue?fields=${FIELDS}&expand=changelog&maxResults=100&startAt=${startAt}`);
                // Only Sprint changes matter for arrival timing; dropping the rest of the
                // changelog keeps a many-board pull small enough to cache.
                issues.push(...page.issues.map(i => ({
                    key: i.key,
                    fields: i.fields,
                    changelog: {
                        histories: (i.changelog?.histories ?? [])
                            .map(h => ({ created: h.created, items: (h.items ?? []).filter(it => it.field === 'Sprint' || it.fieldId === 'customfield_10020') }))
                            .filter(h => h.items.length),
                    },
                })));
                if (startAt + page.issues.length >= page.total || page.issues.length === 0) break;
            }
            raw.boards[boardId].sprints.push({ ...sprint, issues });
            console.log(`  board ${boardId} · ${sprint.name} (${sprint.state}): ${issues.length} issues`);
        }
    }
    return raw;
}

// ─── Rules ─────────────────────────────────────────────────────────────────────

const storyPoints = i => Number(i.fields.customfield_10036 ?? i.fields.customfield_10052 ?? 0) || 0;
const isDone = i => i.fields.status?.statusCategory?.name === 'Done';
const ADHOC_BUCKET = /\bad[- ]?hoc\b/i;
const BUCKET_PARENT = /\b(ad[- ]?hoc|placeholder)\b/i;
const TECHNICAL = /\btechnical\b/i;

function endOfFirstDay(sprint) {
    const d = new Date(sprint.startDate);
    d.setHours(23, 59, 59, 999);
    return d.getTime();
}

/** planned | during | afterEnd — see work-mix-report.mjs for the reasoning. */
function arrivalState(issue, sprint) {
    const cutoff = endOfFirstDay(sprint);
    const plannedEnd = Date.parse(sprint.endDate);
    let arrived = null;
    const created = Date.parse(issue.fields.created);
    if (created > cutoff) arrived = created;
    for (const h of issue.changelog?.histories ?? []) {
        const t = Date.parse(h.created);
        if (t <= cutoff) continue;
        for (const item of h.items ?? []) {
            if (item.field !== 'Sprint' && item.fieldId !== 'customfield_10020') continue;
            const into = (item.to ?? '').split(',').map(x => x.trim()).includes(String(sprint.id))
                || item.toString?.includes(sprint.name);
            if (into && (arrived === null || t < arrived)) arrived = t;
        }
    }
    if (arrived === null) return 'planned';
    return arrived <= plannedEnd ? 'during' : 'afterEnd';
}

function teamFilter(issues, teamId) {
    if (!teamId) return issues;
    const teamByKey = new Map();
    for (const i of issues) if (i.fields.customfield_10001?.id) teamByKey.set(i.key, i.fields.customfield_10001.id);
    return issues.filter(i => i.fields.customfield_10001?.id === teamId
        || (i.fields.parent?.key && teamByKey.get(i.fields.parent.key) === teamId));
}

export const BUCKETS = ['Ad hoc (unplanned)', 'Technical Initiatives', 'Product', 'Other'];

function analyseBoard(boardId, boardRaw, lookup, roster, teamName) {
    const seen = new Map();   // key -> { issue, first, last }
    for (const sprint of boardRaw.sprints) {
        for (const issue of teamFilter(sprint.issues, boardTeamMap.get(boardId))) {
            const entry = seen.get(issue.key);
            if (entry) { entry.issue = issue; entry.last = sprint; }
            else seen.set(issue.key, { issue, first: sprint, last: sprint });
        }
    }
    const all = [...seen.values()];
    const parentsWithSubtasks = new Set(all
        .filter(e => e.issue.fields.issuetype.subtask && e.issue.fields.parent?.key)
        .map(e => e.issue.fields.parent.key));
    const units = all.filter(e => {
        const f = e.issue.fields;
        if (f.issuetype.name === 'Epic') return false;
        if (!f.issuetype.subtask && parentsWithSubtasks.has(e.issue.key)) return false;
        return isDone(e.issue);
    });

    return units.map(({ issue, first, last }) => {
        const f = issue.fields;
        const parentKey = f.parent?.key ?? null;
        const parent = parentKey ? lookup.get(parentKey) : null;
        const parentType = f.parent?.fields?.issuetype?.name ?? parent?.fields.issuetype.name ?? '';
        const parentSummary = f.parent?.fields?.summary ?? parent?.fields.summary ?? '';
        // A sub-task's grandparent is the story's epic.
        const grandSummary = parent?.fields.parent?.fields?.summary ?? '';
        const grandKey = parent?.fields.parent?.key ?? '';

        let arrival = arrivalState(issue, first);
        const parentEntry = parentKey ? seen.get(parentKey) : null;
        if (f.issuetype.subtask && parentEntry && parentEntry.first.id === first.id
            && !BUCKET_PARENT.test(parentSummary)) {
            arrival = arrivalState(parentEntry.issue, first);
        }
        const adhocBucket = ADHOC_BUCKET.test(parentSummary) || ADHOC_BUCKET.test(f.summary ?? '');
        const unplanned = arrival === 'during';
        const technical = /technical/i.test(f.issuetype.name)
            || TECHNICAL.test(f.summary ?? '') || TECHNICAL.test(parentSummary) || TECHNICAL.test(grandSummary);
        const storyParent = parentType === 'Story';

        let bucket, why;
        if (unplanned || adhocBucket) { bucket = BUCKETS[0]; why = unplanned ? 'arrived mid-sprint' : 'under [Adhoc] bucket'; }
        else if (technical) { bucket = BUCKETS[1]; why = 'title/type says technical'; }
        else if (storyParent) { bucket = BUCKETS[2]; why = 'parent is a Story'; }
        else { bucket = BUCKETS[3]; why = parentType ? `parent is ${parentType}` : 'no parent'; }

        const accountId = f.assignee?.accountId ?? null;
        const member = accountId ? roster.get(accountId) : null;
        return {
            board: teamName,
            sprint: last.name,
            sprintState: last.state,
            key: issue.key,
            type: f.issuetype.name,
            summary: f.summary ?? '',
            parentKey: parentKey ?? '',
            parentType,
            parentSummary,
            epicKey: grandKey,
            assignee: f.assignee?.displayName ?? '(unassigned)',
            accountId,
            role: member ? (member.excluded ? 'excluded' : member.role) : (accountId ? 'not on roster' : '-'),
            sp: storyPoints(issue),
            // Month resolved (WIB); falls back to the last sprint's end when Jira has no resolution date.
            doneMonth: new Date(Date.parse(f.resolutiondate ?? last.completeDate ?? last.endDate) + 7 * 3_600_000)
                .toISOString().slice(0, 7),
            bucket,
            why,
            unplanned,
            adhocBucket,
            technical,
            storyParent,
        };
    });
}

// ─── Render ────────────────────────────────────────────────────────────────────

const sum = (xs, fn) => xs.reduce((s, x) => s + fn(x), 0);
const pct = (a, b) => (b > 0 ? (a / b) * 100 : 0);
const f0 = n => Math.round(n).toLocaleString('en-US');
const f1 = n => (Math.round(n * 10) / 10).toFixed(1);
const p0 = n => `${Math.round(n)}%`;
const mdCell = s => String(s).replace(/\|/g, '\\|');

function mdTable(headers, rows, align) {
    return [
        `| ${headers.map(mdCell).join(' | ')} |`,
        `|${align.map(a => (a === 'r' ? '---:' : ':---')).join('|')}|`,
        ...rows.map(r => `| ${r.map(mdCell).join(' | ')} |`),
    ].join('\n');
}

function byPerson(rows) {
    const m = new Map();
    for (const r of rows) {
        const k = r.accountId ?? '(unassigned)';
        if (!m.has(k)) m.set(k, { name: r.assignee, role: r.role, rows: [] });
        m.get(k).rows.push(r);
    }
    return [...m.values()].sort((a, b) => b.rows.length - a.rows.length);
}

function bucketTable(people, typeOrder) {
    const header = ['Engineer', 'Role', 'Tickets', 'SP',
        ...BUCKETS.map(b => `${b} — tickets (%)`), ...BUCKETS.map(b => `${b} — SP (%)`)];
    const align = ['l', 'l', 'r', 'r', ...BUCKETS.map(() => 'r'), ...BUCKETS.map(() => 'r')];
    const line = (name, role, rs) => {
        const n = rs.length, sp = sum(rs, r => r.sp);
        return [name, role, f0(n), f1(sp),
            ...BUCKETS.map(b => { const c = rs.filter(r => r.bucket === b).length; return c ? `${c} (${p0(pct(c, n))})` : '–'; }),
            ...BUCKETS.map(b => { const s = sum(rs.filter(r => r.bucket === b), r => r.sp); return s ? `${f1(s)} (${p0(pct(s, sp))})` : '–'; }),
        ];
    };
    const all = people.flatMap(p => p.rows);
    return mdTable(header, [...people.map(p => line(p.name, p.role, p.rows)), line('**Squad total**', '', all)], align);
}

function typeTable(people, typeOrder) {
    const header = ['Engineer', 'Tickets', ...typeOrder];
    const align = ['l', 'r', ...typeOrder.map(() => 'r')];
    const line = (name, rs) => [name, f0(rs.length),
        ...typeOrder.map(t => { const c = rs.filter(r => r.type === t).length; return c ? `${c} (${p0(pct(c, rs.length))})` : '–'; })];
    const all = people.flatMap(p => p.rows);
    return mdTable(header, [...people.map(p => line(p.name, p.rows)), line('**Squad total**', all)], align);
}

function adhocTable(people) {
    const header = ['Engineer', 'Ad hoc tickets', 'Ad hoc SP', 'Share of own tickets', 'Share of own SP', 'Share of squad ad hoc (tickets)', 'Arrived mid-sprint', 'Under [Adhoc] bucket'];
    const align = ['l', 'r', 'r', 'r', 'r', 'r', 'r', 'r'];
    const squadAdhoc = people.flatMap(p => p.rows).filter(r => r.bucket === BUCKETS[0]).length;
    const rows = people
        .map(p => ({ p, a: p.rows.filter(r => r.bucket === BUCKETS[0]) }))
        .sort((x, y) => y.a.length - x.a.length)
        .map(({ p, a }) => [p.name, f0(a.length), f1(sum(a, r => r.sp)),
            p0(pct(a.length, p.rows.length)), p0(pct(sum(a, r => r.sp), sum(p.rows, r => r.sp))),
            p0(pct(a.length, squadAdhoc)),
            f0(a.filter(r => r.unplanned).length), f0(a.filter(r => !r.unplanned).length)]);
    return mdTable(header, rows, align);
}

/** One row per person across every squad — a person working in two squads is summed. */
function ytdSection(boards) {
    // A ticket can sit on two boards whose filters overlap — count it once.
    const seenKeys = new Set();
    let shared = 0;
    const people = new Map();
    for (const b of boards) for (const r of b.rows) {
        if (seenKeys.has(r.key)) { shared++; continue; }
        seenKeys.add(r.key);
        const k = r.accountId ?? '(unassigned)';
        if (!people.has(k)) people.set(k, { name: r.assignee, roles: new Set(), rows: [] });
        const p = people.get(k);
        if (!['not on roster', '-'].includes(r.role)) p.roles.add(r.role);
        p.rows.push(r);
    }
    const months = [...new Set(boards.flatMap(b => b.rows.map(r => r.doneMonth)).filter(Boolean))].sort();
    const monthLabel = m => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'short', year: '2-digit', timeZone: 'UTC' });
    const header = ['Engineer', 'Role', 'Squads (tickets)', 'Total tickets', 'Total SP',
        'Ad hoc', 'Technical Init.', 'Product', 'Other', 'Avg tickets / month', ...months.map(monthLabel)];
    const align = ['l', 'l', 'l', 'r', 'r', 'r', 'r', 'r', 'r', 'r', ...months.map(() => 'r')];
    const line = (name, role, rs, showSquads = true) => {
        const active = months.filter(m => rs.some(r => r.doneMonth === m)).length;
        const squads = boards.map(b => [b.name, rs.filter(r => r.board === b.name).length]).filter(([, c]) => c)
            .sort((x, y) => y[1] - x[1]).map(([n, c]) => `${n} ${c}`).join(' · ');
        return [name, role, showSquads ? squads : `${boards.length} boards`,
            `**${f0(rs.length)}**`, f1(sum(rs, r => r.sp)),
            ...BUCKETS.map(bk => { const c = rs.filter(r => r.bucket === bk).length; return c ? `${c} (${p0(pct(c, rs.length))})` : '–'; }),
            f1(active ? rs.length / active : 0),
            ...months.map(m => { const c = rs.filter(r => r.doneMonth === m).length; return c ? f0(c) : '–'; })];
    };
    const list = [...people.values()].sort((a, b) => b.rows.length - a.rows.length);
    const rows = list.map(p => line(p.name, [...p.roles].join(', ') || (p.name === '(unassigned)' ? '-' : 'not on roster'), p.rows));
    rows.push(line('**All**', '', list.flatMap(p => p.rows), false));
    return ['## YTD totals per engineer (all squads combined)', '',
        'Finished tickets by the month they were resolved. "Avg tickets / month" divides by the months the person actually finished work in, so people who joined mid-year are not penalised.' +
            (shared ? ` ${shared} tickets appear on more than one board and are counted once, under the first board listed.` : ''), '',
        mdTable(header, rows, align)].join('\n');
}

function render(boards, raw) {
    const out = [];
    out.push('# Engineer mix — card types and ad hoc contribution', '');
    out.push(`Jira pulled ${new Date(raw.fetchedAt).toLocaleString('en-GB', { timeZone: 'Asia/Jakarta' })} WIB · sprints starting on/after ${SINCE} · states: ${STATES.join(', ')}.`, '');
    out.push('**Buckets (first match wins):** ',
        '1. **Ad hoc (unplanned)** — ticket arrived after the sprint\'s first day and before its planned end, or sits under an "[Adhoc]" bucket ticket. Sub-tasks broken out of a story committed on day one keep the story\'s timing.',
        '2. **Technical Initiatives** — "technical" in the ticket\'s, parent\'s or epic\'s title, or issue type Technical Initiative.',
        '3. **Product** — parent ticket is a Story.',
        '4. **Other** — anything else (standalone Task/Chore/Defect, parent not a Story).', '',
        'Unit = finished leaf ticket (sub-task, or a ticket with no sub-tasks); parents with sub-tasks and Epics skipped; carried-over tickets counted once in their last sprint. SP = mandays; early sprints with little estimation show tickets but few SP.', '');
    out.push(ytdSection(boards), '');
    for (const b of boards) {
        const people = byPerson(b.rows);
        const typeOrder = [...new Set(b.rows.map(r => r.type))]
            .sort((x, y) => b.rows.filter(r => r.type === y).length - b.rows.filter(r => r.type === x).length);
        const adhoc = b.rows.filter(r => r.bucket === BUCKETS[0]);
        out.push(`## ${b.name}`, '');
        out.push(`${f0(b.rows.length)} finished tickets, ${f1(sum(b.rows, r => r.sp))} SP across ${b.sprints} sprints. ` +
            `Ad hoc: **${f0(adhoc.length)} tickets (${p0(pct(adhoc.length, b.rows.length))})**, ${f1(sum(adhoc, r => r.sp))} SP (${p0(pct(sum(adhoc, r => r.sp), sum(b.rows, r => r.sp)))}).`, '');
        out.push('### Contribution by bucket', '', bucketTable(people), '');
        const other = b.rows.filter(r => r.bucket === BUCKETS[3]);
        const otherGroups = new Map();
        for (const r of other) {
            const k = `${r.type} under ${r.parentType || '(no parent)'}`;
            const g = otherGroups.get(k) ?? { n: 0, sp: 0 };
            g.n++; g.sp += r.sp; otherGroups.set(k, g);
        }
        out.push('### What sits in "Other"', '', mdTable(['Card type ← parent type', 'Tickets', 'SP', 'Share of Other'],
            [...otherGroups].sort((x, y) => y[1].n - x[1].n).slice(0, 10)
                .map(([k, g]) => [k, f0(g.n), f1(g.sp), p0(pct(g.n, other.length))]), ['l', 'r', 'r', 'r']), '');
        out.push('### Ad hoc contribution — who absorbs the unplanned work', '', adhocTable(people), '');
        out.push('### Card type distribution', '', typeTable(people, typeOrder), '');
    }
    return out.join('\n');
}

// ─── Main ──────────────────────────────────────────────────────────────────────

async function main() {
    let raw;
    if (CACHE && existsSync(CACHE)) {
        raw = JSON.parse(readFileSync(CACHE, 'utf8'));
        console.log(`Using cached Jira pull from ${raw.fetchedAt} (${CACHE})`);
    } else {
        console.log(`Fetching ${STATES.join('/')} sprints since ${SINCE} for boards ${BOARDS.join(', ')} …`);
        raw = await fetchRaw();
        if (CACHE) writeFileSync(CACHE, JSON.stringify(raw));
    }

    let teams = [];
    try {
        const prisma = new PrismaClient();
        teams = await prisma.team.findMany({
            where: { boardId: { in: BOARDS } },
            include: { members: { select: { accountId: true, role: true, excludeFromUtilization: true } } },
        });
        await prisma.$disconnect();
    } catch (e) {
        console.warn(`Database unavailable (${e.message.split('\n')[0]}) — roles left blank.`);
    }

    const lookup = new Map();
    for (const b of Object.values(raw.boards)) for (const s of b.sprints) for (const i of s.issues) lookup.set(i.key, i);

    const boards = BOARDS.filter(id => raw.boards[id]).map(boardId => {
        const team = teams.find(t => t.boardId === boardId);
        const roster = new Map((team?.members ?? []).map(m => [m.accountId, { role: m.role, excluded: m.excludeFromUtilization }]));
        const name = team?.name ?? `Board ${boardId}`;
        return { name, sprints: raw.boards[boardId].sprints.length, rows: analyseBoard(boardId, raw.boards[boardId], lookup, roster, name) };
    });

    mkdirSync(OUT_DIR, { recursive: true });
    const md = render(boards, raw);
    writeFileSync(join(OUT_DIR, 'engineer-mix-report.md'), md);
    const cols = ['board', 'sprint', 'sprintState', 'assignee', 'role', 'key', 'type', 'summary', 'parentKey', 'parentType', 'parentSummary', 'epicKey', 'sp', 'bucket', 'why', 'unplanned', 'adhocBucket', 'technical', 'storyParent'];
    const cell = v => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    writeFileSync(join(OUT_DIR, 'engineer-mix-tickets.csv'),
        [cols.join(','), ...boards.flatMap(b => b.rows).map(r => cols.map(c => cell(r[c] ?? '')).join(','))].join('\n'));
    console.log('\n' + md);
    console.log(`\nWrote engineer-mix-report.md and engineer-mix-tickets.csv to ${OUT_DIR}`);
}

main().catch(err => { console.error(err); process.exit(1); });
