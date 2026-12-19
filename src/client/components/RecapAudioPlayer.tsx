import { useState, useRef, useEffect } from "react";
import {
  AlertCircle,
  Loader2,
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
  sessionId: string;
  durationSec: number;
  currentTimeSec: number;
  playing: boolean;
  buffering?: boolean;
  audioError?: string | null;
  playbackRate: number;
  volume: number;
  muted: boolean;
  highlights: RecapHighlight[];
  resumePromptSec?: number | null;
  onTogglePlay: () => void;
  onSeek: (sec: number, autoPlay?: boolean) => void;
  onSkip: (deltaSec: number) => void;
  onCycleRate: () => void;
  onVolumeChange: (v: number) => void;
  onToggleMute: () => void;
  onOpenCustomClip: (anchorSec: number) => void;
  onResumeSaved?: () => void;
  onDismissResume?: () => void;
  onVisibilityChange?: (visible: boolean) => void;
}

function fmtTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

/**
 * 深海毛玻璃自定义完整录音播放器：
 * - Pointer Events 鼠标/触摸真实拖拽 + 拖动松手精准定位 + 悬停时间预览气泡
 * - 28px 宽触控热区、短高光精致标记点（不伪造超宽区间）
 * - 支持断点续听提示、倍速/±10s/静音/音量、快捷剪辑与 IntersectionObserver 吸底触发
 */
export default function RecapAudioPlayer({
  sessionId,
  durationSec,
  currentTimeSec,
  playing,
  buffering = false,
  audioError = null,
  playbackRate,
  volume,
  muted,
  highlights,
  resumePromptSec = null,
  onTogglePlay,
  onSeek,
  onSkip,
  onCycleRate,
  onVolumeChange,
  onToggleMute,
  onOpenCustomClip,
  onResumeSaved,
  onDismissResume,
  onVisibilityChange,
}: Props) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const [draggingSec, setDraggingSec] = useState<number | null>(null);
  const [hoverInfo, setHoverInfo] = useState<{ pct: number; sec: number } | null>(null);
  const [jumpInput, setJumpInput] = useState("");
  const [showJumpBox, setShowJumpBox] = useState(false);

  const safeDur = Math.max(1, durationSec || 1);
  const displaySec = draggingSec !== null ? draggingSec : currentTimeSec;
  const pct = Math.max(0, Math.min(100, (displaySec / safeDur) * 100));

  useEffect(() => {
    setDraggingSec(null);
    setHoverInfo(null);
    setShowJumpBox(false);
  }, [sessionId]);

  // 监测播放器是否滚动离开视野，以便自动弹出吸底迷你播放器
  useEffect(() => {
    if (!onVisibilityChange || !rootRef.current || typeof IntersectionObserver === "undefined") {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        onVisibilityChange(entries[0]?.isIntersecting ?? true);
      },
      { threshold: 0.1 }
    );
    observer.observe(rootRef.current);
    return () => observer.disconnect();
  }, [onVisibilityChange]);

  const calcSecFromClientX = (clientX: number) => {
    const el = barRef.current;
    if (!el) return { pct: 0, sec: 0 };
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return { pct: 0, sec: 0 };
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return { pct: ratio * 100, sec: Number((ratio * safeDur).toFixed(1)) };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    const { pct: p, sec } = calcSecFromClientX(e.clientX);
    setDraggingSec(sec);
    setHoverInfo({ pct: p, sec });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const { pct: p, sec } = calcSecFromClientX(e.clientX);
    setHoverInfo({ pct: p, sec });
    if (draggingSec !== null) {
      setDraggingSec(sec);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (draggingSec === null) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const target = draggingSec;
    setDraggingSec(null);
    // 拖动进度条保持当前播放/暂停状态，不再强行打断暂停态自动播放
    onSeek(target, playing);
  };

  const handleDirectJump = () => {
    const s = jumpInput.trim();
    if (!s) return;
    let sec: number | null = null;
    if (/^\d+(\.\d+)?$/.test(s)) {
      sec = Number(s);
    } else if (/^\d+:\d{1,2}(:\d{1,2})?$/.test(s)) {
      const parts = s.split(":").map(Number);
      if (parts.length === 2 && parts[1] < 60) sec = parts[0] * 60 + parts[1];
      if (parts.length === 3 && parts[1] < 60 && parts[2] < 60) {
        sec = parts[0] * 3600 + parts[1] * 60 + parts[2];
      }
    }
    if (sec !== null && sec >= 0 && sec <= safeDur) {
      onSeek(sec, true);
      setShowJumpBox(false);
      setJumpInput("");
    }
  };

  return (
    <div
      ref={rootRef}
      className="rounded-xl bg-slate-950/75 border border-white/10 px-3.5 py-2.5 space-y-2"
    >
      {/* 上次播放进度续听提示 */}
      {resumePromptSec !== null && resumePromptSec > 5 && (
        <div className="flex items-center justify-between gap-2 text-[11px] bg-sky-500/12 border border-sky-400/25 rounded-lg px-2.5 py-1.5 text-sky-200">
          <span>上次听到 {fmtTime(resumePromptSec)}</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onResumeSaved}
              className="px-2 py-0.5 rounded bg-sky-500 hover:bg-sky-400 text-white font-medium"
            >
              继续播放
            </button>
            <button
              type="button"
              onClick={onDismissResume}
              className="text-slate-400 hover:text-white"
            >
              从头开始
            </button>
          </div>
        </div>
      )}

      {audioError && (
        <div className="flex items-center gap-1.5 text-[11px] text-rose-300 bg-rose-500/10 border border-rose-400/25 rounded-lg px-2.5 py-1.5">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span>{audioError}</span>
        </div>
      )}

      {/* 第一行：独立满宽拖拽进度条（6 小时录音也能高精度拖动，不再被挤成 150px 细条！） */}
      <div className="flex items-center gap-2.5">
        <button
          type="button"
          onClick={() => setShowJumpBox((v) => !v)}
          className="text-xs font-mono text-sky-300 hover:text-sky-200 min-w-[52px] text-right shrink-0 underline decoration-dotted"
          title="点击输入精确时间跳转（如 01:32:10）"
        >
          {fmtTime(displaySec)}
        </button>

        <div
          ref={barRef}
          role="slider"
          tabIndex={0}
          aria-label="录音播放进度"
          aria-valuemin={0}
          aria-valuemax={Math.round(safeDur)}
          aria-valuenow={Math.round(displaySec)}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft") {
              e.preventDefault();
              onSkip(e.shiftKey ? -30 : -5);
            } else if (e.key === "ArrowRight") {
              e.preventDefault();
              onSkip(e.shiftKey ? 30 : 5);
            }
          }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={() => setDraggingSec(null)}
          onPointerLeave={() => {
            if (draggingSec === null) setHoverInfo(null);
          }}
          className="relative flex-1 h-8 flex items-center cursor-pointer touch-none select-none group"
        >
          {/* 悬停/拖动时间预览气泡（经过高光附近时同时提示高光标题） */}
          {hoverInfo && (() => {
            const nearHl = highlights.find(
              (h) => hoverInfo.sec >= h.startSec - Math.max(8, safeDur * 0.008) && hoverInfo.sec <= h.endSec + Math.max(8, safeDur * 0.008)
            );
            return (
              <div
                style={{ left: `${Math.max(8, Math.min(92, hoverInfo.pct))}%` }}
                className="absolute -top-7 -translate-x-1/2 px-2 py-0.5 rounded-md bg-slate-900/95 border border-white/15 text-[10px] font-mono text-sky-200 pointer-events-none shadow-lg whitespace-nowrap max-w-[240px] truncate"
              >
                {fmtTime(hoverInfo.sec)}
                {nearHl ? ` · ✨ ${nearHl.title}` : ""}
              </div>
            );
          })()}

          {/* 视觉轨道 */}
          <div className="relative w-full h-2 rounded-full bg-white/12 overflow-visible">
            <div
              style={{ width: `${pct}%` }}
              className="absolute left-0 top-0 bottom-0 bg-gradient-to-r from-sky-400 to-emerald-400 rounded-full pointer-events-none"
            />
            {highlights.map((hl) => {
              const left = (hl.startSec / safeDur) * 100;
              return (
                <span
                  key={hl.id}
                  style={{ left: `${Math.min(99, left)}%` }}
                  className={`absolute -top-1 w-1.5 h-4 -translate-x-1/2 rounded-full pointer-events-none ${
                    hl.custom ? "bg-purple-400" : "bg-amber-400"
                  }`}
                />
              );
            })}
            <span
              style={{ left: `${pct}%` }}
              className={`absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow-md ring-2 ring-sky-400 pointer-events-none transition-transform ${
                draggingSec !== null ? "w-4 h-4 scale-110" : "w-3.5 h-3.5 group-hover:scale-125"
              }`}
            />
          </div>
        </div>

        <span className="text-xs font-mono text-slate-400 min-w-[52px] shrink-0">
          {fmtTime(safeDur)}
        </span>
      </div>

      {/* 第二行：播控、快进退、倍速、音量与剪辑按钮 */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onTogglePlay}
            aria-label={playing ? "暂停完整录音" : "播放完整录音"}
            className="w-8 h-8 rounded-full bg-gradient-to-br from-sky-400 to-blue-600 hover:from-sky-300 hover:to-blue-500 text-white flex items-center justify-center shadow-md shadow-sky-950/50 shrink-0 transition-all"
            title={playing ? "暂停 (空格)" : "播放完整录音 (空格)"}
          >
            {buffering ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : playing ? (
              <Pause className="w-4 h-4" />
            ) : (
              <Play className="w-4 h-4 ml-0.5" />
            )}
          </button>

          <button
            type="button"
            onClick={() => onSkip(-10)}
            aria-label="后退 10 秒"
            className="px-2 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-[11px] text-slate-300 flex items-center gap-1 transition-colors"
            title="后退 10 秒 (J)"
          >
            <RotateCcw className="w-3 h-3" />
            <span>-10s</span>
          </button>
          <button
            type="button"
            onClick={() => onSkip(10)}
            aria-label="前进 10 秒"
            className="px-2 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-[11px] text-slate-300 flex items-center gap-1 transition-colors"
            title="前进 10 秒 (L)"
          >
            <span>+10s</span>
            <RotateCw className="w-3 h-3" />
          </button>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={onCycleRate}
            aria-label={`播放倍速 ${playbackRate}x`}
            className="px-2 py-1 rounded-lg bg-white/6 hover:bg-white/12 text-[11px] font-mono text-sky-200 border border-white/10 transition-colors"
            title="点击切换播放倍速"
          >
            {playbackRate}x
          </button>

          <button
            type="button"
            onClick={onToggleMute}
            aria-label={muted ? "取消静音" : "静音"}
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
            aria-label="播放器音量"
            min={0}
            max={1}
            step={0.05}
            value={muted ? 0 : volume}
            onChange={(e) => onVolumeChange(Number(e.target.value))}
            className="w-16 h-1 accent-sky-400 cursor-pointer hidden sm:block"
          />

          <button
            type="button"
            onClick={() => onOpenCustomClip(currentTimeSec)}
            className="px-2.5 py-1 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/30 text-amber-200 text-[11px] font-medium flex items-center gap-1 transition-colors"
            title="从当前播放位置按对话句子剪一段高光 (I/O 快捷键)"
          >
            <Scissors className="w-3 h-3" />
            剪高光
          </button>
        </div>
      </div>

      {/* 精确时间输入跳转条 */}
      {showJumpBox && (
        <div className="flex items-center gap-2 text-xs pt-1 border-t border-white/8">
          <span className="text-slate-400 text-[11px]">跳转至精确时间:</span>
          <input
            type="text"
            value={jumpInput}
            onChange={(e) => setJumpInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") handleDirectJump();
              if (e.key === "Escape") setShowJumpBox(false);
            }}
            placeholder="例如 01:32:10 或 85"
            autoFocus
            className="w-36 bg-black/40 border border-sky-400/40 rounded-lg px-2 py-1 text-xs font-mono text-white outline-none"
          />
          <button
            type="button"
            onClick={handleDirectJump}
            className="px-2.5 py-1 rounded-lg bg-sky-500 hover:bg-sky-400 text-white text-[11px]"
          >
            跳转
          </button>
          <span className="text-[10px] text-slate-500 ml-auto hidden sm:inline">
            快捷键: 空格 播放/暂停 · ←/→ ±5s · Shift+←/→ ±30s · J/L ±10s · I/O 标剪辑起止
          </span>
        </div>
      )}
    </div>
  );
}
