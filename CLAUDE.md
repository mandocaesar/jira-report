# Jira Sprint Report — Project Documentation

## Overview

Internal dashboard for tracking Jira sprint utilization, team mandays, and capacity planning. Built for **Bank Sinarmas** engineering teams.

**Key concept**: In this project, **story points = mandays** (1 story point = 1 man-day).

---

## Tech Stack

| Layer       | Technology                              |
|-------------|----------------------------------------|
| Framework   | Next.js 16 (App Router)                |
| Language    | TypeScript                             |
| Styling     | Tailwind CSS v4 (dark theme, purple/pink gradients) |
| Database    | PostgreSQL 16 (via Docker Compose)     |
| ORM         | Prisma 5                               |
| Auth        | JWT (jose) with password login         |
| Font        | Inter (Google Fonts)                   |
| Deployment  | Vercel                                 |
| External APIs | Jira REST API, Indonesian Holiday sources (Google Calendar ICS, fallback guangrei dataset) |

---

## Project Structure

```
jira-report/
├── app/
│   ├── page.tsx                    # Home — context bar (squad + sprint) + Check / Report / Plan / Trends tabs
│   ├── layout.tsx                  # Root layout with Sidebar wrapper
│   ├── globals.css                 # Global styles
│   ├── login/page.tsx              # Email + password login (legacy shared password still accepted)
│   ├── planning/
│   │   └── capacity/page.tsx       # Multi-sprint capacity forecast (folds into the Plan tab — see audit)
│   ├── organisation/
│   │   ├── structure/page.tsx      # Group → Division → Department → Squad tree
│   │   ├── squads/page.tsx         # Squad list, member config, Jira sync
│   │   ├── squads/[id]/page.tsx    # Squad detail — roster, allocations, data sources, performance
│   │   └── engineers/[id?]/page.tsx# Engineer list + detail
│   ├── analytics/page.tsx          # Cross-squad only — scorecard + squad grid
│   ├── admin/
│   │   ├── users/page.tsx          # Accounts, global roles, squad memberships
│   │   └── audit/page.tsx          # Audit trail with before/after diffs
│   ├── settings/
│   │   ├── jira/page.tsx           # Jira connection + data sources
│   │   ├── holidays/page.tsx       # National holiday calendar
│   │   └── work-type-labels/page.tsx # Jira label → category mapping
│   └── api/                        # API Routes (see API section below)
├── components/
│   ├── Sidebar.tsx                 # Collapsible sidebar navigation
│   ├── ContextBar.tsx              # Squad + sprint picker, prev/next stepper, data-health chip
│   ├── report/ReportView.tsx       # EM sprint report (Report tab)
│   ├── plan/PlanView.tsx           # Member capacity table + inline leave editing (Plan tab)
│   ├── trends/TrendsView.tsx       # KPI tiles + sprint history + velocity charts (Trends tab)
│   ├── sprint/                     # DeliveryAccuracy, FlowMetrics, EmReportTable, …
│   ├── metrics/                    # SquadGrid, TeamScorecard (cross-squad only)
│   ├── organisation/               # MemberReport, MemberDetailView
│   └── ui/                         # Spinner, ErrorAlert, KPICard, StatusBadge, EmptyState, ProgressBar
├── lib/
│   ├── jira-client.ts              # Jira REST API client (boards, sprints, issues, epics)
│   ├── capacity-engine.ts          # Days-only capacity core + DB loader (canonical)
│   ├── sprint-assignment.ts        # Assigned-at-start SP, buffer, overload verdict
│   ├── task-accuracy.ts            # Hours-vs-expected accuracy lens (display only)
│   ├── em-report.ts                # EM report aggregation (committed → delivered, ad-hoc, carry-over)
│   ├── authz.ts / audit.ts         # RBAC gate + audit-log writer
│   ├── snapshot.ts                 # Closed-sprint payload cache
│   ├── context-health.ts           # Data-health checks behind the context-bar chip
│   ├── holiday-service.ts          # Holidays: DB first, external fallback
│   ├── holiday-source.ts           # Google Calendar ICS → guangrei dataset fallback
│   ├── utilization-calculator.ts   # @deprecated legacy path — new work uses capacity-engine
│   └── db.ts                       # Prisma client singleton
├── config/
│   └── team-roster.json            # Fallback roster (DB `TeamMember` is the live source)
├── types/
│   └── index.ts                    # TypeScript interfaces
├── prisma/
│   └── schema.prisma               # Database schema
├── middleware.ts                    # JWT auth middleware
├── docker-compose.yml              # PostgreSQL local dev
└── .env.local                      # Environment variables (never commit)
```

---

## Teams

Squads live in the database (`Team` + `TeamMember`), managed at **Organisation → Squads** and synced
from Jira board membership. `config/team-roster.json` is only a fallback for when the database is
unavailable.

| Team                | Board ID |
|--------------------|----------|
| Fund Transfer      | 3816     |
| Payment Collection | 3817     |

Each member has: `accountId` (Jira), `name`, `email`, `role` (engineer/qa), `title`,
`excludeFromUtilization` (set for EMs).

---

## Database (Prisma Models)

| Model                | Purpose                                                   |
|----------------------|-----------------------------------------------------------|
| `Team` / `TeamMember`| Squads and their roster (live source, synced from Jira)    |
| `OrgGroup` / `Division` / `Department` | Organisation hierarchy above squads      |
| `SprintLeave`        | Leave **day counts** per engineer per sprint               |
| `CapacityAllocation` | % of a sprint a member is allocated to a squad             |
| `NonDevDay`          | Team-specific non-working dates (offsites, demo days)      |
| `Holiday`            | National holidays — primary source for working-day math    |
| `SprintEmNote`       | Manual EM report overrides (PIC, highlights, carry-over)   |
| `SprintSnapshot`     | Cached API payloads for closed sprints                     |
| `SprintMetrics`      | Historical sprint metrics snapshots                        |
| `User` / `SquadMembership` | Accounts, global roles, per-squad roles              |
| `AuditLog`           | Who changed what, with before/after JSON                   |
| `DataSource` / `JiraConnection` / `WorkTypeLabel` | Jira sync + label config      |
| `EngineerCapacity`   | @deprecated — superseded by `CapacityAllocation`           |
| `Leave`              | Date-range leave (not yet used by the capacity engine)     |

**Connection**: Set `POSTGRES_PRISMA_URL` in `.env.local`. Local dev uses Docker Compose PostgreSQL.

---

## API Routes

| Method  | Endpoint                          | Purpose                                    |
|---------|-----------------------------------|--------------------------------------------|
| POST    | `/api/auth/login`                 | Email + password (or legacy shared password) → JWT cookie |
| POST    | `/api/auth/logout`                | Clear auth cookie                          |
| GET     | `/api/boards`                     | List Jira boards                           |
| GET     | `/api/sprints?boardId=X`          | List sprints for a board                   |
| GET     | `/api/sprint/[id]?boardId=X`      | Sprint detail with utilization data        |
| GET     | `/api/sprint-performance`         | Capacity, buffer, accuracy, engineer metrics |
| GET     | `/api/sprint-performance/em-report` | EM sprint report payload                 |
| GET     | `/api/sprint-performance/history` | Sprint-over-sprint history rows            |
| GET     | `/api/plan`                       | Plan tab — per-member capacity + leave     |
| GET     | `/api/epic-breakdown?boardId&sprintId` | Epic-level point breakdown            |
| GET     | `/api/metrics?boardId&sprintId`   | Flow metrics (cycle/lead time, weekly breakdown) |
| GET     | `/api/context/health`             | Data-health checks for the context bar     |
| GET     | `/api/holidays?year=X`            | Indonesian public holidays (DB-backed)     |
| GET/POST| `/api/leave`                      | Manage sprint leave days                   |
| GET     | `/api/planning/forecast?boardId&months` | Sprint capacity forecast              |
| GET     | `/api/planning/sprint-velocity`   | Committed vs actual velocity series        |
| CRUD    | `/api/organisation/squads`        | Squads, sync, discover, allocations, performance |
| CRUD    | `/api/organisation/engineers`     | Engineer list + detail                     |
| CRUD    | `/api/admin/users`                | Accounts, roles, squad memberships (admin) |
| GET     | `/api/admin/audit`                | Audit log (admin)                          |
| POST    | `/api/report/pdf`                 | Render the sprint report as PDF            |

Add `?refresh=true` to the snapshot-backed routes (`/api/sprint/[id]`, `/api/sprint-performance`,
`/api/sprint-performance/em-report`) to bypass the closed-sprint cache.

---

## Authentication & Authorization

- **Method**: Email + password against the `User` table (bcrypt hashes)
- **Legacy path**: the shared `AUTH_PASSWORD` still logs in and bootstraps an admin account —
  retire it by rotating/removing the env var once every user has their own account
- **Token**: JWT stored in `auth-token` cookie, verified by `middleware.ts`
- **Secret**: `AUTH_SECRET` env var (for JWT signing)
- **Public routes**: `/login`, `/api/auth/login`

### Roles

- **Global role** (`User.role`): `admin` | `em` | `lead` | `viewer` — `admin` can do everything
- **Per-squad role** (`SquadMembership.role`): `em` | `lead` | `viewer`
- `lib/authz.ts` exposes a pure `can(user, action, teamId)` gate. Every mutating route calls it and
  writes an `AuditLog` row via `lib/audit.ts`:
  - `edit_report`, `edit_leave` → squad `em` or `lead`
  - `manage_roster` → squad `em`
  - `admin_settings`, `view_audit` → global `admin` only

---

## Key Business Logic

The capacity model is **days-only** — mandays are computed purely from calendar days, leave-day
counts, and allocation percentages. Hours never feed capacity math anywhere; hours exist only as a
separate, display-only accuracy lens (see below).

### Capacity Engine (`lib/capacity-engine.ts`)

- Sprint working days = weekdays in the sprint − Indonesian holidays − non-dev days (team-specific
  non-working dates, e.g. offsites)
- Theoretical mandays per roster member = sprint working days × allocation factor − leave days
  (clamped to ≥ 0; a negative leave-day count also clamps to 0)
- Leave days come from `SprintLeave` (day counts per engineer per sprint, entered via
  Capacity Planning), not date ranges
- Allocation factor comes from `CapacityAllocation` (% of the sprint a member is allocated to this
  team); defaults to 1 (fully allocated) when no allocation record exists
- Excluded roster members (e.g. EMs) always contribute 0 theoretical mandays

### SP Assignment & Buffer (`lib/sprint-assignment.ts`)

- Assigned-at-start mandays = story points assigned to a member as of sprint start (1 SP = 1
  manday)
- Buffer = theoretical mandays − assigned-at-start mandays (positive = spare capacity, negative =
  already overloaded at sprint start)
- Added-during-sprint = points added mid-sprint (scope creep); overload SP = the portion of that
  addition that didn't fit inside the buffer
- Verdict = `fit` or `overload`, computed per member and for the team
- Utilization % = team assigned-at-start mandays ÷ team theoretical mandays × 100

### Task Accuracy — hours lens (`lib/task-accuracy.ts`)

- `HOURS_PER_MANDAY` (`lib/constants.ts`) = **6** — the only SP↔hours conversion anywhere in the app
- Expected hours per issue = story points × `HOURS_PER_MANDAY`
- Accuracy ratio = logged worklog hours ÷ expected hours, per issue/member/team
- Display-only: this ratio is a calibration/coaching signal and never adjusts capacity or
  utilization numbers

### Capacity Planning (`app/planning/capacity/page.tsx`)

- Forecasts upcoming sprint capacity per engineer using the days-only capacity engine
- Accounts for leave days, non-dev days, holidays, and allocation records
- Shows: theoretical mandays, buffer, and team capacity per sprint

### Issue Categorization

- **Product**: Story, Task, Sub-task (default)
- **Technical Initiatives**: Technical Initiative, Chore
- **Incident**: Incident, Bug, Defect

### Team Filtering

- Uses `JIRA_BOARD_TEAM_MAP` env var (format: `boardId1:teamId1,boardId2:teamId2`)
- Filters issues by `customfield_10001` (Team field) client-side

---

## Environment Variables

```env
# Jira API
JIRA_DOMAIN=your-domain.atlassian.net
JIRA_EMAIL=your-email@company.com
JIRA_API_TOKEN=your-jira-api-token
JIRA_PROJECT_KEY=YOUR_PROJECT
JIRA_BOARD_TEAM_MAP=boardId1:teamId1,boardId2:teamId2

# Auth
AUTH_PASSWORD=changeme123
AUTH_SECRET=generate-a-random-32-character-string

# Database (local Docker)
POSTGRES_PRISMA_URL=postgresql://postgres:postgres@localhost:5432/jira_report
```

---

## Development Commands

```bash
# Start local database
docker compose up -d

# Run Prisma migrations
npx prisma migrate dev

# Start dev server
pnpm run dev

# Generate Prisma client
npx prisma generate

# Open Prisma Studio
npx prisma studio
```

---

## Design Guidelines

- **Theme**: Dark mode with purple/pink gradient accents
- **Colors**: Gray-900 backgrounds, purple-500/pink-500 accents, glassmorphism effects
- **Cards**: `rounded-2xl`, `backdrop-blur-sm`, gradient borders
- **Animations**: Fade-in, pulse, spin loaders
- **Font**: Inter
- **UI Pattern**: `ContextBar` (squad + sprint, chosen once) → tab → data display. New pages read
  `?board=` / `?sprint=` from the URL rather than adding their own pickers.
- **Sidebar**: Collapsible, dark themed, three groups — **Work** (Sprint, Analytics), **Team**
  (Squads, People), **Setup** (Org Structure, Jira, Holidays, Work Types, Users, Audit Trail)

---

## Important Notes

1. **Story Points = Mandays**: This is a fundamental assumption in this project
2. **Jira custom fields**: Story points use `customfield_10036` and `customfield_10052` (QA)
3. **Holidays**: DB `Holiday` table is the primary source (Settings → Holidays); external fallback/import uses Google Calendar ICS with guangrei dataset backup (`lib/holiday-source.ts`, cached 24h). `libur.deno.dev` is dead.
4. **Database is optional**: The app works without a database (gracefully degrades)
5. **Team roster lives in the database**: `Team` / `TeamMember`, synced from Jira board membership.
   `config/team-roster.json` is a fallback only.
6. **Deployed on Vercel**: Uses Vercel Postgres in production
7. **Closed sprints are snapshotted**: their payloads are cached in `SprintSnapshot` and served
   instantly. Active and future sprints are always recomputed.
8. **UI consolidation in progress**: see `docs/superpowers/specs/2026-09-18-ui-consolidation-audit.md`
   — single-squad analytics now live in the Home **Trends** tab and flow metrics in **Check**;
   `/planning/capacity` still needs folding into the Plan tab. Anything that needs a squad selected
   belongs on Home under the context bar, not on a new page with its own picker.
