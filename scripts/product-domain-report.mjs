#!/usr/bin/env node
/**
 * Product Domain report — tickets per squad by Product Domain (3.1, 3.2 …) and by epic.
 *
 *   node scripts/product-domain-report.mjs [--boards=3816,3817,3819,3820,3821]
 *                                          [--since=2026-01-01] [--states=closed,active]
 *                                          [--topEpics=15] [--cache=FILE] [--out=DIR]
 *
 * Same table shape as the Rovo summary, with the gap that made 75–80% of Rovo's
 * cards "untagged" closed: Product Domain (customfield_10759) is set on Stories,
 * Tasks and Chores but rarely on their Sub-tasks and Tests, so a ticket with no
 * domain of its own takes its parent's, then its epic's. Only what is still blank
 * after that is reported as untagged.
 *
 * Counting rules:
 *   - every ticket in the squad's sprints in the window, counted once even if it
 *     was carried across sprints; Epics are containers and are not counted;
 *     Dropped / Cancelled tickets are excluded
 *   - a ticket tagged with several domains is counted under its first one (the
 *     number of multi-domain tickets is reported)
 *   - team filtering mirrors JIRA_BOARD_TEAM_MAP where a board has one
 *
 * Outputs product-domain-report.md and product-domain-tickets.csv (every ticket,
 * its own and resolved domain, and where the domain came from).
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';

function loadEnv(file = '.env.local') {
    try {
        for (const line of readFileSync(file, 'utf8').split('\n')) {
            const t = line.trim();
            if (!t || t.startsWith('#')) continue;
            const eq = t.indexOf('=');
            if (eq === -1) continue;
            const key = t.slice(0, eq).trim();
            if (!process.env[key]) process.env[key] = t.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
        }
    } catch { /* rely on the ambient environment */ }
}
loadEnv();

const args = Object.fromEntries(process.argv.slice(2).filter(a => a.startsWith('--'))
    .map(a => { const [k, ...v] = a.slice(2).split('='); return [k, v.length ? v.join('=') : 'true']; }));
const BOARDS = (args.boards ?? '3816,3817,3819,3820,3821').split(',').map(Number).filter(Boolean);
const SINCE = args.since ?? '2026-01-01';
const STATES = (args.states ?? 'closed,active').split(',');
const OUT_DIR = args.out ?? '.';
const CACHE = args.cache ?? null;

const DOMAIN_FIELD = 'customfield_10759';
const EXCLUDED_STATUS = /^(dropped|cancel+ed|won'?t do|duplicate)$/i;

const { JIRA_DOMAIN, JIRA_EMAIL, JIRA_API_TOKEN, JIRA_BOARD_TEAM_MAP } = process.env;
const AUTH = 'Basic ' + Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString('base64');
const teamMap = new Map((JIRA_BOARD_TEAM_MAP ?? '').split(',').filter(Boolean).map(p => { const [b, t] = p.split(':'); return [Number(b), t]; }));

async function get(path) {
    const res = await fetch(`https://${JIRA_DOMAIN}${path}`, { headers: { Authorization: AUTH, Accept: 'application/json' } });
    if (!res.ok) throw new Error(`Jira ${res.status} on ${path}`);
    return res.json();
}
async function jql(query, fields) {
    const out = [];
    let token;
    do {
        const res = await fetch(`https://${JIRA_DOMAIN}/rest/api/3/search/jql`, {
            method: 'POST',
            headers: { Authorization: AUTH, Accept: 'application/json', 'Content-Type': 'application/json' },
            body: JSON.stringify({ jql: query, fields, maxResults: 100, ...(token ? { nextPageToken: token } : {}) }),
        });
        if (!res.ok) throw new Error(`Jira search ${res.status}: ${(await res.text()).slice(0, 200)}`);
        const j = await res.json();
        out.push(...j.issues);
        token = j.nextPageToken;
    } while (token);
    return out;
}

const FIELDS = ['summary', 'issuetype', 'status', 'parent', DOMAIN_FIELD, 'customfield_10001'];

async function fetchRaw() {
    const raw = { fetchedAt: new Date().toISOString(), boards: {}, parents: {} };
    for (const boardId of BOARDS) {
        const sprints = [];
        for (let startAt = 0; ; startAt += 50) {
            const page = await get(`/rest/agile/1.0/board/${boardId}/sprint?state=${STATES.join(',')}&maxResults=50&startAt=${startAt}`);
            sprints.push(...page.values);
            if (page.isLast !== false) break;
        }
        const inWindow = sprints.filter(s => s.startDate && Date.parse(s.startDate) >= Date.parse(SINCE));
        raw.boards[boardId] = { sprints: [] };
        for (const sprint of inWindow) {
            const issues = [];
            for (let startAt = 0; ; startAt += 100) {
                const page = await get(`/rest/agile/1.0/sprint/${sprint.id}/issue?fields=${FIELDS.join(',')}&maxResults=100&startAt=${startAt}`);
                issues.push(...page.issues);
                if (startAt + page.issues.length >= page.total || page.issues.length === 0) break;
            }
            raw.boards[boardId].sprints.push({ id: sprint.id, name: sprint.name, state: sprint.state, issues });
            console.log(`  board ${boardId} · ${sprint.name}: ${issues.length}`);
        }
    }
    // Parents and epics that never sat in a sprint themselves, two levels up.
    const known = new Map();
    for (const b of Object.values(raw.boards)) for (const s of b.sprints) for (const i of s.issues) known.set(i.key, i);
    for (let level = 0; level < 2; level++) {
        const missing = [...new Set([...known.values()].map(i => i.fields.parent?.key).filter(k => k && !known.has(k)))];
        for (let i = 0; i < missing.length; i += 100) {
            for (const p of await jql(`key in (${missing.slice(i, i + 100).join(',')})`, FIELDS)) {
                known.set(p.key, p);
                raw.parents[p.key] = p;
            }
        }
    }
    return raw;
}

const domainOf = issue => {
    const v = issue?.fields?.[DOMAIN_FIELD];
    if (!v) return [];
    return (Array.isArray(v) ? v : [v]).map(x => x.value ?? String(x)).filter(Boolean);
};
const pct = (a, b) => (b ? (100 * a) / b : 0);
/** "3.1 Digital Payments" -> "Product 3.1"; anything without a number prefix stays as is. */
const groupOf = domain => {
    const m = domain.match(/^(\d+\.\d+)\b/);
    return m ? `Product ${m[1]}` : domain;
};
const TOP_EPICS = Number(args.topEpics ?? 15);
const p1 = n => `${(Math.round(n * 10) / 10).toFixed(1)}%`;

async function main() {
    let raw;
    if (CACHE && existsSync(CACHE)) {
        raw = JSON.parse(readFileSync(CACHE, 'utf8'));
        console.log(`Using cached pull from ${raw.fetchedAt}`);
    } else {
        console.log(`Fetching ${STATES.join('+')} sprints since ${SINCE} for boards ${BOARDS.join(', ')} …`);
        raw = await fetchRaw();
        if (CACHE) writeFileSync(CACHE, JSON.stringify(raw));
    }

    const prisma = new PrismaClient();
    const teams = await prisma.team.findMany({ where: { boardId: { in: BOARDS } }, select: { boardId: true, name: true } });
    await prisma.$disconnect();
    const squadName = id => teams.find(t => t.boardId === id)?.name ?? `Board ${id}`;

    const lookup = new Map(Object.entries(raw.parents));
    for (const b of Object.values(raw.boards)) for (const s of b.sprints) for (const i of s.issues) lookup.set(i.key, i);

    const epicOf = issue => {
        let cur = issue;
        for (let depth = 0; depth < 3 && cur; depth++) {
            if (cur.fields.issuetype?.name === 'Epic') return cur;
            cur = cur.fields.parent?.key ? (lookup.get(cur.fields.parent.key) ?? { key: cur.fields.parent.key, fields: { summary: cur.fields.parent.fields?.summary ?? '', issuetype: cur.fields.parent.fields?.issuetype } }) : null;
        }
        return null;
    };
    /** Own domain, else the nearest ancestor's — parent, then grandparent (usually the epic). */
    const resolveDomain = issue => {
        const own = domainOf(issue);
        if (own.length) return { domains: own, source: 'own' };
        let cur = issue;
        for (let depth = 0; depth < 3; depth++) {
            const pk = cur.fields.parent?.key;
            if (!pk) break;
            cur = lookup.get(pk);
            if (!cur) break;
            const d = domainOf(cur);
            if (d.length) return { domains: d, source: cur.fields.issuetype?.name === 'Epic' ? 'epic' : 'parent' };
        }
        return { domains: [], source: 'none' };
    };

    const rows = [];
    for (const boardId of BOARDS) {
        const b = raw.boards[boardId];
        if (!b) continue;
        const teamId = teamMap.get(boardId);
        const seen = new Map();
        for (const s of b.sprints) {
            const teamByKey = new Map(s.issues.filter(i => i.fields.customfield_10001?.id).map(i => [i.key, i.fields.customfield_10001.id]));
            for (const i of s.issues) {
                if (teamId && !(i.fields.customfield_10001?.id === teamId || (i.fields.parent?.key && teamByKey.get(i.fields.parent.key) === teamId))) continue;
                seen.set(i.key, { i, sprint: s.name });
            }
        }
        for (const { i, sprint } of seen.values()) {
            if (i.fields.issuetype?.name === 'Epic') continue;
            if (EXCLUDED_STATUS.test(i.fields.status?.name ?? '')) continue;
            const { domains, source } = resolveDomain(i);
            const epic = epicOf(i);
            rows.push({
                squad: squadName(boardId), boardId, sprint, key: i.key, type: i.fields.issuetype?.name ?? '',
                status: i.fields.status?.name ?? '', done: i.fields.status?.statusCategory?.name === 'Done',
                summary: i.fields.summary ?? '',
                ownDomain: domainOf(i).join('; '), domain: domains[0] ?? 'Untagged', group: groupOf(domains[0] ?? 'Untagged'), multi: domains.length > 1, domainSource: source,
                epicKey: epic?.key ?? '', epic: epic ? (epic.fields.summary ?? '') : '(no epic)',
            });
        }
    }

    // ── Render ──
    const domains = [...new Set(rows.map(r => r.domain))].sort((a, x) => (a === 'Untagged') - (x === 'Untagged') || a.localeCompare(x, 'en', { numeric: true }));
    const squads = [...new Set(rows.map(r => r.squad))];
    const out = [];
    const table = (headers, body, align) => [
        `| ${headers.join(' | ')} |`, `|${align.map(a => (a === 'r' ? '---:' : ':---')).join('|')}|`, ...body.map(r => `| ${r.join(' | ')} |`),
    ].join('\n');

    out.push('# Product Domain report', '');
    out.push(`${STATES.join(' + ')} sprints since ${SINCE} · ${rows.length.toLocaleString('en-US')} tickets · epics, dropped and cancelled tickets excluded.`, '');

    const cell = (n, total) => (n ? `${n.toLocaleString('en-US')} (${p1(pct(n, total))})` : '–');
    const groups = [...new Set(rows.map(r => r.group))].sort((a, x) => (a === 'Untagged') - (x === 'Untagged') || a.localeCompare(x, 'en', { numeric: true }));
    const squadTable = (cols, keyOf) => {
        const body = squads.map(sq => {
            const rs = rows.filter(r => r.squad === sq);
            return [`**${sq}**`, ...cols.map(c => cell(rs.filter(r => keyOf(r) === c).length, rs.length)), rs.length.toLocaleString('en-US')];
        });
        body.push(['**Total**', ...cols.map(c => cell(rows.filter(r => keyOf(r) === c).length, rows.length)), `**${rows.length.toLocaleString('en-US')}**`]);
        return table(['Squad', ...cols, 'Total'], body, ['l', ...cols.map(() => 'r'), 'r']);
    };

    // 1. Squad × product group (the Rovo view), tickets with % of the squad
    out.push('## 1. Tickets by squad and product (3.1, 3.2 …)', '');
    out.push('Each cell: tickets (share of the squad\'s tickets). A sub-task or test without a Product Domain takes its parent\'s, then its epic\'s; "Untagged" is what is still blank after that.', '');
    out.push(squadTable(groups, r => r.group), '');

    // 1b. Same, by individual Product Domain
    out.push('## 1b. Tickets by squad and Product Domain (detail)', '');
    out.push(squadTable(domains, r => r.domain), '');

    // 2. Domain share of the whole
    out.push('## 2. Share of all tickets by Product Domain', '');
    out.push(table(['Product Domain', 'Tickets', '% of all', 'Done', 'Squads'],
        domains.map(d => {
            const rs = rows.filter(r => r.domain === d);
            return [d, rs.length.toLocaleString('en-US'), p1(pct(rs.length, rows.length)), p1(pct(rs.filter(r => r.done).length, rs.length)), [...new Set(rs.map(r => r.squad))].join(', ')];
        }), ['l', 'r', 'r', 'r', 'l']), '');

    // 3. By epic within each squad
    out.push('## 3. By epic', '');
    out.push(`Per squad, the ${TOP_EPICS} largest epics by ticket count (every epic is in product-domain-tickets.csv). Share is of the squad's tickets; "within domain" is of that Product Domain's tickets in the squad.`, '');
    for (const sq of squads) {
        const rs = rows.filter(r => r.squad === sq);
        const groups = new Map();
        for (const r of rs) {
            const k = r.epicKey || '(no epic)';
            if (!groups.has(k)) groups.set(k, { key: r.epicKey, name: r.epic, domain: r.domain, n: 0, done: 0, domains: new Map() });
            const g = groups.get(k);
            g.n++;
            if (r.done) g.done++;
            g.domains.set(r.domain, (g.domains.get(r.domain) ?? 0) + 1);
        }
        const domainTotals = new Map(domains.map(d => [d, rs.filter(r => r.domain === d).length]));
        out.push(`### ${sq} — ${rs.length.toLocaleString('en-US')} tickets, ${groups.size} epics`, '');
        const sorted = [...groups.values()].sort((a, x) => x.n - a.n);
        const shown = sorted.slice(0, TOP_EPICS);
        const rest = sorted.slice(TOP_EPICS);
        const restN = rest.reduce((a, g) => a + g.n, 0);
        out.push(table(['Epic', 'Product Domain', 'Tickets', '% of squad', 'Within domain', 'Done'],
            [...shown.map(g => {
                const main = [...g.domains.entries()].sort((a, x) => x[1] - a[1])[0][0];
                const label = g.key ? `${g.key} ${g.name.replace(/\|/g, '/').slice(0, 80)}` : '(no epic)';
                return [label, main, g.n.toLocaleString('en-US'), p1(pct(g.n, rs.length)), p1(pct(g.domains.get(main), domainTotals.get(main))), p1(pct(g.done, g.n))];
            }), ...(rest.length ? [[`*${rest.length} other epics*`, '', restN.toLocaleString('en-US'), p1(pct(restN, rs.length)), '', '']] : [])],
            ['l', 'l', 'r', 'r', 'r', 'r']), '');
    }

    // 4. Tagging quality
    const src = s => rows.filter(r => r.domainSource === s).length;
    out.push('## 4. Tagging coverage', '');
    out.push(table(['Domain came from', 'Tickets', '%'],
        [['The ticket itself', src('own'), p1(pct(src('own'), rows.length))],
            ['Its parent', src('parent'), p1(pct(src('parent'), rows.length))],
            ['Its epic', src('epic'), p1(pct(src('epic'), rows.length))],
            ['Still untagged', src('none'), p1(pct(src('none'), rows.length))]].map(r => [r[0], r[1].toLocaleString('en-US'), r[2]]),
        ['l', 'r', 'r']), '');
    const multi = rows.filter(r => r.multi).length;
    if (multi) out.push(`${multi} tickets carry more than one domain; each is counted under its first.`, '');

    mkdirSync(OUT_DIR, { recursive: true });
    const md = out.join('\n');
    writeFileSync(join(OUT_DIR, 'product-domain-report.md'), md);
    const cols = ['squad', 'sprint', 'key', 'type', 'status', 'group', 'domain', 'domainSource', 'ownDomain', 'epicKey', 'epic', 'summary'];
    const csv = v => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    writeFileSync(join(OUT_DIR, 'product-domain-tickets.csv'), [cols.join(','), ...rows.map(r => cols.map(c => csv(r[c] ?? '')).join(','))].join('\n'));
    console.log('\n' + md);
    console.log(`\nWrote product-domain-report.md and product-domain-tickets.csv to ${OUT_DIR}`);
}

main().catch(err => { console.error(err); process.exit(1); });
