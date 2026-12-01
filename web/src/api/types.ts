// ============================================================================
// ChatterBetter Canonical Wire Types (web/src/api/types.ts)
// Frozen against CONTRACTS.md and migrations/001_init.sql
// ============================================================================

// --- Shared Primitives & Envelopes -----------------------------------------

export type UUID = string;
export type ISOTimestamp = string;

export type CallLanguage = 'en' | 'en-IN' | 'hi-en' | 'hi';
export type CallMode = 'audio_pcm' | 'transcript_chunks';
export type CallStatus = 'ingesting' | 'queued' | 'processing' | 'completed' | 'failed';
export type SpeakerRole = 'agent' | 'customer' | 'system' | 'unknown';
export type SentimentLabel = 'positive' | 'neutral' | 'mixed' | 'negative';
export type FlagType = 'compliance_miss' | 'objection' | 'coaching_moment';
export type FlagSeverity = 'low' | 'medium' | 'high';
export type WebhookDeliveryStatus = 'pending' | 'delivered' | 'failed' | 'timeout';

export type ApiErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'VALIDATION_ERROR'
  | 'CONFLICT'
  | 'PAYLOAD_TOO_LARGE'
  | 'RATE_LIMIT_EXCEEDED'
  | 'DEMO_MODE_DISABLED'
  | 'INTERNAL_ERROR'
  | 'SERVICE_UNAVAILABLE';

export interface ApiErrorEnvelope {
  error: {
    code: ApiErrorCode;
    message: string;
    request_id: string;
  };
}

export interface PaginatedResponse<T> {
  items: T[];
  next_cursor: string | null;
  has_more: boolean;
}

// --- Calls & Studio Bundle -------------------------------------------------

export interface CreateCallRequest {
  external_ref?: string | null;
  agent_name?: string;
  language?: CallLanguage;
  mode?: CallMode;
  rubric_id?: UUID | null;
}

export interface CreateCallResponse {
  call_id: UUID;
  tenant_id: UUID;
  status: 'ingesting';
  language: CallLanguage;
  mode: CallMode;
  rubric_id: UUID;
  ws_url: string;
  stream_token: string;
  stream_token_expires_at: ISOTimestamp;
  created_at: ISOTimestamp;
}

export interface ListCallsParams {
  cursor?: string;
  limit?: number;
  status?: CallStatus;
  sentiment?: SentimentLabel;
  min_score?: number;
  max_score?: number;
  flag_type?: FlagType;
  from?: ISOTimestamp;
  to?: ISOTimestamp;
  q?: string;
}

export interface FlagCounts {
  compliance_miss: number;
  objection: number;
  coaching_moment: number;
}

export interface CallSummary {
  id: UUID;
  tenant_id: UUID;
  external_ref: string | null;
  agent_name: string;
  language: CallLanguage;
  status: CallStatus;
  duration_ms: number | null;
  talk_ratio: number | null;
  overall_score: number | null;
  sentiment: SentimentLabel | null;
  flag_counts: FlagCounts;
  created_at: ISOTimestamp;
  completed_at: ISOTimestamp | null;
}

export interface CallRecord {
  id: UUID;
  tenant_id: UUID;
  external_ref: string | null;
  agent_name: string;
  language: CallLanguage;
  status: CallStatus;
  audio_object_key: string | null;
  duration_ms: number | null;
  talk_ratio: number | null;
  overall_score: number | null;
  created_at: ISOTimestamp;
  completed_at: ISOTimestamp | null;
}

export interface TranscriptSegment {
  id: UUID;
  call_id: UUID;
  seq_id: number;
  speaker: SpeakerRole;
  start_ms: number;
  end_ms: number;
  text: string;
  confidence: number | null;
}

// --- Auto-QA Scorecard JSONB Schema ----------------------------------------

export interface SentimentArcPoint {
  time_ms: number;
  score: number; // [-1.0, 1.0]
}

export interface ScorecardSentiment {
  overall: SentimentLabel;
  trajectory: string;
  arc_points: SentimentArcPoint[];
}

export interface AcousticMetrics {
  agent_talk_ms: number;
  customer_talk_ms: number;
  talk_to_listen_ratio: number; // [0.0, 1.0]
  interruption_count: number;
  longest_monologue_ms: number;
}

export interface CriterionResult {
  criterion_id: string;
  label: string;
  passed: boolean;
  score: number;
  max_score: number;
  evidence_start_ms: number;
  evidence_end_ms: number;
  rationale: string;
}

export interface ScorecardFlag {
  type: FlagType;
  label: string;
  severity: FlagSeverity;
  start_ms: number;
  end_ms: number;
}

export interface ScorecardFindings {
  overall_score: number;
  sentiment: ScorecardSentiment;
  summary: string;
  metrics: AcousticMetrics;
  criteria_results: CriterionResult[];
  flags: ScorecardFlag[];
}

export interface QaScorecard {
  id: UUID;
  call_id: UUID;
  rubric_id: UUID;
  idempotency_key: string;
  overall_score: number;
  sentiment: SentimentLabel;
  summary: string;
  findings_json: ScorecardFindings;
  model_name: string;
  processing_ms: number;
  created_at: ISOTimestamp;
}

export interface QaOverride {
  id: UUID;
  scorecard_id: UUID;
  reviewer_name: string;
  criterion_id: string;
  ai_score: number;
  human_score: number;
  note: string;
  created_at: ISOTimestamp;
}

export interface CallDetailResponse {
  call: CallRecord;
  audio_url: string | null;
  audio_url_expires_at: ISOTimestamp | null;
  segments: TranscriptSegment[];
  scorecard: QaScorecard | null;
  overrides: QaOverride[];
  calibrated_score: number | null;
}

export interface CreateOverrideRequest {
  reviewer_name: string;
  criterion_id: string;
  human_score: number;
  note: string;
}

export interface CreateOverrideResponse {
  override: QaOverride;
  ai_overall_score: number;
  calibrated_score: number;
  calibration_delta: number;
  agreement_rate_pct: number;
}

// --- Rubrics ---------------------------------------------------------------

export interface RubricCriterion {
  criterion_id: string;
  label: string;
  description: string;
  weight: number;
  mandatory_compliance: boolean;
}

export interface RubricCalibrationStats {
  scored_calls: number;
  override_count: number;
  ai_vs_human_agreement_rate_pct: number;
  avg_score_drift: number;
}

export interface QaRubric {
  id: UUID;
  tenant_id: UUID;
  name: string;
  version: number;
  is_active: boolean;
  criteria: RubricCriterion[];
  calibration_stats: RubricCalibrationStats;
  created_at: ISOTimestamp;
}

export interface ListRubricsResponse {
  items: QaRubric[];
}

export interface UpsertRubricRequest {
  name: string;
  is_active?: boolean;
  criteria: RubricCriterion[];
}

// --- Ops: API Keys, Webhooks, DLQ ------------------------------------------

export interface ApiKeySummary {
  id: UUID;
  name: string;
  key_prefix: string;
  revoked_at: ISOTimestamp | null;
  created_at: ISOTimestamp;
}

export interface RateLimitStatus {
  limit_rpm: number;
  remaining_rpm: number;
  reset_at: ISOTimestamp;
}

export interface ListApiKeysResponse {
  items: ApiKeySummary[];
  rate_limit: RateLimitStatus;
}

export interface CreateApiKeyRequest {
  name: string;
}

export interface CreateApiKeyResponse extends ApiKeySummary {
  secret: string; // Returned once on creation (cb_live_...)
}

export interface WebhookEndpointSummary {
  id: UUID;
  url: string;
  signing_secret_masked: string;
  is_active: boolean;
  created_at: ISOTimestamp;
}

export interface ListWebhookEndpointsResponse {
  items: WebhookEndpointSummary[];
}

export interface CreateWebhookEndpointRequest {
  url: string;
  is_active?: boolean;
}

export interface CreateWebhookEndpointResponse extends WebhookEndpointSummary {
  signing_secret: string; // Returned once on creation (cb_sig_...)
}

export interface WebhookSignedHeaders {
  'X-ChatterBetter-Timestamp': string;
  'X-ChatterBetter-Signature': string;
  'X-ChatterBetter-Event': string;
  'X-ChatterBetter-Delivery-Id': string;
}

export interface WebhookDelivery {
  id: UUID;
  endpoint_id: UUID;
  endpoint_url: string;
  call_id: UUID | null;
  event_type: string;
  status: WebhookDeliveryStatus;
  http_status: number | null;
  latency_ms: number | null;
  attempt: number;
  signed_headers: WebhookSignedHeaders;
  payload: Record<string, unknown>;
  created_at: ISOTimestamp;
}

export interface ReplayWebhookResponse {
  delivery_id: UUID;
  replayed_from_id: UUID;
  status: 'pending';
  attempt: number;
  queued_at: ISOTimestamp;
}

export interface DlqJob {
  id: UUID;
  tenant_id: UUID;
  call_id: UUID | null;
  stream_message_id: string;
  payload: CallCompletedEventPayload;
  error_message: string;
  attempts: number;
  resolved_at: ISOTimestamp | null;
  created_at: ISOTimestamp;
}

export interface RetryDlqJobResponse {
  dlq_job_id: UUID;
  call_id: UUID | null;
  idempotency_key: string;
  stream_message_id: string;
  status: 'queued';
  retried_at: ISOTimestamp;
}

// --- Demo Bootstrap --------------------------------------------------------

export interface DemoSeededCall {
  id: UUID;
  title: string;
  language: CallLanguage;
  status: CallStatus;
  overall_score: number;
}

export interface DemoSessionResponse {
  tenant_id: UUID;
  tenant_name: string;
  api_key: string;
  rate_limit_rpm: number;
  active_rubric_id: UUID;
  seeded_calls: DemoSeededCall[];
  sample_dlq_job_id: UUID;
  sample_webhook_delivery_ids: UUID[];
}

// --- WebSocket Wire Protocol -----------------------------------------------

export const WS_BINARY_HEADER_BYTES = 8 as const;
export const WS_MAX_FRAME_BYTES = 65536 as const;
export const WS_MAX_PCM_PAYLOAD_BYTES = WS_MAX_FRAME_BYTES - WS_BINARY_HEADER_BYTES; // 65528
export const WS_PCM_SAMPLE_RATE_HZ = 16000 as const;

export interface WsChunkFrame {
  type: 'chunk';
  seq_id: number;
  speaker: SpeakerRole;
  start_ms: number;
  end_ms: number;
  text: string;
  is_final: boolean;
}

export interface WsEndStreamFrame {
  type: 'end_stream';
  total_chunks: number;
  duration_ms: number;
}

export type WsClientMessage = WsChunkFrame | WsEndStreamFrame;

export interface WsAckFrame {
  type: 'ack';
  seq_id: number;
  received_at_ms: number;
}

export interface WsStreamClosedFrame {
  type: 'stream_closed';
  call_id: UUID;
  status: 'queued';
  total_chunks: number;
  duration_ms: number;
}

export interface WsErrorFrame {
  type: 'error';
  code: string;
  message: string;
  seq_id?: number;
  fatal: boolean;
}

export type WsServerMessage = WsAckFrame | WsStreamClosedFrame | WsErrorFrame;

// --- Redis Streams Event Payloads ------------------------------------------

export interface CallCompletedEventPayload {
  event_id: UUID;
  idempotency_key: string;
  tenant_id: UUID;
  call_id: UUID;
  rubric_id: UUID;
  audio_object_key: string | null;
  has_pre_transcript: boolean;
  attempt: number;
}

export interface WebhookCallScoredBody {
  event: 'call.scored';
  event_id: UUID;
  occurred_at: ISOTimestamp;
  tenant_id: UUID;
  call_id: UUID;
  rubric_id: UUID;
  overall_score: number;
  sentiment: SentimentLabel;
  talk_ratio: number;
  flags: ScorecardFlag[];
}

export interface WebhookOutboundEventPayload {
  event_id: UUID;
  delivery_id: UUID;
  tenant_id: UUID;
  endpoint_id: UUID;
  call_id: UUID;
  event_type: 'call.scored' | 'call.failed';
  attempt: number;
  body: WebhookCallScoredBody | Record<string, unknown>;
}

export interface CallDlqEventPayload {
  event_id: UUID;
  dlq_job_id: UUID;
  tenant_id: UUID;
  call_id: UUID;
  idempotency_key: string;
  original_stream_message_id: string;
  attempts: number;
  error_message: string;
  failed_at: ISOTimestamp;
  original_payload: CallCompletedEventPayload;
}
