'use client';

// Flow metrics for one sprint — delivery speed, cycle/lead time, issue breakdown
// and the weekly charts. Lifted out of the old /analytics/sprint/[id] page so it
// sits inside the Check tab, under the context bar's squad and sprint.

import { useState } from 'react';
import { useFetch } from '@/hooks/useFetch';
import { MetricsData } from '@/types';
import { Spinner } from '@/components/ui/Spinner';
import { ErrorAlert } from '@/components/ui/ErrorAlert';
import { EmptyState } from '@/components/ui/EmptyState';
import CollapsibleSection from '@/components/CollapsibleSection';
import {
    BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend,
    LineChart, Line, ResponsiveContainer,
} from 'recharts';

// ─── Helpers ───────────────────────────────────────────────────────────────────

function formatDuration(hours: number | null): string {
    if (hours === null) return '—';
    if (hours < 1) return `${Math.round(hours * 60)}m`;
    if (hours < 24) return `${hours.toFixed(1)}h`;
    const days = hours / 24;
    if (days < 1.5) return `${hours.toFixed(0)}h`;
    return `${days.toFixed(1)}d`;
}

function getTimeColor(hours: number | null, thresholds: [number, number]): string {
    if (hours === null) return 'text-muted-foreground';
    if (hours <= thresholds[0]) return 'text-green-400';
    if (hours <= thresholds[1]) return 'text-yellow-400';
    return 'text-red-400';
}

// ─── Main ──────────────────────────────────────────────────────────────────────

export default function FlowMetrics({ boardId, sprintId }: { boardId: number; sprintId: number }) {
    const { data, loading, error } = useFetch<MetricsData>(
        `/api/metrics?sprintId=${sprintId}&boardId=${boardId}`,
    );

    if (loading) {
        return (
            <div className="flex items-center justify-center py-16 gap-3 text-muted-foreground">
                <Spinner size="md" />
                <span className="text-sm">Loading flow metrics…</span>
            </div>
        );
    }
    if (error) return <ErrorAlert message={error} variant="card" />;
    if (!data) return <EmptyState message="No flow metrics for this sprint" />;

    return (
        <div className="space-y-8">
            <AiSummary data={data} boardId={boardId} sprintId={sprintId} />
            <TimeMetricsCards data={data} />
            <CycleTimeCards data={data} />
            <IssueBreakdownCards data={data} />
            {data.memberTimeMetrics && data.memberTimeMetrics.length > 0 && (
                <CollapsibleSection title="Team Delivery Performance" defaultOpen={false}>
                    <MemberTimeMetricsTable data={data} />
                </CollapsibleSection>
            )}
            <IssueTotalsCards data={data} />
            <WeeklyIssueChart data={data} />
            <CompletionRateChart data={data} />
        </div>
    );
}

// ─── AI narrative ──────────────────────────────────────────────────────────────

function AiSummary({ data, boardId, sprintId }: { data: MetricsData; boardId: number; sprintId: number }) {
    const [summary, setSummary] = useState<string | null>(null);
    const [generating, setGenerating] = useState(false);
    const [aiError, setAiError] = useState<string | null>(null);

    const generate = async () => {
        setGenerating(true);
        setAiError(null);
        try {
            const response = await fetch('/api/ai-metrics-summary', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ type: 'sprint', sprintMetrics: data, sprintId, boardId }),
            });
            const body = await response.json();
            if (!response.ok) throw new Error(body.error || 'Failed to generate summary');
            setSummary(body.summary);
        } catch (err) {
            setAiError(err instanceof Error ? err.message : 'An error occurred');
        } finally {
            setGenerating(false);
        }
    };

    if (!summary && !aiError) {
        return (
            <button
                onClick={generate}
                disabled={generating}
                className="px-4 py-2 bg-amber-500/10 border border-amber-500/30 rounded-lg text-sm font-medium text-amber-400 hover:bg-amber-500/20 transition-colors disabled:opacity-40 flex items-center gap-2"
            >
                {generating ? <Spinner size="sm" /> : (
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z" /></svg>
                )}
                AI Analysis
            </button>
        );
    }

    return (
        <div className="p-6 bg-muted/50 border border-border rounded-xl shadow-sm relative animate-fadeIn">
            <h3 className="text-lg font-bold text-foreground flex items-center gap-2 mb-4">
                <svg className="w-5 h-5 text-amber-400" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z" /></svg>
                AI Sprint Analysis
            </h3>
            {aiError ? (
                <div className="text-red-400 text-sm">{aiError}</div>
            ) : (
                <div className="text-sm text-foreground/80 space-y-4 leading-relaxed">
                    {summary?.split('\n').filter(line => line.trim()).map((line, i) => {
                        if (line.startsWith('**')) {
                            return (
                                <h4 key={i} className="text-sm font-bold text-muted-foreground tracking-wide uppercase mt-6 mb-2 first:mt-0 border-b border-border pb-1 inline-block">
                                    {line.replace(/\*\*/g, '')}
                                </h4>
                            );
                        }
                        const isListItem = line.startsWith('-') || line.startsWith('*');
                        const cleanLine = line.replace(/^\*?\*?[-*]\s+/, '').replace(/\*\*([^*]+)\*\*/g, '<strong class="text-foreground font-bold">$1</strong>');
                        return (
                            <div key={i} className={`flex gap-3 items-start ${!isListItem ? 'ml-4' : ''}`}>
                                {isListItem && <span className="text-muted-foreground mt-[5px] flex-shrink-0 text-xs">•</span>}
                                <span dangerouslySetInnerHTML={{ __html: cleanLine }} className="font-medium" />
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
}

// ─── Sections ──────────────────────────────────────────────────────────────────

function SectionHeading({ icon, title, subtitle, tone }: { icon: React.ReactNode; title: string; subtitle: string; tone: string }) {
    return (
        <div className="flex items-center gap-3 mb-4">
            <div className={`w-10 h-10 rounded-xl flex items-center justify-center ${tone}`}>{icon}</div>
            <div>
                <h3 className="text-lg font-bold text-foreground">{title}</h3>
                <p className="text-sm text-muted-foreground">{subtitle}</p>
            </div>
        </div>
    );
}

function TimeMetricsCards({ data }: { data: MetricsData }) {
    const { timeMetrics } = data;
    const cards = [
        { label: 'Mean Time to Deliver', sublabel: 'Sprint Start → In Progress', value: timeMetrics.meanTimeToDeliver, sample: timeMetrics.sampleSize.deliver, thresholds: [24, 72] as [number, number], icon: '⚡' },
        { label: 'Mean Time to Test', sublabel: 'In Progress → QA/Review', value: timeMetrics.meanTimeToTest, sample: timeMetrics.sampleSize.test, thresholds: [48, 120] as [number, number], icon: '🧪' },
        { label: 'Mean Time to Done', sublabel: 'Sprint Start → Done', value: timeMetrics.meanTimeToDone, sample: timeMetrics.sampleSize.done, thresholds: [120, 240] as [number, number], icon: '✅' },
    ];

    return (
        <div>
            <SectionHeading
                tone="bg-foreground"
                icon={<svg className="w-5 h-5 text-background" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>}
                title="Delivery Speed"
                subtitle="Average time for issue lifecycle stages"
            />
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                {cards.map(card => (
                    <div key={card.label} className="p-6 bg-muted/50 rounded-xl border border-border">
                        <div className="flex items-center gap-2 mb-3">
                            <span className="text-xl">{card.icon}</span>
                            <div>
                                <div className="text-sm font-semibold text-foreground">{card.label}</div>
                                <div className="text-[10px] text-muted-foreground">{card.sublabel}</div>
                            </div>
                        </div>
                        <div className={`text-4xl font-bold mb-1 ${getTimeColor(card.value, card.thresholds)}`}>
                            {formatDuration(card.value)}
                        </div>
                        <div className="text-[10px] text-muted-foreground">Based on {card.sample} issue{card.sample !== 1 ? 's' : ''}</div>
                    </div>
                ))}
            </div>
        </div>
    );
}

function CycleTimeCards({ data }: { data: MetricsData }) {
    const ct = data.cycleTimeMetrics;
    if (!ct) return null;

    const cycleColor = (days: number | null, thresholds: [number, number]) => {
        if (days === null) return 'text-muted-foreground';
        if (days <= thresholds[0]) return 'text-green-400';
        if (days <= thresholds[1]) return 'text-yellow-400';
        return 'text-red-400';
    };

    const cards = [
        { label: 'Avg Cycle Time', sublabel: 'In Progress → Done', display: ct.avgCycleTimeDays !== null ? `${ct.avgCycleTimeDays}d` : '—', color: cycleColor(ct.avgCycleTimeDays, [5, 10]) },
        { label: 'Avg Lead Time', sublabel: 'Created → Done', display: ct.avgLeadTimeDays !== null ? `${ct.avgLeadTimeDays}d` : '—', color: cycleColor(ct.avgLeadTimeDays, [7, 14]) },
        { label: 'Throughput', sublabel: 'Issues completed', display: `${ct.throughput}`, color: 'text-foreground' },
    ];

    return (
        <div>
            <SectionHeading
                tone="bg-cyan-500/20"
                icon={<svg className="w-5 h-5 text-cyan-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>}
                title="Cycle & Lead Time"
                subtitle={`Average business days · ${ct.sampleSize} issues measured`}
            />
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                {cards.map(card => (
                    <div key={card.label} className="p-6 bg-muted/50 rounded-xl border border-border">
                        <div className="text-sm font-semibold text-foreground mb-1">{card.label}</div>
                        <div className="text-[10px] text-muted-foreground mb-3">{card.sublabel}</div>
                        <div className={`text-4xl font-bold ${card.color}`}>{card.display}</div>
                    </div>
                ))}
            </div>
        </div>
    );
}

function IssueBreakdownCards({ data }: { data: MetricsData }) {
    const bd = data.issueBreakdown;
    if (!bd) return null;

    const completionColor = (delivered: number, total: number) => {
        if (total === 0) return 'text-muted-foreground';
        const pct = (delivered / total) * 100;
        if (pct >= 90) return 'text-green-400';
        if (pct >= 70) return 'text-blue-400';
        if (pct >= 50) return 'text-yellow-400';
        return 'text-red-400';
    };

    const cards = [
        { label: 'Sub-Tasks', delivered: bd.subTasks.delivered, total: bd.subTasks.total, bar: 'bg-blue-500' },
        { label: 'Sub-Chores', delivered: bd.subChores.delivered, total: bd.subChores.total, bar: 'bg-purple-500' },
        { label: 'Other', delivered: bd.other.delivered, total: bd.other.total, bar: 'bg-pink-500' },
    ];

    const totalDelivered = bd.subTasks.delivered + bd.subChores.delivered + bd.other.delivered;
    const totalAll = bd.subTasks.total + bd.subChores.total + bd.other.total;

    return (
        <div>
            <SectionHeading
                tone="bg-purple-500/20"
                icon={<svg className="w-5 h-5 text-purple-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" /></svg>}
                title="Issue Breakdown"
                subtitle={`Delivered vs total · ${totalDelivered}/${totalAll} completed`}
            />
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                {cards.map(card => {
                    const pct = card.total > 0 ? Math.round((card.delivered / card.total) * 100) : 0;
                    return (
                        <div key={card.label} className="p-6 bg-muted/50 rounded-xl border border-border">
                            <div className="text-sm font-semibold text-foreground mb-3">{card.label}</div>
                            <div className="flex items-baseline gap-2 mb-2">
                                <span className={`text-3xl font-bold ${completionColor(card.delivered, card.total)}`}>{card.delivered}</span>
                                <span className="text-lg text-muted-foreground">/ {card.total}</span>
                            </div>
                            <div className="h-1.5 w-full bg-muted rounded-full overflow-hidden">
                                <div className={`h-full rounded-full ${card.bar}`} style={{ width: `${Math.min(pct, 100)}%` }} />
                            </div>
                            <div className="text-[10px] text-muted-foreground mt-1">{pct}% completion</div>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}

function MemberTimeMetricsTable({ data }: { data: MetricsData }) {
    const { memberTimeMetrics } = data;
    const cycleColor = (days: number | null) => {
        if (days === null) return 'text-muted-foreground/50';
        if (days <= 2) return 'text-green-400';
        if (days <= 5) return 'text-blue-400';
        if (days <= 10) return 'text-yellow-400';
        return 'text-red-400';
    };

    return (
        <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
                <thead>
                    <tr className="bg-muted/30 text-xs uppercase text-muted-foreground tracking-wider">
                        <th scope="col" className="p-3 pl-4 font-medium">Team Member</th>
                        <th scope="col" className="p-3 font-medium text-center">MTD</th>
                        <th scope="col" className="p-3 font-medium text-center border-l border-border">MTTD</th>
                        <th scope="col" className="p-3 font-medium text-center border-l border-border">Cycle Time</th>
                        <th scope="col" className="p-3 font-medium text-center border-l border-border">Lead Time</th>
                        <th scope="col" className="p-3 font-medium text-center border-l border-border">Throughput</th>
                        <th scope="col" className="p-3 font-medium text-center border-l border-border">Sub-Tasks</th>
                        <th scope="col" className="p-3 font-medium text-center border-l border-border">Sub-Chores</th>
                        <th scope="col" className="p-3 font-medium text-center border-l border-border">Other</th>
                    </tr>
                </thead>
                <tbody className="divide-y divide-border text-foreground/70 bg-background/30">
                    {memberTimeMetrics.map(member => (
                        <tr key={member.accountId} className="hover:bg-muted/20 transition-colors">
                            <td className="p-3 pl-4">
                                <div className="flex items-center gap-2.5">
                                    {member.avatarUrl ? (
                                        // eslint-disable-next-line @next/next/no-img-element
                                        <img src={member.avatarUrl} alt="" className="w-6 h-6 rounded-full" />
                                    ) : (
                                        <div className="w-7 h-7 rounded-full bg-muted flex items-center justify-center text-xs uppercase">
                                            {member.displayName.slice(0, 2)}
                                        </div>
                                    )}
                                    <span className="font-semibold text-foreground">{member.displayName}</span>
                                </div>
                            </td>
                            <td className="p-3 text-center">
                                {member.meanTimeToDeliver !== null ? (
                                    <span className={`font-mono font-bold ${getTimeColor(member.meanTimeToDeliver, [24, 72])}`}>{formatDuration(member.meanTimeToDeliver)}</span>
                                ) : <span className="text-muted-foreground/50">—</span>}
                            </td>
                            <td className="p-3 text-center border-l border-border">
                                {member.meanTimeToDone !== null ? (
                                    <span className={`font-mono font-bold ${getTimeColor(member.meanTimeToDone, [120, 240])}`}>{formatDuration(member.meanTimeToDone)}</span>
                                ) : <span className="text-muted-foreground/50">—</span>}
                            </td>
                            <td className="p-3 text-center border-l border-border">
                                <span className={`font-mono font-bold ${cycleColor(member.cycleTimeAvg)}`}>{member.cycleTimeAvg !== null ? `${member.cycleTimeAvg}d` : '—'}</span>
                            </td>
                            <td className="p-3 text-center border-l border-border">
                                <span className={`font-mono font-bold ${cycleColor(member.leadTimeAvg)}`}>{member.leadTimeAvg !== null ? `${member.leadTimeAvg}d` : '—'}</span>
                            </td>
                            <td className="p-3 text-center border-l border-border font-bold text-foreground">{member.throughput}</td>
                            <td className="p-3 text-center border-l border-border tabular-nums">
                                <span className="font-semibold text-foreground">{member.subTasks.delivered}</span><span className="text-muted-foreground">/{member.subTasks.total}</span>
                            </td>
                            <td className="p-3 text-center border-l border-border tabular-nums">
                                <span className="font-semibold text-foreground">{member.subChores.delivered}</span><span className="text-muted-foreground">/{member.subChores.total}</span>
                            </td>
                            <td className="p-3 text-center border-l border-border tabular-nums">
                                <span className="font-semibold text-foreground">{member.other.delivered}</span><span className="text-muted-foreground">/{member.other.total}</span>
                            </td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

function IssueTotalsCards({ data }: { data: MetricsData }) {
    const { totals } = data;
    const cards = [
        { value: totals.totalCount, label: 'Total Issues', color: 'text-foreground' },
        { value: totals.storyCount, label: 'Stories', color: 'text-blue-400' },
        { value: totals.taskCount, label: 'Tasks', color: 'text-blue-400' },
        { value: totals.testCount, label: 'Tests', color: 'text-indigo-400' },
    ];
    return (
        <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
            {cards.map(c => (
                <div key={c.label} className="text-center p-5 bg-muted/50 rounded-xl border border-border">
                    <div className={`text-3xl font-bold mb-1 ${c.color}`}>{c.value}</div>
                    <div className="text-xs text-muted-foreground">{c.label}</div>
                </div>
            ))}
            <div className="text-center p-5 bg-muted/50 rounded-xl border border-border">
                <div className={`text-3xl font-bold mb-1 ${totals.completionRate >= 80 ? 'text-green-400' : totals.completionRate >= 60 ? 'text-yellow-400' : 'text-red-400'}`}>
                    {totals.completionRate.toFixed(0)}%
                </div>
                <div className="text-xs text-muted-foreground">Completion Rate</div>
            </div>
        </div>
    );
}

function WeeklyIssueChart({ data }: { data: MetricsData }) {
    const chartData = data.weeklyMetrics.map(w => ({
        name: w.weekLabel,
        Story: w.storyCount,
        Task: w.taskCount,
        Test: w.testCount,
    }));
    if (chartData.length === 0) return null;

    return (
        <div className="bg-muted/30 rounded-xl p-6 border border-border">
            <h3 className="text-sm font-semibold text-muted-foreground mb-1">Issue Count by Type</h3>
            <p className="text-xs text-muted-foreground mb-4">Story, Task, and Test issues per week</p>
            <ResponsiveContainer width="100%" height={320}>
                <BarChart data={chartData} barCategoryGap="20%">
                    <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" opacity={0.4} />
                    <XAxis dataKey="name" tick={{ fill: 'hsl(var(--muted-foreground))', fontSize: 12 }} axisLine={{ stroke: 'hsl(var(--border))' }} />
                    <YAxis tick={{ fill: 'hsl(var(--muted-foreground))', fontSize: 12 }} axisLine={{ stroke: 'hsl(var(--border))' }} allowDecimals={false} />
                    <Tooltip contentStyle={{ backgroundColor: 'hsl(var(--card))', border: '1px solid hsl(var(--border))', borderRadius: '8px', color: 'hsl(var(--foreground))' }} />
                    <Legend wrapperStyle={{ fontSize: 12 }} />
                    <Bar dataKey="Story" fill="#60A5FA" radius={[4, 4, 0, 0]} />
                    <Bar dataKey="Task" fill="#A78BFA" radius={[4, 4, 0, 0]} />
                    <Bar dataKey="Test" fill="#F472B6" radius={[4, 4, 0, 0]} />
                </BarChart>
            </ResponsiveContainer>
        </div>
    );
}

function CompletionRateChart({ data }: { data: MetricsData }) {
    const chartData = data.weeklyMetrics.map(w => ({
        name: w.weekLabel,
        'Completion %': parseFloat(w.completionRate.toFixed(1)),
    }));
    if (chartData.length === 0) return null;

    return (
        <div className="bg-muted/30 rounded-xl p-6 border border-border">
            <h3 className="text-sm font-semibold text-muted-foreground mb-1">Completion Rate</h3>
            <p className="text-xs text-muted-foreground mb-4">Percentage of issues completed per week</p>
            <ResponsiveContainer width="100%" height={320}>
                <LineChart data={chartData}>
                    <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" opacity={0.4} />
                    <XAxis dataKey="name" tick={{ fill: 'hsl(var(--muted-foreground))', fontSize: 12 }} axisLine={{ stroke: 'hsl(var(--border))' }} />
                    <YAxis domain={[0, 100]} tick={{ fill: 'hsl(var(--muted-foreground))', fontSize: 12 }} axisLine={{ stroke: 'hsl(var(--border))' }} tickFormatter={(v) => `${v}%`} />
                    <Tooltip
                        contentStyle={{ backgroundColor: 'hsl(var(--card))', border: '1px solid hsl(var(--border))', borderRadius: '8px', color: 'hsl(var(--foreground))' }}
                        formatter={(value) => [`${value ?? '—'}%`, 'Completion %'] as [string, string]}
                    />
                    <Legend wrapperStyle={{ fontSize: 12 }} />
                    <Line type="monotone" dataKey="Completion %" stroke="#34D399" strokeWidth={3} dot={{ fill: '#34D399', r: 5, strokeWidth: 2 }} activeDot={{ r: 7 }} />
                </LineChart>
            </ResponsiveContainer>
        </div>
    );
}
