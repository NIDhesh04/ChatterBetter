import {
  WS_BINARY_HEADER_BYTES,
  WS_MAX_PCM_PAYLOAD_BYTES,
  WS_PCM_SAMPLE_RATE_HZ,
  type TranscriptSegment,
} from '../api/types';

// Cache generated WAV blob URLs per callId to avoid recreating buffers across renders
const wavCache = new Map<string, string>();

/**
 * Synthesizes a valid 16kHz, 16-bit mono PCM WAV Blob URL in memory.
 * Uses the call's transcript segments to shape realistic speech-cadence envelopes
 * (distinct tonal formants for agent vs. customer turns + subtle ambient floor)
 * so WaveSurfer.js renders a genuinely playable, scrubbable waveform with zero
 * broken audio errors in VITE_USE_MOCKS=true mode.
 */
export function synthesizeCallWavUrl(
  callId: string,
  durationMs: number,
  segments: TranscriptSegment[]
): string {
  const existing = wavCache.get(callId);
  if (existing) return existing;

  const sampleRate = WS_PCM_SAMPLE_RATE_HZ;
  const clampedDurationMs = Math.max(12000, Math.min(durationMs || 60000, 180000));
  const numSamples = Math.floor((clampedDurationMs / 1000) * sampleRate);
  const dataByteLength = numSamples * 2; // 16-bit mono = 2 bytes per sample
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  // RIFF / WAVE header
  writeString(0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeString(36, 'data');
  view.setUint32(40, dataByteLength, true);

  const pcm = new Int16Array(buffer, 44, numSamples);

  // Build deterministic seed per call
  let seed = 1337;
  for (let i = 0; i < callId.length; i++) {
    seed = (seed * 31 + callId.charCodeAt(i)) >>> 0;
  }
  const nextRand = () => {
    seed = (1664525 * seed + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };

  // Subtle ambient noise floor
  for (let i = 0; i < numSamples; i++) {
    pcm[i] = Math.round(nextRand() * 140);
  }

  // Synthesize gentle voice-like syllabic envelopes over each transcript segment
  const activeSegments =
    segments.length > 0
      ? segments
      : [
          {
            start_ms: 1000,
            end_ms: clampedDurationMs - 1000,
            speaker: 'agent' as const,
            seq_id: 1,
          },
        ];

  for (const seg of activeSegments) {
    const startIdx = Math.max(0, Math.floor((seg.start_ms / 1000) * sampleRate));
    const endIdx = Math.min(numSamples, Math.floor((seg.end_ms / 1000) * sampleRate));
    const segLen = endIdx - startIdx;
    if (segLen <= 0) continue;

    // Distinct fundamental frequencies for agent vs customer (warm, soft listening level)
    const baseFreq = seg.speaker === 'customer' ? 168 : 212;
    const syllableRate = seg.speaker === 'customer' ? 5.2 : 4.4;

    for (let i = startIdx; i < endIdx; i++) {
      const localIdx = i - startIdx;
      const t = i / sampleRate;
      const localT = localIdx / sampleRate;

      // Fade in/out edges of utterance
      const edgeFadeSamples = Math.min(800, Math.floor(segLen * 0.1));
      let edgeEnv = 1;
      if (localIdx < edgeFadeSamples) edgeEnv = localIdx / edgeFadeSamples;
      else if (endIdx - i < edgeFadeSamples) edgeEnv = (endIdx - i) / edgeFadeSamples;

      // Syllabic cadence + micro-pauses
      const syllableMod =
        0.5 +
        0.5 * Math.sin(2 * Math.PI * syllableRate * localT + seg.seq_id * 1.3) *
        Math.cos(2 * Math.PI * 1.7 * localT);
      const emphasis = 0.65 + 0.35 * Math.sin(2 * Math.PI * 0.85 * localT + seg.seq_id);
      const env = Math.max(0.08, syllableMod * emphasis) * edgeEnv;

      // Soft multi-harmonic vocal tone + subtle breath noise
      const pitchGlide = baseFreq * (1 + 0.04 * Math.sin(2 * Math.PI * 1.2 * localT));
      const harmonic1 = Math.sin(2 * Math.PI * pitchGlide * t);
      const harmonic2 = 0.45 * Math.sin(2 * Math.PI * pitchGlide * 2.01 * t);
      const harmonic3 = 0.18 * Math.sin(2 * Math.PI * pitchGlide * 3.03 * t);
      const breath = nextRand() * 0.12;

      const sampleVal = (harmonic1 + harmonic2 + harmonic3 + breath) * env * 4200;
      const mixed = pcm[i] + Math.round(sampleVal);
      pcm[i] = Math.max(-32768, Math.min(32767, mixed));
    }
  }

  const blob = new Blob([buffer], { type: 'audio/wav' });
  const url = URL.createObjectURL(blob);
  wavCache.set(callId, url);
  return url;
}

/**
 * Strictly encodes a binary audio WebSocket frame matching CONTRACTS.md Section 2.2:
 * [0..3]  seq_id   (uint32 LE)
 * [4..7]  start_ms (uint32 LE)
 * [8..N]  Raw 16kHz mono Int16 LE PCM audio (even byte length <= 65528)
 */
export function encodeBinaryAudioFrame(
  seqId: number,
  startMs: number,
  pcmInt16: Int16Array
): ArrayBuffer {
  const maxSamples = Math.floor(WS_MAX_PCM_PAYLOAD_BYTES / 2);
  const clipped = pcmInt16.length > maxSamples ? pcmInt16.subarray(0, maxSamples) : pcmInt16;
  const frame = new ArrayBuffer(WS_BINARY_HEADER_BYTES + clipped.byteLength);
  const view = new DataView(frame);
  view.setUint32(0, seqId >>> 0, true); // little-endian uint32
  view.setUint32(4, startMs >>> 0, true); // little-endian uint32
  new Uint8Array(frame, WS_BINARY_HEADER_BYTES).set(
    new Uint8Array(clipped.buffer, clipped.byteOffset, clipped.byteLength)
  );
  return frame;
}

/**
 * Decodes the 8-byte little-endian header of a binary audio frame for telemetry inspection.
 */
export function decodeBinaryFrameHeader(frame: ArrayBuffer): {
  seqId: number;
  startMs: number;
  pcmBytes: number;
  totalBytes: number;
  hexHeader: string;
} {
  const view = new DataView(frame);
  const seqId = view.getUint32(0, true);
  const startMs = view.getUint32(4, true);
  const bytes = new Uint8Array(frame, 0, Math.min(8, frame.byteLength));
  const hexHeader = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(' ');
  return {
    seqId,
    startMs,
    pcmBytes: Math.max(0, frame.byteLength - WS_BINARY_HEADER_BYTES),
    totalBytes: frame.byteLength,
    hexHeader,
  };
}

/**
 * Creates a Blob URL for an AudioWorkletProcessor that downsamples browser mic
 * input (typically 48kHz Float32) to 16kHz Int16 LE mono PCM chunks (~200ms = 3200 samples).
 */
export function createPcm16WorkletUrl(): string {
  const processorCode = `
    class Pcm16DownsamplerProcessor extends AudioWorkletProcessor {
      constructor(options) {
        super();
        this.targetRate = (options.processorOptions && options.processorOptions.targetSampleRate) || 16000;
        this.chunkSamples = (options.processorOptions && options.processorOptions.chunkSamples) || 3200;
        this.buffer = new Int16Array(this.chunkSamples);
        this.writePos = 0;
        this.ratio = sampleRate / this.targetRate;
        this.phase = 0;
      }

      process(inputs) {
        const input = inputs[0];
        if (!input || !input[0]) return true;
        const channel = input[0];

        let sumSq = 0;
        for (let i = 0; i < channel.length; i++) {
          sumSq += channel[i] * channel[i];
        }
        const rms = Math.sqrt(sumSq / channel.length);

        while (this.phase < channel.length) {
          const idx = Math.floor(this.phase);
          const s = Math.max(-1, Math.min(1, channel[idx]));
          this.buffer[this.writePos++] = s < 0 ? s * 0x8000 : s * 0x7fff;
          this.phase += this.ratio;

          if (this.writePos >= this.chunkSamples) {
            const out = this.buffer.slice(0);
            this.port.postMessage({ pcm: out, rms }, [out.buffer]);
            this.writePos = 0;
          }
        }
        this.phase -= channel.length;
        return true;
      }
    }
    registerProcessor('pcm16-downsampler', Pcm16DownsamplerProcessor);
  `;

  const blob = new Blob([processorCode], { type: 'application/javascript' });
  return URL.createObjectURL(blob);
}
