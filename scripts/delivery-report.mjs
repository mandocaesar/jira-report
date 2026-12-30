#!/usr/bin/env node
/**
 * Delivery report — committed vs delivered mandays for the last N closed sprints.
 *
 *   node scripts/delivery-report.mjs [--boards=3816,3817] [--last=10] [--out=DIR]
 *
 * Uses the app's own committed-at-start rule (lib/em-report.ts → computeVelocity:
 * in the sprint by end of day one) with three corrections the app does not make yet:
 *   - leaf tickets only: a parent whose SP is the roll-up of its sub-tasks is skipped,
 *     so points are not counted twice
 *   - a ticket moved to the next sprint at close is carried over, not delivered, even
 *     if it was finished later
 *   - tickets assigned to the EM (excludeFromUtilization) are left out
 *
 * Delivery % = delivered ÷ committed at start (the EM report's productivity score).
 * Completion % = delivered ÷ final scope (committed + added mid-sprint).
 * QA = roster role 'qa' from the database; falls back to QA_NAMES when it is down.
 */

import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
try {
    for (const line of readFileSync(join(root, '.env.local'), 'utf8').split('\n')) {
        const t = line.trim(); if (!t || t.startsWith('#')) continue;
        const eq = t.indexOf('='); if (eq === -1) continue;
        const k = t.slice(0, eq).trim();
        if (!process.env[k]) process.env[k] = t.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
    }
} catch { /* ambient env */ }

const args = Object.fromEntries(process.argv.slice(2).filter(a => a.startsWith('--'))
    .map(a => { const [k, ...v] = a.slice(2).split('='); return [k, v.length ? v.join('=') : 'true']; }));
const BOARDS = (args.boards ?? '3816,3817').split(',').map(Number).filter(Boolean);
const LAST = Number(args.last ?? 10);
const SINCE = args.since ?? null;   // e.g. 2026-01-01: every closed sprint from then (overrides --last)
const OUT_DIR = args.out ?? '.';
const QA_NAMES = new Set(['Fahmi Alim', 'Kelvin Nathanael Witarsa', 'Fadillah Rizky', 'Mochammad Khemal Hafiz']);
const EM_NAMES = new Set(['Armanda Caesario Cornelis']);

const require = createRequire(join(root, 'package.json'));
const jiti = require('jiti').createJiti(root + '/', { alias: { '@': root } });
const { createJiraClient } = await jiti.import(join(root, 'lib/jira-client.ts'));
const { computeEmReport } = await jiti.import(join(root, 'lib/em-report.ts'));
const { getStoryPoints } = await jiti.import(join(root, 'lib/issue-helpers.ts'));
const log = console.log; console.log = () => {};   // jira-client logs every fetch

// Roster roles from the DB when it is up.
const qaIds = new Set(), emIds = new Set(), teamNames = new Map();
try {
    const { PrismaClient } = require('@prisma/client');
    const prisma = new PrismaClient();
    const teams = await prisma.team.findMany({ where: { boardId: { in: BOARDS } }, include: { members: true } });
    for (const t of teams) {
        teamNames.set(t.boardId, t.name);
        for (const m of t.members) { if (m.role === 'qa') qaIds.add(m.accountId); if (m.excludeFromUtilization) emIds.add(m.accountId); }
    }
    await prisma.$disconnect();
} catch { console.error('Database unavailable — QA/EM identified by name.'); }

const isDone = i => i.fields.status?.statusCategory?.name === 'Done';
const isQa = i => qaIds.has(i.fields.assignee?.accountId) || QA_NAMES.has(i.fields.assignee?.displayName);
const isEm = i => emIds.has(i.fields.assignee?.accountId) || EM_NAMES.has(i.fields.assignee?.displayName);

function leaves(issues) {
    const kidSp = new Map();
    for (const i of issues) if (i.fields.issuetype.subtask && i.fields.parent) {
        kidSp.set(i.fields.parent.key, (kidSp.get(i.fields.parent.key) ?? 0) + getStoryPoints(i));
    }
    return issues.filter(i => i.fields.issuetype.name !== 'Epic' && !(kidSp.get(i.key) > 0) && !isEm(i));
}

/** Moved on to a later sprint when this one closed (Jira writes "X" → "X, Y" at close). */
function carriedAtClose(issue, sprint) {
    if (!sprint.completeDate) return false;
    const close = Date.parse(sprint.completeDate);
    const ids = s => (s ?? '').split(',').map(x => x.trim()).filter(Boolean);
    return (issue.changelog?.histories ?? []).some(h => Math.abs(Date.parse(h.created) - close) < 6 * 3600e3
        && h.items.some(it => it.field === 'Sprint' && ids(it.from).includes(String(sprint.id))
            && ids(it.to).some(x => x !== String(sprint.id))));
}

function measure(sprint, issues) {
    const lf = leaves(issues);
    const roleMap = new Map(lf.filter(i => i.fields.assignee).map(i => [i.fields.assignee.accountId, isQa(i) ? 'qa' : 'engineer']));
    const em = computeEmReport(sprint, lf, roleMap, { engineer: 0, qa: 0 });
    const byRole = {};
    for (const r of em.rows) {
        const mine = lf.filter(i => (isQa(i) ? 'qa' : 'engineer') === r.role);
        const delivered = mine.filter(i => isDone(i) && !carriedAtClose(i, sprint)).reduce((s, i) => s + getStoryPoints(i), 0);
        const carry = mine.filter(i => !isDone(i) || carriedAtClose(i, sprint)).reduce((s, i) => s + getStoryPoints(i), 0);
        byRole[r.role] = { committed: r.committedStart, final: r.committedFinal, delivered, carry };
    }
    const sum = k => byRole.engineer[k] + byRole.qa[k];
    byRole.total = { committed: sum('committed'), final: sum('final'), delivered: sum('delivered'), carry: sum('carry') };
    return byRole;
}

const pct = (a, b) => (b > 0 ? `${Math.round((a / b) * 1000) / 10}%` : '–');
const n = x => String(Math.round(x * 100) / 100);
const short = name => name.replace(/^.*Sprint\s*/i, 'S');

const jira = createJiraClient();
/** Every sprint on the board. jira-client's getSprints reads only the first page of 50. */
async function allSprints(boardId) {
    const auth = 'Basic ' + Buffer.from(`${process.env.JIRA_EMAIL}:${process.env.JIRA_API_TOKEN}`).toString('base64');
    const list = [];
    for (let startAt = 0; ; startAt += 50) {
        const res = await fetch(`https://${process.env.JIRA_DOMAIN}/rest/agile/1.0/board/${boardId}/sprint?maxResults=50&startAt=${startAt}`,
            { headers: { Authorization: auth, Accept: 'application/json' } });
        if (!res.ok) throw new Error(`Jira ${res.status} listing sprints for board ${boardId}`);
        const page = await res.json();
        list.push(...page.values);
        if (page.isLast !== false || page.values.length === 0) break;
    }
    return list;
}
const SCOPE = SINCE ? `every closed sprint since ${SINCE}` : `last ${LAST} closed sprints`;
const out = ['# Delivery report — ' + SCOPE, '',
    `Jira pulled ${new Date().toLocaleString('en-GB', { timeZone: 'Asia/Jakarta' })} WIB. Mandays = story points.`, '',
    '**Delivery %** = delivered ÷ committed at sprint start (EM report productivity). **Completion %** = delivered ÷ final scope (committed + added mid-sprint). Leaf tickets only (no parent/sub-task double count); a ticket moved to the next sprint at close counts as carry-over; EM-assigned tickets excluded.', ''];
const csv = [['squad', 'sprint', 'start', 'end', 'role', 'committed', 'final', 'delivered', 'carry', 'deliveryPct', 'completionPct'].join(',')];

for (const boardId of BOARDS) {
    const allClosed = (await allSprints(boardId)).filter(s => s.state === 'closed' && s.startDate)
        .sort((a, b) => a.startDate.localeCompare(b.startDate));
    const closed = SINCE ? allClosed.filter(s => s.startDate >= SINCE) : allClosed.slice(-LAST);
    const rows = [];
    for (const s of closed) {
        const raw = await jira.getSprint(s.id);
        // Jira keeps the start date the sprint was given, which can be the planned day
        // even when it was really started later (FT S24: dated 30 Nov, started 1 Dec after
        // S23 closed). That would push the whole day-one plan into "added mid-sprint".
        // Jira does not expose the activation time, but a sprint cannot really have
        // started before the previous one closed — measure from then when it is later.
        const prev = allClosed[allClosed.findIndex(x => x.id === s.id) - 1];
        const realStart = prev?.completeDate && Date.parse(prev.completeDate) > Date.parse(raw.startDate) ? prev.completeDate : null;
        const sprint = realStart ? { ...raw, startDate: realStart, plannedStart: raw.startDate } : raw;
        if (realStart) console.error(`  ${raw.name}: dated ${raw.startDate.slice(0, 16)}Z, previous sprint closed ${realStart.slice(0, 16)}Z — measuring from then`);
        rows.push({ sprint, m: measure(sprint, await jira.getSprintIssuesWithChangelog(s.id, boardId)) });
        log(`  ${sprint.name}`);
    }
    const name = teamNames.get(boardId) ?? (closed.at(-1)?.name.split(/\s*-?\s*Sprint/)[0] || `Board ${boardId}`);
    const tot = role => ['committed', 'final', 'delivered', 'carry'].reduce((o, k) => ({ ...o, [k]: rows.reduce((s, r) => s + r.m[role][k], 0) }), {});
    const line = (label, m) => [label, n(m.engineer.committed), n(m.engineer.delivered), pct(m.engineer.delivered, m.engineer.committed),
        n(m.qa.committed), n(m.qa.delivered), pct(m.qa.delivered, m.qa.committed),
        `${n(m.total.committed)} > ${n(m.total.final)}`, n(m.total.delivered), `**${pct(m.total.delivered, m.total.committed)}**`,
        pct(m.total.delivered, m.total.final), n(m.total.carry)];
    out.push(`## ${name}`, '',
        '| Sprint | Eng committed | Eng delivered | Eng delivery % | QA committed | QA delivered | QA delivery % | Squad committed > final | Squad delivered | Squad delivery % | Squad completion % | Carry over |',
        '|:---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
        ...rows.map(r => `| ${line(`${short(r.sprint.name)} (${r.sprint.startDate.slice(5, 10)})`, r.m).join(' | ')} |`),
        `| ${line(`**${rows.length}-sprint total**`, { engineer: tot('engineer'), qa: tot('qa'), total: tot('total') }).join(' | ')} |`, '');
    const pcts = rows.map(r => r.m.total.committed ? r.m.total.delivered / r.m.total.committed * 100 : 0);
    out.push(`Delivery % range ${Math.round(Math.min(...pcts))}–${Math.round(Math.max(...pcts))}%; ${pcts.filter(p => p >= 100).length} of ${rows.length} sprints delivered at least what was committed at start.`, '');
    for (const r of rows) for (const role of ['engineer', 'qa', 'total']) {
        const m = r.m[role];
        csv.push([name, r.sprint.name, r.sprint.startDate.slice(0, 10), r.sprint.endDate.slice(0, 10), role, m.committed, m.final, m.delivered, m.carry,
            m.committed ? (m.delivered / m.committed * 100).toFixed(1) : '', m.final ? (m.delivered / m.final * 100).toFixed(1) : ''].join(','));
    }
}

mkdirSync(OUT_DIR, { recursive: true });
const base = args.name ?? 'delivery-report';
writeFileSync(join(OUT_DIR, `${base}.md`), out.join('\n'));
writeFileSync(join(OUT_DIR, `${base}.csv`), csv.join('\n'));
log('\n' + out.join('\n'));
