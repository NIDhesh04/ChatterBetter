import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AnimatePresence, motion } from 'framer-motion';
import {
  ArrowRight,
  CheckCircle2,
  Play,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiClient } from '../api/client';
import { BrandMark } from '../components/ui/BrandMark';
import { Button } from '../components/ui/Button';
import { cn } from '../lib/utils';

interface HeroMoment {
  id: string;
  timestamp: string;
  speaker: 'Customer' | 'Agent';
  language: string;
  utterance: string;
  flagType: 'objection' | 'compliance_miss' | 'coaching_moment';
  flagLabel: string;
  ackMs: number;
  scoreImpact: string;
  activeRange: [number, number];
}

const HERO_MOMENTS: HeroMoment[] = [
  {
    id: 'm1',
    timestamp: '00:18.4',
    speaker: 'Customer',
    language: 'Hinglish (hi-en)',
    utterance: '“Bhaiya mera order abhi tak dispatch nahi hua, kal birthday hai. Turant full refund chahiye.”',
    flagType: 'objection',
    flagLabel: 'Objection · Refund Escalation',
    ackMs: 24,
    scoreImpact: 'Sentiment −0.72',
    activeRange: [5, 13],
  },
  {
    id: 'm2',
    timestamp: '01:18.0',
    speaker: 'Agent',
    language: 'Hinglish (hi-en)',
    utterance: '“Don’t worry sir, aapka refund soon account mein reflect ho jayega. Ticket REF-77201 hai.”',
    flagType: 'compliance_miss',
    flagLabel: 'Compliance Miss · Missing SLA Timeline',
    ackMs: 28,
    scoreImpact: '−20 pts · sla_disclosure',
    activeRange: [18, 28],
  },
  {
    id: 'm3',
    timestamp: '01:37.0',
    speaker: 'Agent',
    language: 'English (en-IN)',
    utterance: '“Bank settlement takes 3 to 5 business days maximum, though UPI usually reflects sooner.”',
    flagType: 'coaching_moment',
    flagLabel: 'Calibrated · SLA Clarified at Close',
    ackMs: 22,
    scoreImpact: '+14 pts override',
    activeRange: [29, 36],
  },
];

const WAVEFORM_HEIGHTS = [
  24, 38, 52, 30, 44, 72, 86, 62, 92, 78, 58, 84, 66, 40, 32, 48, 56, 42, 74, 94, 88, 70, 64, 82,
  90, 76, 54, 46, 60, 72, 84, 68, 52, 62, 44, 34, 28, 36,
];

const QA_CHECKLIST = [
  {
    id: 'verify_identity',
    label: 'Verified customer phone or order ID',
    time: '00:24.1',
    passed: true,
    score: '25/25',
    evidence: 'Confirmed Order #CB-8841 and last 4 phone digits (4912) before modifying shipment.',
  },
  {
    id: 'empathy_deescalation',
    label: 'Acknowledged frustration empathetically',
    time: '00:26.8',
    passed: true,
    score: '28/30',
    evidence: 'Hinglish empathy around missed birthday shifted sentiment from −0.72 to +0.58.',
  },
  {
    id: 'sla_disclosure',
    label: 'Stated 3–5 day refund SLA clearly',
    time: '01:18.0',
    passed: false,
    score: '0/20',
    evidence: 'Promised "soon" at 01:18 without stating the mandatory 3–5 business day bank SLA.',
  },
];

export function LandingPage() {
  const navigate = useNavigate();
  const [bootstrapping, setBootstrapping] = useState(false);
  const [activeMomentIdx, setActiveMomentIdx] = useState(1);
  const [selectedCriterion, setSelectedCriterion] = useState<string>('sla_disclosure');
  const [humanSliderScore, setHumanSliderScore] = useState<number>(14);
  const [liveP95, setLiveP95] = useState<number>(28);
  const [liveSeq, setLiveSeq] = useState<number>(42);
  const [dlqRetried, setDlqRetried] = useState<boolean>(false);

  // Cycle hero Hinglish-to-QA preview every 4.2s
  useEffect(() => {
    const id = window.setInterval(() => {
      setActiveMomentIdx((prev) => (prev + 1) % HERO_MOMENTS.length);
    }, 4200);
    return () => window.clearInterval(id);
  }, []);

  // Subtle realistic p95 & seq_id telemetry tick for Bento Card 1
  useEffect(() => {
    const id = window.setInterval(() => {
      setLiveSeq((s) => s + 1);
      setLiveP95(23 + Math.floor(Math.random() * 9));
    }, 1800);
    return () => window.clearInterval(id);
  }, []);

  const handleLaunchDemo = async () => {
    setBootstrapping(true);
    try {
      const session = await apiClient.bootstrapDemoSession();
      toast.success(`Entered ${session.tenant_name}`, {
        description: `API key provisioned (${session.rate_limit_rpm} rpm).`,
      });
      navigate('/calls');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to launch sandbox session');
    } finally {
      setBootstrapping(false);
    }
  };

  const moment = HERO_MOMENTS[activeMomentIdx];
  const aiBaseline = 78;
  const calibratedPreview = aiBaseline + humanSliderScore;
  const activeCheck = QA_CHECKLIST.find((c) => c.id === selectedCriterion) ?? QA_CHECKLIST[2];

  return (
    <div className="min-h-screen bg-[#090B10] text-slate-100">
      {/* Sticky Top Nav — 3-Zone Contract */}
      <header className="sticky top-0 z-40 h-16 bg-[#090B10]/85 backdrop-blur-md border-b border-white/[0.08]">
        <div className="max-w-7xl mx-auto h-full px-6 flex items-center justify-between gap-8">
          <Link to="/" className="whitespace-nowrap shrink-0">
            <BrandMark />
          </Link>

          <nav className="hidden md:flex items-center gap-7 text-sm font-medium text-slate-400">
            <a
              href="#architecture"
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Architecture
            </a>
            <a
              href="#hinglish-qa"
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Hinglish QA
            </a>
            <a
              href="#live-telemetry"
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Live Telemetry
            </a>
          </nav>

          <div className="flex items-center gap-2.5 shrink-0">
            <Link
              to="/calls"
              className="hidden sm:inline-flex items-center h-9 px-3.5 text-sm font-medium text-slate-300 hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Open Workstation
            </Link>
            <Button variant="primary" size="md" loading={bootstrapping} onClick={handleLaunchDemo}>
              Launch Sandbox Demo
            </Button>
          </div>
        </div>
      </header>

      {/* Hero Section */}
      <section className="relative overflow-hidden border-b border-white/[0.08]">
        {/* Architectural Grid with Radial Vignette */}
        <div
          className="pointer-events-none absolute inset-0 bg-architectural-grid opacity-70"
          style={{
            maskImage: 'radial-gradient(ellipse 75% 65% at 50% 35%, black 35%, transparent 100%)',
            WebkitMaskImage:
              'radial-gradient(ellipse 75% 65% at 50% 35%, black 35%, transparent 100%)',
          }}
        />

        <div className="relative max-w-7xl mx-auto px-6 pt-16 pb-20 lg:pt-22 lg:pb-24">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 items-center">
            {/* Left Editorial Copy */}
            <motion.div
              initial={{ opacity: 0, y: 14 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
              className="lg:col-span-6 space-y-6"
            >
              <div className="text-xs font-medium text-slate-400 tracking-wide">
                English & Hinglish Contact-Center Intelligence · Multi-Tenant Voice QA
              </div>

              <h1
                className="font-semibold tracking-[-0.03em] text-white text-balance leading-[1.08]"
                style={{ fontSize: 'clamp(2.25rem, 4vw, 3.5rem)' }}
              >
                Real-time Auto-QA for every voice call, down to the millisecond.
              </h1>

              <p className="text-base leading-relaxed text-slate-400 max-w-xl">
                Ingest 16kHz PCM audio streams with sub-50ms WebSocket acknowledgements, score
                English and code-switched Hinglish calls against versioned rubrics, and calibrate AI
                decisions with human audit trails.
              </p>

              <div className="flex flex-wrap items-center gap-3 pt-2">
                <Button
                  variant="primary"
                  size="lg"
                  loading={bootstrapping}
                  onClick={handleLaunchDemo}
                >
                  <Play className="w-4 h-4" strokeWidth={1.75} />
                  Launch Sandbox Demo
                </Button>
                <Button
                  variant="secondary"
                  size="lg"
                  onClick={() => navigate('/calls/3fa85f64-5717-4562-b3fc-2c963f66afa6')}
                >
                  Inspect Hinglish Call Studio
                  <ArrowRight className="w-4 h-4" strokeWidth={1.5} />
                </Button>
              </div>

              <div className="pt-4 border-t border-white/[0.08] grid grid-cols-3 gap-6 max-w-lg">
                <div>
                  <div className="text-lg font-mono font-semibold tabular-nums text-white">
                    &lt;50ms
                  </div>
                  <div className="text-xs text-slate-400 mt-0.5">p95 WS chunk ack</div>
                </div>
                <div>
                  <div className="text-lg font-mono font-semibold tabular-nums text-white">
                    16 kHz
                  </div>
                  <div className="text-xs text-slate-400 mt-0.5">Int16 LE mono PCM</div>
                </div>
                <div>
                  <div className="text-lg font-mono font-semibold tabular-nums text-white">
                    HMAC-SHA256
                  </div>
                  <div className="text-xs text-slate-400 mt-0.5">Signed replay webhooks</div>
                </div>
              </div>
            </motion.div>

            {/* Right Interactive Live Product Preview Card */}
            <motion.div
              initial={{ opacity: 0, y: 18 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.4, delay: 0.08, ease: [0.22, 1, 0.36, 1] }}
              className="lg:col-span-6"
            >
              <div className="rounded-xl bg-[#11141D] border border-white/[0.1] shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_24px_60px_rgba(0,0,0,0.55)] overflow-hidden">
                {/* Preview Card Header */}
                <div className="px-5 py-3.5 border-b border-white/[0.08] flex items-center justify-between gap-4 bg-[#141824]">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-white truncate">
                      Order #CB-8841 · Hinglish Refund Escalation
                    </div>
                    <div className="text-xs text-slate-400 mt-0.5 font-mono tabular-nums">
                      Aarav Sharma · hi-en · 01:58
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 font-mono text-xs tabular-nums">
                    <span className="text-emerald-400">{moment.ackMs}ms p95 ack</span>
                  </div>
                </div>

                {/* Synced Animated Waveform */}
                <div className="px-5 pt-5 pb-4 border-b border-white/[0.08]">
                  <div className="flex items-center justify-between text-xs font-mono tabular-nums text-slate-400 mb-3">
                    <span>Playhead {moment.timestamp}</span>
                    <span>Region flagged automatically</span>
                  </div>

                  <div
                    className="h-20 flex items-center gap-[3px] px-2 rounded-lg bg-[#0B0E16] border border-white/[0.06]"
                    aria-label="Interactive audio waveform preview"
                  >
                    {WAVEFORM_HEIGHTS.map((h, i) => {
                      const inRegion = i >= moment.activeRange[0] && i <= moment.activeRange[1];
                      const barColor = inRegion
                        ? moment.flagType === 'compliance_miss'
                          ? 'bg-rose-400'
                          : moment.flagType === 'objection'
                            ? 'bg-amber-400'
                            : 'bg-indigo-400'
                        : 'bg-slate-600/60';
                      return (
                        <motion.div
                          key={i}
                          animate={{
                            scaleY: inRegion ? [0.75, 1.05, 0.85] : 0.72,
                            opacity: inRegion ? 1 : 0.45,
                          }}
                          transition={{
                            duration: inRegion ? 1.1 : 0.25,
                            repeat: inRegion ? Infinity : 0,
                            repeatType: 'mirror',
                            delay: (i % 6) * 0.06,
                          }}
                          style={{ height: `${h}%`, originY: 0.5 }}
                          className={cn('flex-1 rounded-full transition-colors', barColor)}
                        />
                      );
                    })}
                  </div>

                  {/* Moment Selector Tabs */}
                  <div className="mt-3.5 flex items-center gap-1.5">
                    {HERO_MOMENTS.map((m, idx) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => setActiveMomentIdx(idx)}
                        className={cn(
                          'flex-1 h-7 px-2 rounded-md text-xs font-mono tabular-nums transition-colors whitespace-nowrap truncate',
                          idx === activeMomentIdx
                            ? 'bg-[#1F2537] text-white border border-white/[0.14]'
                            : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.04] border border-transparent'
                        )}
                      >
                        {m.timestamp} · {m.speaker}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Live Cycling Hinglish Utterance -> Instant QA Flag Callout */}
                <div className="p-5 min-h-[168px] flex flex-col justify-between">
                  <AnimatePresence mode="wait">
                    <motion.div
                      key={moment.id}
                      initial={{ opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -6 }}
                      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                      className="space-y-4"
                    >
                      <div className="flex items-center justify-between text-xs text-slate-400">
                        <span className="font-medium text-slate-200">
                          {moment.speaker} · {moment.language}
                        </span>
                        <span className="font-mono tabular-nums">{moment.timestamp}</span>
                      </div>

                      <p className="text-[15px] leading-relaxed text-slate-100">
                        {moment.utterance}
                      </p>

                      <div className="pt-3 border-t border-white/[0.08] flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 text-xs font-medium">
                          <ShieldAlert
                            className={cn(
                              'w-3.5 h-3.5 shrink-0',
                              moment.flagType === 'compliance_miss'
                                ? 'text-rose-400'
                                : moment.flagType === 'objection'
                                  ? 'text-amber-400'
                                  : 'text-indigo-400'
                            )}
                            strokeWidth={1.75}
                          />
                          <span
                            className={cn(
                              moment.flagType === 'compliance_miss'
                                ? 'text-rose-300'
                                : moment.flagType === 'objection'
                                  ? 'text-amber-300'
                                  : 'text-indigo-300'
                            )}
                          >
                            {moment.flagLabel}
                          </span>
                        </div>
                        <span className="text-xs font-mono tabular-nums text-slate-300">
                          {moment.scoreImpact}
                        </span>
                      </div>
                    </motion.div>
                  </AnimatePresence>
                </div>
              </div>
            </motion.div>
          </div>
        </div>
      </section>

      {/* Interactive 4-Card Asymmetric Bento Grid */}
      <section id="architecture" className="max-w-7xl mx-auto px-6 py-20">
        <div className="max-w-2xl mb-10">
          <div className="text-xs font-medium text-indigo-400 mb-2">Platform Capabilities</div>
          <h2 className="text-2xl sm:text-3xl font-semibold tracking-tight text-white text-balance">
            Built for contact-center throughput, bilingual accuracy, and verifiable ops.
          </h2>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Card 1: Sub-50ms Binary PCM Ingestion (col-span-7) */}
          <div
            id="live-telemetry"
            className="lg:col-span-7 rounded-xl surface-card hover:border-white/[0.16] transition-colors p-6 flex flex-col justify-between gap-6"
          >
            <div>
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-base font-semibold text-white">
                  01. Sub-50ms Binary PCM Ingestion
                </h3>
                <span className="text-xs font-mono tabular-nums text-emerald-400">
                  {liveP95}ms p95 ack
                </span>
              </div>
              <p className="mt-2 text-sm text-slate-400 leading-relaxed">
                AudioWorklet downsamples browser or SIP audio to 16kHz Int16 LE mono PCM frames
                prefixed with a strict 8-byte little-endian header for monotonic sequence validation.
              </p>
            </div>

            {/* 8-Byte Header Wire Visualizer */}
            <div className="rounded-lg bg-[#0B0E16] border border-white/[0.08] p-4 space-y-3">
              <div className="flex items-center justify-between text-xs font-mono text-slate-400">
                <span>WS /v1/calls/:id/stream · Binary Frame</span>
                <span className="tabular-nums text-slate-300">seq_id #{liveSeq}</span>
              </div>
              <div className="grid grid-cols-12 gap-1.5 font-mono text-xs">
                <div className="col-span-3 rounded-md bg-indigo-500/15 border border-indigo-400/30 p-2.5">
                  <div className="text-[11px] text-indigo-300">bytes 0..3</div>
                  <div className="text-white font-medium mt-0.5 tabular-nums">seq_id (u32 LE)</div>
                </div>
                <div className="col-span-3 rounded-md bg-emerald-500/12 border border-emerald-400/25 p-2.5">
                  <div className="text-[11px] text-emerald-300">bytes 4..7</div>
                  <div className="text-white font-medium mt-0.5 tabular-nums">
                    start_ms (u32 LE)
                  </div>
                </div>
                <div className="col-span-6 rounded-md bg-white/[0.04] border border-white/[0.08] p-2.5">
                  <div className="text-[11px] text-slate-400">bytes 8..65536</div>
                  <div className="text-slate-200 font-medium mt-0.5 tabular-nums">
                    Raw Int16 LE Mono PCM (6,400 B / 200ms)
                  </div>
                </div>
              </div>
              <div className="flex items-center justify-between text-[11px] font-mono text-slate-400 pt-1">
                <span>Max Frame: 65,536 bytes · Ping: 15s</span>
                <Link to="/live" className="text-indigo-400 hover:text-indigo-300 transition-colors">
                  Open Live Stream Monitor →
                </Link>
              </div>
            </div>
          </div>

          {/* Card 2: Native English & Hinglish Auto-QA (col-span-5) */}
          <div
            id="hinglish-qa"
            className="lg:col-span-5 rounded-xl surface-card hover:border-white/[0.16] transition-colors p-6 flex flex-col justify-between gap-5"
          >
            <div>
              <h3 className="text-base font-semibold text-white">
                02. Native English & Hinglish Auto-QA
              </h3>
              <p className="mt-2 text-sm text-slate-400 leading-relaxed">
                Evaluate every criterion against exact transcript timestamps—even when callers
                switch mid-sentence between Hindi and English.
              </p>
            </div>

            <div className="space-y-2">
              {QA_CHECKLIST.map((item) => {
                const isSelected = item.id === activeCheck.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setSelectedCriterion(item.id)}
                    className={cn(
                      'w-full text-left px-3 py-2.5 rounded-lg border transition-colors flex items-center justify-between gap-3',
                      isSelected
                        ? 'bg-[#1D2233] border-white/[0.16]'
                        : 'bg-[#0E111A] border-white/[0.06] hover:border-white/[0.12]'
                    )}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      {item.passed ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" strokeWidth={1.75} />
                      ) : (
                        <XCircle className="w-4 h-4 text-rose-400 shrink-0" strokeWidth={1.75} />
                      )}
                      <span className="text-xs font-medium text-slate-200 truncate">
                        {item.label}
                      </span>
                    </span>
                    <span className="flex items-center gap-2.5 shrink-0 font-mono text-[11px] tabular-nums">
                      <span className="text-indigo-300">{item.time}</span>
                      <span className={item.passed ? 'text-emerald-400' : 'text-rose-400'}>
                        {item.score}
                      </span>
                    </span>
                  </button>
                );
              })}

              <div className="pt-2 text-xs text-slate-400 leading-relaxed">
                <span className="font-mono text-slate-300">{activeCheck.time}</span> —{' '}
                {activeCheck.evidence}
              </div>
            </div>
          </div>

          {/* Card 3: Human-in-the-Loop Calibration (col-span-5) */}
          <div className="lg:col-span-5 rounded-xl surface-card hover:border-white/[0.16] transition-colors p-6 flex flex-col justify-between gap-5">
            <div>
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-base font-semibold text-white">
                  03. Human-in-the-Loop Calibration
                </h3>
                <SlidersHorizontal className="w-4 h-4 text-indigo-400 shrink-0" strokeWidth={1.5} />
              </div>
              <p className="mt-2 text-sm text-slate-400 leading-relaxed">
                Override any AI criterion with reviewer rationale while preserving the immutable AI
                baseline score and tracking team agreement rates.
              </p>
            </div>

            <div className="rounded-lg bg-[#0B0E16] border border-white/[0.08] p-4 space-y-4">
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-300 font-medium">Override: sla_disclosure</span>
                <span className="font-mono tabular-nums text-indigo-300">
                  {humanSliderScore} / 20 pts
                </span>
              </div>

              <input
                type="range"
                min={0}
                max={20}
                step={1}
                value={humanSliderScore}
                onChange={(e) => setHumanSliderScore(Number(e.target.value))}
                aria-label="Adjust human override score for SLA disclosure"
                className="w-full accent-indigo-500 cursor-pointer"
              />

              <div className="grid grid-cols-3 gap-2 pt-2 border-t border-white/[0.08] font-mono tabular-nums">
                <div>
                  <div className="text-[11px] text-slate-400 font-sans">AI Baseline</div>
                  <div className="text-sm font-semibold text-slate-200 mt-0.5">{aiBaseline}/100</div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-400 font-sans">Calibrated</div>
                  <div className="text-sm font-semibold text-emerald-400 mt-0.5">
                    {calibratedPreview}/100
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-400 font-sans">Delta</div>
                  <div className="text-sm font-semibold text-indigo-300 mt-0.5">
                    +{humanSliderScore} pts
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Card 4: Production Ops & Replay (col-span-7) */}
          <div className="lg:col-span-7 rounded-xl surface-card hover:border-white/[0.16] transition-colors p-6 flex flex-col justify-between gap-5">
            <div>
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-base font-semibold text-white">
                  04. Production Ops, HMAC Webhooks & DLQ Replay
                </h3>
                <span className="text-xs font-mono text-slate-400">Idempotent Redis Streams</span>
              </div>
              <p className="mt-2 text-sm text-slate-400 leading-relaxed">
                Every outbound <code className="font-mono text-slate-300">call.scored</code> webhook
                is signed with <code className="font-mono text-slate-300">X-ChatterBetter-Signature</code>.
                Inspect HTTP traces, replay failed deliveries, or requeue dead-letter jobs in one click.
              </p>
            </div>

            <div className="rounded-lg bg-[#0B0E16] border border-white/[0.08] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono">
                <span className="text-slate-300 truncate">
                  X-ChatterBetter-Signature: t=1796123885,v1=9e8f7d6c5b4a...
                </span>
                <span className={dlqRetried ? 'text-emerald-400' : 'text-rose-400'}>
                  {dlqRetried ? '202 Queued · attempt #1' : '500 · DLQ attempt 4/4'}
                </span>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-white/[0.06]">
                <div className="text-xs text-slate-400 font-mono truncate">
                  {dlqRetried
                    ? 'chatterbetter:calls:completed · idempotency_key preserved'
                    : 'LLM upstream rate limit (429) exceeded after 4 attempts'}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Button
                    variant={dlqRetried ? 'secondary' : 'primary'}
                    size="xs"
                    onClick={() => setDlqRetried((v) => !v)}
                  >
                    <RefreshCw className="w-3 h-3" strokeWidth={1.75} />
                    {dlqRetried ? 'Reset Preview' : 'Simulate DLQ Retry'}
                  </Button>
                  <Link
                    to="/ops"
                    className="text-xs font-medium text-slate-300 hover:text-white transition-colors px-2"
                  >
                    Ops Console →
                  </Link>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Bottom CTA Strip */}
      <section className="border-t border-white/[0.08] bg-[#0D1018]">
        <div className="max-w-7xl mx-auto px-6 py-14 flex flex-col md:flex-row items-start md:items-center justify-between gap-6">
          <div className="space-y-1.5">
            <h2 className="text-xl font-semibold text-white">
              Explore the seeded English & Hinglish workstation in one click.
            </h2>
            <p className="text-sm text-slate-400">
              Includes interactive WaveSurfer playback, live call simulator, rubric versioning, and
              HMAC webhook replay.
            </p>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <Button variant="secondary" size="md" onClick={() => navigate('/live')}>
              Open Live Simulator
            </Button>
            <Button variant="primary" size="md" loading={bootstrapping} onClick={handleLaunchDemo}>
              Launch Sandbox Demo
              <ArrowRight className="w-4 h-4" strokeWidth={1.75} />
            </Button>
          </div>
        </div>
      </section>

      {/* Quiet Footer */}
      <footer className="border-t border-white/[0.08] py-8">
        <div className="max-w-7xl mx-auto px-6 flex flex-col sm:flex-row items-center justify-between gap-4 text-xs text-slate-500">
          <div className="flex items-center gap-3">
            <BrandMark />
            <span>·</span>
            <span>Real-Time Voice Intelligence & Auto-QA</span>
          </div>
          <div className="flex items-center gap-5">
            <Link to="/calls" className="hover:text-slate-300 transition-colors">
              Calls Feed
            </Link>
            <Link to="/live" className="hover:text-slate-300 transition-colors">
              Live Monitor
            </Link>
            <Link to="/rubrics" className="hover:text-slate-300 transition-colors">
              Rubrics
            </Link>
            <Link to="/ops" className="hover:text-slate-300 transition-colors">
              Ops Console
            </Link>
          </div>
        </div>
      </footer>
    </div>
  );
}
