import React, { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useFieldArray, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { motion } from 'framer-motion';
import {
  Bar,
  BarChart,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Plus,
  Save,
  Scale,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiClient } from '../api/client';
import type { QaRubric } from '../api/types';
import { Button } from '../components/ui/Button';
import { Skeleton } from '../components/ui/Skeleton';
import { cn } from '../lib/utils';

const criterionSchema = z.object({
  criterion_id: z
    .string()
    .trim()
    .min(2, 'ID required')
    .regex(/^[a-z0-9_]+$/, 'Use lowercase snake_case'),
  label: z.string().trim().min(3, 'Label required'),
  description: z.string().trim().min(5, 'Description required'),
  weight: z.number().int().min(1, 'Min 1').max(100, 'Max 100'),
  mandatory_compliance: z.boolean(),
});

const rubricFormSchema = z
  .object({
    name: z.string().trim().min(3, 'Rubric name required'),
    criteria: z.array(criterionSchema).min(1, 'Add at least one criterion'),
  })
  .refine(
    (data) => data.criteria.reduce((sum, c) => sum + Number(c.weight || 0), 0) === 100,
    {
      message: 'Criteria weights must sum to exactly 100',
      path: ['criteria'],
    }
  )
  .refine(
    (data) => {
      const ids = data.criteria.map((c) => c.criterion_id);
      return new Set(ids).size === ids.length;
    },
    {
      message: 'Each criterion_id must be unique within the rubric',
      path: ['criteria'],
    }
  );

type RubricFormValues = z.infer<typeof rubricFormSchema>;

const SEGMENT_COLORS = ['#6366F1', '#10B981', '#F59E0B', '#38BDF8', '#A78BFA', '#FB7185'];

export function RubricBuilderPage() {
  const queryClient = useQueryClient();
  const [includeInactive, setIncludeInactive] = useState(false);
  const [selectedRubricId, setSelectedRubricId] = useState<string | 'new'>('');

  const { data, isLoading } = useQuery({
    queryKey: ['rubrics', includeInactive],
    queryFn: () => apiClient.listRubrics(includeInactive),
  });

  const rubrics = data?.items ?? [];
  const activeSelection: QaRubric | null =
    selectedRubricId === 'new'
      ? null
      : rubrics.find((r) => r.id === selectedRubricId) ?? rubrics[0] ?? null;

  const {
    register,
    control,
    handleSubmit,
    watch,
    reset,
    setValue,
    formState: { errors },
  } = useForm<RubricFormValues>({
    resolver: zodResolver(rubricFormSchema),
    defaultValues: {
      name: '',
      criteria: [],
    },
  });

  const { fields, append, remove, move } = useFieldArray({
    control,
    name: 'criteria',
  });

  // Hydrate form when selected rubric changes
  useEffect(() => {
    if (selectedRubricId === 'new') {
      reset({
        name: 'New Contact-Center QA Rubric',
        criteria: [
          {
            criterion_id: 'greeting_verification',
            label: 'Verified caller identity cleanly',
            description: 'Agent confirms order ID, phone number, or workspace admin before proceeding.',
            weight: 50,
            mandatory_compliance: true,
          },
          {
            criterion_id: 'resolution_clarity',
            label: 'Communicated resolution & SLA clearly',
            description: 'Agent provides exact timeline and ticket reference before closing.',
            weight: 50,
            mandatory_compliance: false,
          },
        ],
      });
      return;
    }

    if (activeSelection) {
      if (!selectedRubricId) setSelectedRubricId(activeSelection.id);
      reset({
        name: activeSelection.name,
        criteria: activeSelection.criteria.map((c) => ({ ...c })),
      });
    }
  }, [activeSelection?.id, selectedRubricId, reset]);

  const watchedCriteria = watch('criteria') ?? [];
  const totalWeight = watchedCriteria.reduce((acc, c) => acc + (Number(c?.weight) || 0), 0);
  const weightValid = totalWeight === 100;

  const saveMutation = useMutation({
    mutationFn: async (values: RubricFormValues) => {
      if (selectedRubricId === 'new' || !activeSelection) {
        return apiClient.createRubric({
          name: values.name,
          is_active: true,
          criteria: values.criteria,
        });
      }
      return apiClient.publishRubricVersion(activeSelection.id, {
        name: values.name,
        is_active: true,
        criteria: values.criteria,
      });
    },
    onSuccess: (created) => {
      queryClient.invalidateQueries({ queryKey: ['rubrics'] });
      setSelectedRubricId(created.id);
      toast.success(`Published ${created.name} v${created.version}`, {
        description: 'Historical scorecards remain bound to their prior immutable version.',
      });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : 'Failed to publish rubric');
    },
  });

  const handleAutoBalance = () => {
    const count = watchedCriteria.length;
    if (count === 0) return;
    const base = Math.floor(100 / count);
    const remainder = 100 - base * count;
    watchedCriteria.forEach((_, idx) => {
      setValue(`criteria.${idx}.weight`, base + (idx === 0 ? remainder : 0), {
        shouldValidate: true,
      });
    });
  };

  const chartData = rubrics.map((r) => ({
    name: r.name.split(' ').slice(0, 2).join(' '),
    agreement: r.calibration_stats.ai_vs_human_agreement_rate_pct,
    version: `v${r.version}`,
  }));

  return (
    <div className="max-w-[1440px] mx-auto px-6 py-6 space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-white">Custom Rubric Builder</h1>
          <p className="text-sm text-slate-400 mt-0.5">
            Define immutable, versioned Auto-QA rubrics enforcing exact 100-point weight allocation.
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          <label className="inline-flex items-center gap-2 text-xs text-slate-400 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={includeInactive}
              onChange={(e) => setIncludeInactive(e.target.checked)}
              className="rounded accent-indigo-500"
            />
            Show archived versions
          </label>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setSelectedRubricId('new')}
          >
            <Plus className="w-3.5 h-3.5" strokeWidth={1.75} />
            New Rubric
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Left Sidebar: Versioned Rubric Selector + Calibration Summary (4 cols) */}
        <aside className="lg:col-span-4 space-y-4">
          <div className="rounded-lg surface-panel overflow-hidden">
            <div className="px-4 py-3 border-b border-white/[0.08] bg-[#141824] flex items-center justify-between">
              <span className="text-xs font-semibold text-white">Tenant Rubrics</span>
              <span className="text-xs font-mono text-slate-400">{rubrics.length}</span>
            </div>

            <div className="p-2 space-y-1">
              {isLoading ? (
                <div className="p-2 space-y-2">
                  <Skeleton className="h-14 w-full" />
                  <Skeleton className="h-14 w-full" />
                </div>
              ) : (
                rubrics.map((r) => {
                  const isSelected = activeSelection?.id === r.id && selectedRubricId !== 'new';
                  return (
                    <button
                      key={r.id}
                      type="button"
                      onClick={() => setSelectedRubricId(r.id)}
                      className={cn(
                        'w-full text-left p-3 rounded-lg border transition-colors',
                        isSelected
                          ? 'bg-[#1D2336] border-indigo-400/50'
                          : 'bg-transparent border-transparent hover:bg-white/[0.04]'
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-white truncate">{r.name}</span>
                        <span className="text-[11px] font-mono text-indigo-300 shrink-0">
                          v{r.version}
                        </span>
                      </div>
                      <div className="mt-1 flex items-center justify-between text-[11px] text-slate-400 font-mono tabular-nums">
                        <span>{r.criteria.length} criteria</span>
                        <span className={r.is_active ? 'text-emerald-400' : 'text-slate-500'}>
                          {r.is_active ? 'Active' : 'Archived'}
                        </span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* AI-vs-Human Agreement Rate Calibration Card */}
          <div className="rounded-lg surface-card p-4 space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-white">AI-vs-Human Calibration</h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  Agreement rate across reviewed scorecards
                </p>
              </div>
              <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" strokeWidth={1.5} />
            </div>

            {activeSelection && (
              <div className="grid grid-cols-3 gap-2 pt-2 border-t border-white/[0.08] font-mono tabular-nums">
                <div>
                  <div className="text-[11px] font-sans text-slate-400">Agreement</div>
                  <div className="text-lg font-semibold text-emerald-400 mt-0.5">
                    {activeSelection.calibration_stats.ai_vs_human_agreement_rate_pct}%
                  </div>
                </div>
                <div>
                  <div className="text-[11px] font-sans text-slate-400">Scored Calls</div>
                  <div className="text-lg font-semibold text-white mt-0.5">
                    {activeSelection.calibration_stats.scored_calls}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] font-sans text-slate-400">Avg Drift</div>
                  <div className="text-lg font-semibold text-indigo-300 mt-0.5">
                    ±{activeSelection.calibration_stats.avg_score_drift}
                  </div>
                </div>
              </div>
            )}

            {chartData.length > 0 && (
              <div className="h-36 w-full pt-1">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={chartData} margin={{ top: 8, right: 8, left: -24, bottom: 0 }}>
                    <XAxis
                      dataKey="name"
                      tick={{ fontSize: 10, fill: '#94A3B8' }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <YAxis
                      domain={[0, 100]}
                      tick={{ fontSize: 10, fill: '#64748B' }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <Tooltip
                      cursor={{ fill: 'rgba(255,255,255,0.04)' }}
                      contentStyle={{
                        backgroundColor: '#11141D',
                        border: '1px solid rgba(255,255,255,0.12)',
                        borderRadius: '8px',
                        fontSize: '12px',
                      }}
                      formatter={(val) => [`${val ?? 0}%`, 'Agreement']}
                    />
                    <Bar dataKey="agreement" radius={[4, 4, 0, 0]} maxBarSize={36}>
                      {chartData.map((_, i) => (
                        <Cell key={i} fill={SEGMENT_COLORS[i % SEGMENT_COLORS.length]} />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        </aside>

        {/* Right Form Editor (8 cols) */}
        <form
          onSubmit={handleSubmit((vals) => saveMutation.mutate(vals))}
          className="lg:col-span-8 rounded-lg surface-panel overflow-hidden"
        >
          {/* Editor Header */}
          <div className="px-5 py-4 border-b border-white/[0.08] bg-[#141824] flex flex-wrap items-center justify-between gap-4">
            <div className="flex-1 min-w-[240px]">
              <label className="block text-[11px] font-medium text-slate-400 mb-1">
                Rubric Name {activeSelection && selectedRubricId !== 'new' ? `(Publishing v${activeSelection.version + 1})` : '(New v1)'}
              </label>
              <input
                {...register('name')}
                className="w-full h-9 px-3 rounded-md bg-[#0B0E16] border border-white/[0.12] text-sm font-medium text-white focus:outline-none focus:border-indigo-500"
              />
              {errors.name && (
                <p className="mt-1 text-xs text-rose-400">{errors.name.message}</p>
              )}
            </div>

            <div className="flex items-center gap-2 shrink-0 self-end">
              <Button type="button" variant="secondary" size="sm" onClick={handleAutoBalance}>
                <Scale className="w-3.5 h-3.5" strokeWidth={1.5} />
                Auto-Balance
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={saveMutation.isPending}
                disabled={!weightValid}
              >
                <Save className="w-3.5 h-3.5" strokeWidth={1.75} />
                {selectedRubricId === 'new'
                  ? 'Create v1'
                  : `Publish v${(activeSelection?.version ?? 1) + 1}`}
              </Button>
            </div>
          </div>

          {/* Animated Weight Allocation Bar */}
          <div className="px-5 py-4 border-b border-white/[0.08] bg-[#11141D] space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-slate-300">Weight Allocation</span>
              <span
                className={cn(
                  'font-mono font-semibold tabular-nums flex items-center gap-1.5',
                  weightValid
                    ? 'text-emerald-400'
                    : totalWeight > 100
                      ? 'text-rose-400'
                      : 'text-amber-400'
                )}
              >
                {weightValid && <CheckCircle2 className="w-3.5 h-3.5" strokeWidth={1.75} />}
                {totalWeight} / 100 pts
                {!weightValid && (
                  <span className="font-sans font-normal text-slate-400">
                    ({totalWeight < 100 ? `${100 - totalWeight} remaining` : `${totalWeight - 100} over`})
                  </span>
                )}
              </span>
            </div>

            <div className="h-2.5 w-full rounded-full bg-[#090B10] border border-white/[0.08] overflow-hidden flex">
              {watchedCriteria.map((c, idx) => {
                const pct = Math.max(0, Math.min(100, Number(c?.weight) || 0));
                return (
                  <motion.div
                    key={idx}
                    layout
                    transition={{ duration: 0.2 }}
                    style={{
                      width: `${Math.min(100, (pct / Math.max(100, totalWeight)) * 100)}%`,
                      backgroundColor: SEGMENT_COLORS[idx % SEGMENT_COLORS.length],
                    }}
                    className="h-full border-r border-[#090B10] last:border-r-0"
                    title={`${c?.label || 'Criterion'}: ${pct}%`}
                  />
                );
              })}
            </div>

            {errors.criteria?.root && (
              <p className="text-xs text-rose-400">{errors.criteria.root.message}</p>
            )}
            {errors.criteria?.message && (
              <p className="text-xs text-rose-400">{errors.criteria.message}</p>
            )}
          </div>

          {/* Criteria List */}
          <div className="p-5 space-y-3">
            {fields.map((field, index) => (
              <div
                key={field.id}
                className="rounded-lg bg-[#161A26] border border-white/[0.08] p-4 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className="w-2.5 h-2.5 rounded-sm shrink-0"
                      style={{ backgroundColor: SEGMENT_COLORS[index % SEGMENT_COLORS.length] }}
                    />
                    <span className="text-xs font-mono text-slate-400">Criterion #{index + 1}</span>
                  </div>

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={index === 0}
                      onClick={() => move(index, index - 1)}
                      aria-label="Move criterion up"
                      className="h-7 w-7 rounded hover:bg-white/[0.06] text-slate-400 hover:text-white disabled:opacity-30 flex items-center justify-center"
                    >
                      <ArrowUp className="w-3.5 h-3.5" strokeWidth={1.5} />
                    </button>
                    <button
                      type="button"
                      disabled={index === fields.length - 1}
                      onClick={() => move(index, index + 1)}
                      aria-label="Move criterion down"
                      className="h-7 w-7 rounded hover:bg-white/[0.06] text-slate-400 hover:text-white disabled:opacity-30 flex items-center justify-center"
                    >
                      <ArrowDown className="w-3.5 h-3.5" strokeWidth={1.5} />
                    </button>
                    <button
                      type="button"
                      disabled={fields.length <= 1}
                      onClick={() => remove(index)}
                      aria-label="Remove criterion"
                      className="h-7 w-7 rounded hover:bg-rose-500/15 text-slate-400 hover:text-rose-300 disabled:opacity-30 flex items-center justify-center"
                    >
                      <Trash2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
                  <div className="md:col-span-5">
                    <label className="block text-[11px] text-slate-400 mb-1">Label</label>
                    <input
                      {...register(`criteria.${index}.label`)}
                      className="w-full h-8 px-2.5 rounded-md bg-[#0B0E16] border border-white/[0.1] text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
                    />
                    {errors.criteria?.[index]?.label && (
                      <p className="mt-1 text-[11px] text-rose-400">
                        {errors.criteria[index]?.label?.message}
                      </p>
                    )}
                  </div>

                  <div className="md:col-span-4">
                    <label className="block text-[11px] text-slate-400 mb-1">
                      criterion_id (snake_case)
                    </label>
                    <input
                      {...register(`criteria.${index}.criterion_id`)}
                      className="w-full h-8 px-2.5 rounded-md bg-[#0B0E16] border border-white/[0.1] text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                    />
                    {errors.criteria?.[index]?.criterion_id && (
                      <p className="mt-1 text-[11px] text-rose-400">
                        {errors.criteria[index]?.criterion_id?.message}
                      </p>
                    )}
                  </div>

                  <div className="md:col-span-3">
                    <label className="block text-[11px] text-slate-400 mb-1">Weight (pts)</label>
                    <input
                      type="number"
                      min={1}
                      max={100}
                      {...register(`criteria.${index}.weight`, { valueAsNumber: true })}
                      className="w-full h-8 px-2.5 rounded-md bg-[#0B0E16] border border-white/[0.1] text-xs font-mono tabular-nums text-white focus:outline-none focus:border-indigo-500"
                    />
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row sm:items-end gap-3">
                  <div className="flex-1">
                    <label className="block text-[11px] text-slate-400 mb-1">
                      Evaluation Guidance
                    </label>
                    <input
                      {...register(`criteria.${index}.description`)}
                      className="w-full h-8 px-2.5 rounded-md bg-[#0B0E16] border border-white/[0.1] text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                    />
                  </div>

                  <label className="inline-flex items-center gap-2 h-8 px-3 rounded-md bg-[#0B0E16] border border-white/[0.08] text-xs text-slate-300 cursor-pointer shrink-0 select-none">
                    <input
                      type="checkbox"
                      {...register(`criteria.${index}.mandatory_compliance`)}
                      className="accent-rose-500 rounded"
                    />
                    Mandatory Compliance
                  </label>
                </div>
              </div>
            ))}

            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() =>
                append({
                  criterion_id: `criterion_${fields.length + 1}`,
                  label: 'New Evaluation Criterion',
                  description: 'Describe what the AI evaluator should verify in transcript turns.',
                  weight: Math.max(1, 100 - totalWeight),
                  mandatory_compliance: false,
                })
              }
            >
              <Plus className="w-3.5 h-3.5" strokeWidth={1.75} />
              Add Criterion
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
