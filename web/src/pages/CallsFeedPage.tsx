import React, { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { motion } from 'framer-motion';
import {
  Activity,
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  RotateCcw,
  Search,
} from 'lucide-react';
import { apiClient } from '../api/client';
import type { CallStatus, FlagType, SentimentLabel } from '../api/types';
import { Button } from '../components/ui/Button';
import { TableRowSkeleton } from '../components/ui/Skeleton';
import {
  cn,
  formatDuration,
  formatLanguageLabel,
  formatRelativeTime,
  formatSentimentLabel,
  formatStatusLabel,
  getScoreTone,
} from '../lib/utils';

const STATUS_OPTIONS: { value: CallStatus | 'all'; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'completed', label: 'Completed' },
  { value: 'processing', label: 'Processing' },
  { value: 'queued', label: 'Queued' },
  { value: 'failed', label: 'Failed' },
];

export function CallsFeedPage() {
  const navigate = useNavigate();

  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<CallStatus | 'all'>('all');
  const [sentimentFilter, setSentimentFilter] = useState<SentimentLabel | 'all'>('all');
  const [flagFilter, setFlagFilter] = useState<FlagType | 'all'>('all');
  const [pageSize, setPageSize] = useState<number>(10);
  const [cursorStack, setCursorStack] = useState<(string | undefined)[]>([undefined]);

  const currentCursor = cursorStack[cursorStack.length - 1];

  const resetPagination = () => setCursorStack([undefined]);

  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: [
      'calls',
      {
        cursor: currentCursor,
        limit: pageSize,
        q: searchQuery.trim() || undefined,
        status: statusFilter === 'all' ? undefined : statusFilter,
        sentiment: sentimentFilter === 'all' ? undefined : sentimentFilter,
        flag_type: flagFilter === 'all' ? undefined : flagFilter,
      },
    ],
    queryFn: () =>
      apiClient.listCalls({
        cursor: currentCursor,
        limit: pageSize,
        q: searchQuery.trim() || undefined,
        status: statusFilter === 'all' ? undefined : statusFilter,
        sentiment: sentimentFilter === 'all' ? undefined : sentimentFilter,
        flag_type: flagFilter === 'all' ? undefined : flagFilter,
      }),
    refetchInterval: (query) => {
      const items = query.state.data?.items ?? [];
      const hasInFlight = items.some((c) => c.status === 'queued' || c.status === 'processing');
      return hasInFlight ? 3000 : false;
    },
  });

  const items = data?.items ?? [];

  const kpis = useMemo(() => {
    const scored = items.filter((c) => c.overall_score != null);
    const avgScore =
      scored.length > 0
        ? Math.round(scored.reduce((acc, c) => acc + (c.overall_score ?? 0), 0) / scored.length)
        : 0;
    const compliancePasses = scored.filter((c) => c.flag_counts.compliance_miss === 0).length;
    const complianceRate =
      scored.length > 0 ? Math.round((compliancePasses / scored.length) * 100) : 100;
    const activeFlags = items.reduce(
      (acc, c) =>
        acc +
        c.flag_counts.compliance_miss +
        c.flag_counts.objection +
        c.flag_counts.coaching_moment,
      0
    );

    return {
      totalCalls: items.length,
      avgScore,
      complianceRate,
      activeFlags,
    };
  }, [items]);

  const hasFilters =
    searchQuery.trim() !== '' ||
    statusFilter !== 'all' ||
    sentimentFilter !== 'all' ||
    flagFilter !== 'all';

  const clearAllFilters = () => {
    setSearchQuery('');
    setStatusFilter('all');
    setSentimentFilter('all');
    setFlagFilter('all');
    resetPagination();
  };

  return (
    <div className="max-w-[1440px] mx-auto px-6 py-6 space-y-6">
      {/* Page Title Row */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-white">Calls Feed</h1>
          <p className="text-sm text-slate-400 mt-0.5">
            Search transcripts, inspect Hinglish & English QA scores, and review flagged moments.
          </p>
        </div>
        <div className="flex items-center gap-2.5">
          <Button variant="secondary" size="sm" onClick={() => refetch()} disabled={isFetching}>
            <RotateCcw className={cn('w-3.5 h-3.5', isFetching && 'animate-spin')} strokeWidth={1.5} />
            Refresh
          </Button>
          <Button variant="primary" size="sm" onClick={() => navigate('/live')}>
            <Activity className="w-3.5 h-3.5" strokeWidth={1.75} />
            Stream Live Call
          </Button>
        </div>
      </div>

      {/* Top KPI Summary Strip (4 Compact Stat Cards) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {[
          {
            label: 'Calls in View',
            value: String(kpis.totalCalls),
            detail: data?.has_more ? 'More pages available' : 'Filtered result set',
            tone: 'text-white',
          },
          {
            label: 'Avg Calibrated Score',
            value: `${kpis.avgScore}/100`,
            detail: 'Includes human overrides',
            tone:
              kpis.avgScore >= 80
                ? 'text-emerald-400'
                : kpis.avgScore >= 65
                  ? 'text-amber-400'
                  : 'text-rose-400',
          },
          {
            label: 'Compliance Pass Rate',
            value: `${kpis.complianceRate}%`,
            detail: 'Zero mandatory misses',
            tone: kpis.complianceRate >= 80 ? 'text-emerald-400' : 'text-amber-400',
          },
          {
            label: 'Active QA Flags',
            value: String(kpis.activeFlags),
            detail: 'Compliance, objection, coaching',
            tone: kpis.activeFlags > 0 ? 'text-amber-300' : 'text-slate-200',
          },
        ].map((stat, i) => (
          <motion.div
            key={stat.label}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.22, delay: i * 0.04 }}
            className="rounded-lg surface-card px-4 py-3.5"
          >
            <div className="text-xs text-slate-400">{stat.label}</div>
            <motion.div
              key={stat.value}
              initial={{ opacity: 0.4, y: 3 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.18 }}
              className={cn('mt-1.5 text-2xl font-mono font-semibold tabular-nums', stat.tone)}
            >
              {stat.value}
            </motion.div>
            <div className="mt-1 text-[11px] text-slate-500">{stat.detail}</div>
          </motion.div>
        ))}
      </div>

      {/* Filter Toolbar */}
      <div className="rounded-lg surface-panel p-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5 flex-1 min-w-[260px]">
          {/* Full-text search `q` */}
          <div className="relative flex-1 min-w-[220px] max-w-sm">
            <Search
              className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              strokeWidth={1.5}
            />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                resetPagination();
              }}
              placeholder="Search transcript, agent, order ID..."
              aria-label="Search calls"
              className="w-full h-8 pl-9 pr-3 rounded-md bg-[#0B0E16] border border-white/[0.1] text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500/70 transition-colors"
            />
          </div>

          {/* Status segmented buttons */}
          <div
            className="inline-flex items-center p-0.5 rounded-md bg-[#0B0E16] border border-white/[0.08]"
            role="group"
            aria-label="Filter by call status"
          >
            {STATUS_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => {
                  setStatusFilter(opt.value);
                  resetPagination();
                }}
                className={cn(
                  'px-2.5 h-7 rounded text-xs font-medium transition-colors whitespace-nowrap',
                  statusFilter === opt.value
                    ? 'bg-[#1F2537] text-white'
                    : 'text-slate-400 hover:text-slate-200'
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={sentimentFilter}
            onChange={(e) => {
              setSentimentFilter(e.target.value as SentimentLabel | 'all');
              resetPagination();
            }}
            aria-label="Filter by sentiment"
            className="h-8 px-2.5 rounded-md bg-[#0B0E16] border border-white/[0.1] text-xs text-slate-200 focus:outline-none focus:border-indigo-500/70"
          >
            <option value="all">Sentiment: All</option>
            <option value="positive">Positive</option>
            <option value="mixed">Mixed</option>
            <option value="neutral">Neutral</option>
            <option value="negative">Negative</option>
          </select>

          <select
            value={flagFilter}
            onChange={(e) => {
              setFlagFilter(e.target.value as FlagType | 'all');
              resetPagination();
            }}
            aria-label="Filter by QA flag type"
            className="h-8 px-2.5 rounded-md bg-[#0B0E16] border border-white/[0.1] text-xs text-slate-200 focus:outline-none focus:border-indigo-500/70"
          >
            <option value="all">Flags: All</option>
            <option value="compliance_miss">Compliance Miss</option>
            <option value="objection">Objection</option>
            <option value="coaching_moment">Coaching Moment</option>
          </select>

          {hasFilters && (
            <Button variant="ghost" size="xs" onClick={clearAllFilters}>
              Reset
            </Button>
          )}
        </div>
      </div>

      {/* High-Density Interactive Table */}
      <div className="rounded-lg surface-panel overflow-hidden">
        {isError ? (
          <div className="p-10 text-center space-y-3">
            <AlertTriangle className="w-6 h-6 text-rose-400 mx-auto" strokeWidth={1.5} />
            <div className="text-sm font-medium text-white">Failed to load calls</div>
            <p className="text-xs text-slate-400 max-w-md mx-auto">
              {error instanceof Error ? error.message : 'Unable to reach ChatterBetter API.'}
            </p>
            <Button variant="secondary" size="sm" onClick={() => refetch()}>
              Retry Request
            </Button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-white/[0.08] bg-[#141824] text-[11px] font-medium text-slate-400">
                  <th className="py-3 px-4 font-medium">Agent & Reference</th>
                  <th className="py-3 px-4 font-medium">Status</th>
                  <th className="py-3 px-4 font-medium">Language</th>
                  <th className="py-3 px-4 font-medium">QA Score</th>
                  <th className="py-3 px-4 font-medium text-right">Talk Ratio</th>
                  <th className="py-3 px-4 font-medium text-right">Duration</th>
                  <th className="py-3 px-4 font-medium">Flags</th>
                  <th className="py-3 px-4 font-medium text-right">Created</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.06] text-sm">
                {isLoading ? (
                  <>
                    <TableRowSkeleton cols={8} />
                    <TableRowSkeleton cols={8} />
                    <TableRowSkeleton cols={8} />
                    <TableRowSkeleton cols={8} />
                    <TableRowSkeleton cols={8} />
                  </>
                ) : items.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-14 px-6 text-center">
                      <div className="text-sm font-medium text-slate-200">
                        No calls match your current filters
                      </div>
                      <p className="text-xs text-slate-400 mt-1">
                        Try clearing search terms or launch a simulated Hinglish call in Live
                        Monitor.
                      </p>
                      <div className="mt-4 flex items-center justify-center gap-2.5">
                        {hasFilters && (
                          <Button variant="secondary" size="sm" onClick={clearAllFilters}>
                            Clear Filters
                          </Button>
                        )}
                        <Button variant="primary" size="sm" onClick={() => navigate('/live')}>
                          Start Live Simulation
                        </Button>
                      </div>
                    </td>
                  </tr>
                ) : (
                  items.map((call) => {
                    const tone = getScoreTone(call.overall_score);
                    const totalFlags =
                      call.flag_counts.compliance_miss +
                      call.flag_counts.objection +
                      call.flag_counts.coaching_moment;

                    return (
                      <tr
                        key={call.id}
                        onClick={() => navigate(`/calls/${call.id}`)}
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            navigate(`/calls/${call.id}`);
                          }
                        }}
                        className="group hover:bg-[#1A1F2E] focus-visible:bg-[#1A1F2E] focus-visible:outline-none transition-colors duration-150 cursor-pointer"
                      >
                        <td className="py-3 px-4">
                          <div className="font-medium text-slate-100 group-hover:text-white transition-colors">
                            {call.agent_name}
                          </div>
                          <div className="text-xs font-mono text-slate-400 mt-0.5 flex items-center gap-1.5">
                            <span>{call.external_ref ?? call.id.slice(0, 8)}</span>
                            <span aria-hidden="true">·</span>
                            <span>{formatSentimentLabel(call.sentiment)}</span>
                          </div>
                        </td>

                        <td className="py-3 px-4 whitespace-nowrap">
                          <span className="inline-flex items-center gap-2 text-xs font-medium">
                            <span
                              className={cn(
                                'w-1.5 h-1.5 rounded-full',
                                call.status === 'completed'
                                  ? 'bg-emerald-400'
                                  : call.status === 'failed'
                                    ? 'bg-rose-400'
                                    : call.status === 'processing' || call.status === 'queued'
                                      ? 'bg-amber-400'
                                      : 'bg-indigo-400'
                              )}
                            />
                            <span
                              className={cn(
                                call.status === 'completed'
                                  ? 'text-emerald-300'
                                  : call.status === 'failed'
                                    ? 'text-rose-300'
                                    : call.status === 'processing' || call.status === 'queued'
                                      ? 'text-amber-300'
                                      : 'text-indigo-300'
                              )}
                            >
                              {formatStatusLabel(call.status)}
                            </span>
                          </span>
                        </td>

                        <td className="py-3 px-4 whitespace-nowrap">
                          <span className="text-xs text-slate-300">
                            {formatLanguageLabel(call.language)}
                          </span>
                          <span className="ml-1.5 text-[11px] font-mono text-slate-500">
                            {call.language}
                          </span>
                        </td>

                        <td className="py-3 px-4 whitespace-nowrap">
                          {call.overall_score != null ? (
                            <div className="flex items-center gap-2.5 w-32">
                              <div className="flex-1 h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
                                <div
                                  className={cn(
                                    'h-full rounded-full',
                                    tone === 'emerald'
                                      ? 'bg-emerald-500'
                                      : tone === 'amber'
                                        ? 'bg-amber-500'
                                        : 'bg-rose-500'
                                  )}
                                  style={{ width: `${Math.min(100, call.overall_score)}%` }}
                                />
                              </div>
                              <span
                                className={cn(
                                  'text-xs font-mono font-semibold tabular-nums w-12 text-right',
                                  tone === 'emerald'
                                    ? 'text-emerald-400'
                                    : tone === 'amber'
                                      ? 'text-amber-400'
                                      : 'text-rose-400'
                                )}
                              >
                                {Math.round(call.overall_score)}/100
                              </span>
                            </div>
                          ) : (
                            <span className="text-xs font-mono text-slate-500">—</span>
                          )}
                        </td>

                        <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-slate-300 whitespace-nowrap">
                          {call.talk_ratio != null ? `${Math.round(call.talk_ratio * 100)}%` : '—'}
                        </td>

                        <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-slate-300 whitespace-nowrap">
                          {formatDuration(call.duration_ms)}
                        </td>

                        <td className="py-3 px-4 whitespace-nowrap">
                          {totalFlags === 0 ? (
                            <span className="text-xs text-slate-500">Clean</span>
                          ) : (
                            <div className="flex items-center gap-2 text-xs font-mono tabular-nums">
                              {call.flag_counts.compliance_miss > 0 && (
                                <span className="text-rose-400">
                                  {call.flag_counts.compliance_miss} compliance
                                </span>
                              )}
                              {call.flag_counts.objection > 0 && (
                                <span className="text-amber-400">
                                  {call.flag_counts.objection} objection
                                </span>
                              )}
                              {call.flag_counts.coaching_moment > 0 && (
                                <span className="text-indigo-300">
                                  {call.flag_counts.coaching_moment} coaching
                                </span>
                              )}
                            </div>
                          )}
                        </td>

                        <td className="py-3 px-4 text-right text-xs text-slate-400 whitespace-nowrap font-mono tabular-nums">
                          <Link
                            to={`/calls/${call.id}`}
                            onClick={(e) => e.stopPropagation()}
                            className="hover:text-white transition-colors"
                          >
                            {formatRelativeTime(call.created_at)}
                          </Link>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* Cursor Pagination Footer */}
        <div className="px-4 py-3 border-t border-white/[0.08] bg-[#141824] flex flex-wrap items-center justify-between gap-3 text-xs text-slate-400">
          <div className="flex items-center gap-3">
            <span className="font-mono tabular-nums">
              Page {cursorStack.length} · Showing {items.length} calls
            </span>
            <select
              value={pageSize}
              onChange={(e) => {
                setPageSize(Number(e.target.value));
                resetPagination();
              }}
              aria-label="Rows per page"
              className="h-7 px-2 rounded bg-[#0B0E16] border border-white/[0.08] text-xs text-slate-300"
            >
              <option value={4}>4 / page</option>
              <option value={10}>10 / page</option>
              <option value={20}>20 / page</option>
            </select>
          </div>

          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              size="xs"
              disabled={cursorStack.length <= 1}
              onClick={() => setCursorStack((prev) => prev.slice(0, -1))}
            >
              <ChevronLeft className="w-3.5 h-3.5" strokeWidth={1.5} />
              Previous
            </Button>
            <Button
              variant="secondary"
              size="xs"
              disabled={!data?.has_more || !data?.next_cursor}
              onClick={() => {
                if (data?.next_cursor) {
                  setCursorStack((prev) => [...prev, data.next_cursor ?? undefined]);
                }
              }}
            >
              Next
              <ChevronRight className="w-3.5 h-3.5" strokeWidth={1.5} />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
