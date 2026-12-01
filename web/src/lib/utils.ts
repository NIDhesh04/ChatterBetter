import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import type { CallLanguage, CallStatus, FlagType, SentimentLabel } from '../api/types';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatMs(ms: number | null | undefined, showTenths = false): string {
  if (ms == null || Number.isNaN(ms) || ms < 0) return '00:00';
  const totalSeconds = ms / 1000;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.floor(totalSeconds % 60);
  const tenths = Math.floor((ms % 1000) / 100);
  const base = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  return showTenths ? `${base}.${tenths}` : base;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms == null || ms <= 0) return '—';
  const totalSec = Math.round(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

export function formatRelativeTime(iso: string): string {
  const date = new Date(iso);
  const now = Date.now();
  const diffMs = now - date.getTime();
  if (Number.isNaN(diffMs)) return iso;
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 1) return 'Just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export function formatLanguageLabel(lang: CallLanguage): string {
  switch (lang) {
    case 'hi-en':
      return 'Hinglish';
    case 'en-IN':
      return 'English (IN)';
    case 'hi':
      return 'Hindi';
    case 'en':
    default:
      return 'English';
  }
}

export function formatStatusLabel(status: CallStatus): string {
  switch (status) {
    case 'ingesting':
      return 'Ingesting';
    case 'queued':
      return 'Queued';
    case 'processing':
      return 'Processing';
    case 'completed':
      return 'Completed';
    case 'failed':
      return 'Failed';
  }
}

export function formatFlagLabel(type: FlagType): string {
  switch (type) {
    case 'compliance_miss':
      return 'Compliance Miss';
    case 'objection':
      return 'Objection';
    case 'coaching_moment':
      return 'Coaching Moment';
  }
}

export function formatSentimentLabel(sentiment: SentimentLabel | null): string {
  if (!sentiment) return 'Pending';
  return sentiment.charAt(0).toUpperCase() + sentiment.slice(1);
}

export function getScoreTone(score: number | null): 'emerald' | 'amber' | 'rose' | 'slate' {
  if (score == null) return 'slate';
  if (score >= 80) return 'emerald';
  if (score >= 65) return 'amber';
  return 'rose';
}

export function computePercentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

export function generateUuidV4(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
