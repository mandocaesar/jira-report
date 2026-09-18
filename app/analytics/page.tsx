'use client';

// Analytics — the cross-squad view: how every squad compares right now.
//
// Single-squad velocity, sprint history and the three commitment charts used to
// live here behind their own board picker, duplicating what the Sprint page
// already knew. They now live in the Sprint page's Trends tab, driven by the
// context bar. This page is deliberately squad-agnostic; anything that needs a
// squad chosen belongs on Sprint.

import { lazy, Suspense } from 'react';
import Link from 'next/link';
import { Spinner } from '@/components/ui/Spinner';

const TeamScorecard = lazy(() => import('@/components/metrics/TeamScorecard'));
const SquadGrid = lazy(() => import('@/components/metrics/SquadGrid'));

function SectionLoader() {
    return (
        <div className="flex items-center justify-center py-8">
            <Spinner size="md" />
        </div>
    );
}

export default function AnalyticsDashboard() {
    return (
        <div className="min-h-screen bg-background p-6 space-y-8">
            <div>
                <h1 className="text-3xl font-bold text-foreground">Analytics</h1>
                <p className="text-muted-foreground mt-2">How every squad is performing, side by side</p>
            </div>

            <Suspense fallback={<SectionLoader />}>
                <TeamScorecard />
            </Suspense>

            <Suspense fallback={<SectionLoader />}>
                <SquadGrid />
            </Suspense>

            <div className="border-t border-border pt-6">
                <div className="bg-card border border-border rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
                    <div>
                        <h2 className="text-sm font-semibold text-foreground mb-1">Looking for one squad&rsquo;s trend?</h2>
                        <p className="text-[11px] text-muted-foreground">
                            Velocity, commitment accuracy, scope churn and sprint history now live in the
                            Trends tab, so they follow the squad and sprint you already have selected.
                        </p>
                    </div>
                    <Link
                        href="/?view=trends"
                        className="px-3 py-1.5 text-xs font-medium rounded-lg border border-border text-muted-foreground hover:text-foreground hover:border-foreground/50 transition-colors whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-400"
                    >
                        Open Trends →
                    </Link>
                </div>
            </div>
        </div>
    );
}
