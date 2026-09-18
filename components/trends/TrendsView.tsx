'use client';

// Trends tab — "are we getting better?" for one squad.
//
// Every tile divides two roster-only numbers from /api/sprint-performance/history
// (theoreticalMandays, assignedAtStart, deliveredMandays, deliveredFromCommitted,
// addedDuringSprint). Mixing a roster-only denominator with a board-wide numerator
// is the bug this basis exists to prevent.

import { useState, useMemo } from 'react';
import { useFetch } from '@/hooks/useFetch';
import { SprintVelocityData } from '@/types';
import { Spinner } from '@/components/ui/Spinner';
import { ErrorAlert } from '@/components/ui/ErrorAlert';
import { EmptyState } from '@/components/ui/EmptyState';
import {
    ComposedChart, Bar, Line, XAxis, YAxis, CartesianGrid, Tooltip,
    Legend, ResponsiveContainer, BarChart, ReferenceLine,
} from 'recharts';

export interface HistoryRow {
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

// ─── Helpers ───────────────────────────────────────────────────────────────────

const SPARK = '▁▂▃▄▅▆▇█';

/** Unicode sparkline. Flat series render mid-height rather than dividing by zero. */
function sparkline(values: number[]): string {
    if (values.length === 0) return '';
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min;
    return values
        .map(v => SPARK[span === 0 ? 3 : Math.min(SPARK.length - 1, Math.floor(((v - min) / span) * (SPARK.length - 1)))])
        .join('');
}

const pct = (num: number, den: number): number | null =>
    den > 0 ? Math.round((num / den) * 1000) / 10 : null;

function shortSprintLabel(name: string): string {
    const m = name.match(/(\d+)$/);
    return m ? `S${m[1]}` : name.slice(-6);
}

function fmtRange(start: string, end: string): string {
    const f = (d: string) => new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    return `${f(start)} – ${f(end)}`;
}

/**
 * Change between the most recent up-to-3 sprints and the 3 before them. Null until
 * there is at least one sprint on each side — a "trend" off a single data point is
 * noise dressed up as a signal.
 */
function trendDelta(chronological: (number | null)[]): number | null {
    const vals = chronological.filter((v): v is number => v !== null);
    if (vals.length < 2) return null;
    const recent = vals.slice(-3);
    const prior = vals.slice(-6, -3);
    if (prior.length === 0) return null;
    const avg = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
    return Math.round((avg(recent) - avg(prior)) * 10) / 10;
}

// ─── KPI tile ──────────────────────────────────────────────────────────────────

interface TileProps {
    label: string;
    hint: string;
    series: (number | null)[];   // chronological
    /** Which direction is good — churn going up is bad, throughput going up is good. */
    goodDirection: 'up' | 'down';
    suffix?: string;
}

function TrendTile({ label, hint, series, goodDirection, suffix = '%' }: TileProps) {
    const values = series.filter((v): v is number => v !== null);
    const latest = values.length ? values[values.length - 1] : null;
    const delta = trendDelta(series);

    const deltaTone = delta === null || delta === 0
        ? 'text-muted-foreground'
        : (delta > 0) === (goodDirection === 'up')
            ? 'text-emerald-400'
            : 'text-red-400';

    return (
        <div className="bg-card border border-border rounded-xl p-4 flex flex-col gap-1.5">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground" title={hint}>
                {label}
            </p>
            <p className="text-2xl font-bold tabular-nums text-foreground">
                {latest === null ? '—' : `${latest.toFixed(1)}${suffix}`}
            </p>
            <div className="flex items-center gap-2">
                <span className="font-mono text-sm text-purple-400 leading-none" aria-hidden="true">
                    {sparkline(values)}
                </span>
                <span className={`text-[11px] font-medium tabular-nums ${deltaTone}`}>
                    {delta === null ? '—' : `${delta > 0 ? '+' : ''}${delta.toFixed(1)}${suffix}`}
                </span>
            </div>
            <p className="text-[10px] text-muted-foreground leading-snug">{hint}</p>
        </div>
    );
}

// ─── Chart chrome (moved here from the analytics page) ─────────────────────────

/* eslint-disable @typescript-eslint/no-explicit-any */
function CommitLegend({ payload }: any) {
    if (!payload) return null;
    return (
        <div className="flex flex-wrap items-center justify-center gap-x-5 gap-y-1 mt-2 text-[11px]">
            {payload.map((entry: any) => {
                const isLine = entry.type === 'line';
                return (
                    <div key={entry.value} className="flex items-center gap-1.5">
                        {isLine ? (
                            <>
                                <svg width="20" height="10" className="flex-shrink-0">
                                    <line x1="0" y1="5" x2="20" y2="5" stroke={entry.color} strokeWidth={2} />
                                    <circle cx="10" cy="5" r="3" fill={entry.color} />
                                </svg>
                                <span style={{ color: entry.color }} className="font-medium">{entry.value}</span>
                                <span className="text-muted-foreground">(right axis)</span>
                            </>
                        ) : (
                            <>
                                <span className="inline-block w-3 h-3 rounded-sm flex-shrink-0" style={{ backgroundColor: entry.color }} />
                                <span style={{ color: entry.color }} className="font-medium">{entry.value}</span>
                            </>
                        )}
                    </div>
                );
            })}
            <div className="flex items-center gap-1.5">
                <svg width="20" height="10" className="flex-shrink-0">
                    <line x1="0" y1="5" x2="20" y2="5" stroke="#4ade80" strokeWidth={1.5} strokeDasharray="3 3" />
                </svg>
                <span className="text-[#4ade80] font-medium">80% Target</span>
            </div>
        </div>
    );
}

function CommitTooltip({ active, payload, label }: any) {
    if (!active || !payload?.length) return null;
    const d = payload[0]?.payload;
    return (
        <div className="bg-card border border-border rounded-lg p-3 text-xs shadow-xl min-w-[180px]">
            <p className="font-bold text-foreground mb-2">{d?.fullName || label}</p>
            <div className="space-y-1">
                {payload.map((p: any) => (
                    <div key={p.dataKey} className="flex justify-between gap-4">
                        <span style={{ color: p.color }}>{p.name}</span>
                        <span className="font-semibold tabular-nums">{p.value ?? '—'}</span>
                    </div>
                ))}
            </div>
        </div>
    );
}

function BreakdownTooltip({ active, payload, label }: any) {
    if (!active || !payload?.length) return null;
    const d = payload[0]?.payload;
    const total = (payload as any[]).reduce((s: number, p: any) => s + (p.value || 0), 0);
    return (
        <div className="bg-card border border-border rounded-lg p-3 text-xs shadow-xl min-w-[200px]">
            <p className="font-bold text-foreground mb-2">{d?.fullName || label}</p>
            <div className="space-y-1">
                {payload.map((p: any) => (
                    <div key={p.dataKey} className="flex justify-between gap-4">
                        <span style={{ color: p.color }}>{p.name}</span>
                        <span className="font-semibold tabular-nums">{p.value ?? 0} pts</span>
                    </div>
                ))}
                <div className="border-t border-border pt-1 mt-1 flex justify-between">
                    <span className="text-muted-foreground">Total</span>
                    <span className="font-bold tabular-nums">{total} pts</span>
                </div>
            </div>
        </div>
    );
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// ─── Main ──────────────────────────────────────────────────────────────────────

export default function TrendsView({
    boardId,
    onOpenSprint,
}: {
    boardId: number;
    onOpenSprint: (sprintId: number) => void;
}) {
    const [sprintCount, setSprintCount] = useState(8);

    const { data: historyResult, loading: historyLoading, error: historyError } =
        useFetch<{ history: HistoryRow[] }>(`/api/sprint-performance/history?boardId=${boardId}&maxSprints=${sprintCount}`, { deps: [sprintCount] });
    const { data: velocityData, loading: velocityLoading, error: velocityError } =
        useFetch<SprintVelocityData>(`/api/planning/sprint-velocity?boardId=${boardId}&count=${sprintCount}`, { deps: [sprintCount] });

    // The API returns newest-first; every chart and sparkline reads left-to-right in time.
    const rows = useMemo(
        () => [...(historyResult?.history ?? [])].sort(
            (a, b) => new Date(a.startDate).getTime() - new Date(b.startDate).getTime()),
        [historyResult],
    );
    const sprints = velocityData?.sprints ?? [];

    const series = useMemo(() => ({
        throughput: rows.map(r => pct(r.deliveredMandays, r.theoreticalMandays)),
        // Capped at 100: finishing more than was committed is scope growth, not a
        // better-kept plan, and uncapped it would hide a missed commitment.
        planHit: rows.map(r => {
            const v = pct(r.deliveredFromCommitted, r.assignedAtStart);
            return v === null ? null : Math.min(100, v);
        }),
        churn: rows.map(r => pct(r.addedDuringSprint, r.assignedAtStart)),
        utilization: rows.map(r => (r.theoreticalMandays > 0 ? r.utilization : null)),
    }), [rows]);

    const commitChart = useMemo(() => sprints.map(e => ({
        name: shortSprintLabel(e.sprint.name),
        fullName: e.sprint.name,
        committed: e.committedPoints,
        actual: e.actualPoints,
        added: e.addedMidSprintPoints,
        accuracy: e.commitmentAccuracy,
    })), [sprints]);

    const pctDomain = useMemo(() => {
        if (!sprints.length) return [0, 150] as [number, number];
        const maxAcc = Math.max(...sprints.map(e => e.commitmentAccuracy));
        return [0, Math.max(150, Math.ceil(maxAcc / 20) * 20 + 20)] as [number, number];
    }, [sprints]);

    const breakdownChart = useMemo(() => sprints.map(e => ({
        name: shortSprintLabel(e.sprint.name),
        fullName: e.sprint.name,
        'Stories (committed)': e.breakdown.stories.committed,
        'Sub-Tasks (committed)': e.breakdown.subTasks.committed,
        'Sub-Chores (committed)': e.breakdown.subChores.committed,
        'Incidents (committed)': e.breakdown.incidents.committed,
        'Added Mid-Sprint': e.addedMidSprintPoints,
    })), [sprints]);

    const deltaChart = useMemo(() => sprints.map(e => ({
        name: shortSprintLabel(e.sprint.name),
        fullName: e.sprint.name,
        'Committed Δ': e.committedDelta,
        'Actual Δ': e.actualDelta,
    })), [sprints]);

    const loading = historyLoading || velocityLoading;
    const error = historyError || velocityError;

    return (
        <div className="space-y-6 animate-fadeIn">
            {/* Range control */}
            <div className="flex items-center justify-between gap-4 flex-wrap">
                <div>
                    <h2 className="text-lg font-bold text-foreground">Trends</h2>
                    <p className="text-sm text-muted-foreground">How this squad has moved over its last {sprintCount} closed sprints</p>
                </div>
                <div>
                    <p className="text-xs text-muted-foreground mb-1.5 font-medium">Last N sprints</p>
                    <div className="flex rounded-lg border border-border overflow-hidden" role="group" aria-label="Number of sprints">
                        {[4, 6, 8, 10, 12].map(n => (
                            <button
                                key={n}
                                onClick={() => setSprintCount(n)}
                                aria-pressed={sprintCount === n}
                                className={`px-3 py-1.5 text-xs font-medium transition-colors ${sprintCount === n
                                    ? 'bg-foreground text-background'
                                    : 'text-muted-foreground hover:bg-muted'}`}
                            >
                                {n}
                            </button>
                        ))}
                    </div>
                </div>
            </div>

            {error && <ErrorAlert message={error} variant="card" />}

            {loading && (
                <div className="flex items-center justify-center py-20 gap-3 text-muted-foreground">
                    <Spinner size="md" />
                    <span className="text-sm">Loading {sprintCount} sprints of history…</span>
                </div>
            )}

            {!loading && !error && rows.length === 0 && (
                <EmptyState message="No closed sprints yet — trends compare finished sprints, so numbers appear here once this squad closes one." />
            )}

            {!loading && !error && rows.length > 0 && (
                <>
                    {/* KPI tiles */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                        <TrendTile
                            label="Throughput"
                            hint="Delivered mandays ÷ theoretical mandays — how much of the squad's available capacity turned into finished work."
                            series={series.throughput}
                            goodDirection="up"
                        />
                        <TrendTile
                            label="Plan hit rate"
                            hint="Committed work that actually shipped, capped at 100%. Low means the sprint plan kept slipping."
                            series={series.planHit}
                            goodDirection="up"
                        />
                        <TrendTile
                            label="Scope churn"
                            hint="Work added mid-sprint ÷ work committed at start. High means the plan is being rewritten as it runs."
                            series={series.churn}
                            goodDirection="down"
                        />
                        <TrendTile
                            label="Utilization"
                            hint="Assigned-at-start mandays ÷ theoretical mandays — how full the sprint was when it began."
                            series={series.utilization}
                            goodDirection="up"
                        />
                    </div>

                    {/* Compact history */}
                    <div className="bg-card border border-border rounded-xl overflow-hidden">
                        <div className="px-4 py-3 border-b border-border">
                            <h3 className="text-sm font-semibold text-foreground">Sprint by sprint</h3>
                            <p className="text-[11px] text-muted-foreground">Open a sprint to see its Check view</p>
                        </div>
                        <div className="overflow-x-auto">
                            <table className="w-full text-sm">
                                <thead>
                                    <tr className="text-muted-foreground border-b border-border text-xs uppercase tracking-wider">
                                        <th scope="col" className="text-left font-semibold py-2 px-4">Sprint</th>
                                        <th scope="col" className="text-left font-semibold py-2 pr-3">Period</th>
                                        <th scope="col" className="text-left font-semibold py-2 pr-3 min-w-[160px]">Throughput</th>
                                        <th scope="col" className="text-right font-semibold py-2 pr-3">Util</th>
                                        <th scope="col" className="text-right font-semibold py-2 pr-4">Churn</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {[...rows].reverse().map(row => {
                                        const throughput = pct(row.deliveredMandays, row.theoreticalMandays);
                                        const churn = pct(row.addedDuringSprint, row.assignedAtStart);
                                        return (
                                            <tr
                                                key={row.sprintId}
                                                onClick={(e) => {
                                                    if ((e.target as HTMLElement).closest('button')) return;
                                                    onOpenSprint(row.sprintId);
                                                }}
                                                className="border-b border-border/50 last:border-0 hover:bg-muted/30 transition-colors cursor-pointer group"
                                            >
                                                <td className="py-2.5 px-4 font-medium text-foreground max-w-[220px] truncate">
                                                    <button
                                                        type="button"
                                                        onClick={() => onOpenSprint(row.sprintId)}
                                                        className="hover:underline group-hover:text-purple-400 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-400 rounded"
                                                    >
                                                        {row.name}
                                                    </button>
                                                </td>
                                                <td className="py-2.5 pr-3 text-muted-foreground whitespace-nowrap text-xs">
                                                    {fmtRange(row.startDate, row.endDate)}
                                                </td>
                                                <td className="py-2.5 pr-3">
                                                    {throughput === null ? (
                                                        <span className="text-xs text-muted-foreground">no capacity data</span>
                                                    ) : (
                                                        <div className="flex items-center gap-2">
                                                            <div className="h-1.5 flex-1 min-w-[70px] bg-muted rounded-full overflow-hidden">
                                                                <div
                                                                    className="h-full bg-emerald-500 rounded-full"
                                                                    style={{ width: `${Math.min(100, throughput)}%` }}
                                                                />
                                                            </div>
                                                            <span className="text-xs tabular-nums text-muted-foreground w-12 text-right">
                                                                {throughput.toFixed(0)}%
                                                            </span>
                                                        </div>
                                                    )}
                                                </td>
                                                <td className="py-2.5 pr-3 text-right">
                                                    <UtilBadge value={row.theoreticalMandays > 0 ? row.utilization : null} />
                                                </td>
                                                <td className="py-2.5 pr-4 text-right">
                                                    <ChurnBadge value={churn} />
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    </div>

                    {/* Charts moved over from the old Analytics page */}
                    {sprints.length > 0 && (
                        <>
                            <div className="bg-card border border-border rounded-xl p-5">
                                <h3 className="text-sm font-semibold text-foreground mb-1">Committed vs Actual</h3>
                                <p className="text-[11px] text-muted-foreground mb-4">Story points committed at sprint start vs actually delivered. Line shows commitment accuracy %.</p>
                                <ResponsiveContainer width="100%" height={300}>
                                    <ComposedChart data={commitChart} margin={{ top: 10, right: 30, left: 0, bottom: 0 }}>
                                        <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
                                        <XAxis dataKey="name" tick={{ fontSize: 11, fill: 'hsl(var(--muted-foreground))' }} />
                                        <YAxis yAxisId="pts" tick={{ fontSize: 11, fill: 'hsl(var(--muted-foreground))' }}
                                            label={{ value: 'Story Points', angle: -90, position: 'insideLeft', offset: 10, style: { fontSize: 10, fill: 'hsl(var(--muted-foreground))' } }} />
                                        <YAxis yAxisId="pct" orientation="right" domain={pctDomain} tickFormatter={(v: number) => `${v}%`}
                                            tick={{ fontSize: 11, fill: 'hsl(var(--muted-foreground))' }}
                                            label={{ value: 'Accuracy %', angle: 90, position: 'insideRight', offset: 10, style: { fontSize: 10, fill: 'hsl(var(--muted-foreground))' } }} />
                                        <Tooltip content={<CommitTooltip />} />
                                        <Legend content={<CommitLegend />} />
                                        <Bar yAxisId="pts" dataKey="committed" name="Committed" fill="#6366f1" radius={[3, 3, 0, 0]} />
                                        <Bar yAxisId="pts" dataKey="actual" name="Delivered" fill="#10b981" radius={[3, 3, 0, 0]} />
                                        <Bar yAxisId="pts" dataKey="added" name="Added Mid-Sprint" fill="#f59e0b" radius={[3, 3, 0, 0]} />
                                        <Line yAxisId="pct" type="monotone" dataKey="accuracy" name="Accuracy %" stroke="#c084fc" strokeWidth={2} dot={{ r: 4 }} activeDot={{ r: 6 }} />
                                        <ReferenceLine yAxisId="pct" y={80} stroke="#4ade80" strokeDasharray="4 4" label={{ value: '80% target', position: 'left', fill: '#4ade80', fontSize: 10 }} />
                                    </ComposedChart>
                                </ResponsiveContainer>
                            </div>

                            <div className="bg-card border border-border rounded-xl p-5">
                                <h3 className="text-sm font-semibold text-foreground mb-1">Commitment Breakdown by Issue Type</h3>
                                <p className="text-[11px] text-muted-foreground mb-4">What types of work drive committed story points per sprint.</p>
                                <ResponsiveContainer width="100%" height={260}>
                                    <BarChart data={breakdownChart} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
                                        <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
                                        <XAxis dataKey="name" tick={{ fontSize: 11, fill: 'hsl(var(--muted-foreground))' }} />
                                        <YAxis tick={{ fontSize: 11, fill: 'hsl(var(--muted-foreground))' }} />
                                        <Tooltip content={<BreakdownTooltip />} />
                                        <Legend wrapperStyle={{ fontSize: 11 }} />
                                        <Bar dataKey="Stories (committed)" stackId="a" fill="#818cf8" />
                                        <Bar dataKey="Sub-Tasks (committed)" stackId="a" fill="#34d399" />
                                        <Bar dataKey="Sub-Chores (committed)" stackId="a" fill="#a78bfa" />
                                        <Bar dataKey="Incidents (committed)" stackId="a" fill="#f87171" />
                                        <Bar dataKey="Added Mid-Sprint" stackId="a" fill="#f59e0b" radius={[3, 3, 0, 0]} />
                                    </BarChart>
                                </ResponsiveContainer>
                            </div>

                            <div className="bg-card border border-border rounded-xl p-5">
                                <h3 className="text-sm font-semibold text-foreground mb-1">Sprint-to-Sprint Change</h3>
                                <p className="text-[11px] text-muted-foreground mb-4">How committed and actual points changed from the previous sprint.</p>
                                <ResponsiveContainer width="100%" height={220}>
                                    <ComposedChart data={deltaChart} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
                                        <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
                                        <XAxis dataKey="name" tick={{ fontSize: 11, fill: 'hsl(var(--muted-foreground))' }} />
                                        <YAxis tick={{ fontSize: 11, fill: 'hsl(var(--muted-foreground))' }} />
                                        <Tooltip content={<CommitTooltip />} />
                                        <Legend wrapperStyle={{ fontSize: 11 }} />
                                        <ReferenceLine y={0} stroke="hsl(var(--border))" />
                                        <Bar dataKey="Committed Δ" fill="#6366f1" radius={[3, 3, 0, 0]} />
                                        <Bar dataKey="Actual Δ" fill="#10b981" radius={[3, 3, 0, 0]} />
                                    </ComposedChart>
                                </ResponsiveContainer>
                            </div>
                        </>
                    )}
                </>
            )}
        </div>
    );
}

// ─── Badges ────────────────────────────────────────────────────────────────────

function UtilBadge({ value }: { value: number | null }) {
    if (value === null) return <span className="text-xs text-muted-foreground">—</span>;
    // Over 100% is not "great", it is a sprint that was overbooked before it started.
    const tone =
        value > 100 ? 'bg-red-500/20 text-red-400'
            : value >= 85 ? 'bg-emerald-500/20 text-emerald-400'
                : value >= 60 ? 'bg-yellow-500/20 text-yellow-400'
                    : 'bg-orange-500/20 text-orange-400';
    return <span className={`text-xs px-2 py-0.5 rounded-full font-medium tabular-nums ${tone}`}>{value.toFixed(0)}%</span>;
}

function ChurnBadge({ value }: { value: number | null }) {
    if (value === null) return <span className="text-xs text-muted-foreground">—</span>;
    const tone =
        value >= 40 ? 'bg-red-500/20 text-red-400'
            : value >= 20 ? 'bg-yellow-500/20 text-yellow-400'
                : 'bg-emerald-500/20 text-emerald-400';
    return <span className={`text-xs px-2 py-0.5 rounded-full font-medium tabular-nums ${tone}`}>+{value.toFixed(0)}%</span>;
}
