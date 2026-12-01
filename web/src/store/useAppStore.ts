import { create } from 'zustand';
import type { CallStatus, RateLimitStatus, TranscriptSegment, UUID } from '../api/types';
import { computePercentile } from '../lib/utils';

export type WsConnectionState = 'disconnected' | 'connecting' | 'connected' | 'closing' | 'error';

export interface LiveFrameSample {
  seqId: number;
  startMs: number;
  bytes: number;
  ackLatencyMs: number;
  hexHeader?: string;
  mode: 'audio_pcm' | 'transcript_chunks';
}

interface AppState {
  // Tenant / Session state
  tenantId: UUID;
  tenantName: string;
  apiKey: string;
  activeRubricId: UUID;
  demoBootstrapped: boolean;
  useMocks: boolean;
  rateLimit: RateLimitStatus;
  sidebarCollapsed: boolean;

  // Audio Studio state
  currentTimeMs: number;
  durationMs: number;
  isPlaying: boolean;
  playbackRate: number;
  activeRegionId: string | null;
  seekRequest: { ms: number; nonce: number } | null;

  // Live WS Telemetry state
  wsState: WsConnectionState;
  liveCallId: UUID | null;
  pipelineStage: CallStatus | 'idle';
  ackLatencies: number[];
  p50LatencyMs: number;
  p95LatencyMs: number;
  chunksSent: number;
  bytesSent: number;
  lastFrameSample: LiveFrameSample | null;
  liveSegments: TranscriptSegment[];

  // Actions
  setSession: (payload: {
    tenantId: UUID;
    tenantName: string;
    apiKey: string;
    rateLimitRpm: number;
    activeRubricId: UUID;
  }) => void;
  setUseMocks: (useMocks: boolean) => void;
  updateRateLimit: (rl: Partial<RateLimitStatus>) => void;
  decrementRateLimit: () => void;
  toggleSidebar: () => void;

  // Audio Studio actions
  setCurrentTimeMs: (ms: number) => void;
  setDurationMs: (ms: number) => void;
  setIsPlaying: (playing: boolean) => void;
  setPlaybackRate: (rate: number) => void;
  setActiveRegionId: (id: string | null) => void;
  requestSeekMs: (ms: number) => void;
  resetStudioPlayback: () => void;

  // Live Monitor actions
  setWsState: (state: WsConnectionState) => void;
  setLiveCallId: (id: UUID | null) => void;
  setPipelineStage: (stage: CallStatus | 'idle') => void;
  recordAck: (sample: LiveFrameSample) => void;
  appendLiveSegment: (segment: TranscriptSegment) => void;
  resetLiveMonitor: () => void;
}

const DEFAULT_USE_MOCKS = (import.meta.env.VITE_USE_MOCKS ?? 'true') !== 'false';

export const useAppStore = create<AppState>((set) => ({
  tenantId: '11111111-2222-3333-4444-555555555555',
  tenantName: 'ChatterBetter Sandbox Demo',
  apiKey:
    (typeof window !== 'undefined' && window.localStorage.getItem('cb_api_key')) ||
    'cb_live_demo_chatterbetter_sandbox_2026',
  activeRubricId: '6f9619ff-8b86-d011-b42d-00c04fc964ff',
  demoBootstrapped: true,
  useMocks: DEFAULT_USE_MOCKS,
  rateLimit: {
    limit_rpm: 120,
    remaining_rpm: 114,
    reset_at: new Date(Date.now() + 45000).toISOString(),
  },
  sidebarCollapsed: false,

  currentTimeMs: 0,
  durationMs: 0,
  isPlaying: false,
  playbackRate: 1,
  activeRegionId: null,
  seekRequest: null,

  wsState: 'disconnected',
  liveCallId: null,
  pipelineStage: 'idle',
  ackLatencies: [],
  p50LatencyMs: 0,
  p95LatencyMs: 0,
  chunksSent: 0,
  bytesSent: 0,
  lastFrameSample: null,
  liveSegments: [],

  setSession: ({ tenantId, tenantName, apiKey, rateLimitRpm, activeRubricId }) => {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('cb_api_key', apiKey);
    }
    set({
      tenantId,
      tenantName,
      apiKey,
      activeRubricId,
      demoBootstrapped: true,
      rateLimit: {
        limit_rpm: rateLimitRpm,
        remaining_rpm: Math.max(1, rateLimitRpm - 6),
        reset_at: new Date(Date.now() + 60000).toISOString(),
      },
    });
  },

  setUseMocks: (useMocks) => set({ useMocks }),

  updateRateLimit: (rl) =>
    set((state) => ({
      rateLimit: {
        ...state.rateLimit,
        ...rl,
      },
    })),

  decrementRateLimit: () =>
    set((state) => {
      const nextRemaining =
        state.rateLimit.remaining_rpm <= 1
          ? state.rateLimit.limit_rpm - 1
          : state.rateLimit.remaining_rpm - 1;
      return {
        rateLimit: {
          ...state.rateLimit,
          remaining_rpm: nextRemaining,
        },
      };
    }),

  toggleSidebar: () => set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),

  setCurrentTimeMs: (ms) => set({ currentTimeMs: ms }),
  setDurationMs: (ms) => set({ durationMs: ms }),
  setIsPlaying: (isPlaying) => set({ isPlaying }),
  setPlaybackRate: (playbackRate) => set({ playbackRate }),
  setActiveRegionId: (activeRegionId) => set({ activeRegionId }),
  requestSeekMs: (ms) =>
    set({
      currentTimeMs: ms,
      seekRequest: { ms, nonce: Date.now() + Math.random() },
    }),
  resetStudioPlayback: () =>
    set({
      currentTimeMs: 0,
      durationMs: 0,
      isPlaying: false,
      playbackRate: 1,
      activeRegionId: null,
      seekRequest: null,
    }),

  setWsState: (wsState) => set({ wsState }),
  setLiveCallId: (liveCallId) => set({ liveCallId }),
  setPipelineStage: (pipelineStage) => set({ pipelineStage }),
  recordAck: (sample) =>
    set((state) => {
      const nextLatencies = [...state.ackLatencies.slice(-49), sample.ackLatencyMs];
      return {
        ackLatencies: nextLatencies,
        p50LatencyMs: computePercentile(nextLatencies, 50),
        p95LatencyMs: computePercentile(nextLatencies, 95),
        chunksSent: state.chunksSent + 1,
        bytesSent: state.bytesSent + sample.bytes,
        lastFrameSample: sample,
      };
    }),
  appendLiveSegment: (segment) =>
    set((state) => ({
      liveSegments: [...state.liveSegments, segment],
    })),
  resetLiveMonitor: () =>
    set({
      wsState: 'disconnected',
      liveCallId: null,
      pipelineStage: 'idle',
      ackLatencies: [],
      p50LatencyMs: 0,
      p95LatencyMs: 0,
      chunksSent: 0,
      bytesSent: 0,
      lastFrameSample: null,
      liveSegments: [],
    }),
}));
