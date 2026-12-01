import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AnimatePresence, motion } from 'framer-motion';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import {
  Area,
  AreaChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  Clock,
  RefreshCw,
  Search,
  SlidersHorizontal,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiClient } from '../api/client';
import type { CriterionResult, QaOverride } from '../api/types';
import { WaveformPlayer } from '../components/studio/WaveformPlayer';
import { Button } from '../components/ui/Button';
import { Skeleton } from '../components/ui/Skeleton';
import { useAppStore } from '../store/useAppStore';
import {
  cn,
  formatDuration,
  formatLanguageLabel,
  formatMs,
  formatSentimentLabel,
  formatStatusLabel,
  getScoreTone,
} from '../lib/utils';

const overrideSchema = z.object({
  reviewer_name: z.string().trim().min(2, 'Reviewer name required'),
  human_score: z.number().min(0, 'Minimum 0'),
  note: z.string().trim().min(5, 'Provide a brief justification note'),
});

type OverrideFormValues = z.infer<typeof overrideSchema>;

interface OverrideInlineFormProps {
  callId: string;
  criterion: CriterionResult;
  existingOverride?: QaOverride;
  onCancel: () => void;
  onSuccess: () => void;
}

function OverrideInlineForm({
  callId,
  criterion,
  existingOverride,
  onCancel,
  onSuccess,
}: OverrideInlineFormProps) {
  const queryClient = useQueryClient();

  const {
    register,
    handleSubmit,
    watch,
    setValue,
    formState: { errors },
  } = useForm<OverrideFormValues>({
    resolver: zodResolver(
      overrideSchema.refine((d) => d.human_score <= criterion.max_score, {
        message: `Max allowed score is ${criterion.max_score}`,
        path: ['human_score'],
      })
    ),
    defaultValues: {
      reviewer_name: existingOverride?.reviewer_name ?? 'Priya Nair',
      human_score: existingOverride?.human_score ?? criterion.score,
      note: existingOverride?.note ?? '',
    },
  });

  const watchedScore = watch('human_score');

  const mutation = useMutation({
    mutationFn: (values: OverrideFormValues) =>
      apiClient.submitOverride(callId, {
        reviewer_name: values.reviewer_name,
        criterion_id: criterion.criterion_id,
        human_score: Number(values.human_score),
        note: values.note,
      }),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ['call', callId] });
      queryClient.invalidateQueries({ queryKey: ['calls'] });
      queryClient.invalidateQueries({ queryKey: ['rubrics'] });
      toast.success(`Calibrated score updated to ${res.calibrated_score}/100`, {
        description: `Delta ${res.calibration_delta >= 0 ? '+' : ''}${res.calibration_delta} pts · Rubric agreement ${res.agreement_rate_pct}%`,
      });
      onSuccess();
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : 'Failed to submit QA override');
    },
  });

  return (
    <motion.form
      initial={{ opacity: 0, height: 0 }}
      animate={{ opacity: 1, height: 'auto' }}
      exit={{ opacity: 0, height: 0 }}
      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
      onSubmit={handleSubmit((vals) => mutation.mutate(vals))}
      className="overflow-hidden"
    >
      <div className="mt-3 pt-3 border-t border-white/[0.08] space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block text-[11px] font-medium text-slate-400 mb-1">
              Reviewer Name
            </label>
            <input
              {...register('reviewer_name')}
              className="w-full h-8 px-2.5 rounded-md bg-[#0B0E16] border border-white/[0.12] text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
            />
            {errors.reviewer_name && (
              <p className="mt-1 text-[11px] text-rose-400">{errors.reviewer_name.message}</p>
            )}
          </div>

          <div>
            <div className="flex items-center justify-between text-[11px] mb-1">
              <label className="font-medium text-slate-400">Calibrated Score</label>
              <span className="font-mono tabular-nums text-indigo-300">
                {watchedScore} / {criterion.max_score}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="range"
                min={0}
                max={criterion.max_score}
                step={1}
                value={Number(watchedScore) || 0}
                onChange={(e) => setValue('human_score', Number(e.target.value))}
                className="flex-1 accent-indigo-500"
              />
              <input
                type="number"
                min={0}
                max={criterion.max_score}
                {...register('human_score', { valueAsNumber: true })}
                className="w-14 h-8 px-2 rounded-md bg-[#0B0E16] border border-white/[0.12] text-xs font-mono tabular-nums text-slate-100 focus:outline-none focus:border-indigo-500"
              />
            </div>
            {errors.human_score && (
              <p className="mt-1 text-[11px] text-rose-400">{errors.human_score.message}</p>
            )}
          </div>
        </div>

        <div>
          <label className="block text-[11px] font-medium text-slate-400 mb-1">
            Audit Justification Note
          </label>
          <textarea
            rows={2}
            {...register('note')}
            placeholder="Explain why AI scoring is adjusted (e.g., SLA stated at 01:37)..."
            className="w-full p-2.5 rounded-md bg-[#0B0E16] border border-white/[0.12] text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 resize-none"
          />
          {errors.note && <p className="mt-1 text-[11px] text-rose-400">{errors.note.message}</p>}
        </div>

        <div className="flex items-center justify-end gap-2">
          <Button type="button" variant="ghost" size="xs" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" size="xs" loading={mutation.isPending}>
            Save Override
          </Button>
        </div>
      </div>
    </motion.form>
  );
}

export function CallStudioPage() {
  const { id } = useParams<{ id: string }>();
  const { currentTimeMs, requestSeekMs, resetStudioPlayback } = useAppStore();

  const [transcriptQuery, setTranscriptQuery] = useState('');
  const [expandedCriterionId, setExpandedCriterionId] = useState<string | null>(null);
  const [editingCriterionId, setEditingCriterionId] = useState<string | null>(null);
  const activeTurnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    resetStudioPlayback();
    return () => resetStudioPlayback();
  }, [id, resetStudioPlayback]);

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['call', id],
    queryFn: () => apiClient.getCallDetail(id!),
    enabled: Boolean(id),
    refetchInterval: (query) => {
      const status = query.state.data?.call.status;
      return status === 'queued' || status === 'processing' ? 2000 : false;
    },
  });

  // Find active segment based on currentTimeMs
  const activeSegmentId = useMemo(() => {
    const segs = data?.segments ?? [];
    if (segs.length === 0) return null;
    const exact = segs.find((s) => currentTimeMs >= s.start_ms && currentTimeMs <= s.end_ms);
    if (exact) return exact.id;
    // Closest previous turn if between pauses
    const prev = [...segs].reverse().find((s) => currentTimeMs >= s.start_ms);
    return prev?.id ?? null;
  }, [data?.segments, currentTimeMs]);

  useEffect(() => {
    if (activeSegmentId && activeTurnRef.current) {
      activeTurnRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [activeSegmentId]);

  const filteredSegments = useMemo(() => {
    const segs = data?.segments ?? [];
    const q = transcriptQuery.trim().toLowerCase();
    if (!q) return segs;
    return segs.filter(
      (s) => s.text.toLowerCase().includes(q) || s.speaker.toLowerCase().includes(q)
    );
  }, [data?.segments, transcriptQuery]);

  const overrideMap = useMemo(() => {
    const map = new Map<string, QaOverride>();
    (data?.overrides ?? []).forEach((o) => map.set(o.criterion_id, o));
    return map;
  }, [data?.overrides]);

  if (isLoading) {
    return (
      <div className="max-w-[1440px] mx-auto px-6 py-6 space-y-5">
        <Skeleton className="h-7 w-64" />
        <Skeleton className="h-36 w-full rounded-lg" />
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <Skeleton className="lg:col-span-7 h-[520px] rounded-lg" />
          <Skeleton className="lg:col-span-5 h-[520px] rounded-lg" />
        </div>
      </div>
    );
  }

  if (isError || !data) {
    return (
      <div className="max-w-xl mx-auto px-6 py-20 text-center space-y-4">
        <AlertTriangle className="w-8 h-8 text-rose-400 mx-auto" strokeWidth={1.5} />
        <h1 className="text-lg font-semibold text-white">Unable to load call studio</h1>
        <p className="text-sm text-slate-400">
          {error instanceof Error ? error.message : 'Call record could not be retrieved.'}
        </p>
        <div className="flex items-center justify-center gap-3">
          <Link to="/calls">
            <Button variant="secondary" size="sm">
              Back to Calls
            </Button>
          </Link>
          <Button variant="primary" size="sm" onClick={() => refetch()}>
            Retry
          </Button>
        </div>
      </div>
    );
  }

  const { call, audio_url, scorecard, calibrated_score } = data;
  const flags = scorecard?.findings_json.flags ?? [];
  const metrics = scorecard?.findings_json.metrics;
  const arcData = (scorecard?.findings_json.sentiment.arc_points ?? []).map((pt) => ({
    timeLabel: formatMs(pt.time_ms),
    time_ms: pt.time_ms,
    score: pt.score,
  }));

  const displayScore = calibrated_score ?? scorecard?.overall_score ?? call.overall_score;
  const scoreTone = getScoreTone(displayScore);
  const isInFlight = call.status === 'queued' || call.status === 'processing';

  return (
    <div className="max-w-[1440px] mx-auto px-6 py-5 space-y-5">
      {/* Studio Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <Link
            to="/calls"
            className="h-8 w-8 rounded-lg bg-[#161A26] border border-white/[0.08] hover:border-white/[0.18] flex items-center justify-center text-slate-400 hover:text-white transition-colors shrink-0"
            aria-label="Back to calls feed"
          >
            <ArrowLeft className="w-4 h-4" strokeWidth={1.5} />
          </Link>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-semibold text-white truncate">{call.agent_name}</h1>
              <span className="text-slate-600" aria-hidden="true">
                ·
              </span>
              <span className="text-xs font-mono text-slate-300">
                {call.external_ref ?? call.id.slice(0, 8)}
              </span>
            </div>
            <div className="text-xs text-slate-400 flex flex-wrap items-center gap-2 mt-0.5">
              <span>{formatLanguageLabel(call.language)}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">{formatDuration(call.duration_ms)}</span>
              <span aria-hidden="true">·</span>
              <span
                className={cn(
                  'font-medium',
                  call.status === 'completed'
                    ? 'text-emerald-400'
                    : call.status === 'failed'
                      ? 'text-rose-400'
                      : 'text-amber-400'
                )}
              >
                {formatStatusLabel(call.status)}
              </span>
              {scorecard && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono text-slate-500">
                    {scorecard.model_name} ({scorecard.processing_ms}ms)
                  </span>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Score Summary Strip */}
        {displayScore != null && (
          <div className="flex items-center gap-5 px-4 py-2 rounded-lg surface-card font-mono tabular-nums">
            {scorecard && calibrated_score != null && calibrated_score !== scorecard.overall_score && (
              <div>
                <div className="text-[10px] font-sans text-slate-400">AI Baseline</div>
                <div className="text-sm text-slate-300">{Math.round(scorecard.overall_score)}/100</div>
              </div>
            )}
            <div>
              <div className="text-[10px] font-sans text-slate-400">
                {data.overrides.length > 0 ? 'Calibrated Score' : 'Auto-QA Score'}
              </div>
              <div
                className={cn(
                  'text-xl font-semibold',
                  scoreTone === 'emerald'
                    ? 'text-emerald-400'
                    : scoreTone === 'amber'
                      ? 'text-amber-400'
                      : 'text-rose-400'
                )}
              >
                {Math.round(displayScore)}/100
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Auto-polling banner when call is queued or processing */}
      {isInFlight && (
        <div className="rounded-lg bg-amber-500/10 border border-amber-500/25 px-4 py-3 flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5 text-xs text-amber-200">
            <RefreshCw className="w-4 h-4 animate-spin text-amber-400 shrink-0" strokeWidth={1.75} />
            <span>
              Call status is <strong className="font-mono">{call.status}</strong>. Auto-polling
              every 2 seconds until the Python AI Worker publishes the QA scorecard...
            </span>
          </div>
          <Button variant="secondary" size="xs" onClick={() => refetch()}>
            Poll Now
          </Button>
        </div>
      )}

      {/* Top Horizontal WaveSurfer.js Player */}
      <WaveformPlayer
        audioUrl={audio_url}
        fallbackDurationMs={call.duration_ms ?? 60000}
        flags={flags}
      />

      {/* Split Workspace: Diarized Transcript (left 58% = 7 cols) + Auto-QA Scorecard (right 42% = 5 cols) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Left: Diarized Transcript Pane */}
        <section className="lg:col-span-7 rounded-lg surface-panel flex flex-col overflow-hidden">
          <div className="px-4 py-3 border-b border-white/[0.08] bg-[#141824] flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-white">Diarized Transcript</h2>
              <p className="text-xs text-slate-400 mt-0.5">
                {data.segments.length} turns · Click any utterance to seek audio
              </p>
            </div>
            <div className="relative w-56">
              <Search
                className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                strokeWidth={1.5}
              />
              <input
                type="text"
                value={transcriptQuery}
                onChange={(e) => setTranscriptQuery(e.target.value)}
                placeholder="Filter transcript..."
                aria-label="Filter transcript turns"
                className="w-full h-8 pl-8 pr-3 rounded-md bg-[#0B0E16] border border-white/[0.1] text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
              />
            </div>
          </div>

          <div className="p-3 space-y-2 max-h-[680px] overflow-y-auto">
            {filteredSegments.length === 0 ? (
              <div className="py-16 text-center text-xs text-slate-400">
                No transcript turns match "{transcriptQuery}".
              </div>
            ) : (
              filteredSegments.map((seg) => {
                const isActive = seg.id === activeSegmentId;
                const matchingFlag = flags.find(
                  (f) => seg.start_ms <= f.end_ms && seg.end_ms >= f.start_ms
                );

                return (
                  <button
                    key={seg.id}
                    ref={isActive ? activeTurnRef : null}
                    type="button"
                    onClick={() => requestSeekMs(seg.start_ms)}
                    className={cn(
                      'w-full text-left p-3.5 rounded-lg border transition-all duration-150',
                      isActive
                        ? 'bg-[#1D2336] border-indigo-400/50 shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]'
                        : 'bg-[#121621] border-white/[0.06] hover:bg-[#181D2B] hover:border-white/[0.14]'
                    )}
                  >
                    <div className="flex items-center justify-between gap-3 mb-1.5">
                      <div className="flex items-center gap-2 text-xs">
                        <span
                          className={cn(
                            'font-semibold',
                            seg.speaker === 'agent'
                              ? 'text-indigo-300'
                              : seg.speaker === 'customer'
                                ? 'text-amber-300'
                                : 'text-slate-300'
                          )}
                        >
                          {seg.speaker === 'agent'
                            ? `Agent · ${call.agent_name}`
                            : seg.speaker === 'customer'
                              ? 'Customer'
                              : seg.speaker}
                        </span>
                        {matchingFlag && (
                          <>
                            <span className="text-slate-600" aria-hidden="true">
                              ·
                            </span>
                            <span
                              className={cn(
                                'font-medium',
                                matchingFlag.type === 'compliance_miss'
                                  ? 'text-rose-400'
                                  : matchingFlag.type === 'objection'
                                    ? 'text-amber-400'
                                    : 'text-indigo-300'
                              )}
                            >
                              {matchingFlag.label}
                            </span>
                          </>
                        )}
                      </div>

                      <div className="flex items-center gap-2 font-mono text-[11px] tabular-nums text-slate-400 shrink-0">
                        <span>{formatMs(seg.start_ms, true)}</span>
                        {seg.confidence != null && (
                          <span className="text-slate-500">
                            {Math.round(seg.confidence * 100)}%
                          </span>
                        )}
                      </div>
                    </div>
                    <p className="text-sm leading-relaxed text-slate-100">{seg.text}</p>
                  </button>
                );
              })
            )}
          </div>
        </section>

        {/* Right: Auto-QA Scorecard & Calibration Sidebar */}
        <aside className="lg:col-span-5 space-y-4">
          {!scorecard ? (
            <div className="rounded-lg surface-card p-6 text-center space-y-2">
              <div className="text-sm font-semibold text-white">
                {call.status === 'failed'
                  ? 'Scoring Failed — Routed to DLQ'
                  : 'Scorecard Generating'}
              </div>
              <p className="text-xs text-slate-400 leading-relaxed">
                {call.status === 'failed'
                  ? 'This call exhausted 4 worker retries and can be requeued from the Ops Console Dead-Letter Queue.'
                  : 'Auto-QA rubric evaluation, acoustic talk-ratio, and sentiment arc will populate automatically.'}
              </p>
              {call.status === 'failed' && (
                <div className="pt-2">
                  <Link to="/ops">
                    <Button variant="primary" size="sm">
                      Open Dead-Letter Queue
                    </Button>
                  </Link>
                </div>
              )}
            </div>
          ) : (
            <>
              {/* Executive Summary & Acoustic Metrics */}
              <div className="rounded-lg surface-card p-4 space-y-4">
                <div>
                  <div className="flex items-center justify-between gap-2 mb-1.5">
                    <h2 className="text-sm font-semibold text-white">AI Summary & Acoustics</h2>
                    <span className="text-xs font-mono text-slate-400">
                      {formatSentimentLabel(scorecard.sentiment)}
                    </span>
                  </div>
                  <p className="text-xs leading-relaxed text-slate-300">{scorecard.summary}</p>
                </div>

                {/* Talk-to-Listen Split Bar */}
                {metrics && (
                  <div className="pt-3 border-t border-white/[0.08] space-y-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-400">Talk-to-Listen Split</span>
                      <span className="font-mono tabular-nums text-slate-200">
                        Agent {Math.round(metrics.talk_to_listen_ratio * 100)}% / Customer{' '}
                        {100 - Math.round(metrics.talk_to_listen_ratio * 100)}%
                      </span>
                    </div>
                    <div className="h-2 rounded-full bg-amber-500/30 overflow-hidden flex">
                      <div
                        className="h-full bg-indigo-500 transition-all duration-300"
                        style={{ width: `${Math.round(metrics.talk_to_listen_ratio * 100)}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-400">
                      <span>Interruptions: {metrics.interruption_count}</span>
                      <span>Longest Monologue: {formatMs(metrics.longest_monologue_ms)}</span>
                    </div>
                  </div>
                )}

                {/* Sentiment Trajectory Sparkline (Recharts) */}
                {arcData.length > 0 && (
                  <div className="pt-3 border-t border-white/[0.08]">
                    <div className="flex items-center justify-between text-xs mb-2">
                      <span className="text-slate-400">Sentiment Trajectory</span>
                      <span className="font-mono text-[11px] text-slate-400">
                        {scorecard.findings_json.sentiment.trajectory.replace(/_/g, ' → ')}
                      </span>
                    </div>
                    <div className="h-28 w-full">
                      <ResponsiveContainer width="100%" height="100%">
                        <AreaChart
                          data={arcData}
                          margin={{ top: 6, right: 6, left: -24, bottom: 0 }}
                          onClick={(state) => {
                            const idx =
                              typeof state?.activeTooltipIndex === 'number'
                                ? state.activeTooltipIndex
                                : Number(state?.activeTooltipIndex);
                            if (!Number.isNaN(idx) && arcData[idx]) {
                              requestSeekMs(arcData[idx].time_ms);
                            }
                          }}
                        >
                          <defs>
                            <linearGradient id="sentimentFill" x1="0" y1="0" x2="0" y2="1">
                              <stop offset="5%" stopColor="#6366F1" stopOpacity={0.35} />
                              <stop offset="95%" stopColor="#6366F1" stopOpacity={0} />
                            </linearGradient>
                          </defs>
                          <XAxis
                            dataKey="timeLabel"
                            tick={{ fontSize: 10, fill: '#94A3B8' }}
                            axisLine={false}
                            tickLine={false}
                          />
                          <YAxis
                            domain={[-1, 1]}
                            ticks={[-1, 0, 1]}
                            tick={{ fontSize: 10, fill: '#64748B' }}
                            axisLine={false}
                            tickLine={false}
                          />
                          <ReferenceLine y={0} stroke="rgba(255,255,255,0.12)" strokeDasharray="3 3" />
                          <Tooltip
                            contentStyle={{
                              backgroundColor: '#11141D',
                              border: '1px solid rgba(255,255,255,0.12)',
                              borderRadius: '8px',
                              fontSize: '12px',
                              color: '#F8FAFC',
                            }}
                            formatter={(val) => [
                              typeof val === 'number' ? val.toFixed(2) : String(val ?? ''),
                              'Sentiment',
                            ]}
                          />
                          <Area
                            type="monotone"
                            dataKey="score"
                            stroke="#818CF8"
                            strokeWidth={2}
                            fill="url(#sentimentFill)"
                            activeDot={{ r: 4, fill: '#6366F1', stroke: '#FFFFFF' }}
                          />
                        </AreaChart>
                      </ResponsiveContainer>
                    </div>
                  </div>
                )}
              </div>

              {/* Criterion Results & Human Override Calibration */}
              <div className="rounded-lg surface-panel overflow-hidden">
                <div className="px-4 py-3 border-b border-white/[0.08] bg-[#141824] flex items-center justify-between">
                  <div>
                    <h2 className="text-sm font-semibold text-white">Rubric Criteria & Calibration</h2>
                    <p className="text-xs text-slate-400 mt-0.5">
                      {scorecard.findings_json.criteria_results.length} evaluated criteria ·{' '}
                      {data.overrides.length} human override{data.overrides.length === 1 ? '' : 's'}
                    </p>
                  </div>
                </div>

                <div className="divide-y divide-white/[0.06]">
                  {scorecard.findings_json.criteria_results.map((c) => {
                    const existingOverride = overrideMap.get(c.criterion_id);
                    const effectiveScore = existingOverride ? existingOverride.human_score : c.score;
                    const isExpanded =
                      expandedCriterionId === c.criterion_id || editingCriterionId === c.criterion_id;
                    const isEditing = editingCriterionId === c.criterion_id;

                    return (
                      <div key={c.criterion_id} className="p-3.5 bg-[#11141D]">
                        <div className="flex items-start justify-between gap-3">
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedCriterionId(isExpanded ? null : c.criterion_id)
                            }
                            className="flex items-start gap-2.5 text-left min-w-0 flex-1"
                          >
                            {c.passed || effectiveScore > 0 ? (
                              <CheckCircle2
                                className={cn(
                                  'w-4 h-4 mt-0.5 shrink-0',
                                  existingOverride ? 'text-indigo-400' : 'text-emerald-400'
                                )}
                                strokeWidth={1.75}
                              />
                            ) : (
                              <XCircle
                                className="w-4 h-4 mt-0.5 text-rose-400 shrink-0"
                                strokeWidth={1.75}
                              />
                            )}
                            <div className="min-w-0">
                              <div className="text-xs font-semibold text-slate-100">{c.label}</div>
                              <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] font-mono tabular-nums text-slate-400">
                                <span
                                  className={cn(
                                    effectiveScore === c.max_score
                                      ? 'text-emerald-400'
                                      : effectiveScore === 0
                                        ? 'text-rose-400'
                                        : 'text-amber-300'
                                  )}
                                >
                                  {effectiveScore}/{c.max_score} pts
                                </span>
                                {existingOverride && (
                                  <span className="text-indigo-300">
                                    (AI: {c.score} → Human: {existingOverride.human_score})
                                  </span>
                                )}
                              </div>
                            </div>
                          </button>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => requestSeekMs(c.evidence_start_ms)}
                              title="Jump waveform to evidence timestamp"
                              className="h-7 px-2 rounded-md bg-[#181C27] border border-white/10 hover:border-indigo-400/50 text-[11px] font-mono tabular-nums text-indigo-300 inline-flex items-center gap-1 transition-colors"
                            >
                              <Clock className="w-3 h-3" strokeWidth={1.5} />
                              {formatMs(c.evidence_start_ms)}
                            </button>

                            <button
                              type="button"
                              onClick={() =>
                                setExpandedCriterionId(isExpanded ? null : c.criterion_id)
                              }
                              aria-label="Toggle criterion details"
                              className="h-7 w-7 rounded-md hover:bg-white/[0.06] text-slate-400 flex items-center justify-center transition-colors"
                            >
                              <ChevronDown
                                className={cn(
                                  'w-3.5 h-3.5 transition-transform duration-150',
                                  isExpanded && 'rotate-180'
                                )}
                                strokeWidth={1.5}
                              />
                            </button>
                          </div>
                        </div>

                        <AnimatePresence initial={false}>
                          {isExpanded && (
                            <motion.div
                              initial={{ opacity: 0, height: 0 }}
                              animate={{ opacity: 1, height: 'auto' }}
                              exit={{ opacity: 0, height: 0 }}
                              transition={{ duration: 0.18 }}
                              className="overflow-hidden"
                            >
                              <div className="mt-3 pl-6 space-y-2.5">
                                <p className="text-xs leading-relaxed text-slate-300">
                                  {c.rationale}
                                </p>

                                {existingOverride && !isEditing && (
                                  <div className="rounded-md bg-indigo-500/10 border border-indigo-400/25 p-2.5 text-xs space-y-1">
                                    <div className="flex items-center justify-between text-[11px] text-indigo-200 font-medium">
                                      <span>Human Override · {existingOverride.reviewer_name}</span>
                                      <span className="font-mono tabular-nums">
                                        {existingOverride.ai_score} → {existingOverride.human_score}
                                      </span>
                                    </div>
                                    <p className="text-slate-300">{existingOverride.note}</p>
                                  </div>
                                )}

                                {!isEditing && (
                                  <div className="pt-1">
                                    <Button
                                      variant="secondary"
                                      size="xs"
                                      onClick={() => setEditingCriterionId(c.criterion_id)}
                                    >
                                      <SlidersHorizontal className="w-3 h-3" strokeWidth={1.5} />
                                      {existingOverride ? 'Edit Override' : 'Override AI Score'}
                                    </Button>
                                  </div>
                                )}

                                <AnimatePresence>
                                  {isEditing && (
                                    <OverrideInlineForm
                                      callId={call.id}
                                      criterion={c}
                                      existingOverride={existingOverride}
                                      onCancel={() => setEditingCriterionId(null)}
                                      onSuccess={() => setEditingCriterionId(null)}
                                    />
                                  )}
                                </AnimatePresence>
                              </div>
                            </motion.div>
                          )}
                        </AnimatePresence>
                      </div>
                    );
                  })}
                </div>
              </div>
            </>
          )}
        </aside>
      </div>
    </div>
  );
}
