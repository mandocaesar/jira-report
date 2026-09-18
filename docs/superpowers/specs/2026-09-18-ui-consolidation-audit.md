# UI Consolidation Audit — duplicate features, dead surfaces, navigation grouping

**Date:** 2026-09-18 · **Status:** Findings only (no code changed) · **Scope:** every route, page, component and API in the app

## 0. Inventory

| Thing | Count | Note |
|---|---|---|
| Pages (`page.tsx`) | 19 | 10,486 lines total |
| API routes | 56 | |
| Sidebar links | 11 in 5 sections | Dashboard, Planning, Organisation, Settings, Analytics |
| Pages reachable from the sidebar (directly or via a link/`router.push`) | 15 | |
| **Pages with no route in from anywhere** | **4** | ~2,378 lines |
| Internal `<Link href>` targets in the whole app | 4 distinct | `/analytics`, `/organisation/squads(/[id])`, `/organisation/engineers(/[id])` |

The link graph is the headline: outside the sidebar, the app has **four** internal links. Everything else
is reachable only by typing a URL. That is the root cause of most duplication below — new surfaces were
built next to old ones instead of replacing them, and the old ones were never deleted because nothing
pointed at them to begin with.

---

## 1. Duplicate features

### D1 — Sprint detail exists 3×
| Surface | Lines | Data | Reachable |
|---|---|---|---|
| Home → **Check** tab (`app/page.tsx` + `components/sprint/DeliveryAccuracy.tsx`) | 504 | `/api/sprint/[id]`, `/api/sprint-performance` | ✅ sidebar |
| `/sprint-performance` | 573 | `/api/sprint-performance`, `/api/sprint-performance/history` | ❌ orphan |
| `/analytics/sprint/[id]` | 954 | `/api/sprint-performance`, `/api/metrics` | ✅ from `/analytics` history table |

`/analytics/sprint/[id]` is a copy-paste of `/sprint-performance`: **227 of 379** distinct
non-whitespace lines are byte-identical after whitespace stripping (60%), and it re-declares the same
10 interfaces (`KPIData`, `VelocityData`, `CapacityDaysData`, `BufferData`, `AccuracyData`,
`EngineerMetric`, `NonDevDay`, `Allocation`, `SprintPerfResponse`) plus `KPIStatusBadge`, `KPICard`,
`Stat`, `downloadCSV`, and the same `CollapsibleSection title="Totals & Velocity"` /
`title="Engineer Metrics"` blocks.

### D2 — Flow/board metrics exist 2×
`app/metrics/page.tsx` (1,190 lines, orphan) and `app/analytics/sprint/[id]/page.tsx` share **9
identically-named copy-pasted functions**: `formatDuration`, `getTimeColor`, `TimeMetricsCards`,
`CycleTimeCards`, `IssueBreakdownCards`, `MemberTimeMetricsTable`, `IssueTotalsCards`,
`WeeklyIssueChart`, `CompletionRateChart` — same "Delivery Speed" / "Cycle & Lead Time" /
"Issue Breakdown" / "Issue Count by Type" / "Completion Rate" sections.

### D3 — Velocity charts exist 2×
`/planning/velocity` (592 lines, orphan) and `/analytics` (545 lines) both call
`/api/planning/sprint-velocity` and both render the same three sections verbatim: **"Committed vs
Actual"**, **"Commitment Breakdown by Issue Type"**, **"Sprint-to-Sprint Change"**. Both also import
the same `components/metrics/{SquadGrid,TeamScorecard,VelocityOverview}`.

### D4 — Leave editing exists 2×
- `/planning/capacity` → "Manage Sprint Leave" (`POST /api/leave`, own board+sprint pickers, own holiday fetch)
- Home → **Plan** tab (`components/plan/PlanView.tsx`, `POST /api/leave`, context bar)

Two write paths to the same table with different surrounding capacity math sources
(`/api/planning/forecast` vs `/api/plan`). Only the Plan tab goes through the unified capacity engine's
`/api/plan` payload.

### D5 — Two context/selection systems
`ContextBar` (squad + sprint + prev/next + state badge + health chip) is used by **exactly one page**
(`app/page.tsx`). Five pages still use the older `BoardSelector` (+ `SprintSelector` on two of them):
`/metrics`, `/planning/velocity`, `/planning/capacity`, `/sprint-performance`, `/analytics`. So the
selected squad/sprint does not survive navigation to any of them, and the health chip that surfaces bad
data only appears on Home.

### D6 — Squad list / squad config exist 3×
- `/organisation/squads` — list + "Configure Members" + sync (`/api/organisation/squads*`)
- `/organisation/structure` — hierarchy tree whose leaf nodes are squads, edited via `/api/settings/teams`
- `/settings/jira` — "Data Sources" per squad, also loads `/api/settings/teams`; `/organisation/squads/[id]` has its **own** "Data Sources" section

Three different APIs list the same `Team` table: `/api/squads`, `/api/organisation/squads`,
`/api/settings/teams`.

### D7 — `KPICard` duplicated
`components/ui/KPICard.tsx` exists and is imported by 3 pages, yet `/sprint-performance` and
`/analytics/sprint/[id]` each declare a **local** `function KPICard` instead.

---

## 2. Dead surfaces

### Orphan pages (no sidebar entry, no `<Link>`, no `router.push`)

> **Stronger than stated:** `next.config.ts` already carried `permanent: true` redirects for
> `/metrics`, `/sprint-performance` and `/planning/velocity`. Next.js applies redirects before
> routing, so these pages could not be reached *even by typing the URL*. They were unreachable dead
> code, not merely unlinked. The redirects stay so old bookmarks keep working.
| Page | Lines | Superseded by |
|---|---|---|
| `app/metrics/page.tsx` | 1,190 | `/analytics` + `/analytics/sprint/[id]` (D2) |
| `app/planning/velocity/page.tsx` | 592 | `/analytics` (D3) |
| `app/sprint-performance/page.tsx` | 573 | `/analytics/sprint/[id]` (D1) |
| `app/metrics/squad/[id]/page.tsx` | 23 | redirect stub → `/organisation/squads/[id]` |
| **Total** | **2,378** | |

### Dead API routes (zero callers anywhere in `app/`, `components/`, `lib/`, `hooks/`)
- `GET /api/epics` — nothing ever calls it (epic data comes from `/api/epic-breakdown`)
- `GET /api/squads/[id]`
- `/api/settings/teams/members`
- `/api/settings/teams/sync` — superseded by `/api/organisation/squads/sync`
- `/api/settings/seed`
- `/api/capacity` — still documented in `app/api/.instructions.md` and `CLAUDE.md`, **route no longer exists**

### Orphan components
- `components/ui/EmptyState.tsx` — zero imports (while Home, `/analytics`, `/organisation/*` each hand-roll their own empty state)
- `components/sprint/SpAccuracyTable.tsx` — zero imports
- `components/ui/ProgressBar.tsx` — only used by the PDF renderer, never on screen

### Stale docs
- `CLAUDE.md` still describes auth as "Simple password auth (no user accounts)" — Phase 2 added `User`/`SquadMembership`/`AuditLog`
- `CLAUDE.md` project structure and API table predate `/organisation/*`, `/admin/*`, `/api/plan`, `/api/context/health`, snapshots
- `CLAUDE.md` lists `/settings/leave` and `/settings/team` pages that do not exist
- Home footer still reads "Powered by Jira API and Indonesian Holiday API" (the API is dead; source is the DB)

---

## 3. Navigation / IA problems

1. **Sections are named after implementation, not intent.** "Organisation", "Settings", "Analytics" and
   "Planning" don't tell an EM where to go. There is no answer to "am I going to make it this sprint?" —
   that lives inside Home's Check tab, behind a section called *Sprint Overview*.
2. **Sidebar mixes daily work with once-a-quarter config.** Jira Integration, Holidays, Work Type
   Labels, Users and Audit Trail take 5 of 11 slots; they're touched monthly at most.
3. **Every sidebar item carries a description line**, so the nav is 11 two-line blocks — visually it
   reads as 22 rows. Collapsed mode drops them entirely, so the descriptions aren't load-bearing.
4. **Two "analytics" destinations** (`/analytics` board-level, `/analytics/sprint/[id]` sprint-level)
   with no visible relationship, and the sprint one is only reachable by clicking a history-table row.
5. **No cross-links.** From a squad page you cannot reach that squad's current sprint. From Home you
   cannot reach the squad's roster. The context (`?board=&sprint=`) that Home maintains is dropped by
   every other page.
6. **Logout is in the sidebar footer *and* in Home's header.** "Refresh Data" in the footer calls
   `router.refresh()`, which does not invalidate the client cache the pages actually read from.
7. **Section for a single item ×3.** "Dashboard", "Planning" and "Analytics" each hold exactly one link.

---

## 4. Proposed grouping

Three top-level destinations for daily work, one drawer for setup. Named by the question they answer.

```
━━ WORK ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  Portfolio        all my squads, one card each      (Phase 3, not built)
  Sprint           ← the Home tab shell
     Check  · will we make it?
     Report · what do I tell my boss?
     Plan   · what does next sprint look like?
     Trends · are we getting better?               (Phase 3, not built)
━━ TEAM ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  Squads           list → squad detail (roster, allocations, data sources, perf)
  People           engineers list → engineer detail
━━ SETUP ━━ (collapsed by default) ━━━━━
  Org Structure    Group → Division → Dept → Squad
  Jira             connection + data sources
  Calendar         holidays + non-dev days
  Work Types       label → category mapping
  Users            accounts, roles, memberships
  Audit Trail      who changed what
```

Route consequences:
- **`/analytics` and `/analytics/sprint/[id]` disappear from the nav.** Board-level velocity/scorecards
  become the **Trends** tab (already specced in the Phase 3 design); sprint-level flow metrics become a
  collapsible **"Flow metrics"** section inside the **Check** tab, reusing the Phase 3 snapshot cache.
- `/planning/capacity` folds into the **Plan** tab; its multi-sprint forecast table becomes a "Next 6
  sprints" section there. One leave write path survives (`/api/plan` + `POST /api/leave`).
- `ContextBar` becomes the only squad/sprint selector; `BoardSelector`/`SprintSelector` are deleted.
  Squad and People pages read `?board=` from the same context so navigation preserves it.
- Cross-links to add: Sprint header squad name → Squads detail; squad card → `/?board=X&sprint=auto`;
  engineer row → their utilization in the current sprint.
- Descriptions move to `title=` tooltips; nav becomes 11 single-line rows in 3 groups.

---

## 5. Recommended order of work

Cheapest and safest first. Each step is independently shippable.

| # | Step | Deletes | Risk | Status |
|---|---|---|---|---|
| 1 | Delete the 4 orphan pages, 6 dead API routes, 3 orphan components | ~2,700 lines | **none** — nothing links to them | ✅ done |
| 2 | Fix stale docs (`CLAUDE.md`, `app/api/.instructions.md`, Home footer) | — | none | ✅ done |
| 3 | Regroup the sidebar into WORK / TEAM / SETUP, drop description lines, remove duplicate Logout | — | cosmetic | ✅ done |
| 4 | Move `/analytics`'s three velocity charts into the **Trends** tab (Phase 3 §3); `/analytics` becomes cross-squad only | 484 | low — Trends is already specced | ✅ done |
| 5 | Move `/analytics/sprint/[id]`'s flow metrics into Check as a collapsible section; delete the page | 954 | medium — biggest single page | ✅ done |
| 6 | Fold `/planning/capacity` into the Plan tab; delete `BoardSelector` | ~805 | medium — second leave write path must go with it | **next** |
| 7 | Collapse `/api/squads` + `/api/settings/teams` into `/api/organisation/squads` | ~220 | medium — 4 call sites |
| 8 | Add the cross-links + context propagation | — | low |

Steps 1–3 alone remove **~2,700 lines with zero behavioural risk** and make the nav legible.
Steps 4–6 collapse 19 pages to 12 and remove the last duplicate leave write path.

> **After step 5:** 19 pages → 14, and the orphan scan comes back empty — no component and no API
> route is left without a caller. `/analytics/sprint/[id]` redirects to `/?board=&sprint=`, mapping
> its old `?boardId=` spelling onto the context bar's `?board=` so shared links still land on the
> right squad. `VelocityOverview` and `SprintSelector` went in step 4, having lost their last caller.
> The only thing genuinely dropped is that page's engineer-metrics CSV button; Check's Sprint Summary
> already exports a per-sprint CSV via `downloadSprintCSV`.

### Consistency wins worth taking along the way
- Adopt `components/ui/EmptyState` everywhere (5 hand-rolled empty states today)
- Delete both local `KPICard` copies in favour of `components/ui/KPICard`
- `StatusBadge` is used by 4 surfaces and hand-rolled by ~6 more
- Home's header actions (Send Report, Export PDF, Logout) belong in one overflow menu, not 3 buttons
