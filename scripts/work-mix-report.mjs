#!/usr/bin/env node
/**
 * Work-mix report — what kinds of work a squad actually delivers.
 *
 *   node scripts/work-mix-report.mjs [--boards=3816,3817] [--since=2026-01-01]
 *                                    [--cache=FILE] [--out=DIR]
 *
 * The dashboard's own Work Type bar classifies by issue type alone, so a Sub-Chore
 * titled "[Support] SIT POJK" counts as "Product". This report reads the work
 * itself — the team's own summary tags, keywords, labels and parent tickets — and
 * sorts every finished piece of work into seven types:
 *
 *   Feature development · Testing & QA (SIT/UAT) · Production support & BAU ·
 *   Incidents, defects & rework · Release, deployment & DRP ·
 *   Tech improvement & maintenance · Analysis, docs & coordination
 *
 * Ground rules, so the numbers survive scrutiny:
 *   - Ambiguous work defaults to Feature development. Every non-development share
 *     is therefore a lower bound.
 *   - The unit of work is a leaf ticket: a sub-task, or a ticket with no sub-tasks
 *     in the window. A parent whose sub-tasks are present is skipped, so effort is
 *     never counted twice. Epics are containers and are skipped.
 *   - Only finished (Done) work in closed sprints counts. A ticket carried across
 *     sprints is counted once, in the last sprint it appeared in.
 *   - Effort is story points, which this project treats as mandays (1 SP = 1 MD).
 *   - Team filtering mirrors JIRA_BOARD_TEAM_MAP, so totals reconcile with the app.
 *
 * Outputs (written to --out, default "."): work-mix-report.md, work-mix-report.html,
 * and work-mix-issues.csv — every classified ticket with the rule that placed it,
 * so any number in the report can be traced back to tickets.
 *
 * --cache=FILE reuses a previous raw Jira pull (written there on first run). Raw
 * data contains internal ticket text: keep it, and the outputs, out of the repo.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';

// ─── Config ────────────────────────────────────────────────────────────────────

function loadEnv(file = '.env.local') {
    try {
        for (const line of readFileSync(file, 'utf8').split('\n')) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const eq = trimmed.indexOf('=');               // first '=' only: tokens contain '='
            if (eq === -1) continue;
            const key = trimmed.slice(0, eq).trim();
            const value = trimmed.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
            if (!process.env[key]) process.env[key] = value;
        }
    } catch { /* no .env.local — rely on the ambient environment */ }
}
loadEnv();

const args = Object.fromEntries(
    process.argv.slice(2).filter(a => a.startsWith('--'))
        .map(a => { const [k, ...v] = a.slice(2).split('='); return [k, v.length ? v.join('=') : 'true']; }),
);
const BOARDS = (args.boards ?? '3816,3817').split(',').map(Number).filter(Boolean);
const SINCE = args.since ?? '2026-01-01';
const OUT_DIR = args.out ?? '.';
const CACHE = args.cache ?? null;

const { JIRA_DOMAIN, JIRA_EMAIL, JIRA_API_TOKEN, JIRA_BOARD_TEAM_MAP } = process.env;
const boardTeamMap = new Map((JIRA_BOARD_TEAM_MAP ?? '').split(',').filter(Boolean).map(pair => {
    const [boardId, teamId] = pair.split(':');
    return [Number(boardId), teamId];
}));

// ─── Classifier ────────────────────────────────────────────────────────────────
//
// Evidence, strongest first:
//   1. An issue type that is unambiguous on its own (Defect, Bug, Incident)
//   2. The team's own leading tags — "[SIT]", "[Support]", "Emergency -", "Adhoc:" —
//      and strong keywords anywhere (SIT, UAT, DRP, JSM, RCA …). When a generic tag
//      names the verb and a keyword names the object, the object wins: "[Support]
//      SIT POJK" is SIT work, "[Ad Hoc] Package Deploy" is a deployment.
//   3. Test / QA-Task type — QA's own tickets are testing work
//   4. Weak keywords, only on chore-typed work and only at the start ("Support
//      Upgrade SOA" on a Sub-Chore; "…to support X" in a story is a feature)
//   5. The team's own labels (BAU, Operational_Support, Technical_Improvement …)
//   6. The parent ticket, by the same rules — "Analyse log" under "[Support] …"
//   7. Feature development
//
// Rules were tuned against ~150 hand-checked tickets from both boards. Notable
// traps they avoid: "check status" and "release lock amount" are feature terms
// here; "RD" is a release document; a developer's unit/integration tests are
// development; "[Development]" / "[Business Initiative]" tags are taken at their word.

export const CATEGORIES = [
    'Feature development',
    'Testing & QA (SIT/UAT)',
    'Production support & BAU',
    'Incidents, defects & rework',
    'Release, deployment & DRP',
    'Tech improvement & maintenance',
    'Analysis, docs & coordination',
];
const DEV = CATEGORIES[0];

const DEFECT_TYPES = new Set(['defect', 'defects', 'bug', 'incident']);
const TEST_TYPES = new Set(['test', 'qa-task']);
const CHORE_TYPES = new Set(['sub-chore', 'chore', 'ad hoc', 'qa-task', 'test']);

// Precedence = array order: reactive work first, then the object of the work
// before the generic verb.
const RULES = [
    {
        cat: 'Incidents, defects & rework',
        tag: /\b(incident|insiden|emergency|hot ?fix|defects?|bugs?|rca|(sit|uat) (finding|feedback)s?|finding)\b/i,
        strong: /\b(incident|insiden|emergency|hot ?fix|rca|root cause|(sit|uat) (finding|feedback|bug|defect)s?|fixing (sit|uat)|uat findings)\b/i,
        weak: null,
        labels: ['incident'],
    },
    {
        cat: 'Release, deployment & DRP',
        tag: /\b(drp|drc|release|deploy\w*|go[- ]?live|rd|ccb|cutover)\b/i,
        strong: /\b(drp|disaster recovery|drc|fail ?over|switch ?over|deploy\w*|release (document|note|package|tag|plan)s?|emergency release|rd|ccb|argo ?cd|gitlab|ci ?\/ ?cd|pipeline|helm|ingress|httproute|kubernetes|k8s|cut ?over|go[- ]?live)\b/i,
        weak: null,
        labels: ['httproute-migration'],
    },
    {
        cat: 'Testing & QA (SIT/UAT)',
        tag: /\b(sit|uat|qa|regression|performance testing|load test\w*|test execution|test cases?)\b/i,
        strong: /\b(sit|uat|regression|load test\w*|stress test\w*|performance test\w*|pen ?test\w*|test ?cases?|test scenarios?|test execution|re-?sit)\b/i,
        weak: null,
        labels: ['qa-mw', 'qa-core'],
    },
    {
        cat: 'Production support & BAU',
        tag: /\b(support|ad[- ]?hoc|jsm|bau|ops|operational|request|investigat\w*)\b/i,
        strong: /\b(ad[- ]?hoc|jsm|ticket-\d+|production support|prod support|data (patch|fix|request)|(patch|fix\w*) data)\b/i,
        weak: /^(support|investigat\w*|troubleshoot\w*|monitor\w*|check(ing)? (data|log|transaction)s?)\b/i,
        labels: ['bau', 'operational_support', 'adhoc', 'ad-hoc'],
    },
    {
        cat: 'Tech improvement & maintenance',
        tag: /\b(tech|technical initiatives?|technical improvement|tech initiatives?|tech debt|maintenance|refactor\w*|upgrade|clean ?up|sonar\w*|security|vulnerab\w*|vapt|performance)\b/i,
        strong: /\b(tech ?debt|dead ?code|stale branch\w*|sonar ?qube|sonar|vulnerab\w*|vapt|unit tests? (coverage|\d+ ?%)|coverage|clean ?up unused|refactor\w*)\b/i,
        weak: /^(upgrade|refactor\w*|clean ?up|optimi[sz]\w*|create unit tests?|unit tests?)\b/i,
        labels: ['technical_improvement', 'maintenance', 'tech-debt', 'dead-code', 'performance'],
    },
    {
        cat: 'Analysis, docs & coordination',
        tag: /\b(spike|research|analysis|analisis|analisa|assessment|documentation|docs|tsd|api contract|handover|learning|training|onboarding|knowledge|activity|plan|planning|exploration|review|design)\b/i,
        strong: /\b(spike|gap analysis|impact analysis|technical analysis|sprint \d+ analysis|analysis sprint \d+|wbs|tsd|api contract|handover|hand-over|knowledge transfer|transfer knowledge|newbie guide|readme|sequence ?diagram|sprint planning|sprint grooming|sprint review|grooming|jira creation|sharing session|documentation|document tsd|onboarding|training)\b/i,
        weak: /^(analy[sz]\w*|analisis|analisa|research|assess\w*|review|document\w*|explore|exploration|study|learning|training|onboarding)\b/i,
        labels: [],
    },
];

// An activity tag that names the work AS development: the team said so. Discipline
// tags (BE, FE, MW, DB, CORE) say who, not what, and are ignored.
const DEV_TAG = /\b(development|business initiative|feature|enhancement|implementation)\b/i;

const rank = hit => (hit.cat === DEV ? -1 : RULES.findIndex(r => r.cat === hit.cat));
const stripClone = s => s.replace(/^\s*clone\s*[-–:]\s*/i, '');

/** Every leading "[tag]", "(tag)", "Tag -", "Tag:" off the front of a summary. */
function extractTags(summary) {
    let rest = stripClone(summary ?? '');
    const tags = [];
    for (let guard = 0; guard < 6; guard++) {
        const bracket = rest.match(/^\s*[[(]([^\])]{1,70})[\])]\s*[-–:|]?\s*/);
        if (bracket) { tags.push(...bracket[1].split(/\s*[|/]\s*/)); rest = rest.slice(bracket[0].length); continue; }
        const prefix = rest.match(/^\s*([A-Za-z][A-Za-z0-9 &]{1,28}?)\s*(?:\s[-–|]\s|:\s)/);
        if (prefix) { tags.push(prefix[1]); rest = rest.slice(prefix[0].length); continue; }
        break;
    }
    return { tags: tags.map(t => t.trim()).filter(Boolean), rest };
}

function firstMatch(field, text) {
    for (const r of RULES) {
        if (r[field] && r[field].test(text)) return { cat: r.cat, why: `${field} "${text.match(r[field])[0]}"` };
    }
    return null;
}

function byTags(tags, isTestType) {
    const reactive = tags.some(t => RULES.slice(0, 3).some(r => r.tag.test(t)));
    if (!isTestType && !reactive) {
        const devTag = tags.find(t => DEV_TAG.test(t));
        if (devTag) return { cat: DEV, why: `tag "${devTag}"` };
    }
    for (const r of RULES) {
        const hit = tags.find(t => r.tag.test(t));
        if (hit) return { cat: r.cat, why: `tag "${hit}"` };
    }
    return null;
}

function byLabels(labels) {
    const lower = (labels ?? []).map(l => l.toLowerCase());
    for (const r of RULES) {
        const hit = r.labels.find(l => lower.includes(l));
        if (hit) return { cat: r.cat, why: `label ${hit}` };
    }
    return null;
}

function classifyOwn(issue) {
    const typeName = issue.fields.issuetype?.name ?? '';
    const type = typeName.toLowerCase();
    const summary = issue.fields.summary ?? '';

    if (DEFECT_TYPES.has(type)) return { cat: 'Incidents, defects & rework', why: `type ${typeName}` };

    const { tags, rest } = extractTags(summary);
    const tagHit = byTags(tags, TEST_TYPES.has(type));
    const strongHit = firstMatch('strong', summary);
    let hit = tagHit && strongHit ? (rank(strongHit) < rank(tagHit) ? strongHit : tagHit) : (tagHit ?? strongHit);

    // QA's own tickets are testing work whatever else they mention — only reactive
    // work (an incident, a release) outranks that.
    const testingRank = rank({ cat: 'Testing & QA (SIT/UAT)' });
    if (TEST_TYPES.has(type) && (!hit || rank(hit) > testingRank)) {
        hit = { cat: 'Testing & QA (SIT/UAT)', why: `type ${typeName}${hit ? ` over ${hit.why}` : ''}` };
    }
    if (hit) return hit;

    if (type === 'ad hoc') return { cat: 'Production support & BAU', why: 'type Ad Hoc' };
    if (CHORE_TYPES.has(type)) {
        const weakHit = firstMatch('weak', rest.trim());
        if (weakHit) return weakHit;
    }
    return byLabels(issue.fields.labels);
}

export function classify(issue, lookup) {
    const own = classifyOwn(issue);
    if (own) return { ...own, source: 'own' };

    const parentKey = issue.fields.parent?.key;
    if (parentKey) {
        const parent = lookup.get(parentKey) ?? {
            fields: {
                summary: issue.fields.parent?.fields?.summary ?? '',
                issuetype: issue.fields.parent?.fields?.issuetype ?? {},
                labels: [],
            },
        };
        const inherited = classifyOwn(parent);
        if (inherited) return { ...inherited, why: `parent ${inherited.why}`, source: 'parent' };
    }
    return { cat: DEV, why: 'default', source: 'default' };
}

/** The dashboard's own type-only view (lib/issue-helpers.ts categorizeIssueType). */
function appCategory(typeName) {
    const t = typeName.toLowerCase();
    if (t.includes('technical') || t === 'chore') return 'Technical Initiatives';
    if (t === 'incident' || t === 'bug' || t === 'defect') return 'Incident';
    return 'Product';
}

// ─── Jira ──────────────────────────────────────────────────────────────────────

const FIELDS = 'summary,issuetype,status,parent,labels,created,assignee,timespent,customfield_10001,customfield_10036,customfield_10052,customfield_10020';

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
            const page = await jira(`/board/${boardId}/sprint?state=closed&maxResults=50&startAt=${startAt}`);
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
                issues.push(...page.issues);
                if (startAt + page.issues.length >= page.total || page.issues.length === 0) break;
            }
            raw.boards[boardId].sprints.push({ ...sprint, issues });
            console.log(`  board ${boardId} · ${sprint.name}: ${issues.length} issues`);
        }
    }
    return raw;
}

// ─── Analysis ──────────────────────────────────────────────────────────────────

function pct(a, b) { return b > 0 ? (a / b) * 100 : 0; }

/** A sprint counts only if at least this share of its finished tickets carry story points. */
const MIN_POINTED_SHARE = 60;

const storyPoints = i => Number(i.fields.customfield_10036 ?? i.fields.customfield_10052 ?? 0) || 0;
const isDone = i => i.fields.status?.statusCategory?.name === 'Done';

function endOfFirstDay(sprint) {
    const d = new Date(sprint.startDate);
    d.setHours(23, 59, 59, 999);
    return d.getTime();
}

/**
 * When a ticket entered a sprint, relative to that sprint:
 *   planned  — in the sprint by the end of its first day
 *   during   — arrived while the sprint was running (created after day one, or moved in)
 *   afterEnd — arrived after the planned end; usually work logged at close, not scope
 * (The dashboard's analyzeIssueChangelog has no upper bound and counts afterEnd as added.)
 */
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
    if (arrived === null) return { state: 'planned', at: null };
    return { state: arrived <= plannedEnd ? 'during' : 'afterEnd', at: arrived };
}

// A parent that is a capacity reservation rather than a commitment — "[Adhoc] Payment
// Collection Sprint 5", "[Placeholder - SIT Support] FICT". Work filed under it arrived
// when it was filed, so its children keep their own timing.
const BUCKET_PARENT = /\b(ad[- ]?hoc|placeholder)\b/i;

const DAY_MS = 86_400_000;

// SIT is matched as a whole word ("visit", "sitemap" don't count). "SIT support"
// in either order, a few words apart: "Support SIT", "[SIT Support cont.]",
// "[Support] SIT Core", "support execution and troubleshooting during SIT".
const SIT_RE = /\bsit\b/i;
const SIT_SUPPORT_RE = /\bsupport\w*\b(?:\W+\w+){0,5}?\W+sit\b|\bsit\b(?:\W+\w+){0,3}?\W+support\w*\b/i;

function teamFilter(issues, teamId) {
    if (!teamId) return issues;
    const teamByKey = new Map();
    for (const i of issues) if (i.fields.customfield_10001?.id) teamByKey.set(i.key, i.fields.customfield_10001.id);
    return issues.filter(i => i.fields.customfield_10001?.id === teamId
        || (i.fields.parent?.key && teamByKey.get(i.fields.parent.key) === teamId));
}

function sprintLabel(name) {
    const m = name.match(/(\d+)\s*$/);
    return m ? `S${m[1]}` : name.slice(-6);
}

function analyseBoard(boardId, boardRaw, lookup, roster, teamName) {
    const closed = boardRaw.sprints.filter(s => s.state === 'closed');
    const seen = new Map();   // key -> { issue, first, last }
    for (const sprint of closed) {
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

    const rows = units.map(({ issue, first, last }) => {
        const c = classify(issue, lookup);
        const accountId = issue.fields.assignee?.accountId;
        const member = accountId ? roster.get(accountId) : null;
        return {
            board: teamName,
            boardId,
            sprint: last.name,
            sprintLabel: sprintLabel(last.name),
            sprintStart: last.startDate,
            key: issue.key,
            type: issue.fields.issuetype.name,
            summary: issue.fields.summary,
            category: c.cat,
            rule: c.why,
            source: c.source,
            sp: storyPoints(issue),
            hours: (issue.fields.timespent ?? 0) / 3600,
            ...(() => {
                // A sub-task created on day 3 under a story that was committed on day 1 is
                // the team breaking planned work down, not new scope — over half of all
                // leaf-level "arrivals" are exactly that. So a sub-task takes its parent's
                // arrival when the parent was in the same sprint, unless the parent is a
                // bucket (ad hoc / placeholder), where each child is its own arrival.
                let arrival = arrivalState(issue, first);
                const parentEntry = issue.fields.parent?.key ? seen.get(issue.fields.parent.key) : null;
                if (issue.fields.issuetype.subtask && parentEntry && parentEntry.first.id === first.id
                    && !BUCKET_PARENT.test(parentEntry.issue.fields.summary ?? '')) {
                    arrival = arrivalState(parentEntry.issue, first);
                }
                return {
                    unplanned: arrival.state === 'during',
                    arrivedDay: arrival.state === 'during' ? Math.floor((arrival.at - Date.parse(first.startDate)) / DAY_MS) + 1 : null,
                    arrivalSprint: sprintLabel(first.name),
                };
            })(),
            ...(() => {
                // A sub-task titled "Support SIT" or just "Menu Blokir Deposito" under
                // "[SIT Support] Menu Blokir Deposito" is SIT support work; the parent's
                // title carries what the child's leaves out (same idea as classify()).
                const own = issue.fields.summary ?? '';
                const parentKey = issue.fields.parent?.key;
                const parentSummary = parentKey
                    ? (lookup.get(parentKey)?.fields.summary ?? issue.fields.parent?.fields?.summary ?? '')
                    : '';
                const ownSit = SIT_RE.test(own);
                return {
                    parentSummary,
                    sit: ownSit || SIT_RE.test(parentSummary),
                    sitSupport: SIT_SUPPORT_RE.test(own) || (!ownSit && SIT_SUPPORT_RE.test(parentSummary)),
                };
            })(),
            role: member?.excluded ? 'excluded' : (member?.role ?? 'other'),
            appCategory: appCategory(issue.fields.issuetype.name),
        };
    });

    // Effort is measured in story points, so a sprint where most finished work was
    // never estimated cannot be measured — its "mix" would only reflect which kinds
    // of ticket happened to get points. Such sprints (typically a team's first one
    // or two) are listed but left out of every number.
    const sprints = closed.map(s => {
        const rs = rows.filter(r => r.sprint === s.name);
        const pointed = pct(rs.filter(r => r.sp > 0).length, rs.length);
        return {
            id: s.id, name: s.name, label: sprintLabel(s.name), startDate: s.startDate,
            tickets: rs.length, pointed, measured: rs.length > 0 && pointed >= MIN_POINTED_SHARE,
        };
    });
    const measured = new Set(sprints.filter(s => s.measured).map(s => s.name));
    for (const r of rows) r.measured = measured.has(r.sprint);

    return { boardId, name: teamName, sprints, rows };
}

// ─── Aggregation ───────────────────────────────────────────────────────────────

const sum = (xs, f) => xs.reduce((s, x) => s + f(x), 0);

function summarise(rows) {
    const totalSp = sum(rows, r => r.sp);
    const totalHours = sum(rows, r => r.hours);
    const byCat = CATEGORIES.map(cat => {
        const rs = rows.filter(r => r.category === cat);
        const sp = sum(rs, r => r.sp);
        const hours = sum(rs, r => r.hours);
        return {
            cat,
            tickets: rs.length,
            sp,
            spShare: pct(sp, totalSp),
            ticketShare: pct(rs.length, rows.length),
            pointedShare: pct(rs.filter(r => r.sp > 0).length, rs.length),
            unplannedShare: pct(rs.filter(r => r.unplanned).length, rs.length),
            hours,
            hoursShare: pct(hours, totalHours),
        };
    });
    return {
        tickets: rows.length,
        sp: totalSp,
        hours: totalHours,
        hoursCoverage: pct(rows.filter(r => r.hours > 0).length, rows.length),
        byCat,
        devShare: byCat[0].spShare,
    };
}

// ─── SIT ───────────────────────────────────────────────────────────────────────
//
// SIT is the largest single kind of non-feature work, so it gets its own lens:
// how much there is, whether the same SIT support drags across sprints, and
// whether it lands mid-sprint more often than other work. Measured rows only.

/** Strip tags and filler so "[SIT Support cont.] IBB UMG to API" and "Support SIT IBB UMG to API" share a topic. */
function sitTopic(summary) {
    return summary.toLowerCase()
        .replace(/\[[^\]]*\]/g, ' ')
        .replace(/\b(support\w*|sit|uat|cont|continued|placeholder|re-?test|load test|and|for|the|dan|terkait|related|project|sprint \d+)\b/g, ' ')
        .replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function analyseSit(boards, combined) {
    const rows = combined.rows;
    const sit = rows.filter(r => r.sit);
    const support = rows.filter(r => r.sitSupport);
    const rest = rows.filter(r => !r.sit);
    const sitMd = sum(sit, r => r.sp);

    const perBoard = boards.map(b => {
        const measuredSprints = b.sprints.filter(x => x.measured).map(x => x.label);
        const hit = new Set(b.measuredRows.filter(r => r.sit && r.unplanned).map(r => r.arrivalSprint));
        return { name: b.name, sprintsWithMidSprintSit: measuredSprints.filter(l => hit.has(l)).length, sprints: measuredSprints.length };
    });

    const chains = new Map();
    for (const r of support) {
        const own = sitTopic(r.summary);
        const topic = own.length >= 4 ? own : sitTopic(r.parentSummary ?? '');
        if (topic.length < 4) continue;
        const k = `${r.board}|${topic}`;
        if (!chains.has(k)) chains.set(k, { board: r.board, topic, sprints: new Set(), tickets: [], md: 0 });
        const c = chains.get(k);
        c.sprints.add(r.sprintLabel);
        c.tickets.push(r);
        c.md += r.sp;
    }
    const longChains = [...chains.values()]
        .filter(c => c.sprints.size >= 3)
        .map(c => ({
            ...c,
            sprintList: [...c.sprints].sort((a, x) => Number(a.slice(1)) - Number(x.slice(1))),
            example: c.tickets.reduce((a, x) => (x.sp > a.sp ? x : a)),
        }))
        .sort((a, x) => x.sprints.size - a.sprints.size || x.md - a.md);

    const midSprintExamples = sit.filter(r => r.unplanned)
        .sort((a, x) => x.sp - a.sp || x.arrivedDay - a.arrivedDay)
        .slice(0, 6);
    const days = sit.filter(r => r.unplanned).map(r => r.arrivedDay).sort((a, x) => a - x);

    return {
        tickets: sit.length,
        md: sitMd,
        share: pct(sitMd, combined.sp),
        supportTickets: support.length,
        supportMd: sum(support, r => r.sp),
        unplannedSit: pct(sit.filter(r => r.unplanned).length, sit.length),
        unplannedSupport: pct(support.filter(r => r.unplanned).length, support.length),
        unplannedRest: pct(rest.filter(r => r.unplanned).length, rest.length),
        medianArrivalDay: days.length ? days[Math.floor(days.length / 2)] : null,
        perBoard,
        longChains,
        midSprintExamples,
    };
}

/** Plain-language comparison that never says more than the two numbers do. */
function compareRates(a, b) {
    if (Math.abs(a - b) <= 3) return 'about the same rate as other work';
    return a > b ? 'more often than other work' : 'less often than other work';
}

// ─── Rendering: shared ─────────────────────────────────────────────────────────

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const f1 = n => (Math.round(n * 10) / 10).toFixed(1);
const f0 = n => Math.round(n).toLocaleString('en-US');

function mdTable(headers, rows, align) {
    const line = cells => `| ${cells.join(' | ')} |`;
    return [line(headers), line(headers.map((_, i) => (align[i] === 'r' ? '---:' : ':---'))), ...rows.map(line)].join('\n');
}

// ─── Rendering: markdown ───────────────────────────────────────────────────────

function renderMarkdown(boards, combined, window, excluded, sitStats) {
    const out = [];
    out.push('# Work mix — what the squads actually deliver', '');
    out.push(`${window} · finished work only · effort in mandays (1 SP = 1 MD) · non-feature shares are lower bounds.`, '');
    out.push(`**Feature development was ${f1(combined.devShare)}% of delivered mandays across both squads.** The other ${f1(100 - combined.devShare)}% — ${f0(combined.sp * (1 - combined.devShare / 100))} mandays — went to the work below.`, '');

    for (const b of boards) {
        const s = b.summary;
        out.push(`## ${b.name}`, '');
        out.push(`${f0(s.tickets)} finished tickets · ${f0(s.sp)} mandays · ${b.sprints.filter(x => x.measured).length} sprints`, '');
        out.push(mdTable(
            ['Work type', 'Mandays', '% of mandays', 'Tickets', '% of tickets', 'Estimated', 'Unplanned'],
            s.byCat.map(c => [c.cat, f1(c.sp), `${f1(c.spShare)}%`, c.tickets, `${f1(c.ticketShare)}%`, `${f0(c.pointedShare)}%`, `${f0(c.unplannedShare)}%`]),
            ['l', 'r', 'r', 'r', 'r', 'r', 'r'],
        ), '');
        out.push(`*What the dashboard shows (issue type only):* ${b.appView.map(a => `${a.cat} ${f1(a.share)}%`).join(' · ')}`, '');
    }

    out.push('## SIT', '');
    out.push('*A ticket counts as SIT work if its title, or its parent ticket\'s title, mentions SIT as a word. Measured sprints only, finished leaf tickets, so these figures sit inside the Testing & QA totals above.*', '');
    out.push(`SIT alone took **${f1(sitStats.share)}%** of delivered mandays: ${f0(sitStats.tickets)} tickets, ${f0(sitStats.md)} MD. ${f0(sitStats.supportTickets)} of those tickets (${f0(sitStats.supportMd)} MD) were engineers supporting SIT.`, '');
    out.push(`SIT arrived mid-sprint in ${sitStats.perBoard.map(p => `${p.sprintsWithMidSprintSit} of ${p.sprints} ${p.name} sprints`).join(' and ')} — ${f0(sitStats.unplannedSit)}% of SIT tickets, ${compareRates(sitStats.unplannedSit, sitStats.unplannedRest)} (${f0(sitStats.unplannedRest)}%). SIT support specifically is mostly planned: ${f0(sitStats.unplannedSupport)}% arrived mid-sprint.`, '');
    if (sitStats.longChains.length) {
        out.push('SIT support that ran across three or more sprints:', '');
        out.push(mdTable(['Squad', 'Topic', 'Sprints', 'MD', 'Example'],
            sitStats.longChains.slice(0, 6).map(c => [c.board, c.topic, c.sprintList.join(', '), f1(c.md), c.example.key]),
            ['l', 'l', 'l', 'r', 'l']), '');
    }
    out.push('## By role — both squads', '');
    out.push(mdTable(
        ['Role', 'Mandays', ...CATEGORIES.map(c => c.replace(/ \(.*\)/, ''))],
        combined.byRole.map(r => [r.role, f0(r.summary.sp), ...r.summary.byCat.map(c => `${f0(c.spShare)}%`)]),
        ['l', 'r', ...CATEGORIES.map(() => 'r')],
    ), '');

    out.push('## Method', '');
    out.push('- Unit of work: a finished leaf ticket (sub-task, or a ticket with no sub-tasks in the window). Parents with sub-tasks and epics are skipped so effort is never double-counted. A ticket carried over is counted once, in its last sprint.');
    out.push('- Classification reads the team\'s own summary tags first ("[SIT]", "[Support]", "Emergency -"), then unambiguous keywords, issue type, labels, and finally the parent ticket. Anything ambiguous is counted as feature development.');
    out.push('- "Estimated" = share of tickets carrying story points. "Unplanned" = arrived after the sprint\'s first day and before its planned end. A sub-task takes its parent\'s timing (breaking down committed work is not new scope), except under ad-hoc or placeholder buckets; tickets logged after the planned end are not counted.');
    for (const x of excluded) out.push(`- Not measurable, left out of every number: ${x.name} ${x.sprints.map(sp => `${sp.label} (${f0(sp.pointed)}% of tickets estimated)`).join(', ')}. A sprint counts only when at least ${MIN_POINTED_SHARE}% of its finished tickets carry story points.`);
    out.push(`- Hours were logged on ${f0(combined.hoursCoverage)}% of tickets, so hours are a cross-check only; mandays are the measure.`);
    out.push('- Every ticket and the rule that placed it is in work-mix-issues.csv.');
    return out.join('\n');
}

// ─── Rendering: HTML ───────────────────────────────────────────────────────────
//
// Colour: Feature development is the neutral gray — the work everyone assumes —
// and the six other types take categorical slots 1–6 in fixed order. Palette
// validated (light + dark) with the dataviz skill's validator: worst adjacent CVD
// ΔE 9.1 light / 8.4 dark; gray-to-blue ΔE ≥ 21. Light-mode aqua, yellow and
// magenta sit below 3:1 on the surface, so every chart carries a legend, direct
// labels where they fit, a keyboard-reachable tooltip, and a table view.

const SERIES_CLASS = CATEGORIES.map((_, i) => `s${i}`);

function stackedBars(bars, { width = 760, labelWidth = 210, barHeight = 24, rowGap = 22, minLabelPx = 40 } = {}) {
    const plotW = width - labelWidth - 8;
    const height = bars.length * (barHeight + rowGap) + 8;
    const parts = [`<svg viewBox="0 0 ${width} ${height}" class="chart" role="img" aria-label="${esc(bars.map(b => `${b.label}: ${b.title}`).join('; '))}">`];
    bars.forEach((bar, bi) => {
        const y = 4 + bi * (barHeight + rowGap);
        parts.push(`<text x="${labelWidth - 12}" y="${y + barHeight / 2}" class="row-label" text-anchor="end" dominant-baseline="central">${esc(bar.label)}</text>`);
        if (bar.sub) parts.push(`<text x="${labelWidth - 12}" y="${y + barHeight / 2 + 15}" class="row-sub" text-anchor="end" dominant-baseline="central">${esc(bar.sub)}</text>`);
        // Rounded data-end on the right, square at the baseline — one clip for the whole bar.
        const clipId = `clip-${bar.id}`;
        const x0 = labelWidth, x1 = labelWidth + plotW, r = 4;
        parts.push(`<clipPath id="${clipId}"><path d="M${x0},${y} H${x1 - r} Q${x1},${y} ${x1},${y + r} V${y + barHeight - r} Q${x1},${y + barHeight} ${x1 - r},${y + barHeight} H${x0} Z"/></clipPath>`);
        parts.push(`<g clip-path="url(#${clipId})">`);
        let x = x0;
        bar.segments.forEach((seg, si) => {
            const w = (seg.share / 100) * plotW;
            if (w <= 0) return;
            const gap = si < bar.segments.length - 1 ? 2 : 0;   // 2px surface gap between fills
            const drawW = Math.max(0, w - gap);
            parts.push(`<rect x="${x.toFixed(2)}" y="${y}" width="${drawW.toFixed(2)}" height="${barHeight}" class="seg ${SERIES_CLASS[seg.ci]}" tabindex="0" data-tip="${esc(seg.tip)}"/>`);
            const label = `${Math.round(seg.share)}%`;
            if (drawW >= Math.max(minLabelPx, label.length * 7 + 12)) {
                parts.push(`<text x="${(x + drawW / 2).toFixed(2)}" y="${y + barHeight / 2}" class="seg-label ${SERIES_CLASS[seg.ci]}-ink" text-anchor="middle" dominant-baseline="central">${label}</text>`);
            }
            x += w;
        });
        parts.push('</g>');
    });
    parts.push('</svg>');
    return parts.join('');
}

function sprintColumns(sprints, { width = 760, height = 230, padL = 40, padB = 26, padT = 8 } = {}) {
    const plotW = width - padL - 8;
    const plotH = height - padB - padT;
    const band = plotW / sprints.length;
    const colW = Math.min(24, band * 0.7);
    const parts = [`<svg viewBox="0 0 ${width} ${height}" class="chart" role="img" aria-label="Share of delivered mandays by work type, per sprint">`];
    for (const t of [0, 25, 50, 75, 100]) {
        const y = padT + plotH - (t / 100) * plotH;
        parts.push(`<line x1="${padL}" x2="${width - 8}" y1="${y}" y2="${y}" class="${t === 0 ? 'baseline' : 'grid'}"/>`);
        parts.push(`<text x="${padL - 8}" y="${y}" class="tick" text-anchor="end" dominant-baseline="central">${t}%</text>`);
    }
    sprints.forEach((sp, i) => {
        const cx = padL + band * i + band / 2;
        const x = cx - colW / 2;
        const clipId = `col-${sp.id}`;
        const r = 4, top = padT, bottom = padT + plotH;
        parts.push(`<clipPath id="${clipId}"><path d="M${x},${bottom} V${top + r} Q${x},${top} ${x + r},${top} H${x + colW - r} Q${x + colW},${top} ${x + colW},${top + r} V${bottom} Z"/></clipPath>`);
        parts.push(`<g clip-path="url(#${clipId})"${sp.lowVolume ? ' class="low-volume"' : ''}>`);
        let yCursor = bottom;
        sp.segments.forEach((seg, si) => {
            const h = (seg.share / 100) * plotH;
            if (h <= 0) return;
            const gap = si < sp.segments.length - 1 ? 2 : 0;
            const drawH = Math.max(0, h - gap);
            parts.push(`<rect x="${x.toFixed(2)}" y="${(yCursor - h + gap).toFixed(2)}" width="${colW.toFixed(2)}" height="${drawH.toFixed(2)}" class="seg ${SERIES_CLASS[seg.ci]}" tabindex="0" data-tip="${esc(seg.tip)}"/>`);
            yCursor -= h;
        });
        parts.push('</g>');
        parts.push(`<text x="${cx}" y="${height - 8}" class="tick" text-anchor="middle">${esc(sp.label)}</text>`);
    });
    parts.push('</svg>');
    return parts.join('');
}

function legend() {
    return `<ul class="legend">${CATEGORIES.map((c, i) => `<li><span class="swatch ${SERIES_CLASS[i]}"></span>${esc(c)}</li>`).join('')}</ul>`;
}

function segmentsFor(summary, context) {
    return summary.byCat.map((c, ci) => ({
        ci,
        share: c.spShare,
        tip: `${f1(c.spShare)}% · ${f1(c.sp)} MD|${c.cat}|${context} · ${c.tickets} tickets`,
    }));
}

function renderHtml(boards, combined, window, examples, excluded, sitStats) {
    const nonDevMd = combined.sp * (1 - combined.devShare / 100);
    const personMonths = nonDevMd / 20;

    const squadBars = boards.map(b => ({
        id: `sq-${b.boardId}`,
        label: b.name,
        sub: `${f0(b.summary.sp)} mandays`,
        title: `feature development ${f1(b.summary.devShare)}%`,
        segments: segmentsFor(b.summary, b.name),
    }));

    const roleBars = [];
    for (const b of boards) {
        for (const role of ['engineer', 'qa']) {
            const rs = b.measuredRows.filter(r => r.role === role);
            if (!rs.length) continue;
            const s = summarise(rs);
            roleBars.push({
                id: `role-${b.boardId}-${role}`,
                label: `${b.name} · ${role === 'qa' ? 'QA' : 'Engineers'}`,
                sub: `${f0(s.sp)} mandays`,
                title: `feature development ${f1(s.devShare)}%`,
                segments: segmentsFor(s, `${b.name} ${role === 'qa' ? 'QA' : 'engineers'}`),
            });
        }
    }
    const engineers = combined.byRole.find(r => r.role === 'Engineers');

    // Per-sprint view. Unmeasurable sprints are drawn faded and kept out of every claim.
    let fullSprints = 0, underHalf = 0;
    const sprintCharts = boards.map(b => {
        const cols = b.sprints.map(sp => {
            const rs = b.rows.filter(r => r.sprint === sp.name);
            const s = summarise(rs);
            return { id: `${b.boardId}-${sp.id}`, label: sp.label, md: s.sp, devShare: s.devShare, lowVolume: !sp.measured, pointed: sp.pointed,
                segments: segmentsFor(s, `${b.name} ${sp.label} · ${f0(s.sp)} MD${sp.measured ? '' : ' · not measurable'}`) };
        }).filter(c => c.md > 0);
        const full = cols.filter(c => !c.lowVolume);
        fullSprints += full.length;
        underHalf += full.filter(c => c.devShare < 50).length;

        const half = Math.floor(full.length / 2);
        const early = full.slice(0, half), late = full.slice(half);
        const mean = xs => xs.reduce((s2, c) => s2 + c.devShare, 0) / xs.length;
        const span = xs => `${xs[0].label}–${xs[xs.length - 1].label}`;
        const trend = full.length >= 4
            ? `Feature development averaged ${f0(mean(early))}% of a sprint in ${span(early)} and ${f0(mean(late))}% in ${span(late)}.`
            : '';
        const marked = cols.filter(c => c.lowVolume);
        const note = marked.length
            ? `<p class="muted">Faded: ${marked.map(c => `${c.label} (${f0(c.pointed)}% of tickets estimated)`).join(', ')} — too little was estimated to measure, so these sprints are left out of every number on this page.</p>`
            : '';
        return `<section class="card"><h3>${esc(b.name)}</h3><p class="sub">${esc(trend)}</p>${sprintColumns(cols)}${note}</section>`;
    }).join('');

    // One table per squad: five numeric columns fit a desktop column without scrolling.
    const tables = boards.map(b => {
        const body = b.summary.byCat.map((c, ci) =>
            `<tr><th scope="row"><span class="swatch ${SERIES_CLASS[ci]}"></span>${esc(c.cat)}</th><td>${f1(c.sp)}</td><td>${f1(c.spShare)}%</td><td>${c.tickets}</td><td>${f0(c.pointedShare)}%</td><td>${f0(c.unplannedShare)}%</td></tr>`).join('');
        return `<div class="table-wrap"><table>
      <caption>${esc(b.name)}</caption>
      <thead><tr><th scope="col" style="text-align:left">Work type</th><th scope="col">Mandays</th><th scope="col">Share</th><th scope="col">Tickets</th><th scope="col">Estimated</th><th scope="col">Unplanned</th></tr></thead>
      <tbody>${body}</tbody>
      <tfoot><tr><th scope="row" style="text-align:left">Total</th><td>${f1(b.summary.sp)}</td><td>100%</td><td>${b.summary.tickets}</td><td>${f0(pct(b.measuredRows.filter(r => r.sp > 0).length, b.measuredRows.length))}%</td><td>${f0(pct(b.measuredRows.filter(r => r.unplanned).length, b.measuredRows.length))}%</td></tr></tfoot>
    </table></div>`;
    }).join('');

    const defects = combined.byCatAll.find(c => c.cat === 'Incidents, defects & rework');
    const otherRows = combined.rows.filter(r => r.category !== 'Incidents, defects & rework');
    const otherPointed = pct(otherRows.filter(r => r.sp > 0).length, otherRows.length);
    const devUnplanned = combined.byCatAll[0].unplannedShare;
    const nonDevRows = combined.rows.filter(r => r.category !== DEV);
    const nonDevUnplanned = pct(nonDevRows.filter(r => r.unplanned).length, nonDevRows.length);

    const jiraBase = JIRA_DOMAIN ? `https://${JIRA_DOMAIN}/browse/` : null;
    const keyLink = key => (jiraBase ? `<a href="${esc(jiraBase + key)}"><code>${esc(key)}</code></a>` : `<code>${esc(key)}</code>`);
    const sitRate = compareRates(sitStats.unplannedSit, sitStats.unplannedRest);
    // Only name a work type as a "bigger" source of mid-sprint arrivals when it clearly is.
    const biggerSurprises = combined.byCatAll
        .filter(c => c.cat !== DEV && c.cat !== 'Testing & QA (SIT/UAT)' && c.unplannedShare > sitStats.unplannedSit + 5);
    const chainRows = sitStats.longChains.slice(0, 6).map(c => `<tr>
        <th scope="row">${esc(c.topic)}<div class="muted">${esc(c.board)}</div></th>
        <td>${c.sprints.size}</td><td style="text-align:left">${esc(c.sprintList.join(' · '))}</td><td>${f1(c.md)}</td>
        <td style="text-align:left">${keyLink(c.example.key)}</td></tr>`).join('');
    const midRows = sitStats.midSprintExamples.map(r => `<li>${keyLink(r.key)} <span class="muted">${esc(r.board)} · ${esc(r.arrivalSprint)}, day ${r.arrivedDay} · ${f1(r.sp)} SP</span> ${esc(r.summary)}</li>`).join('');
    const sitSection = `
  <h2>SIT alone is ${f0(sitStats.share)}% of the work</h2>
  <p class="sub">System integration testing is the largest single kind of non-feature work, and the same SIT support carries on from sprint to sprint. A ticket counts as SIT if its title, or its parent's, mentions SIT.</p>
  <div class="tiles">
    <div class="tile"><div class="label">SIT-related work</div><div class="value">${f0(sitStats.md)} MD</div><div class="note">${f0(sitStats.tickets)} tickets · ${f0(sitStats.share)}% of delivered mandays</div></div>
    <div class="tile"><div class="label">Engineers supporting SIT</div><div class="value">${f0(sitStats.supportMd)} MD</div><div class="note">${f0(sitStats.supportTickets)} tickets</div></div>
    <div class="tile"><div class="label">Sprints where SIT landed mid-sprint</div><div class="value">${sitStats.perBoard.map(p => `${p.sprintsWithMidSprintSit}/${p.sprints}`).join(' · ')}</div><div class="note">${esc(sitStats.perBoard.map(p => p.name).join(' · '))}</div></div>
  </div>
  ${chainRows ? `<div class="table-wrap"><table>
      <caption>SIT support that ran across three or more sprints</caption>
      <thead><tr><th scope="col" style="text-align:left">Topic</th><th scope="col">Sprints</th><th scope="col" style="text-align:left">Which</th><th scope="col">MD</th><th scope="col" style="text-align:left">Example</th></tr></thead>
      <tbody>${chainRows}</tbody></table></div>` : ''}
  <div class="callout" style="margin-top:12px"><strong>${sitStats.unplannedSit < 20 ? 'Mostly planned.' : 'Often unplanned.'}</strong> ${f0(sitStats.unplannedSit)}% of SIT tickets arrived while a sprint was already running — ${esc(sitRate)} (${f0(sitStats.unplannedRest)}%)${sitStats.medianArrivalDay ? `, usually early (median day ${sitStats.medianArrivalDay})` : ''}. SIT support is planned up front (${f0(sitStats.unplannedSupport)}% arrived mid-sprint): a recurring, budgeted cost of delivery.${biggerSurprises.length ? ` More of the mid-sprint arrivals come from ${esc(biggerSurprises.map(c => `${c.cat.charAt(0).toLowerCase()}${c.cat.slice(1)} (${f0(c.unplannedShare)}%)`).join(' and '))}.` : ''}</div>
  ${midRows ? `<details><summary>SIT that did arrive mid-sprint — largest first</summary><ul>${midRows}</ul></details>` : ''}
`;

    const exampleBlocks = CATEGORIES.slice(1).map((cat, i) => {
        const items = examples[cat] ?? [];
        return `<details><summary><span class="swatch ${SERIES_CLASS[i + 1]}"></span>${esc(cat)}</summary><ul>${items.map(r => `<li><code>${esc(r.key)}</code> <span class="muted">${esc(r.type)} · ${esc(r.board)}</span> ${esc(r.summary)}</li>`).join('')}</ul></details>`;
    }).join('');

    const appViewLine = boards.map(b => `${esc(b.name)}: <strong>${b.appView.map(a => `${esc(a.cat)} ${f0(a.share)}%`).join(' · ')}</strong>`).join('<br>');

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Work mix — ${esc(boards.map(b => b.name).join(' & '))}</title>
<style>
  :root {
    color-scheme: light;
    --page: #f9f9f7; --surface: #fcfcfb; --ink: #0b0b0b; --ink-2: #52514e; --muted: #898781;
    --grid: #e1e0d9; --axis: #c3c2b7; --ring: rgba(11,11,11,0.10);
    --s0: #b9b7ae; --s1: #2a78d6; --s2: #eb6834; --s3: #1baf7a; --s4: #eda100; --s5: #e87ba4; --s6: #008300;
    /* Label ink inside each fill — whichever of ink/white clears more contrast (all ≥ 4.5:1). */
    --i0: #0b0b0b; --i1: #0b0b0b; --i2: #0b0b0b; --i3: #0b0b0b; --i4: #0b0b0b; --i5: #0b0b0b; --i6: #ffffff;
  }
  @media (prefers-color-scheme: dark) {
    :root:where(:not([data-theme="light"])) {
      color-scheme: dark;
      --page: #0d0d0d; --surface: #1a1a19; --ink: #ffffff; --ink-2: #c3c2b7; --muted: #898781;
      --grid: #2c2c2a; --axis: #383835; --ring: rgba(255,255,255,0.10);
      --s0: #5f5e59; --s1: #3987e5; --s2: #d95926; --s3: #199e70; --s4: #c98500; --s5: #d55181; --s6: #008300;
      --i0: #ffffff; --i1: #0b0b0b; --i2: #0b0b0b; --i3: #0b0b0b; --i4: #0b0b0b; --i5: #0b0b0b; --i6: #ffffff;
    }
  }
  :root[data-theme="dark"] {
    color-scheme: dark;
    --page: #0d0d0d; --surface: #1a1a19; --ink: #ffffff; --ink-2: #c3c2b7; --muted: #898781;
    --grid: #2c2c2a; --axis: #383835; --ring: rgba(255,255,255,0.10);
    --s0: #5f5e59; --s1: #3987e5; --s2: #d95926; --s3: #199e70; --s4: #c98500; --s5: #d55181; --s6: #008300;
    --i0: #ffffff; --i1: #0b0b0b; --i2: #0b0b0b; --i3: #0b0b0b; --i4: #0b0b0b; --i5: #0b0b0b; --i6: #ffffff;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--page); color: var(--ink); font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 860px; margin: 0 auto; padding: 40px 24px 64px; }
  h1 { font-size: 22px; margin: 0 0 4px; font-weight: 600; }
  h2 { font-size: 16px; margin: 40px 0 4px; font-weight: 600; }
  h3 { font-size: 14px; margin: 0 0 2px; font-weight: 600; }
  p { margin: 0 0 8px; }
  .sub, .muted { color: var(--ink-2); }
  .muted { font-size: 12px; }
  .hero { margin: 28px 0 8px; }
  .hero .figure { font-size: 56px; font-weight: 600; line-height: 1; letter-spacing: -0.02em; }
  .hero .caption { font-size: 16px; color: var(--ink-2); margin-top: 8px; max-width: 620px; }
  .tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin: 20px 0 8px; }
  .tile { background: var(--surface); border: 1px solid var(--ring); border-radius: 12px; padding: 14px 16px; }
  .tile .label { font-size: 12px; color: var(--ink-2); }
  .tile .value { font-size: 26px; font-weight: 600; margin-top: 2px; }
  .tile .note { font-size: 12px; color: var(--muted); }
  .card { background: var(--surface); border: 1px solid var(--ring); border-radius: 12px; padding: 16px 16px 8px; margin-top: 12px; }
  /* Charts keep a readable size on phones and scroll inside their card instead of shrinking text to nothing. */
  .card { overflow-x: auto; }
  .chart { width: 100%; min-width: 620px; height: auto; display: block; margin-top: 8px; overflow: visible; }
  .row-label { font-size: 13px; fill: var(--ink); font-weight: 500; }
  .row-sub, .tick { font-size: 11px; fill: var(--muted); font-variant-numeric: tabular-nums; }
  .grid { stroke: var(--grid); stroke-width: 1; }
  .baseline { stroke: var(--axis); stroke-width: 1; }
  .seg { outline: none; cursor: default; transition: opacity .12s; }
  .seg:hover, .seg:focus-visible { opacity: .78; }
  .seg:focus-visible { stroke: var(--ink); stroke-width: 2; }
  .low-volume { opacity: .35; }
  .seg-label { font-size: 11px; font-weight: 600; pointer-events: none; font-variant-numeric: tabular-nums; }
  ${SERIES_CLASS.map((c, i) => `.${c} { fill: var(--s${i}); background: var(--s${i}); }`).join('\n  ')}
  ${SERIES_CLASS.map((c, i) => `.${c}-ink { fill: var(--i${i}); }`).join('\n  ')}
  .legend { list-style: none; padding: 0; margin: 12px 0 0; display: flex; flex-wrap: wrap; gap: 6px 16px; font-size: 12px; color: var(--ink-2); }
  .legend li { display: flex; align-items: center; gap: 6px; }
  .swatch { display: inline-block; width: 10px; height: 10px; border-radius: 2px; flex: none; margin-right: 6px; vertical-align: -1px; }
  .legend .swatch { margin-right: 0; }
  .callouts { display: grid; gap: 12px; margin-top: 12px; }
  .callout { background: var(--surface); border: 1px solid var(--ring); border-radius: 12px; padding: 14px 16px; }
  .callout strong { font-weight: 600; }
  caption { text-align: left; font-weight: 600; font-size: 13px; padding: 10px 10px 4px; }
  .table-wrap { overflow-x: auto; margin-top: 12px; background: var(--surface); border: 1px solid var(--ring); border-radius: 12px; }
  table { border-collapse: collapse; width: 100%; font-size: 12px; font-variant-numeric: tabular-nums; }
  th, td { padding: 7px 10px; text-align: right; border-bottom: 1px solid var(--grid); white-space: nowrap; }
  thead th { color: var(--ink-2); font-weight: 500; }
  thead tr:first-child th { color: var(--ink); font-weight: 600; text-align: center; }
  tbody th { text-align: left; font-weight: 500; }
  tfoot td, tfoot th { font-weight: 600; border-bottom: none; }
  details { background: var(--surface); border: 1px solid var(--ring); border-radius: 10px; padding: 10px 14px; margin-top: 8px; }
  details summary { cursor: pointer; font-weight: 500; }
  details ul { margin: 8px 0 0; padding-left: 18px; }
  details li { margin: 4px 0; font-size: 13px; }
  a code { color: inherit; text-decoration: underline; text-decoration-color: var(--axis); text-underline-offset: 2px; }
  a { color: inherit; }
  code { font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--ink-2); }
  ol.method { padding-left: 18px; color: var(--ink-2); }
  ol.method li { margin: 6px 0; }
  #tip { position: fixed; pointer-events: none; background: var(--surface); color: var(--ink); border: 1px solid var(--ring);
         border-radius: 8px; padding: 8px 10px; font-size: 12px; box-shadow: 0 6px 24px rgba(0,0,0,.14); max-width: 280px; z-index: 10; }
  #tip .v { font-size: 14px; font-weight: 600; }
  #tip .k { color: var(--ink-2); }
  #tip .c { color: var(--muted); }
  @media print { #tip { display: none; } details { break-inside: avoid; } details:not([open]) ul { display: block; } }
</style>
</head>
<body>
<main>
  <h1>Beyond feature development</h1>
  <p class="sub">${esc(boards.map(b => b.name).join(' & '))} · ${esc(window)} · finished work, measured in mandays (1 story point = 1 manday)</p>

  <div class="hero">
    <div class="figure">${f0(combined.devShare)}%</div>
    <div class="caption">of the mandays these squads delivered went to building features. The other ${f0(100 - combined.devShare)}% — about ${f0(nonDevMd)} mandays, roughly ${f0(personMonths)} person-months at 20 working days each — was testing, production support, incidents, releases, platform upkeep and analysis.</div>
  </div>

  <div class="tiles">
    ${boards.map(b => `<div class="tile"><div class="label">${esc(b.name)} · feature development</div><div class="value">${f0(b.summary.devShare)}%</div><div class="note">${f0(b.summary.sp)} MD over ${b.sprints.filter(x => x.measured).length} sprints</div></div>`).join('')}
    ${engineers ? `<div class="tile"><div class="label">Engineers only · feature development</div><div class="value">${f0(engineers.summary.devShare)}%</div><div class="note">QA excluded${engineers.summary.devShare < 50 ? ' — still under half' : ''}</div></div>` : ''}
  </div>

  <h2>Where the mandays went</h2>
  <p class="sub">Share of delivered mandays by type of work. Gray is feature development; every coloured band is something else.</p>
  <div class="card">${legend()}${stackedBars(squadBars)}</div>

  <h2>Not a one-off</h2>
  <p class="sub">In ${underHalf} of ${fullSprints} full sprints, feature development was less than half of what the squad delivered.</p>
  ${sprintCharts}
  <div class="card" style="padding-bottom:12px">${legend()}</div>

  <h2>Engineers carry it too</h2>
  <p class="sub">Testing is QA's job, so split by role: engineers' own time also goes well beyond features.</p>
  <div class="card">${legend()}${stackedBars(roleBars, { labelWidth: 260 })}</div>

${sitSection}
  <h2>What the current reporting cannot see</h2>
  <div class="callouts">
    <div class="callout"><strong>The dashboard classifies by issue type only.</strong> A Sub-Chore titled "[Support] SIT POJK" counts as Product, so it reports:<br>${appViewLine}</div>
    <div class="callout"><strong>Defect work mostly goes unestimated.</strong> ${defects.tickets} incident, defect and rework tickets were closed; ${f0(defects.pointedShare)}% carried story points, against ${f0(otherPointed)}% of all other work. The rest is invisible to velocity and capacity charts — so this page undercounts it too.</div>
    <div class="callout"><strong>Non-feature work is where the surprises come from.</strong> ${f0(nonDevUnplanned)}% of non-feature tickets arrived while the sprint was already running, against ${f0(devUnplanned)}% of feature tickets${devUnplanned > 0 ? ` — ${f0(nonDevUnplanned / devUnplanned)}× the rate` : ''}.</div>
  </div>

  <h2>The numbers</h2>
  <p class="sub">Estimated = tickets carrying story points. Unplanned = arrived after the sprint's first day and before its planned end. Sub-tasks take their parent's timing (breaking down committed work is not new scope), except under ad-hoc or placeholder buckets.</p>
  ${tables}

  <h2>Examples</h2>
  <p class="sub">Real tickets from each type, so every band can be checked. The full list with the rule that placed each ticket is in work-mix-issues.csv.</p>
  ${exampleBlocks}

  <h2>How this was measured</h2>
  <ol class="method">
    <li><strong>Conservative by design.</strong> Any ticket whose type of work is unclear is counted as feature development, so every other share is a floor, not an estimate.</li>
    <li><strong>The team's own words first.</strong> Classification reads the tags the team already writes ("[SIT]", "[Support]", "Emergency -", "[Development]"), then unambiguous terms (SIT, UAT, DRP, JSM, RCA), issue type, labels, and finally the parent ticket.</li>
    <li><strong>No double counting.</strong> The unit is a finished leaf ticket. A parent whose sub-tasks are present is skipped; epics are skipped; a ticket carried across sprints counts once, in its last sprint.</li>
    <li><strong>Scope.</strong> ${esc(window)}, closed sprints only, team filter as configured for the dashboard. ${f0(combined.tickets)} finished tickets, ${f0(combined.sp)} mandays.${excluded.length ? ` A sprint counts only when at least ${MIN_POINTED_SHARE}% of its finished tickets carry story points; ${esc(excluded.map(x => `${x.name} ${x.sprints.map(sp => sp.label).join(' & ')}`).join(' and '))} fell short and are excluded.` : ''}</li>
    <li><strong>Hours as a cross-check.</strong> Time was logged on ${f0(combined.hoursCoverage)}% of tickets; on those, feature development took ${f0(combined.byCatAll[0].hoursShare)}% of logged hours.</li>
  </ol>
</main>
<div id="tip" hidden></div>
<script>
  // Tooltips enhance, never gate: every value is also in the table above.
  (() => {
    const tip = document.getElementById('tip');
    const show = (el, x, y) => {
      const [value, cat, ctx] = (el.dataset.tip || '').split('|');
      tip.replaceChildren();
      for (const [cls, text] of [['v', value], ['k', cat], ['c', ctx]]) {
        const div = document.createElement('div');
        div.className = cls;
        div.textContent = text;
        tip.append(div);
      }
      tip.hidden = false;
      const r = tip.getBoundingClientRect();
      tip.style.left = Math.min(x + 14, innerWidth - r.width - 8) + 'px';
      tip.style.top = Math.max(8, y - r.height - 10) + 'px';
    };
    const hide = () => { tip.hidden = true; };
    document.querySelectorAll('.seg').forEach(el => {
      el.addEventListener('pointermove', e => show(el, e.clientX, e.clientY));
      el.addEventListener('pointerleave', hide);
      el.addEventListener('focus', () => { const b = el.getBoundingClientRect(); show(el, b.left + b.width / 2, b.top); });
      el.addEventListener('blur', hide);
    });
  })();
</script>
</body>
</html>`;
}

// ─── Main ──────────────────────────────────────────────────────────────────────

async function main() {
    let raw;
    if (CACHE && existsSync(CACHE)) {
        raw = JSON.parse(readFileSync(CACHE, 'utf8'));
        console.log(`Using cached Jira pull from ${raw.fetchedAt} (${CACHE})`);
    } else {
        console.log(`Fetching closed sprints since ${SINCE} for boards ${BOARDS.join(', ')} …`);
        raw = await fetchRaw();
        if (CACHE) writeFileSync(CACHE, JSON.stringify(raw));
    }

    const prisma = new PrismaClient();
    const teams = await prisma.team.findMany({
        where: { boardId: { in: BOARDS } },
        include: { members: { select: { accountId: true, role: true, excludeFromUtilization: true } } },
    });
    await prisma.$disconnect();

    const lookup = new Map();
    for (const b of Object.values(raw.boards)) for (const s of b.sprints) for (const i of s.issues) lookup.set(i.key, i);

    const boards = BOARDS.filter(id => raw.boards[id]).map(boardId => {
        const team = teams.find(t => t.boardId === boardId);
        const roster = new Map((team?.members ?? []).map(m => [m.accountId, { role: m.role, excluded: m.excludeFromUtilization }]));
        const b = analyseBoard(boardId, raw.boards[boardId], lookup, roster, team?.name ?? `Board ${boardId}`);
        b.measuredRows = b.rows.filter(r => r.measured);
        b.summary = summarise(b.measuredRows);
        const totalSp = b.summary.sp;
        b.appView = ['Product', 'Technical Initiatives', 'Incident'].map(cat => ({
            cat, share: pct(sum(b.measuredRows.filter(r => r.appCategory === cat), r => r.sp), totalSp),
        }));
        return b;
    });

    const everyRow = boards.flatMap(b => b.rows);
    const allRows = boards.flatMap(b => b.measuredRows);
    const combinedSummary = summarise(allRows);
    const combined = {
        ...combinedSummary,
        rows: allRows,
        byCatAll: combinedSummary.byCat,
        byRole: [['engineer', 'Engineers'], ['qa', 'QA']].map(([role, label]) => ({
            role: label, summary: summarise(allRows.filter(r => r.role === role)),
        })).filter(r => r.summary.tickets > 0),
    };

    const measuredSprints = boards.flatMap(b => b.sprints.filter(s => s.measured));
    const firstStart = Math.min(...measuredSprints.map(s => Date.parse(s.startDate)));
    const lastStart = Math.max(...measuredSprints.map(s => Date.parse(s.startDate)));
    const fmt = t => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    const window = `sprints starting ${fmt(firstStart)} – ${fmt(lastStart)}`;
    const excluded = boards.map(b => ({ name: b.name, sprints: b.sprints.filter(s => !s.measured) })).filter(x => x.sprints.length);

    // Examples: the highest-effort tickets each category holds, both boards mixed,
    // so the evidence shown is the work that moved the numbers.
    const examples = {};
    for (const cat of CATEGORIES) {
        examples[cat] = allRows.filter(r => r.category === cat && r.source !== 'default')
            .sort((a, b) => b.sp - a.sp || a.key.localeCompare(b.key))
            .slice(0, 8);
    }

    const sitStats = analyseSit(boards, combined);

    mkdirSync(OUT_DIR, { recursive: true });
    const md = renderMarkdown(boards, combined, window, excluded, sitStats);
    writeFileSync(join(OUT_DIR, 'work-mix-report.md'), md);
    writeFileSync(join(OUT_DIR, 'work-mix-report.html'), renderHtml(boards, combined, window, examples, excluded, sitStats));

    const csvCols = ['board', 'sprint', 'measured', 'key', 'type', 'summary', 'category', 'rule', 'source', 'sp', 'hours', 'unplanned', 'arrivalSprint', 'arrivedDay', 'sit', 'sitSupport', 'role', 'appCategory'];
    const csvCell = v => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    writeFileSync(join(OUT_DIR, 'work-mix-issues.csv'), [
        csvCols.join(','),
        ...everyRow.map(r => csvCols.map(c => csvCell(c === 'hours' ? f1(r[c]) : (r[c] ?? ''))).join(',')),
    ].join('\n'));

    console.log('\n' + md);
    console.log(`\nWrote work-mix-report.md, work-mix-report.html and work-mix-issues.csv to ${OUT_DIR}`);
}

main().catch(err => { console.error(err); process.exit(1); });
