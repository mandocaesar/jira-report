'use client';

import { useState, useCallback, useEffect, useRef, Suspense, lazy } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import ContextBar from '@/components/ContextBar';
import type { Sprint } from '@/types';
import UserUtilizationCard from '@/components/UserUtilizationCard';
import EngineerDetailModal from '@/components/EngineerDetailModal';
import SprintSummaryComponent from '@/components/SprintSummary';
import { SprintSummary } from '@/types';
import type { UserUtilization } from '@/types';
import { EpicBreakdownComponent } from '@/components/EpicBreakdown';
import SprintReport from '@/components/SprintReport';
import WorklogReport from '@/components/WorklogReport';
import CollapsibleSection from '@/components/CollapsibleSection';
import DeliveryAccuracy from '@/components/sprint/DeliveryAccuracy';
import ReportView from '@/components/report/ReportView';
import PlanView from '@/components/plan/PlanView';
import { SprintReportData } from '@/types';
import { Spinner } from '@/components/ui/Spinner';

// Both pull in recharts (~550kB). Loading them lazily keeps that out of the
// initial Home bundle for the Check tab, which is where most visits stop.
const TrendsView = lazy(() => import('@/components/trends/TrendsView'));
const FlowMetrics = lazy(() => import('@/components/sprint/FlowMetrics'));

function LazyFallback() {
  return (
    <div className="flex items-center justify-center py-16">
      <Spinner size="md" />
    </div>
  );
}

function HomeInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [selectedBoardId, setSelectedBoardId] = useState<number | null>(null);
  const [selectedSprintId, setSelectedSprintId] = useState<number | null>(null);
  // Sprint to apply once the board's sprint list arrives: an explicit id (from
  // the URL) or 'auto' (pick the active sprint, else the latest closed one).
  const pendingSprintRef = useRef<number | 'auto'>('auto');
  const [view, setView] = useState<'check' | 'report' | 'plan' | 'trends'>('check');
  const [sprintData, setSprintData] = useState<SprintSummary | null>(null);
  const [reportData, setReportData] = useState<SprintReportData | null>(null);
  const [jiraDomain, setJiraDomain] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [pdfAiSummary, setPdfAiSummary] = useState<string | null>(null);
  const [selectedEngineer, setSelectedEngineer] = useState<UserUtilization | null>(null);
  const handleSelectEngineer = useCallback((u: UserUtilization) => setSelectedEngineer(u), []);

  const handleExportPDF = async () => {
    if (!selectedSprintId) return;
    try {
      setPdfLoading(true);
      const res = await fetch(`/api/report/pdf`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sprintId: selectedSprintId, boardId: selectedBoardId, aiSummary: pdfAiSummary })
      });
      if (!res.ok) throw new Error('Failed to generate PDF');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = res.headers.get('Content-Disposition')?.match(/filename="(.+)"/)?.[1] || 'Sprint_Report.pdf';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error('PDF export failed:', err);
      alert('Failed to generate PDF. Please try again.');
    } finally {
      setPdfLoading(false);
    }
  };

  const [emailSending, setEmailSending] = useState(false);
  const [emailSuccess, setEmailSuccess] = useState<string | null>(null);
  const handleSendEmail = async () => {
    if (!selectedBoardId) return;
    try {
      setEmailSending(true);
      setEmailSuccess(null);
      const res = await fetch('/api/cron', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ boardId: selectedBoardId }),
      });
      const result = await res.json();
      if (!result.success) throw new Error(result.error);
      const r = result.result;
      if (r.status === 'success') {
        setEmailSuccess(`Report sent to ${r.sentTo}`);
        setTimeout(() => setEmailSuccess(null), 5000);
      } else {
        alert(`Report skipped: ${r.reason}`);
      }
    } catch (err) {
      console.error('Email send failed:', err);
      alert(err instanceof Error ? err.message : 'Failed to send report email.');
    } finally {
      setEmailSending(false);
    }
  };

  // ── Context restore: URL params win, then last-used squad from localStorage ──
  // This page is statically prerendered, so useSearchParams() is empty on the
  // server and on the first client render — a one-shot effect here read nothing
  // and silently fell through to localStorage, which is why ?view= deep links
  // landed on Check about half the time. Re-run as the params arrive; only the
  // localStorage fallback is one-shot.
  const restoredRef = useRef(false);
  useEffect(() => {
    const urlBoard = parseInt(searchParams.get('board') || '');
    const urlSprint = parseInt(searchParams.get('sprint') || '');
    const urlView = searchParams.get('view');

    if (!isNaN(urlBoard)) {
      restoredRef.current = true;
      if (urlView === 'report' || urlView === 'plan' || urlView === 'trends') setView(urlView);
      // Guarded: the URL-sync effect below rewrites these params on every
      // selection change, and re-applying the board would reset the sprint.
      if (urlBoard !== selectedBoardId) {
        pendingSprintRef.current = !isNaN(urlSprint) ? urlSprint : 'auto';
        setSelectedBoardId(urlBoard);
      }
      return;
    }

    if (restoredRef.current) return;
    restoredRef.current = true;
    try {
      const saved = JSON.parse(localStorage.getItem('lastContext') || 'null');
      if (saved?.boardId) {
        pendingSprintRef.current = 'auto';
        setSelectedBoardId(saved.boardId);
      }
    } catch { /* corrupted localStorage — start blank */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  // ── Keep URL + localStorage in sync with the selection ──
  useEffect(() => {
    if (selectedBoardId === null) return;
    const qs = new URLSearchParams();
    qs.set('board', String(selectedBoardId));
    if (selectedSprintId !== null) qs.set('sprint', String(selectedSprintId));
    if (view !== 'check') qs.set('view', view);
    router.replace(`/?${qs.toString()}`, { scroll: false });
    try { localStorage.setItem('lastContext', JSON.stringify({ boardId: selectedBoardId, sprintId: selectedSprintId })); } catch { /* private mode */ }
  }, [selectedBoardId, selectedSprintId, view, router]);

  const handleBoardChange = (boardId: number | null) => {
    setSelectedBoardId(boardId);
    setSelectedSprintId(null); // Reset sprint when board changes
    setSprintData(null);
    setReportData(null);
    setPdfAiSummary(null);
    pendingSprintRef.current = 'auto'; // board switch lands on its active sprint
  };

  // Called by ContextBar when a board's sprint list arrives
  const handleSprintsLoaded = (sorted: Sprint[]) => {
    const pending = pendingSprintRef.current;
    pendingSprintRef.current = 'auto';
    let target: number | null = null;
    if (typeof pending === 'number' && sorted.some(s => s.id === pending)) {
      target = pending;
    } else {
      const active = sorted.find(s => s.state === 'active');
      const closed = [...sorted].reverse().find(s => s.state === 'closed');
      target = active?.id ?? closed?.id ?? null;
    }
    if (target !== null && target !== selectedSprintId) handleSprintChange(target);
  };

  const handleSprintChange = async (sprintId: number | null, options?: { refresh?: boolean }) => {
    setSelectedSprintId(sprintId);

    if (!sprintId) {
      setSprintData(null);
      setReportData(null);
      setPdfAiSummary(null);
      return;
    }

    try {
      setLoading(true);
      setError(null);

      // Include boardId for team filtering
      const params = new URLSearchParams();
      if (selectedBoardId) params.set('boardId', String(selectedBoardId));
      if (options?.refresh) params.set('refresh', 'true');
      const qs = params.toString();
      const url = `/api/sprint/${sprintId}${qs ? `?${qs}` : ''}`;

      const response = await fetch(url);
      const data = await response.json();

      if (!data.success) {
        throw new Error(data.error);
      }

      setSprintData(data.data);
      setReportData(data.report || null);
      setJiraDomain(data.jiraDomain || '');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load sprint data');
      setSprintData(null);
      setPdfAiSummary(null);
    } finally {
      setLoading(false);
    }
  };

  const handleRefresh = () => {
    if (selectedSprintId) {
      handleSprintChange(selectedSprintId, { refresh: true });
    }
  };

  return (
    <div className="min-h-screen overflow-x-hidden">

      {/* Header */}
      <header className="border-b border-border bg-background/50 backdrop-blur-xl sticky top-0 z-40">
        <div className="px-4 py-4">
          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 bg-foreground rounded-xl flex items-center justify-center shrink-0">
                <svg className="w-6 h-6 text-background" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
                </svg>
              </div>
              <div className="min-w-0">
                <h1 className="text-2xl font-bold text-foreground truncate">
                  Jira Sprint Report
                </h1>
                <p className="text-muted-foreground text-xs truncate">Track team utilization and sprint metrics</p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {selectedSprintId && (
                <button
                  onClick={handleRefresh}
                  disabled={loading}
                  className="px-3 py-1.5 text-xs text-emerald-400 hover:text-emerald-300 border border-emerald-500/30 hover:border-emerald-500/60 bg-emerald-500/10 hover:bg-emerald-500/20 rounded-lg transition-all duration-200 flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
                >
                  <svg className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                  </svg>
                  {loading ? 'Refreshing...' : 'Refresh'}
                </button>
              )}
              {selectedSprintId && sprintData && !loading && (
                <>
                  <button
                    onClick={handleExportPDF}
                    disabled={pdfLoading}
                    className="px-3 py-1.5 text-xs text-blue-400 hover:text-blue-300 border border-blue-500/30 hover:border-blue-500/60 bg-blue-500/10 hover:bg-blue-500/20 rounded-lg transition-all duration-200 flex items-center gap-1.5 whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {pdfLoading ? (
                      <svg className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                      </svg>
                    ) : (
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 17h2a2 2 0 002-2v-4a2 2 0 00-2-2H5a2 2 0 00-2 2v4a2 2 0 002 2h2m2 4h6a2 2 0 002-2v-4a2 2 0 00-2-2H9a2 2 0 00-2 2v4a2 2 0 002 2zm8-12V5a2 2 0 00-2-2H9a2 2 0 00-2 2v4h10z" />
                      </svg>
                    )}
                    {pdfLoading ? 'Generating...' : 'Export PDF'}
                  </button>
                  <button
                    onClick={handleSendEmail}
                    disabled={emailSending}
                    className="px-3 py-1.5 text-xs text-green-400 hover:text-green-300 border border-green-500/30 hover:border-green-500/60 bg-green-500/10 hover:bg-green-500/20 rounded-lg transition-all duration-200 flex items-center gap-1.5 whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {emailSending ? (
                      <svg className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                      </svg>
                    ) : (
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
                      </svg>
                    )}
                    {emailSending ? 'Sending...' : 'Send Report'}
                  </button>
                </>
              )}
              {/* Logout lives in the sidebar footer — one place only */}
            </div>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <div className="px-3 sm:px-4 md:px-6 py-4 md:py-8 max-w-full">
        {/* Context bar: squad + sprint, chosen once */}
        <div className="mb-8">
          <ContextBar
            boardId={selectedBoardId}
            sprintId={selectedSprintId}
            onBoardChange={handleBoardChange}
            onSprintChange={handleSprintChange}
            onSprintsLoaded={handleSprintsLoaded}
          />
          {selectedBoardId && selectedSprintId && (
            <div role="tablist" aria-label="Sprint views" className="flex gap-1 mt-3 border-b border-border">
              {(['check', 'report', 'plan', 'trends'] as const).map(v => (
                <button
                  key={v}
                  role="tab"
                  aria-selected={view === v}
                  onClick={() => setView(v)}
                  className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors ${view === v
                    ? 'border-purple-500 text-purple-400'
                    : 'border-transparent text-muted-foreground hover:text-foreground'}`}
                >
                  {v === 'check' ? 'Check' : v === 'report' ? 'Report' : v === 'plan' ? 'Plan' : 'Trends'}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Loading State */}
        {view === 'check' && loading && (
          <div className="flex items-center justify-center py-20">
            <div className="relative">
              <div className="w-16 h-16 border-4 border-muted border-t-foreground rounded-full animate-spin"></div>
              <div className="absolute inset-0 flex items-center justify-center">
                <div className="w-8 h-8 bg-foreground rounded-full animate-pulse"></div>
              </div>
            </div>
          </div>
        )}

        {/* Error State */}
        {error && !loading && (
          <div className="p-6 bg-red-500/10 border border-red-500/30 rounded-2xl backdrop-blur-sm">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 bg-red-500/20 rounded-full flex items-center justify-center flex-shrink-0">
                <svg className="w-5 h-5 text-red-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
              </div>
              <div>
                <h3 className="font-semibold text-red-400 mb-1">Error Loading Data</h3>
                <p className="text-sm text-red-300/80">{error}</p>
              </div>
            </div>
          </div>
        )}

        {/* Sprint Data Display */}
        {view === 'report' && selectedBoardId && selectedSprintId && (
          <ReportView boardId={selectedBoardId} sprintId={selectedSprintId} />
        )}

        {view === 'plan' && selectedBoardId && selectedSprintId && (
          <PlanView boardId={selectedBoardId} sprintId={selectedSprintId} />
        )}

        {view === 'trends' && selectedBoardId && (
          <Suspense fallback={<LazyFallback />}>
          <TrendsView
            boardId={selectedBoardId}
            onOpenSprint={(sprintId) => {
              // Trends is squad-wide; opening a sprint hands it to the context bar
              // so Check, Report and Plan all follow along. handleSprintChange (not
              // setSelectedSprintId) because Check needs the sprint payload loaded.
              handleSprintChange(sprintId);
              setView('check');
            }}
          />
          </Suspense>
        )}

        {view === 'check' && sprintData && !loading && (
          <div className="space-y-4 md:space-y-8 animate-fadeIn">
            {/* Sprint Summary */}
            <CollapsibleSection title="Sprint Summary" defaultOpen={true}>
              <SprintSummaryComponent summary={sprintData} reportData={reportData} onAiSummaryGenerate={setPdfAiSummary} />
            </CollapsibleSection>

            {selectedBoardId && selectedSprintId && (
              <CollapsibleSection title="Delivery & Accuracy" defaultOpen={false}>
                <DeliveryAccuracy boardId={selectedBoardId} sprintId={selectedSprintId} />
              </CollapsibleSection>
            )}

            {selectedBoardId && selectedSprintId && (
              <CollapsibleSection title="Flow Metrics" defaultOpen={false}>
                <Suspense fallback={<LazyFallback />}>
                  <FlowMetrics boardId={selectedBoardId} sprintId={selectedSprintId} />
                </Suspense>
              </CollapsibleSection>
            )}

            {/* User Utilizations */}
            <div className="space-y-12">
              {/* Engineers Section */}
              <CollapsibleSection
                title={
                  <div className="flex items-center gap-2">
                    <span className="w-2 h-2 rounded-full bg-blue-400"></span>
                    <span className="text-blue-400">Engineers</span>
                    <span className="text-sm font-normal text-muted-foreground">
                      ({sprintData.userUtilizations.filter(u => u.role !== 'qa').length})
                    </span>
                  </div>
                }
                defaultOpen={true}
              >
                {sprintData.userUtilizations.filter(u => u.role !== 'qa').length === 0 ? (
                  <div className="p-8 bg-blue-900/10 border border-blue-500/20 rounded-2xl text-center">
                    <p className="text-blue-300/60">No engineers assigned</p>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-2 md:gap-3">
                    {sprintData.userUtilizations
                      .filter(u => u.role !== 'qa')
                      .map((utilization) => (
                        <UserUtilizationCard
                          key={utilization.user.accountId}
                          utilization={utilization}
                          onSelect={handleSelectEngineer}
                        />
                      ))}
                  </div>
                )}
              </CollapsibleSection>

              {/* QA Section */}
              <CollapsibleSection
                title={
                  <div className="flex items-center gap-2">
                    <span className="w-2 h-2 rounded-full bg-indigo-400"></span>
                    <span className="text-indigo-400">QA</span>
                    <span className="text-sm font-normal text-muted-foreground">
                      ({sprintData.userUtilizations.filter(u => u.role === 'qa').length})
                    </span>
                  </div>
                }
                defaultOpen={false}
              >
                {sprintData.userUtilizations.filter(u => u.role === 'qa').length === 0 ? (
                  <div className="p-8 bg-indigo-900/10 border border-indigo-500/20 rounded-2xl text-center">
                    <p className="text-indigo-300/60">No QA assigned</p>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-2 md:gap-3">
                    {sprintData.userUtilizations
                      .filter(u => u.role === 'qa')
                      .map((utilization) => (
                        <UserUtilizationCard
                          key={utilization.user.accountId}
                          utilization={utilization}
                          onSelect={handleSelectEngineer}
                        />
                      ))}
                  </div>
                )}
              </CollapsibleSection>
            </div>

            {/* Sprint Completion Report */}
            {reportData && (
              <CollapsibleSection title="Sprint Completion & Regression Report" defaultOpen={false}>
                <SprintReport report={reportData} jiraDomain={jiraDomain} />
              </CollapsibleSection>
            )}

            {/* Epic Breakdown */}
            {selectedBoardId && selectedSprintId && (
              <CollapsibleSection title="Epic Delivery Breakdown" defaultOpen={false}>
                <EpicBreakdownComponent
                  boardId={selectedBoardId}
                  sprintId={selectedSprintId}
                />
              </CollapsibleSection>
            )}

            {/* Daily Worklog Tracking */}
            {selectedBoardId && selectedSprintId && (
              <CollapsibleSection title="Daily Worklog Tracking" defaultOpen={false}>
                <WorklogReport
                  boardId={selectedBoardId}
                  sprintId={selectedSprintId}
                />
              </CollapsibleSection>
            )}
          </div>
        )}

        {/* Empty State */}
        {!selectedSprintId && !loading && (
          <div className="flex flex-col items-center justify-center py-20 print:hidden">
            <div className="w-24 h-24 bg-muted rounded-2xl flex items-center justify-center mb-6 border border-border">
              <svg className="w-12 h-12 text-muted-foreground" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 7h8m0 0v8m0-8l-8 8-4-4-6 6" />
              </svg>
            </div>
            <h3 className="text-xl font-semibold text-foreground mb-2">Select a Sprint to Begin</h3>
            <p className="text-muted-foreground text-center max-w-md">
              Choose a sprint from the dropdown above to view team utilization metrics and sprint analytics
            </p>
          </div>
        )}
      </div>

      {/* Footer */}
      <footer className="border-t border-border bg-background/50 backdrop-blur-xl mt-20">
        <div className="px-3 sm:px-4 md:px-6 py-6 text-center text-sm text-muted-foreground">
          <p>Powered by the Jira API · holidays from the Holidays calendar in Setup</p>
        </div>
      </footer>

      {/* Engineer Detail Modal */}
      {selectedEngineer && (
        <EngineerDetailModal
          utilization={selectedEngineer}
          jiraDomain={jiraDomain}
          onClose={() => setSelectedEngineer(null)}
        />
      )}
    </div>
  );
}

export default function Home() {
  return (
    <Suspense fallback={null}>
      <HomeInner />
    </Suspense>
  );
}
