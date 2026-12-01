import React, { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { motion } from 'framer-motion';
import {
  ArrowRight,
  CheckCircle2,
  Mic,
  MicOff,
  Play,
  Radio,
  Square,
  Zap,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiClient, resolveWsUrl } from '../api/client';
import { ENGLISH_SIMULATOR_SCRIPT, HINGLISH_SIMULATOR_SCRIPT } from '../api/mockData';
import type { CallLanguage, CallStatus, TranscriptSegment, WsEndStreamFrame } from '../api/types';
import { Button } from '../components/ui/Button';
import {
  createPcm16WorkletUrl,
  decodeBinaryFrameHeader,
  encodeBinaryAudioFrame,
} from '../lib/audioSynth';
import { cn, formatMs, generateUuidV4 } from '../lib/utils';
import { useAppStore } from '../store/useAppStore';

type LiveTab = 'simulator' | 'microphone';

const PIPELINE_STAGES: { key: CallStatus; label: string; desc: string }[] = [
  { key: 'ingesting', label: 'Ingesting', desc: 'WS stream active' },
  { key: 'queued', label: 'Queued', desc: 'Redis outbox relay' },
  { key: 'processing', label: 'Processing', desc: 'Diarization + Auto-QA' },
  { key: 'completed', label: 'Completed', desc: 'Scorecard & webhook ready' },
];

export function LiveMonitorPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const {
    wsState,
    liveCallId,
    pipelineStage,
    p50LatencyMs,
    p95LatencyMs,
    chunksSent,
    bytesSent,
    lastFrameSample,
    liveSegments,
    rateLimit,
    useMocks,
    setWsState,
    setLiveCallId,
    setPipelineStage,
    recordAck,
    appendLiveSegment,
    resetLiveMonitor,
  } = useAppStore();

  const [activeTab, setActiveTab] = useState<LiveTab>('simulator');
  const [scenario, setScenario] = useState<'hinglish' | 'english'>('hinglish');
  const [simSpeed, setSimSpeed] = useState<1 | 3>(3);
  const [isStreaming, setIsStreaming] = useState(false);
  const [micRms, setMicRms] = useState(0);
  const [micError, setMicError] = useState<string | null>(null);

  const timersRef = useRef<number[]>([]);
  const wsRef = useRef<WebSocket | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const workletUrlRef = useRef<string | null>(null);
  const feedEndRef = useRef<HTMLDivElement | null>(null);
  const seqRef = useRef(0);
  const streamStartTsRef = useRef(0);
  const activeCallIdRef = useRef<string | null>(null);
  const collectedSegmentsRef = useRef<TranscriptSegment[]>([]);

  const clearTimers = () => {
    timersRef.current.forEach((id) => window.clearTimeout(id));
    timersRef.current = [];
  };

  const cleanupMic = () => {
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((t) => t.stop());
      micStreamRef.current = null;
    }
    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    if (workletUrlRef.current) {
      URL.revokeObjectURL(workletUrlRef.current);
      workletUrlRef.current = null;
    }
    setMicRms(0);
  };

  useEffect(() => {
    return () => {
      clearTimers();
      cleanupMic();
      if (wsRef.current) {
        wsRef.current.close();
      }
    };
  }, []);

  useEffect(() => {
    feedEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [liveSegments.length]);

  // Poll live gateway call status after end_stream until worker finishes scoring
  useEffect(() => {
    if (useMocks || !liveCallId) return;
    if (pipelineStage !== 'queued' && pipelineStage !== 'processing') return;

    let cancelled = false;
    const poll = async () => {
      try {
        const detail = await apiClient.getCallDetail(liveCallId);
        if (cancelled) return;
        const st = detail.call.status;
        if (st === 'processing' || st === 'completed' || st === 'failed') {
          setPipelineStage(st);
        }
        if (st === 'completed') {
          setIsStreaming(false);
          queryClient.invalidateQueries({ queryKey: ['calls'] });
          queryClient.invalidateQueries({ queryKey: ['call', liveCallId] });
          toast.success('Auto-QA scorecard completed', {
            description: 'Call scored and webhook dispatched. Ready to inspect in Studio.',
          });
        } else if (st === 'failed') {
          setIsStreaming(false);
          queryClient.invalidateQueries({ queryKey: ['calls'] });
          toast.error('Auto-QA worker failed for this call — inspect Ops DLQ');
        }
      } catch {
        // Retry on next tick
      }
    };

    const id = window.setInterval(poll, 750);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [useMocks, liveCallId, pipelineStage, setPipelineStage, queryClient]);

  const stopActiveStream = (aborted = false) => {
    clearTimers();
    cleanupMic();
    const activeWs = wsRef.current;
    if (activeWs && activeWs.readyState === WebSocket.OPEN) {
      if (aborted) {
        activeWs.close(1000, 'client_abort');
        wsRef.current = null;
      } else {
        const endFrame: WsEndStreamFrame = {
          type: 'end_stream',
          total_chunks: seqRef.current,
          duration_ms: Math.max(1000, Date.now() - streamStartTsRef.current),
        };
        activeWs.send(JSON.stringify(endFrame));
        const fallbackClose = window.setTimeout(() => {
          if (wsRef.current === activeWs && activeWs.readyState === WebSocket.OPEN) {
            activeWs.close(1000, 'client_stop');
            wsRef.current = null;
          }
        }, 2500);
        timersRef.current.push(fallbackClose);
      }
    } else {
      wsRef.current = null;
    }

    if (aborted) {
      setIsStreaming(false);
      setWsState('disconnected');
      toast.message('Live stream stopped');
    }
  };

  const runPostStreamPipelineMock = (
    callId: string,
    segments: TranscriptSegment[],
    durationMs: number,
    language: CallLanguage
  ) => {
    setWsState('closing');
    const t1 = window.setTimeout(() => {
      setWsState('disconnected');
      setPipelineStage('queued');
    }, 350);

    const t2 = window.setTimeout(() => {
      setPipelineStage('processing');
    }, 1150);

    const t3 = window.setTimeout(() => {
      apiClient.completeMockLiveCall(callId, segments, durationMs, language);
      setPipelineStage('completed');
      setIsStreaming(false);
      queryClient.invalidateQueries({ queryKey: ['calls'] });
      toast.success('Auto-QA scorecard completed', {
        description: 'Call scored and webhook dispatched. Ready to inspect in Studio.',
      });
    }, 2400);

    timersRef.current.push(t1, t2, t3);
  };

  const handleStartSimulator = async () => {
    resetLiveMonitor();
    clearTimers();
    setMicError(null);
    setIsStreaming(true);
    setWsState('connecting');

    const language: CallLanguage = scenario === 'hinglish' ? 'hi-en' : 'en';
    const agentName = scenario === 'hinglish' ? 'Devika Iyer' : 'Jordan Vance';
    const script = scenario === 'hinglish' ? HINGLISH_SIMULATOR_SCRIPT : ENGLISH_SIMULATOR_SCRIPT;

    try {
      const created = await apiClient.createCall({
        agent_name: agentName,
        language,
        mode: 'transcript_chunks',
        external_ref: scenario === 'hinglish' ? 'SIM-ECOM-9420' : 'SIM-SAAS-4102',
      });

      setLiveCallId(created.call_id);
      activeCallIdRef.current = created.call_id;
      collectedSegmentsRef.current = [];
      seqRef.current = 0;
      streamStartTsRef.current = Date.now();
      setPipelineStage('ingesting');

      if (!useMocks) {
        // Real WebSocket wire connection to Go Gateway
        const ws = new WebSocket(resolveWsUrl(created.ws_url));
        wsRef.current = ws;
        const sentAtMap = new Map<number, number>();

        ws.onopen = () => {
          setWsState('connected');
          script.forEach((turn, idx) => {
            const delayMs = Math.round(((idx + 1) * 1400) / simSpeed);
            const tid = window.setTimeout(() => {
              if (ws.readyState !== WebSocket.OPEN) return;
              const seqId = idx + 1;
              seqRef.current = seqId;
              const payload = JSON.stringify({ type: 'chunk', seq_id: seqId, ...turn });
              sentAtMap.set(seqId, performance.now());
              ws.send(payload);
              appendLiveSegment({
                id: generateUuidV4(),
                call_id: created.call_id,
                seq_id: seqId,
                speaker: turn.speaker,
                start_ms: turn.start_ms,
                end_ms: turn.end_ms,
                text: turn.text,
                confidence: 0.96,
              });
            }, delayMs);
            timersRef.current.push(tid);
          });

          const endDelay = Math.round(((script.length + 1) * 1400) / simSpeed);
          const endTid = window.setTimeout(() => {
            if (ws.readyState !== WebSocket.OPEN) return;
            const totalDuration = script[script.length - 1]?.end_ms ?? 45000;
            ws.send(
              JSON.stringify({
                type: 'end_stream',
                total_chunks: script.length,
                duration_ms: totalDuration,
              })
            );
          }, endDelay);
          timersRef.current.push(endTid);
        };

        ws.onmessage = (evt) => {
          try {
            const msg = JSON.parse(String(evt.data));
            if (msg.type === 'ack') {
              const sentAt = sentAtMap.get(msg.seq_id) ?? performance.now() - 22;
              const lat = Math.max(4, Math.round(performance.now() - sentAt));
              recordAck({
                seqId: msg.seq_id,
                startMs: script[msg.seq_id - 1]?.start_ms ?? 0,
                bytes: 240,
                ackLatencyMs: lat,
                mode: 'transcript_chunks',
              });
            } else if (msg.type === 'stream_closed') {
              setPipelineStage('queued');
              setWsState('disconnected');
              setIsStreaming(false);
              toast.success('Stream closed — call queued for AI worker');
            }
          } catch {
            // ignore non-JSON
          }
        };

        ws.onerror = () => {
          setWsState('error');
          setIsStreaming(false);
          toast.error('WebSocket connection failed against Live Gateway');
        };
        return;
      }

      // Mock deterministic WS protocol simulation
      const openTimer = window.setTimeout(() => {
        setWsState('connected');

        script.forEach((turn, idx) => {
          const stepDelay = Math.round(((idx + 1) * 1600) / simSpeed);
          const tid = window.setTimeout(() => {
            const seqId = idx + 1;
            seqRef.current = seqId;
            const frameJson = JSON.stringify({ type: 'chunk', seq_id: seqId, ...turn });
            const simulatedAckMs = 16 + Math.floor(Math.random() * 19);

            const seg: TranscriptSegment = {
              id: generateUuidV4(),
              call_id: created.call_id,
              seq_id: seqId,
              speaker: turn.speaker,
              start_ms: turn.start_ms,
              end_ms: turn.end_ms,
              text: turn.text,
              confidence: 0.94 + Number((Math.random() * 0.04).toFixed(2)),
            };
            collectedSegmentsRef.current.push(seg);
            appendLiveSegment(seg);

            recordAck({
              seqId,
              startMs: turn.start_ms,
              bytes: new TextEncoder().encode(frameJson).byteLength,
              ackLatencyMs: simulatedAckMs,
              mode: 'transcript_chunks',
            });
          }, stepDelay);
          timersRef.current.push(tid);
        });

        const totalDuration = script[script.length - 1]?.end_ms ?? 47000;
        const finishDelay = Math.round(((script.length + 1) * 1600) / simSpeed);
        const endTid = window.setTimeout(() => {
          runPostStreamPipelineMock(
            created.call_id,
            collectedSegmentsRef.current,
            totalDuration,
            language
          );
        }, finishDelay);
        timersRef.current.push(endTid);
      }, 220);

      timersRef.current.push(openTimer);
    } catch (err) {
      setWsState('error');
      setIsStreaming(false);
      toast.error(err instanceof Error ? err.message : 'Could not initialize call stream');
    }
  };

  const handleStartMicStream = async () => {
    resetLiveMonitor();
    clearTimers();
    cleanupMic();
    setMicError(null);

    if (!navigator.mediaDevices?.getUserMedia) {
      setMicError('Browser microphone capture is unavailable in this context.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
        },
      });
      micStreamRef.current = stream;

      setIsStreaming(true);
      setWsState('connecting');

      const created = await apiClient.createCall({
        agent_name: 'Live Mic Operator',
        language: 'hi-en',
        mode: 'audio_pcm',
        external_ref: `MIC-${Math.floor(1000 + Math.random() * 8999)}`,
      });

      setLiveCallId(created.call_id);
      activeCallIdRef.current = created.call_id;
      collectedSegmentsRef.current = [];
      seqRef.current = 0;
      streamStartTsRef.current = Date.now();
      setPipelineStage('ingesting');

      const audioCtx = new AudioContext();
      audioCtxRef.current = audioCtx;
      const workletUrl = createPcm16WorkletUrl();
      workletUrlRef.current = workletUrl;
      await audioCtx.audioWorklet.addModule(workletUrl);

      const source = audioCtx.createMediaStreamSource(stream);
      const workletNode = new AudioWorkletNode(audioCtx, 'pcm16-downsampler', {
        processorOptions: {
          targetSampleRate: 16000,
          chunkSamples: 3200, // 200ms @ 16kHz = 6,400 PCM bytes + 8-byte header
        },
      });

      let ws: WebSocket | null = null;
      let streamClosed = false;
      const sentAtMap = new Map<number, number>();
      const metaMap = new Map<number, { startMs: number; bytes: number; hexHeader: string }>();
      if (!useMocks) {
        ws = new WebSocket(resolveWsUrl(created.ws_url));
        ws.binaryType = 'arraybuffer';
        wsRef.current = ws;
        ws.onopen = () => {
          streamStartTsRef.current = Date.now();
          setWsState('connected');
        };
        ws.onmessage = (evt) => {
          try {
            const msg = JSON.parse(String(evt.data));
            if (msg.type === 'ack') {
              const meta = metaMap.get(msg.seq_id);
              metaMap.delete(msg.seq_id);
              const lat = Math.max(
                4,
                Math.round(performance.now() - (sentAtMap.get(msg.seq_id) ?? performance.now() - 20))
              );
              sentAtMap.delete(msg.seq_id);
              recordAck({
                seqId: msg.seq_id,
                startMs: meta?.startMs ?? (msg.seq_id - 1) * 200,
                bytes: meta?.bytes ?? 6408,
                ackLatencyMs: lat,
                hexHeader: meta?.hexHeader,
                mode: 'audio_pcm',
              });
            } else if (msg.type === 'stream_closed') {
              streamClosed = true;
              setPipelineStage('queued');
              setWsState('disconnected');
              setIsStreaming(false);
              wsRef.current = null;
              toast.success('Audio stream committed — call queued for AI worker');
            } else if (msg.type === 'error') {
              streamClosed = true;
              cleanupMic();
              setIsStreaming(false);
              setWsState('error');
              wsRef.current = null;
              const errMsg = msg.message || 'WebSocket audio stream rejected by gateway';
              setMicError(errMsg);
              toast.error(errMsg);
            }
          } catch {
            // ignore
          }
        };
        ws.onerror = () => {
          if (streamClosed) return;
          cleanupMic();
          setIsStreaming(false);
          setWsState('error');
          setMicError('WebSocket connection error during audio stream.');
          toast.error('WebSocket error during microphone stream');
        };
        ws.onclose = (evt) => {
          if (streamClosed) return;
          cleanupMic();
          setIsStreaming(false);
          wsRef.current = null;
          if (evt.code !== 1000) {
            setWsState('error');
            const reason = evt.reason ? ` (${evt.reason})` : '';
            setMicError(`Audio stream closed unexpectedly: code ${evt.code}${reason}`);
            toast.error(`Audio stream closed unexpectedly (${evt.code})`);
          } else {
            setWsState('disconnected');
          }
        };
      } else {
        setWsState('connected');
      }

      workletNode.port.onmessage = (event) => {
        const { pcm, rms } = event.data as { pcm: Int16Array; rms: number };
        setMicRms(Math.min(1, rms * 4.5));

        if (!useMocks && (!ws || ws.readyState !== WebSocket.OPEN)) {
          return;
        }

        seqRef.current += 1;
        const seqId = seqRef.current;
        const startMs = Math.max(0, Date.now() - streamStartTsRef.current);

        // Strictly encode 8-byte LE binary header + Int16 LE PCM payload
        const binaryFrame = encodeBinaryAudioFrame(seqId, startMs, pcm);
        const decoded = decodeBinaryFrameHeader(binaryFrame);

        if (ws && ws.readyState === WebSocket.OPEN) {
          sentAtMap.set(seqId, performance.now());
          metaMap.set(seqId, {
            startMs: decoded.startMs,
            bytes: decoded.totalBytes,
            hexHeader: decoded.hexHeader,
          });
          ws.send(binaryFrame);
        } else if (useMocks) {
          const ackMs = 14 + Math.floor(Math.random() * 18);
          recordAck({
            seqId: decoded.seqId,
            startMs: decoded.startMs,
            bytes: decoded.totalBytes,
            ackLatencyMs: ackMs,
            hexHeader: decoded.hexHeader,
            mode: 'audio_pcm',
          });

          // Emit a periodic live diarized status note every ~2.4s during mock mic test
          if (seqId % 12 === 0) {
            const seg: TranscriptSegment = {
              id: generateUuidV4(),
              call_id: created.call_id,
              seq_id: Math.floor(seqId / 12),
              speaker: seqId % 24 === 0 ? 'customer' : 'agent',
              start_ms: Math.max(0, startMs - 2400),
              end_ms: startMs,
              text:
                seqId % 24 === 0
                  ? '[Live PCM 16kHz segment captured — customer audio channel]'
                  : '[Live PCM 16kHz segment captured — agent mic stream verified]',
              confidence: 0.95,
            };
            collectedSegmentsRef.current.push(seg);
            appendLiveSegment(seg);
          }
        }
      };

      source.connect(workletNode);
      workletNode.connect(audioCtx.destination);
      toast.success('Microphone streaming 16kHz Int16 LE PCM frames');
    } catch (err) {
      cleanupMic();
      setIsStreaming(false);
      setWsState('disconnected');
      const msg =
        err instanceof Error
          ? err.message
          : 'Microphone access denied. Check browser permissions or use the 1-Click Simulator.';
      setMicError(msg);
      toast.error('Unable to start microphone stream');
    }
  };

  const handleFinishMicStream = () => {
    const callId = activeCallIdRef.current;
    const duration = Math.max(4000, Date.now() - streamStartTsRef.current);
    cleanupMic();

    if (!useMocks) {
      const activeWs = wsRef.current;
      if (!activeWs || activeWs.readyState !== WebSocket.OPEN) {
        setIsStreaming(false);
        setWsState('error');
        toast.error('Audio stream disconnected before finishing — please start a new recording.');
        return;
      }
      stopActiveStream(false);
      setPipelineStage('queued');
      toast.success('Audio stream ended — call queued for worker');
      return;
    }

    if (callId) {
      const segs =
        collectedSegmentsRef.current.length > 0
          ? collectedSegmentsRef.current
          : [
              {
                id: generateUuidV4(),
                call_id: callId,
                seq_id: 1,
                speaker: 'agent' as const,
                start_ms: 500,
                end_ms: duration,
                text: 'Live microphone PCM 16kHz capture completed and committed to storage.',
                confidence: 0.96,
              },
            ];
      runPostStreamPipelineMock(callId, segs, duration, 'hi-en');
    } else {
      setIsStreaming(false);
      setWsState('disconnected');
    }
  };

  const stageIndex =
    pipelineStage === 'idle'
      ? -1
      : PIPELINE_STAGES.findIndex((s) => s.key === pipelineStage);

  return (
    <div className="max-w-[1440px] mx-auto px-6 py-6 space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-white">
            Live Call Simulator & Stream Monitor
          </h1>
          <p className="text-sm text-slate-400 mt-0.5">
            Stream Hinglish/English transcript chunks or live 16kHz Int16 LE binary PCM audio over{' '}
            <code className="font-mono text-slate-300">WS /v1/calls/:id/stream</code>.
          </p>
        </div>

        {pipelineStage === 'completed' && liveCallId && (
          <Button variant="primary" size="sm" onClick={() => navigate(`/calls/${liveCallId}`)}>
            Open Scored Call in Studio
            <ArrowRight className="w-4 h-4" strokeWidth={1.75} />
          </Button>
        )}
      </div>

      {/* Top Live Telemetry Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-lg surface-card px-4 py-3">
          <div className="text-xs text-slate-400">WebSocket Connection</div>
          <div className="mt-1.5 flex items-center gap-2 text-sm font-mono font-medium">
            <span
              className={cn(
                'w-2 h-2 rounded-full',
                wsState === 'connected'
                  ? 'bg-emerald-400'
                  : wsState === 'connecting' || wsState === 'closing'
                    ? 'bg-amber-400'
                    : wsState === 'error'
                      ? 'bg-rose-400'
                      : 'bg-slate-500'
              )}
            />
            <span
              className={cn(
                wsState === 'connected'
                  ? 'text-emerald-300'
                  : wsState === 'error'
                    ? 'text-rose-300'
                    : 'text-slate-200'
              )}
            >
              {wsState.toUpperCase()}
            </span>
          </div>
          <div className="mt-1 text-[11px] font-mono text-slate-500 truncate">
            {liveCallId ? `call: ${liveCallId.slice(0, 13)}...` : 'Idle — no active stream'}
          </div>
        </div>

        <div className="rounded-lg surface-card px-4 py-3">
          <div className="text-xs text-slate-400">Ack Latency (p50 / p95)</div>
          <div className="mt-1.5 text-lg font-mono font-semibold tabular-nums text-white">
            {p50LatencyMs > 0 ? `${p50LatencyMs}ms` : '—'}{' '}
            <span className="text-slate-500 font-normal">/</span>{' '}
            <span className={p95LatencyMs > 50 ? 'text-amber-400' : 'text-emerald-400'}>
              {p95LatencyMs > 0 ? `${p95LatencyMs}ms` : '—'}
            </span>
          </div>
          <div className="mt-1 text-[11px] text-slate-500">Target SLA &lt; 50ms p95</div>
        </div>

        <div className="rounded-lg surface-card px-4 py-3">
          <div className="text-xs text-slate-400">Frames & Payload Sent</div>
          <div className="mt-1.5 text-lg font-mono font-semibold tabular-nums text-white">
            {chunksSent}{' '}
            <span className="text-xs font-normal text-slate-400">
              chunks ({(bytesSent / 1024).toFixed(1)} KB)
            </span>
          </div>
          <div className="mt-1 text-[11px] font-mono text-slate-500">
            {lastFrameSample
              ? `seq #${lastFrameSample.seqId} · ${lastFrameSample.ackLatencyMs}ms`
              : 'Monotonic uint32 LE'}
          </div>
        </div>

        <div className="rounded-lg surface-card px-4 py-3">
          <div className="text-xs text-slate-400">Tenant Rate-Limit Quota</div>
          <div className="mt-1.5 text-lg font-mono font-semibold tabular-nums text-white">
            {rateLimit.remaining_rpm}{' '}
            <span className="text-xs font-normal text-slate-400">/ {rateLimit.limit_rpm} rpm</span>
          </div>
          <div className="mt-1 text-[11px] text-slate-500">Redis 60s sliding window</div>
        </div>
      </div>

      {/* Animated Horizontal Status Pipeline */}
      <div className="rounded-lg surface-panel p-4">
        <div className="flex items-center justify-between mb-3">
          <span className="text-xs font-medium text-slate-300">
            Asynchronous Outbox & Worker Pipeline
          </span>
          <span className="text-xs font-mono text-slate-400">
            {pipelineStage === 'idle' ? 'Standby' : `Stage: ${pipelineStage}`}
          </span>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          {PIPELINE_STAGES.map((stage, idx) => {
            const isComplete = stageIndex > idx || pipelineStage === 'completed';
            const isCurrent = stageIndex === idx && pipelineStage !== 'completed';
            return (
              <div
                key={stage.key}
                className={cn(
                  'relative rounded-md p-3 border transition-colors',
                  isComplete
                    ? 'bg-emerald-500/10 border-emerald-500/30'
                    : isCurrent
                      ? 'bg-indigo-500/12 border-indigo-400/40'
                      : 'bg-[#0B0E16] border-white/[0.06]'
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={cn(
                      'text-xs font-semibold',
                      isComplete
                        ? 'text-emerald-300'
                        : isCurrent
                          ? 'text-indigo-200'
                          : 'text-slate-400'
                    )}
                  >
                    {idx + 1}. {stage.label}
                  </span>
                  {isComplete && (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" strokeWidth={1.75} />
                  )}
                  {isCurrent && (
                    <span className="w-2 h-2 rounded-full bg-indigo-400 animate-pulse" />
                  )}
                </div>
                <div className="mt-1 text-[11px] text-slate-400">{stage.desc}</div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Mode Tabs & Workspace Split */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Left Controls Card (5 cols) */}
        <section className="lg:col-span-5 rounded-lg surface-panel overflow-hidden">
          {/* Dual Tabs with layoutId underline */}
          <div className="flex border-b border-white/[0.08] bg-[#141824] px-2 pt-2">
            {(
              [
                { id: 'simulator', label: '1-Click Call Simulator', icon: Zap },
                { id: 'microphone', label: 'Browser Mic Stream', icon: Mic },
              ] as const
            ).map((tab) => {
              const Icon = tab.icon;
              const isSelected = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  disabled={isStreaming}
                  onClick={() => setActiveTab(tab.id)}
                  className={cn(
                    'relative flex-1 flex items-center justify-center gap-2 py-2.5 px-3 text-xs font-medium transition-colors whitespace-nowrap disabled:opacity-50',
                    isSelected ? 'text-white' : 'text-slate-400 hover:text-slate-200'
                  )}
                >
                  <Icon className="w-3.5 h-3.5" strokeWidth={1.5} />
                  {tab.label}
                  {isSelected && (
                    <motion.span
                      layoutId="live-mode-underline"
                      transition={{ type: 'spring', stiffness: 460, damping: 36 }}
                      className="absolute bottom-0 left-2 right-2 h-0.5 bg-indigo-500 rounded-full"
                    />
                  )}
                </button>
              );
            })}
          </div>

          <div className="p-5 space-y-5">
            {activeTab === 'simulator' ? (
              <>
                <div className="space-y-2.5">
                  <label className="block text-xs font-medium text-slate-300">
                    Contact-Center Scenario
                  </label>
                  <div className="space-y-2">
                    {[
                      {
                        id: 'hinglish' as const,
                        title: 'Hinglish E-Commerce Refund Escalation',
                        meta: 'hi-en · 7 turns · Order #CB-9420 UPI Refund',
                      },
                      {
                        id: 'english' as const,
                        title: 'English SaaS API Overage Billing Dispute',
                        meta: 'en · 6 turns · Enterprise Credit Note',
                      },
                    ].map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={isStreaming}
                        onClick={() => setScenario(opt.id)}
                        className={cn(
                          'w-full text-left p-3 rounded-lg border transition-colors',
                          scenario === opt.id
                            ? 'bg-[#1D2336] border-indigo-400/50'
                            : 'bg-[#0B0E16] border-white/[0.08] hover:border-white/[0.16]'
                        )}
                      >
                        <div className="text-xs font-semibold text-white">{opt.title}</div>
                        <div className="text-[11px] font-mono text-slate-400 mt-0.5">
                          {opt.meta}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="block text-xs font-medium text-slate-300">
                    Simulation Playback Speed
                  </label>
                  <div className="inline-flex items-center p-0.5 rounded-lg bg-[#0B0E16] border border-white/[0.08]">
                    {([1, 3] as const).map((spd) => (
                      <button
                        key={spd}
                        type="button"
                        disabled={isStreaming}
                        onClick={() => setSimSpeed(spd)}
                        className={cn(
                          'px-3.5 h-8 rounded-md text-xs font-mono font-medium transition-colors',
                          simSpeed === spd
                            ? 'bg-[#1F2537] text-white'
                            : 'text-slate-400 hover:text-slate-200'
                        )}
                      >
                        {spd}x Real-Time
                      </button>
                    ))}
                  </div>
                </div>

                <div className="pt-2 flex items-center gap-2.5">
                  {!isStreaming ? (
                    <Button
                      variant="primary"
                      size="md"
                      className="flex-1"
                      onClick={handleStartSimulator}
                    >
                      <Play className="w-4 h-4" strokeWidth={1.75} />
                      Launch Live Simulation
                    </Button>
                  ) : (
                    <Button
                      variant="danger"
                      size="md"
                      className="flex-1"
                      onClick={() => stopActiveStream(true)}
                    >
                      <Square className="w-3.5 h-3.5" strokeWidth={1.75} />
                      Abort Stream
                    </Button>
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="space-y-2">
                  <div className="text-xs font-medium text-slate-200">
                    AudioWorklet 16kHz Int16 LE PCM Stream
                  </div>
                  <p className="text-xs text-slate-400 leading-relaxed">
                    Captures microphone audio, downsamples to 16,000 Hz mono Int16 LE, and prepends
                    the exact 8-byte little-endian header{' '}
                    <code className="font-mono text-slate-300">
                      [seq_id u32 LE][start_ms u32 LE]
                    </code>{' '}
                    before transmitting each 200ms binary frame (6,408 bytes).
                  </p>
                </div>

                {/* Live Input Level Meter */}
                <div className="rounded-lg bg-[#0B0E16] border border-white/[0.08] p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between text-xs font-mono">
                    <span className="text-slate-400">Mic Input Level (RMS)</span>
                    <span className="tabular-nums text-slate-200">
                      {Math.round(micRms * 100)}%
                    </span>
                  </div>
                  <div className="h-2 rounded-full bg-white/[0.08] overflow-hidden">
                    <div
                      className="h-full bg-emerald-500 transition-all duration-75"
                      style={{ width: `${Math.round(micRms * 100)}%` }}
                    />
                  </div>
                  {lastFrameSample?.hexHeader && (
                    <div className="pt-2 border-t border-white/[0.06] text-[11px] font-mono space-y-1">
                      <div className="text-slate-400">Latest 8-Byte Header (Hex LE):</div>
                      <div className="text-indigo-300 tracking-wider">
                        {lastFrameSample.hexHeader}
                      </div>
                      <div className="text-slate-500">
                        seq={lastFrameSample.seqId} · start_ms={lastFrameSample.startMs} ·{' '}
                        {lastFrameSample.bytes} B
                      </div>
                    </div>
                  )}
                </div>

                {micError && (
                  <div className="rounded-md bg-rose-500/10 border border-rose-500/25 p-3 text-xs text-rose-300">
                    {micError}
                  </div>
                )}

                <div className="flex items-center gap-2.5">
                  {!isStreaming ? (
                    <Button
                      variant="primary"
                      size="md"
                      className="flex-1"
                      onClick={handleStartMicStream}
                    >
                      <Mic className="w-4 h-4" strokeWidth={1.75} />
                      Start Microphone Stream
                    </Button>
                  ) : (
                    <Button
                      variant="danger"
                      size="md"
                      className="flex-1"
                      onClick={handleFinishMicStream}
                    >
                      <MicOff className="w-4 h-4" strokeWidth={1.75} />
                      End Stream & Score Call
                    </Button>
                  )}
                </div>
              </>
            )}
          </div>
        </section>

        {/* Right Live Auto-Scrolling Diarized Transcript Feed (7 cols) */}
        <section className="lg:col-span-7 rounded-lg surface-panel overflow-hidden flex flex-col">
          <div className="px-4 py-3 border-b border-white/[0.08] bg-[#141824] flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Radio
                className={cn(
                  'w-4 h-4',
                  wsState === 'connected' ? 'text-emerald-400' : 'text-slate-500'
                )}
                strokeWidth={1.5}
              />
              <h2 className="text-sm font-semibold text-white">Live Diarized Transcript Feed</h2>
            </div>
            <span className="text-xs font-mono tabular-nums text-slate-400">
              {liveSegments.length} utterances
            </span>
          </div>

          <div className="p-4 h-[440px] overflow-y-auto space-y-2.5 bg-[#0B0E16]/50">
            {liveSegments.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center text-center px-6 space-y-2">
                <div className="text-sm font-medium text-slate-300">
                  Waiting for incoming stream chunks
                </div>
                <p className="text-xs text-slate-500 max-w-sm">
                  Start the 1-Click Call Simulator or Browser Mic Stream on the left to observe live
                  WebSocket acknowledgements and diarized transcript ingestion.
                </p>
              </div>
            ) : (
              liveSegments.map((seg) => (
                <motion.div
                  key={seg.id}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.2 }}
                  className="p-3.5 rounded-lg bg-[#141824] border border-white/[0.08]"
                >
                  <div className="flex items-center justify-between gap-2 text-xs mb-1.5">
                    <span
                      className={cn(
                        'font-semibold',
                        seg.speaker === 'agent' ? 'text-indigo-300' : 'text-amber-300'
                      )}
                    >
                      {seg.speaker === 'agent' ? 'Agent' : 'Customer'}
                    </span>
                    <span className="font-mono text-[11px] tabular-nums text-slate-400">
                      seq #{seg.seq_id} · {formatMs(seg.start_ms, true)}
                    </span>
                  </div>
                  <p className="text-sm text-slate-100 leading-relaxed">{seg.text}</p>
                </motion.div>
              ))
            )}
            <div ref={feedEndRef} />
          </div>
        </section>
      </div>
    </div>
  );
}
