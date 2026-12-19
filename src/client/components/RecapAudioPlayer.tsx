import { useState, useEffect } from "react";
import {
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Scissors,
  Volume2,
  VolumeX,
} from "lucide-react";
import type { RecapHighlight } from "@shared/types";

interface Props {
  audioRef: React.RefObject<HTMLAudioElement | null>;
  src: string;
  durationSec: number;
  currentTimeSec: number;
  highlights: RecapHighlight[];
  onTimeUpdate: (sec: number) => void;
  onPlayStart?: () => void;
  onOpenCustomClip: (anchorSec: number) => void;
}

const RATES = [0.75, 1, 1.25, 1.5, 2];

function fmtTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

/** 贴合深海毛玻璃主题的自定义完整录音播放器（支持倍速、±10s快进快退、高光区段标记、快捷剪辑） */
export default function RecapAudioPlayer({
  audioRef,
  src,
  durationSec,
  currentTimeSec,
  highlights,
  onTimeUpdate,
  onPlayStart,
  onOpenCustomClip,
}: Props) {
  const [playing, setPlaying] = useState(false);
  const [realDuration, setRealDuration] = useState(durationSec);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);

  useEffect(() => {
    setRealDuration(durationSec);
    setPlaying(false);
  }, [src, durationSec]);

  const safeDur = Math.max(1, realDuration || durationSec || 1);
  const pct = Math.max(0, Math.min(100, (currentTimeSec / safeDur) * 100));

  const togglePlay = () => {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) {
      onPlayStart?.();
      el.play().catch(() => {});
    } else {
      el.pause();
    }
  };

  const skip = (delta: number) => {
    const el = audioRef.current;
    if (!el) return;
    el.currentTime = Math.max(0, Math.min(safeDur, el.currentTime + delta));
    onTimeUpdate(el.currentTime);
  };

  const cycleRate = () => {
    const next = RATES[(RATES.indexOf(playbackRate) + 1) % RATES.length];
    setPlaybackRate(next);
    if (audioRef.current) audioRef.current.playbackRate = next;
  };

  const handleSeekBar = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = audioRef.current;
    if (!el) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const target = ratio * safeDur;
    el.currentTime = target;
    onTimeUpdate(target);
  };

  return (
    <div className="rounded-xl bg-slate-950/70 border border-white/10 px-3.5 py-2.5 space-y-2">
      <audio
        ref={audioRef}
        src={src}
        preload="metadata"
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setRealDuration(d);
          e.currentTarget.playbackRate = playbackRate;
          e.currentTarget.volume = volume;
          e.currentTarget.muted = muted;
        }}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onTimeUpdate={(e) => onTimeUpdate(e.currentTarget.currentTime)}
        className="hidden"
      />

      <div className="flex items-center gap-2.5 flex-wrap">
        {/* 播放/暂停主按钮 */}
        <button
          type="button"
          onClick={togglePlay}
          className="w-8 h-8 rounded-full bg-gradient-to-br from-sky-400 to-blue-600 hover:from-sky-300 hover:to-blue-500 text-white flex items-center justify-center shadow-md shadow-sky-950/50 shrink-0 transition-all"
          title={playing ? "暂停" : "播放完整录音"}
        >
          {playing ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 ml-0.5" />}
        </button>

        {/* -10s / +10s 快退快进 */}
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => skip(-10)}
            className="px-1.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-[11px] text-slate-300 flex items-center gap-0.5 transition-colors"
            title="后退 10 秒"
          >
            <RotateCcw className="w-3 h-3" />
            <span>10s</span>
          </button>
          <button
            type="button"
            onClick={() => skip(10)}
            className="px-1.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-[11px] text-slate-300 flex items-center gap-0.5 transition-colors"
            title="前进 10 秒"
          >
            <span>10s</span>
            <RotateCw className="w-3 h-3" />
          </button>
        </div>

        {/* 进度条 + 高光色段 */}
        <div className="flex-1 min-w-[160px] flex items-center gap-2.5">
          <span className="text-[11px] font-mono text-sky-300 w-10 text-right shrink-0">
            {fmtTime(currentTimeSec)}
          </span>
          <div
            onClick={handleSeekBar}
            className="relative flex-1 h-2 rounded-full bg-white/10 cursor-pointer group overflow-hidden"
          >
            {/* 高光区间标注 */}
            {highlights.map((hl) => {
              const left = (hl.startSec / safeDur) * 100;
              const width = Math.max(1.2, ((hl.endSec - hl.startSec) / safeDur) * 100);
              return (
                <div
                  key={hl.id}
                  style={{ left: `${left}%`, width: `${width}%` }}
                  className="absolute top-0 bottom-0 bg-amber-400/40 pointer-events-none"
                />
              );
            })}
            {/* 已播进度 */}
            <div
              style={{ width: `${pct}%` }}
              className="absolute left-0 top-0 bottom-0 bg-gradient-to-r from-sky-400 to-emerald-400 rounded-full pointer-events-none"
            />
          </div>
          <span className="text-[11px] font-mono text-slate-400 w-10 shrink-0">
            {fmtTime(safeDur)}
          </span>
        </div>

        {/* 倍速 + 音量 + 快捷剪辑 */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={cycleRate}
            className="px-2 py-1 rounded-lg bg-white/6 hover:bg-white/12 text-[11px] font-mono text-sky-200 border border-white/10 transition-colors"
            title="点击切换播放倍速"
          >
            {playbackRate}x
          </button>

          <button
            type="button"
            onClick={() => {
              const next = !muted;
              setMuted(next);
              if (audioRef.current) audioRef.current.muted = next;
            }}
            className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-300 transition-colors"
            title={muted ? "取消静音" : "静音"}
          >
            {muted || volume === 0 ? (
              <VolumeX className="w-3.5 h-3.5 text-rose-300" />
            ) : (
              <Volume2 className="w-3.5 h-3.5" />
            )}
          </button>

          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={muted ? 0 : volume}
            onChange={(e) => {
              const v = Number(e.target.value);
              setVolume(v);
              setMuted(v === 0);
              if (audioRef.current) {
                audioRef.current.volume = v;
                audioRef.current.muted = v === 0;
              }
            }}
            className="w-14 h-1 accent-sky-400 cursor-pointer hidden sm:block"
          />

          <button
            type="button"
            onClick={() => onOpenCustomClip(currentTimeSec)}
            className="px-2 py-1 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/30 text-amber-200 text-[11px] flex items-center gap-1 transition-colors"
            title="从当前播放位置手动剪辑一段高光"
          >
            <Scissors className="w-3 h-3" />
            剪高光
          </button>
        </div>
      </div>
    </div>
  );
}
