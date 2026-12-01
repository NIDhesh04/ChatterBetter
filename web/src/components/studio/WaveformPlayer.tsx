import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useWavesurfer } from '@wavesurfer/react';
import RegionsPlugin from 'wavesurfer.js/dist/plugins/regions.esm.js';
import { Pause, Play, RotateCcw, RotateCw, Volume2, VolumeX } from 'lucide-react';
import type { FlagType, ScorecardFlag } from '../../api/types';
import { useAppStore } from '../../store/useAppStore';
import { cn, formatMs } from '../../lib/utils';

interface WaveformPlayerProps {
  audioUrl: string | null;
  fallbackDurationMs: number;
  flags: ScorecardFlag[];
}

const SPEED_OPTIONS = [1, 1.5, 2] as const;

const REGION_COLORS: Record<FlagType, string> = {
  compliance_miss: 'rgba(239, 68, 68, 0.26)',
  objection: 'rgba(245, 158, 11, 0.26)',
  coaching_moment: 'rgba(99, 102, 241, 0.26)',
};

export function WaveformPlayer({
  audioUrl,
  fallbackDurationMs,
  flags,
}: WaveformPlayerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [muted, setMuted] = useState(false);
  const [audioError, setAudioError] = useState<string | null>(null);

  const {
    currentTimeMs,
    durationMs,
    playbackRate,
    activeRegionId,
    seekRequest,
    setCurrentTimeMs,
    setDurationMs,
    setIsPlaying,
    setPlaybackRate,
    setActiveRegionId,
    requestSeekMs,
  } = useAppStore();

  const regionsPlugin = useMemo(() => RegionsPlugin.create(), []);

  const { wavesurfer, isReady, isPlaying } = useWavesurfer({
    container: containerRef,
    height: 76,
    waveColor: '#334155',
    progressColor: '#6366F1',
    cursorColor: '#E2E8F0',
    cursorWidth: 2,
    barWidth: 2,
    barGap: 2,
    barRadius: 2,
    normalize: true,
    fetchParams: { mode: 'cors' },
    url: audioUrl ?? undefined,
    plugins: useMemo(() => [regionsPlugin], [regionsPlugin]),
  });

  useEffect(() => {
    setAudioError(null);
  }, [audioUrl]);

  // Sync playing status to store
  useEffect(() => {
    setIsPlaying(isPlaying);
  }, [isPlaying, setIsPlaying]);

  // Attach timeupdate, ready, and region events
  useEffect(() => {
    if (!wavesurfer) return;

    const handleReady = (durSec: number) => {
      setDurationMs(Math.round(durSec * 1000));
    };

    const handleTimeUpdate = (timeSec: number) => {
      setCurrentTimeMs(Math.round(timeSec * 1000));
    };

    const unsubReady = wavesurfer.on('ready', handleReady);
    const unsubTime = wavesurfer.on('timeupdate', handleTimeUpdate);
    const unsubSeek = wavesurfer.on('interaction', (timeSec: number) => {
      setCurrentTimeMs(Math.round(timeSec * 1000));
    });
    const unsubError = wavesurfer.on('error', (err) => {
      setAudioError(err instanceof Error ? err.message : 'Unable to fetch or decode audio stream');
    });

    return () => {
      unsubReady();
      unsubTime();
      unsubSeek();
      unsubError();
    };
  }, [wavesurfer, setCurrentTimeMs, setDurationMs]);

  // Populate flag regions when ready
  useEffect(() => {
    if (!isReady || !regionsPlugin) return;
    regionsPlugin.clearRegions();

    flags.forEach((flag, idx) => {
      const startSec = flag.start_ms / 1000;
      const endSec = Math.max(startSec + 0.5, flag.end_ms / 1000);
      regionsPlugin.addRegion({
        id: `flag-${idx}`,
        start: startSec,
        end: endSec,
        color: REGION_COLORS[flag.type],
        drag: false,
        resize: false,
      });
    });

    const unsubRegionClick = regionsPlugin.on('region-clicked', (region, e) => {
      e.stopPropagation();
      setActiveRegionId(region.id);
      if (wavesurfer) {
        wavesurfer.setTime(region.start);
        setCurrentTimeMs(Math.round(region.start * 1000));
      }
    });

    return () => {
      unsubRegionClick();
    };
  }, [isReady, flags, regionsPlugin, wavesurfer, setActiveRegionId, setCurrentTimeMs]);

  // Respond to external seek requests (from transcript turns or scorecard timestamps)
  useEffect(() => {
    if (!seekRequest || !wavesurfer || !isReady) return;
    const targetSec = Math.max(0, seekRequest.ms / 1000);
    wavesurfer.setTime(targetSec);
  }, [seekRequest, wavesurfer, isReady]);

  // Sync playback rate
  useEffect(() => {
    if (!wavesurfer || !isReady) return;
    wavesurfer.setPlaybackRate(playbackRate, true);
  }, [playbackRate, wavesurfer, isReady]);

  // Sync mute state
  useEffect(() => {
    if (!wavesurfer) return;
    wavesurfer.setMuted(muted);
  }, [muted, wavesurfer]);

  // Spacebar play/pause shortcut when focus is outside form inputs
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.code === 'Space' && wavesurfer && isReady) {
        e.preventDefault();
        wavesurfer.playPause();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [wavesurfer, isReady]);

  const effectiveDuration = durationMs > 0 ? durationMs : fallbackDurationMs;

  const handleSkip = (deltaMs: number) => {
    if (!wavesurfer || !isReady) return;
    const nextMs = Math.max(0, Math.min(effectiveDuration, currentTimeMs + deltaMs));
    wavesurfer.setTime(nextMs / 1000);
    setCurrentTimeMs(nextMs);
  };

  return (
    <div className="rounded-lg surface-card p-4 space-y-3.5">
      {/* Waveform Canvas */}
      <div className="relative rounded-md bg-[#0B0E16] border border-white/[0.06] px-3 py-2">
        {!audioUrl ? (
          <div className="h-[76px] flex items-center justify-center text-xs text-slate-400 font-mono">
            Audio artifact pending upload...
          </div>
        ) : audioError ? (
          <div className="h-[76px] flex items-center justify-center text-xs text-rose-400 font-mono">
            Audio decode error: {audioError}
          </div>
        ) : (
          <>
            {!isReady && (
              <div className="absolute inset-0 flex items-center justify-center bg-[#0B0E16]/80 z-10 text-xs font-mono text-slate-400">
                Decoding 16kHz WAV waveform...
              </div>
            )}
            <div ref={containerRef} className="w-full" />
          </>
        )}
      </div>

      {/* Controls & Flag Jump Strip */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={!isReady}
            onClick={() => wavesurfer?.playPause()}
            aria-label={isPlaying ? 'Pause audio' : 'Play audio'}
            className="h-9 w-9 rounded-lg bg-gradient-to-b from-[#6F72F5] to-[#6366F1] text-white border border-indigo-400/30 shadow-[inset_0_1px_0_rgba(255,255,255,0.22),0_1px_2px_rgba(0,0,0,0.45)] hover:from-[#7A7DF7] hover:to-[#6E71F3] active:scale-[0.97] transition-all flex items-center justify-center disabled:opacity-40"
          >
            {isPlaying ? (
              <Pause className="w-4 h-4" strokeWidth={1.75} />
            ) : (
              <Play className="w-4 h-4 ml-0.5" strokeWidth={1.75} />
            )}
          </button>

          <button
            type="button"
            disabled={!isReady}
            onClick={() => handleSkip(-5000)}
            title="Skip back 5 seconds"
            aria-label="Skip back 5 seconds"
            className="h-8 px-2.5 rounded-md bg-[#181C27] border border-white/10 hover:border-white/20 text-xs font-mono text-slate-300 hover:text-white inline-flex items-center gap-1 transition-colors disabled:opacity-40"
          >
            <RotateCcw className="w-3.5 h-3.5" strokeWidth={1.5} />
            5s
          </button>

          <button
            type="button"
            disabled={!isReady}
            onClick={() => handleSkip(5000)}
            title="Skip forward 5 seconds"
            aria-label="Skip forward 5 seconds"
            className="h-8 px-2.5 rounded-md bg-[#181C27] border border-white/10 hover:border-white/20 text-xs font-mono text-slate-300 hover:text-white inline-flex items-center gap-1 transition-colors disabled:opacity-40"
          >
            5s
            <RotateCw className="w-3.5 h-3.5" strokeWidth={1.5} />
          </button>

          {/* Timecode Readout */}
          <div className="ml-2 text-xs font-mono tabular-nums text-slate-300 whitespace-nowrap">
            <span className="text-white font-medium">{formatMs(currentTimeMs, true)}</span>
            <span className="text-slate-500 mx-1.5">/</span>
            <span className="text-slate-400">{formatMs(effectiveDuration, true)}</span>
          </div>
        </div>

        {/* Flag Region Jump Buttons */}
        <div className="flex flex-wrap items-center gap-1.5">
          {flags.map((flag, idx) => {
            const regionId = `flag-${idx}`;
            const isSelected = activeRegionId === regionId;
            return (
              <button
                key={`${flag.type}-${flag.start_ms}`}
                type="button"
                onClick={() => {
                  setActiveRegionId(regionId);
                  requestSeekMs(flag.start_ms);
                }}
                className={cn(
                  'h-7 px-2.5 rounded-md text-xs font-medium border transition-colors inline-flex items-center gap-1.5 whitespace-nowrap',
                  flag.type === 'compliance_miss'
                    ? isSelected
                      ? 'bg-rose-500/20 border-rose-400/50 text-rose-200'
                      : 'bg-rose-500/10 border-rose-500/25 text-rose-300 hover:bg-rose-500/20'
                    : flag.type === 'objection'
                      ? isSelected
                        ? 'bg-amber-500/20 border-amber-400/50 text-amber-200'
                        : 'bg-amber-500/10 border-amber-500/25 text-amber-300 hover:bg-amber-500/20'
                      : isSelected
                        ? 'bg-indigo-500/20 border-indigo-400/50 text-indigo-200'
                        : 'bg-indigo-500/10 border-indigo-500/25 text-indigo-300 hover:bg-indigo-500/20'
                )}
              >
                <span className="font-mono tabular-nums opacity-80">
                  {formatMs(flag.start_ms)}
                </span>
                <span>{flag.label}</span>
              </button>
            );
          })}
        </div>

        {/* Speed & Mute Controls */}
        <div className="flex items-center gap-2">
          <div
            className="inline-flex items-center p-0.5 rounded-md bg-[#0B0E16] border border-white/[0.08]"
            role="group"
            aria-label="Playback speed"
          >
            {SPEED_OPTIONS.map((rate) => (
              <button
                key={rate}
                type="button"
                onClick={() => setPlaybackRate(rate)}
                className={cn(
                  'px-2 h-7 rounded text-xs font-mono tabular-nums transition-colors',
                  playbackRate === rate
                    ? 'bg-[#1F2537] text-white'
                    : 'text-slate-400 hover:text-slate-200'
                )}
              >
                {rate}x
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setMuted((m) => !m)}
            aria-label={muted ? 'Unmute audio' : 'Mute audio'}
            className="h-8 w-8 rounded-md bg-[#181C27] border border-white/10 hover:border-white/20 text-slate-300 hover:text-white flex items-center justify-center transition-colors"
          >
            {muted ? (
              <VolumeX className="w-4 h-4 text-rose-400" strokeWidth={1.5} />
            ) : (
              <Volume2 className="w-4 h-4" strokeWidth={1.5} />
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
