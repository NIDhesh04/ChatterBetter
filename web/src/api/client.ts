import {
  DEMO_RUBRIC_ECOM_ID,
  DEMO_SESSION_PAYLOAD,
  DEMO_TENANT_ID,
  INITIAL_API_KEYS,
  INITIAL_CALL_DETAILS,
  INITIAL_DLQ_JOBS,
  INITIAL_RUBRICS,
  INITIAL_WEBHOOK_DELIVERIES,
  INITIAL_WEBHOOK_ENDPOINTS,
  detailToSummary,
} from './mockData';
import type {
  ApiErrorEnvelope,
  ApiKeySummary,
  CallDetailResponse,
  CallSummary,
  CreateApiKeyRequest,
  CreateApiKeyResponse,
  CreateCallRequest,
  CreateCallResponse,
  CreateOverrideRequest,
  CreateOverrideResponse,
  CreateWebhookEndpointRequest,
  CreateWebhookEndpointResponse,
  DemoSessionResponse,
  DlqJob,
  ListApiKeysResponse,
  ListCallsParams,
  ListRubricsResponse,
  ListWebhookEndpointsResponse,
  PaginatedResponse,
  QaRubric,
  ReplayWebhookResponse,
  RetryDlqJobResponse,
  TranscriptSegment,
  UpsertRubricRequest,
  UUID,
  WebhookDelivery,
  WebhookEndpointSummary,
} from './types';
import { synthesizeCallWavUrl } from '../lib/audioSynth';
import { generateUuidV4 } from '../lib/utils';
import { useAppStore } from '../store/useAppStore';

export class ChatterBetterApiError extends Error {
  status: number;
  code: string;
  requestId: string;

  constructor(status: number, code: string, message: string, requestId: string) {
    super(message);
    this.name = 'ChatterBetterApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL as string | undefined) || 'http://localhost:8080';
const WS_BASE_URL =
  (import.meta.env.VITE_WS_BASE_URL as string | undefined) ||
  API_BASE_URL.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');

export function resolveWsUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const base = new URL(WS_BASE_URL);
    parsed.protocol = base.protocol;
    parsed.host = base.host;
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

// Mutable in-memory mock database so every mutation (override, rubric publish, key create/revoke,
// webhook replay, DLQ retry, live simulated call) persists smoothly during the user's session.
const mockDb = {
  calls: structuredClone(INITIAL_CALL_DETAILS) as Record<string, CallDetailResponse>,
  rubrics: structuredClone(INITIAL_RUBRICS) as QaRubric[],
  apiKeys: structuredClone(INITIAL_API_KEYS) as ApiKeySummary[],
  webhookEndpoints: structuredClone(INITIAL_WEBHOOK_ENDPOINTS) as WebhookEndpointSummary[],
  webhookDeliveries: structuredClone(INITIAL_WEBHOOK_DELIVERIES) as WebhookDelivery[],
  dlqJobs: structuredClone(INITIAL_DLQ_JOBS) as DlqJob[],
  processingPolls: new Map<string, number>(),
};

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shouldUseMocks(): boolean {
  return useAppStore.getState().useMocks;
}

function getAuthHeaders(includeAuth = true): HeadersInit {
  const { apiKey } = useAppStore.getState();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Request-Id': generateUuidV4(),
  };
  if (includeAuth && apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

async function liveFetch<T>(
  path: string,
  options: RequestInit = {},
  includeAuth = true
): Promise<T> {
  const res = await fetch(`${API_BASE_URL}${path}`, {
    ...options,
    headers: {
      ...getAuthHeaders(includeAuth),
      ...(options.headers ?? {}),
    },
  });

  // Extract canonical X-RateLimit-* headers when present
  const limitHeader = res.headers.get('X-RateLimit-Limit');
  const remHeader = res.headers.get('X-RateLimit-Remaining');
  const resetHeader = res.headers.get('X-RateLimit-Reset');
  if (limitHeader || remHeader) {
    useAppStore.getState().updateRateLimit({
      limit_rpm: limitHeader ? Number(limitHeader) : undefined,
      remaining_rpm: remHeader ? Number(remHeader) : undefined,
      reset_at: resetHeader ? new Date(Number(resetHeader) * 1000).toISOString() : undefined,
    });
  }

  if (res.status === 204) {
    return undefined as unknown as T;
  }

  if (!res.ok) {
    let envelope: ApiErrorEnvelope | null = null;
    try {
      envelope = (await res.json()) as ApiErrorEnvelope;
    } catch {
      // Fallback
    }
    throw new ChatterBetterApiError(
      res.status,
      envelope?.error?.code ?? 'INTERNAL_ERROR',
      envelope?.error?.message ?? `HTTP ${res.status} error calling ${path}`,
      envelope?.error?.request_id ?? res.headers.get('X-Request-Id') ?? generateUuidV4()
    );
  }

  return (await res.json()) as T;
}

function encodeCursor(createdAt: string, id: string): string {
  return btoa(`${createdAt}|${id}`).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeCursor(cursor: string): { createdAt: string; id: string } | null {
  try {
    const padded = cursor.replace(/-/g, '+').replace(/_/g, '/');
    const decoded = atob(padded);
    const [createdAt, id] = decoded.split('|');
    if (!createdAt || !id) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
}

export const apiClient = {
  // --- Demo Bootstrap -------------------------------------------------------
  async bootstrapDemoSession(): Promise<DemoSessionResponse> {
    if (!shouldUseMocks()) {
      const data = await liveFetch<DemoSessionResponse>(
        '/v1/demo/session',
        { method: 'POST', body: '{}' },
        false
      );
      useAppStore.getState().setSession({
        tenantId: data.tenant_id,
        tenantName: data.tenant_name,
        apiKey: data.api_key,
        rateLimitRpm: data.rate_limit_rpm,
        activeRubricId: data.active_rubric_id,
      });
      return data;
    }

    await delay(180);
    useAppStore.getState().setSession({
      tenantId: DEMO_SESSION_PAYLOAD.tenant_id,
      tenantName: DEMO_SESSION_PAYLOAD.tenant_name,
      apiKey: DEMO_SESSION_PAYLOAD.api_key,
      rateLimitRpm: DEMO_SESSION_PAYLOAD.rate_limit_rpm,
      activeRubricId: DEMO_SESSION_PAYLOAD.active_rubric_id,
    });
    return structuredClone(DEMO_SESSION_PAYLOAD);
  },

  // --- Calls Endpoints ------------------------------------------------------
  async listCalls(params: ListCallsParams = {}): Promise<PaginatedResponse<CallSummary>> {
    if (!shouldUseMocks()) {
      const sp = new URLSearchParams();
      if (params.cursor) sp.set('cursor', params.cursor);
      if (params.limit) sp.set('limit', String(params.limit));
      if (params.status) sp.set('status', params.status);
      if (params.sentiment) sp.set('sentiment', params.sentiment);
      if (params.min_score != null) sp.set('min_score', String(params.min_score));
      if (params.max_score != null) sp.set('max_score', String(params.max_score));
      if (params.flag_type) sp.set('flag_type', params.flag_type);
      if (params.from) sp.set('from', params.from);
      if (params.to) sp.set('to', params.to);
      if (params.q) sp.set('q', params.q);
      const qs = sp.toString();
      return liveFetch<PaginatedResponse<CallSummary>>(`/v1/calls${qs ? `?${qs}` : ''}`);
    }

    await delay(160);
    useAppStore.getState().decrementRateLimit();

    const allDetails = Object.values(mockDb.calls).sort((a, b) => {
      const cmp = b.call.created_at.localeCompare(a.call.created_at);
      return cmp !== 0 ? cmp : b.call.id.localeCompare(a.call.id);
    });

    let filtered = allDetails.filter((detail) => {
      const summary = detailToSummary(detail);
      if (params.status && summary.status !== params.status) return false;
      if (params.sentiment && summary.sentiment !== params.sentiment) return false;
      if (params.min_score != null && (summary.overall_score == null || summary.overall_score < params.min_score)) {
        return false;
      }
      if (params.max_score != null && (summary.overall_score == null || summary.overall_score > params.max_score)) {
        return false;
      }
      if (params.flag_type) {
        const hasFlag = (detail.scorecard?.findings_json.flags ?? []).some(
          (f) => f.type === params.flag_type
        );
        if (!hasFlag) return false;
      }
      if (params.q && params.q.trim().length > 0) {
        const needle = params.q.trim().toLowerCase();
        const hay = [
          detail.call.agent_name,
          detail.call.external_ref ?? '',
          detail.call.id,
          detail.scorecard?.summary ?? '',
          ...detail.segments.map((s) => s.text),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });

    if (params.cursor) {
      const cur = decodeCursor(params.cursor);
      if (cur) {
        filtered = filtered.filter((d) => {
          const cmp = d.call.created_at.localeCompare(cur.createdAt);
          if (cmp < 0) return true;
          if (cmp === 0) return d.call.id.localeCompare(cur.id) < 0;
          return false;
        });
      }
    }

    const limit = Math.max(1, Math.min(100, params.limit ?? 20));
    const page = filtered.slice(0, limit);
    const hasMore = filtered.length > limit;
    const last = page[page.length - 1];

    return {
      items: page.map(detailToSummary),
      next_cursor: hasMore && last ? encodeCursor(last.call.created_at, last.call.id) : null,
      has_more: hasMore,
    };
  },

  async createCall(req: CreateCallRequest): Promise<CreateCallResponse> {
    if (!shouldUseMocks()) {
      return liveFetch<CreateCallResponse>('/v1/calls', {
        method: 'POST',
        body: JSON.stringify(req),
      });
    }

    await delay(140);
    useAppStore.getState().decrementRateLimit();

    const callId = generateUuidV4();
    const now = new Date().toISOString();
    const rubricId = req.rubric_id ?? useAppStore.getState().activeRubricId ?? DEMO_RUBRIC_ECOM_ID;
    const token = `st_${btoa(`${callId}:${Date.now()}`).slice(0, 28)}`;

    mockDb.calls[callId] = {
      call: {
        id: callId,
        tenant_id: DEMO_TENANT_ID,
        external_ref: req.external_ref ?? `LIVE-${Math.floor(1000 + Math.random() * 8999)}`,
        agent_name: req.agent_name || 'Devika Iyer',
        language: req.language ?? 'hi-en',
        status: 'ingesting',
        audio_object_key: null,
        duration_ms: 0,
        talk_ratio: null,
        overall_score: null,
        created_at: now,
        completed_at: null,
      },
      audio_url: null,
      audio_url_expires_at: null,
      segments: [],
      scorecard: null,
      overrides: [],
      calibrated_score: null,
    };

    return {
      call_id: callId,
      tenant_id: DEMO_TENANT_ID,
      status: 'ingesting',
      language: req.language ?? 'hi-en',
      mode: req.mode ?? 'transcript_chunks',
      rubric_id: rubricId,
      ws_url: `wss://api.chatterbetter.local/v1/calls/${callId}/stream?token=${token}`,
      stream_token: token,
      stream_token_expires_at: new Date(Date.now() + 15 * 60000).toISOString(),
      created_at: now,
    };
  },

  /**
   * Mock-only helper used by the Live Call Simulator to persist streamed chunks
   * and finalize a freshly scored call so the user can open it directly in /calls/:id.
   */
  completeMockLiveCall(
    callId: UUID,
    segments: TranscriptSegment[],
    durationMs: number,
    language: 'hi-en' | 'en' | 'en-IN' | 'hi'
  ): void {
    const existing = mockDb.calls[callId];
    if (!existing) return;

    const agentTalk = segments
      .filter((s) => s.speaker === 'agent')
      .reduce((acc, s) => acc + Math.max(500, s.end_ms - s.start_ms), 0);
    const custTalk = segments
      .filter((s) => s.speaker === 'customer')
      .reduce((acc, s) => acc + Math.max(500, s.end_ms - s.start_ms), 0);
    const ratio = agentTalk + custTalk > 0 ? Number((agentTalk / (agentTalk + custTalk)).toFixed(2)) : 0.48;

    const firstCust = segments.find((s) => s.speaker === 'customer') ?? segments[0];
    const lastAgent = [...segments].reverse().find((s) => s.speaker === 'agent') ?? segments[segments.length - 1];

    existing.segments = segments;
    existing.call.status = 'completed';
    existing.call.duration_ms = Math.max(15000, durationMs);
    existing.call.talk_ratio = ratio;
    existing.call.overall_score = 94;
    existing.call.completed_at = new Date().toISOString();
    existing.call.audio_object_key = `tenants/${DEMO_TENANT_ID}/calls/${callId}.wav`;
    existing.calibrated_score = 94;

    existing.scorecard = {
      id: generateUuidV4(),
      call_id: callId,
      rubric_id: DEMO_RUBRIC_ECOM_ID,
      idempotency_key: `${callId}:v1`,
      overall_score: 94,
      sentiment: 'positive',
      summary:
        language === 'hi-en'
          ? 'Live-ingested Hinglish support escalation resolved cleanly with identity verification, empathetic de-escalation, and explicit 3-5 business day refund SLA disclosure.'
          : 'Live-ingested English support session resolved cleanly with workspace verification, overage fee waiver, and explicit invoice credit delivery commitment.',
      findings_json: {
        overall_score: 94,
        sentiment: {
          overall: 'positive',
          trajectory: 'negative_to_positive',
          arc_points: [
            { time_ms: 4000, score: -0.35 },
            { time_ms: Math.round(durationMs * 0.35), score: 0.05 },
            { time_ms: Math.round(durationMs * 0.7), score: 0.55 },
            { time_ms: Math.max(10000, durationMs - 2000), score: 0.82 },
          ],
        },
        summary:
          language === 'hi-en'
            ? 'Live-ingested Hinglish support escalation resolved cleanly with identity verification, empathetic de-escalation, and explicit 3-5 business day refund SLA disclosure.'
            : 'Live-ingested English support session resolved cleanly with workspace verification, overage fee waiver, and explicit invoice credit delivery commitment.',
        metrics: {
          agent_talk_ms: agentTalk,
          customer_talk_ms: custTalk,
          talk_to_listen_ratio: ratio,
          interruption_count: 0,
          longest_monologue_ms: 8200,
        },
        criteria_results: [
          {
            criterion_id: 'verify_identity',
            label: 'Verified customer phone or order ID',
            passed: true,
            score: 25,
            max_score: 25,
            evidence_start_ms: segments[2]?.start_ms ?? 12000,
            evidence_end_ms: segments[3]?.end_ms ?? 25000,
            rationale: 'Confirmed customer identity digits and reference ID before account changes.',
          },
          {
            criterion_id: 'empathy_deescalation',
            label: 'Acknowledged frustration empathetically',
            passed: true,
            score: 24,
            max_score: 30,
            evidence_start_ms: segments[2]?.start_ms ?? 12000,
            evidence_end_ms: segments[2]?.end_ms ?? 19000,
            rationale: 'Prompt apology and calm reassurance reduced escalation intensity.',
          },
          {
            criterion_id: 'sla_disclosure',
            label: 'Stated refund timeline clearly',
            passed: true,
            score: 20,
            max_score: 20,
            evidence_start_ms: segments[4]?.start_ms ?? 26000,
            evidence_end_ms: segments[4]?.end_ms ?? 34000,
            rationale: 'Explicitly communicated settlement timeline and credit method.',
          },
          {
            criterion_id: 'resolution_closure',
            label: 'Confirmed next steps and ticket closure',
            passed: true,
            score: 25,
            max_score: 25,
            evidence_start_ms: lastAgent?.start_ms ?? 36000,
            evidence_end_ms: lastAgent?.end_ms ?? 45000,
            rationale: 'Confirmed ticket reference and verified customer had no remaining issues.',
          },
        ],
        flags: [
          {
            type: 'objection',
            label: 'Initial Escalation Request',
            severity: 'medium',
            start_ms: firstCust?.start_ms ?? 6000,
            end_ms: firstCust?.end_ms ?? 12800,
          },
          {
            type: 'coaching_moment',
            label: 'Clear SLA & Closure Delivery',
            severity: 'low',
            start_ms: segments[4]?.start_ms ?? 26400,
            end_ms: segments[4]?.end_ms ?? 34200,
          },
        ],
      },
      model_name: 'gpt-4o-mini',
      processing_ms: 1740,
      created_at: new Date().toISOString(),
    };

    // Add outbound webhook delivery record for realism
    mockDb.webhookDeliveries.unshift({
      id: generateUuidV4(),
      endpoint_id: INITIAL_WEBHOOK_ENDPOINTS[0].id,
      endpoint_url: INITIAL_WEBHOOK_ENDPOINTS[0].url,
      call_id: callId,
      event_type: 'call.scored',
      status: 'delivered',
      http_status: 200,
      latency_ms: 76,
      attempt: 1,
      signed_headers: {
        'X-ChatterBetter-Timestamp': String(Math.floor(Date.now() / 1000)),
        'X-ChatterBetter-Signature': `t=${Math.floor(Date.now() / 1000)},v1=8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a291807f6e5d4c3b2a1908f7e6d5c4b3a`,
        'X-ChatterBetter-Event': 'call.scored',
        'X-ChatterBetter-Delivery-Id': generateUuidV4(),
      },
      payload: {
        event: 'call.scored',
        call_id: callId,
        overall_score: 94,
        sentiment: 'positive',
        talk_ratio: ratio,
      },
      created_at: new Date().toISOString(),
    });
  },

  async getCallDetail(callId: UUID): Promise<CallDetailResponse> {
    if (!shouldUseMocks()) {
      return liveFetch<CallDetailResponse>(`/v1/calls/${callId}`);
    }

    await delay(170);
    useAppStore.getState().decrementRateLimit();

    const detail = mockDb.calls[callId];
    if (!detail) {
      throw new ChatterBetterApiError(
        404,
        'NOT_FOUND',
        `Call ${callId} not found for tenant`,
        generateUuidV4()
      );
    }

    // If call is queued/processing, simulate worker completion after 2 polling cycles
    if (detail.call.status === 'queued' || detail.call.status === 'processing') {
      const count = (mockDb.processingPolls.get(callId) ?? 0) + 1;
      mockDb.processingPolls.set(callId, count);
      if (count >= 3) {
        apiClient.completeMockLiveCall(
          callId,
          detail.segments,
          detail.call.duration_ms ?? 74000,
          detail.call.language
        );
      }
    }

    const cloned = structuredClone(detail);
    // In mock mode, synthesize a genuine playable 16kHz WAV Blob URL for WaveSurfer.js
    if (cloned.call.duration_ms && cloned.call.duration_ms > 0) {
      cloned.audio_url = synthesizeCallWavUrl(
        cloned.call.id,
        cloned.call.duration_ms,
        cloned.segments
      );
      cloned.audio_url_expires_at = new Date(Date.now() + 15 * 60000).toISOString();
    }
    return cloned;
  },

  async submitOverride(
    callId: UUID,
    req: CreateOverrideRequest
  ): Promise<CreateOverrideResponse> {
    if (!shouldUseMocks()) {
      return liveFetch<CreateOverrideResponse>(`/v1/calls/${callId}/override`, {
        method: 'POST',
        body: JSON.stringify(req),
      });
    }

    await delay(220);
    useAppStore.getState().decrementRateLimit();

    const detail = mockDb.calls[callId];
    if (!detail || !detail.scorecard) {
      throw new ChatterBetterApiError(
        409,
        'CONFLICT',
        'Call does not have a completed AI scorecard yet.',
        generateUuidV4()
      );
    }

    const criterion = detail.scorecard.findings_json.criteria_results.find(
      (c) => c.criterion_id === req.criterion_id
    );
    if (!criterion) {
      throw new ChatterBetterApiError(
        400,
        'VALIDATION_ERROR',
        `Criterion ${req.criterion_id} not found on scorecard.`,
        generateUuidV4()
      );
    }
    if (req.human_score < 0 || req.human_score > criterion.max_score) {
      throw new ChatterBetterApiError(
        400,
        'VALIDATION_ERROR',
        `human_score must be between 0 and ${criterion.max_score}.`,
        generateUuidV4()
      );
    }

    const override = {
      id: generateUuidV4(),
      scorecard_id: detail.scorecard.id,
      reviewer_name: req.reviewer_name,
      criterion_id: req.criterion_id,
      ai_score: criterion.score,
      human_score: req.human_score,
      note: req.note,
      created_at: new Date().toISOString(),
    };

    // Replace previous override on same criterion or append
    detail.overrides = [
      ...detail.overrides.filter((o) => o.criterion_id !== req.criterion_id),
      override,
    ];

    // Recalculate calibrated score deterministically from AI baseline + latest overrides
    const overrideMap = new Map(detail.overrides.map((o) => [o.criterion_id, o.human_score]));
    const calibrated = detail.scorecard.findings_json.criteria_results.reduce((sum, c) => {
      return sum + (overrideMap.has(c.criterion_id) ? overrideMap.get(c.criterion_id)! : c.score);
    }, 0);

    detail.calibrated_score = calibrated;
    detail.call.overall_score = calibrated;

    // Update rubric calibration stats
    const rubric = mockDb.rubrics.find((r) => r.id === detail.scorecard?.rubric_id);
    if (rubric) {
      rubric.calibration_stats.override_count += 1;
      const total = Math.max(1, rubric.calibration_stats.scored_calls);
      rubric.calibration_stats.ai_vs_human_agreement_rate_pct = Number(
        Math.max(50, 100 - (rubric.calibration_stats.override_count / total) * 100).toFixed(1)
      );
    }

    return {
      override,
      ai_overall_score: detail.scorecard.overall_score,
      calibrated_score: calibrated,
      calibration_delta: calibrated - detail.scorecard.overall_score,
      agreement_rate_pct: rubric?.calibration_stats.ai_vs_human_agreement_rate_pct ?? 87.5,
    };
  },

  // --- Rubrics Endpoints ----------------------------------------------------
  async listRubrics(includeInactive = false): Promise<ListRubricsResponse> {
    if (!shouldUseMocks()) {
      return liveFetch<ListRubricsResponse>(
        `/v1/rubrics?include_inactive=${includeInactive ? 'true' : 'false'}`
      );
    }

    await delay(140);
    useAppStore.getState().decrementRateLimit();
    const items = includeInactive
      ? mockDb.rubrics
      : mockDb.rubrics.filter((r) => r.is_active);
    return { items: structuredClone(items) };
  },

  async createRubric(req: UpsertRubricRequest): Promise<QaRubric> {
    if (!shouldUseMocks()) {
      return liveFetch<QaRubric>('/v1/rubrics', {
        method: 'POST',
        body: JSON.stringify(req),
      });
    }

    await delay(200);
    useAppStore.getState().decrementRateLimit();

    const totalWeight = req.criteria.reduce((acc, c) => acc + c.weight, 0);
    if (totalWeight !== 100) {
      throw new ChatterBetterApiError(
        400,
        'VALIDATION_ERROR',
        `criteria weights must sum to exactly 100 (got ${totalWeight})`,
        generateUuidV4()
      );
    }

    const newRubric: QaRubric = {
      id: generateUuidV4(),
      tenant_id: DEMO_TENANT_ID,
      name: req.name,
      version: 1,
      is_active: req.is_active ?? true,
      criteria: structuredClone(req.criteria),
      calibration_stats: {
        scored_calls: 0,
        override_count: 0,
        ai_vs_human_agreement_rate_pct: 100,
        avg_score_drift: 0,
      },
      created_at: new Date().toISOString(),
    };
    mockDb.rubrics.unshift(newRubric);
    return structuredClone(newRubric);
  },

  async publishRubricVersion(id: UUID, req: UpsertRubricRequest): Promise<QaRubric> {
    if (!shouldUseMocks()) {
      return liveFetch<QaRubric>(`/v1/rubrics/${id}`, {
        method: 'PUT',
        body: JSON.stringify(req),
      });
    }

    await delay(210);
    useAppStore.getState().decrementRateLimit();

    const prev = mockDb.rubrics.find((r) => r.id === id);
    if (!prev) {
      throw new ChatterBetterApiError(404, 'NOT_FOUND', 'Rubric not found', generateUuidV4());
    }

    const totalWeight = req.criteria.reduce((acc, c) => acc + c.weight, 0);
    if (totalWeight !== 100) {
      throw new ChatterBetterApiError(
        400,
        'VALIDATION_ERROR',
        `criteria weights must sum to exactly 100 (got ${totalWeight})`,
        generateUuidV4()
      );
    }

    prev.is_active = false;
    const nextVersion: QaRubric = {
      id: generateUuidV4(),
      tenant_id: prev.tenant_id,
      name: req.name || prev.name,
      version: prev.version + 1,
      is_active: true,
      criteria: structuredClone(req.criteria),
      calibration_stats: structuredClone(prev.calibration_stats),
      created_at: new Date().toISOString(),
    };
    mockDb.rubrics.unshift(nextVersion);
    return structuredClone(nextVersion);
  },

  // --- Ops: API Keys --------------------------------------------------------
  async listApiKeys(): Promise<ListApiKeysResponse> {
    if (!shouldUseMocks()) {
      return liveFetch<ListApiKeysResponse>('/v1/ops/api-keys');
    }

    await delay(140);
    const { rateLimit } = useAppStore.getState();
    return {
      items: structuredClone(mockDb.apiKeys),
      rate_limit: structuredClone(rateLimit),
    };
  },

  async createApiKey(req: CreateApiKeyRequest): Promise<CreateApiKeyResponse> {
    if (!shouldUseMocks()) {
      return liveFetch<CreateApiKeyResponse>('/v1/ops/api-keys', {
        method: 'POST',
        body: JSON.stringify(req),
      });
    }

    await delay(180);
    useAppStore.getState().decrementRateLimit();

    const randHex = Array.from({ length: 32 }, () =>
      Math.floor(Math.random() * 16).toString(16)
    ).join('');
    const prefix = `cb_live_${randHex.slice(0, 4)}`;
    const secret = `cb_live_${randHex}`;
    const item: ApiKeySummary = {
      id: generateUuidV4(),
      name: req.name.trim(),
      key_prefix: prefix,
      revoked_at: null,
      created_at: new Date().toISOString(),
    };
    mockDb.apiKeys.unshift(item);
    return { ...item, secret };
  },

  async revokeApiKey(id: UUID): Promise<void> {
    if (!shouldUseMocks()) {
      return liveFetch<void>(`/v1/ops/api-keys/${id}`, { method: 'DELETE' });
    }

    await delay(150);
    useAppStore.getState().decrementRateLimit();
    const target = mockDb.apiKeys.find((k) => k.id === id);
    if (target) {
      target.revoked_at = new Date().toISOString();
    }
  },

  // --- Ops: Webhooks --------------------------------------------------------
  async listWebhookEndpoints(): Promise<ListWebhookEndpointsResponse> {
    if (!shouldUseMocks()) {
      return liveFetch<ListWebhookEndpointsResponse>('/v1/ops/webhook-endpoints');
    }
    await delay(120);
    return { items: structuredClone(mockDb.webhookEndpoints) };
  },

  async createWebhookEndpoint(
    req: CreateWebhookEndpointRequest
  ): Promise<CreateWebhookEndpointResponse> {
    if (!shouldUseMocks()) {
      return liveFetch<CreateWebhookEndpointResponse>('/v1/ops/webhook-endpoints', {
        method: 'POST',
        body: JSON.stringify(req),
      });
    }

    await delay(180);
    const randHex = Array.from({ length: 28 }, () =>
      Math.floor(Math.random() * 16).toString(16)
    ).join('');
    const secret = `cb_sig_${randHex}`;
    const ep: WebhookEndpointSummary = {
      id: generateUuidV4(),
      url: req.url,
      signing_secret_masked: `cb_sig_****${randHex.slice(-4)}`,
      is_active: req.is_active ?? true,
      created_at: new Date().toISOString(),
    };
    mockDb.webhookEndpoints.unshift(ep);
    return { ...ep, signing_secret: secret };
  },

  async deleteWebhookEndpoint(id: UUID): Promise<void> {
    if (!shouldUseMocks()) {
      return liveFetch<void>(`/v1/ops/webhook-endpoints/${id}`, { method: 'DELETE' });
    }
    await delay(140);
    mockDb.webhookEndpoints = mockDb.webhookEndpoints.filter((e) => e.id !== id);
  },

  async listWebhookDeliveries(status?: string): Promise<PaginatedResponse<WebhookDelivery>> {
    if (!shouldUseMocks()) {
      const qs = status ? `?status=${encodeURIComponent(status)}` : '';
      return liveFetch<PaginatedResponse<WebhookDelivery>>(`/v1/ops/webhooks${qs}`);
    }

    await delay(140);
    const items = status
      ? mockDb.webhookDeliveries.filter((d) => d.status === status)
      : mockDb.webhookDeliveries;
    return {
      items: structuredClone(items),
      next_cursor: null,
      has_more: false,
    };
  },

  async replayWebhook(deliveryId: UUID): Promise<ReplayWebhookResponse> {
    if (!shouldUseMocks()) {
      return liveFetch<ReplayWebhookResponse>(`/v1/ops/webhooks/${deliveryId}/replay`, {
        method: 'POST',
        body: '{}',
      });
    }

    await delay(220);
    useAppStore.getState().decrementRateLimit();

    const original = mockDb.webhookDeliveries.find((d) => d.id === deliveryId);
    if (!original) {
      throw new ChatterBetterApiError(404, 'NOT_FOUND', 'Webhook delivery not found', generateUuidV4());
    }

    const newId = generateUuidV4();
    const nextAttempt = original.attempt + 1;
    const ts = String(Math.floor(Date.now() / 1000));
    const replayed: WebhookDelivery = {
      ...structuredClone(original),
      id: newId,
      attempt: nextAttempt,
      status: 'delivered',
      http_status: 200,
      latency_ms: 68 + Math.floor(Math.random() * 45),
      signed_headers: {
        ...original.signed_headers,
        'X-ChatterBetter-Timestamp': ts,
        'X-ChatterBetter-Delivery-Id': newId,
        'X-ChatterBetter-Signature': `t=${ts},v1=${Array.from({ length: 48 }, () =>
          Math.floor(Math.random() * 16).toString(16)
        ).join('')}`,
      },
      created_at: new Date().toISOString(),
    };
    mockDb.webhookDeliveries.unshift(replayed);

    return {
      delivery_id: newId,
      replayed_from_id: deliveryId,
      status: 'pending',
      attempt: nextAttempt,
      queued_at: new Date().toISOString(),
    };
  },

  // --- Ops: DLQ -------------------------------------------------------------
  async listDlqJobs(includeResolved = false): Promise<PaginatedResponse<DlqJob>> {
    if (!shouldUseMocks()) {
      return liveFetch<PaginatedResponse<DlqJob>>(
        `/v1/ops/dlq?include_resolved=${includeResolved ? 'true' : 'false'}`
      );
    }

    await delay(140);
    const items = includeResolved
      ? mockDb.dlqJobs
      : mockDb.dlqJobs.filter((j) => j.resolved_at === null);
    return {
      items: structuredClone(items),
      next_cursor: null,
      has_more: false,
    };
  },

  async retryDlqJob(dlqId: UUID): Promise<RetryDlqJobResponse> {
    if (!shouldUseMocks()) {
      return liveFetch<RetryDlqJobResponse>(`/v1/ops/dlq/${dlqId}/retry`, {
        method: 'POST',
        body: '{}',
      });
    }

    await delay(240);
    useAppStore.getState().decrementRateLimit();

    const job = mockDb.dlqJobs.find((j) => j.id === dlqId);
    if (!job) {
      throw new ChatterBetterApiError(404, 'NOT_FOUND', 'DLQ job not found', generateUuidV4());
    }
    if (job.resolved_at) {
      throw new ChatterBetterApiError(409, 'CONFLICT', 'DLQ job already resolved', generateUuidV4());
    }

    job.resolved_at = new Date().toISOString();
    if (job.call_id && mockDb.calls[job.call_id]) {
      mockDb.calls[job.call_id].call.status = 'queued';
      mockDb.processingPolls.set(job.call_id, 0);
    }

    return {
      dlq_job_id: job.id,
      call_id: job.call_id,
      idempotency_key: job.payload.idempotency_key,
      stream_message_id: `${Date.now()}-0`,
      status: 'queued',
      retried_at: job.resolved_at,
    };
  },
};
