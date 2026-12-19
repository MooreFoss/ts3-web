import { useState } from "react";
import { Flame, Music2, Sparkles } from "lucide-react";
import type {
  RecapHighlight,
  RecapSongMark,
  RecapTimelinePoint,
} from "@shared/types";

interface Props {
  timeline: RecapTimelinePoint[];
  durationSec: number;
  currentTimeSec: number;
  highlights: RecapHighlight[];
  songMarks: RecapSongMark[];
  onSeek: (sec: number) => void;
}

function fmtClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

/** 将 dBFS (-65 ~ 0) 映射到 SVG 高度比例 (0 ~ 1) */
function dbToNorm(db: number): number {
  const clamped = Math.max(-65, Math.min(0, db));
  return (clamped + 65) / 65;
}

export default function RecapTimelineChart({
  timeline,
  durationSec,
  currentTimeSec,
  highlights,
  songMarks,
  onSeek,
}: Props) {
  const [hoverPoint, setHoverPoint] = useState<RecapTimelinePoint | null>(null);
  const safeDuration = Math.max(1, durationSec);

  const W = 720;
  const H = 136;
  const PAD_L = 36;
  const PAD_R = 8;
  const PAD_T = 16;
  const PAD_B = 22;
  const CHART_W = W - PAD_L - PAD_R;
  const CHART_H = H - PAD_T - PAD_B;

  const toX = (sec: number) => PAD_L + Math.max(0, Math.min(1, sec / safeDuration)) * CHART_W;
  const toY = (db: number) => PAD_T + CHART_H * (1 - dbToNorm(db));

  // 采样过多时均匀降采样至最多 180 个绘制点，保证渲染丝滑
  const points =
    timeline.length > 180
      ? timeline.filter((_, i) => i % Math.ceil(timeline.length / 180) === 0 || i === timeline.length - 1)
      : timeline;

  const lineCoords = points.map((p) => `${toX(p.offsetSec).toFixed(1)},${toY(p.peakDb).toFixed(1)}`);
  const areaPath =
    points.length > 1
      ? `M ${toX(points[0].offsetSec).toFixed(1)},${PAD_T + CHART_H} L ${lineCoords.join(" L ")} L ${toX(points[points.length - 1].offsetSec).toFixed(1)},${PAD_T + CHART_H} Z`
      : "";
  const polylinePoints = lineCoords.join(" ");

  const playheadX = toX(currentTimeSec);

  const handleSvgClick = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const svgX = ((e.clientX - rect.left) / rect.width) * W;
    const ratio = Math.max(0, Math.min(1, (svgX - PAD_L) / CHART_W));
    onSeek(Number((ratio * safeDuration).toFixed(1)));
  };

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (points.length === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const svgX = ((e.clientX - rect.left) / rect.width) * W;
    const ratio = Math.max(0, Math.min(1, (svgX - PAD_L) / CHART_W));
    const sec = ratio * safeDuration;
    let nearest = points[0];
    let minDiff = Math.abs(points[0].offsetSec - sec);
    for (const p of points) {
      const diff = Math.abs(p.offsetSec - sec);
      if (diff < minDiff) {
        minDiff = diff;
        nearest = p;
      }
    }
    setHoverPoint(nearest);
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-[11px] text-slate-400">
        <span className="flex items-center gap-2">
          <span>分贝与活跃度心电图</span>
          <span className="text-slate-500">点击任意位置直跳播放</span>
        </span>
        <div className="flex items-center gap-3 text-[10px]">
          <span className="flex items-center gap-1 text-rose-300">
            <Flame className="w-3 h-3" /> 红温/爆麦热点
          </span>
          {highlights.length > 0 && (
            <span className="flex items-center gap-1 text-amber-300">
              <Sparkles className="w-3 h-3" /> AI 高光区
            </span>
          )}
          {songMarks.length > 0 && (
            <span className="flex items-center gap-1 text-sky-300">
              <Music2 className="w-3 h-3" /> 播放曲目
            </span>
          )}
        </div>
      </div>

      <div className="relative rounded-xl bg-slate-950/65 border border-white/10 overflow-hidden">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="w-full h-36 cursor-pointer select-none block"
          onClick={handleSvgClick}
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setHoverPoint(null)}
        >
          <defs>
            <linearGradient id="recapAreaGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#38bdf8" stopOpacity="0.45" />
              <stop offset="70%" stopColor="#818cf8" stopOpacity="0.14" />
              <stop offset="100%" stopColor="#0f172a" stopOpacity="0.02" />
            </linearGradient>
          </defs>

          {/* 水平参考网格 */}
          {[-10, -25, -45].map((db) => {
            const y = toY(db);
            return (
              <g key={db}>
                <line
                  x1={PAD_L}
                  y1={y}
                  x2={W - PAD_R}
                  y2={y}
                  stroke="rgba(255,255,255,0.06)"
                  strokeDasharray="3 4"
                />
                <text x={4} y={y + 3} fontSize={9} fill="rgba(148,163,184,0.72)">
                  {db}dB
                </text>
              </g>
            );
          })}

          {/* AI 高光区间背景带 */}
          {highlights.map((hl) => {
            const x1 = toX(hl.startSec);
            const x2 = Math.max(x1 + 4, toX(hl.endSec));
            return (
              <rect
                key={hl.id}
                x={x1}
                y={PAD_T}
                width={x2 - x1}
                height={CHART_H}
                fill="rgba(251, 191, 36, 0.16)"
                stroke="rgba(251, 191, 36, 0.45)"
                strokeWidth={0.8}
              />
            );
          })}

          {/* 音量面积与折线 */}
          {areaPath && <path d={areaPath} fill="url(#recapAreaGrad)" />}
          {polylinePoints && (
            <polyline
              points={polylinePoints}
              fill="none"
              stroke="#38bdf8"
              strokeWidth={1.8}
              strokeLinejoin="round"
            />
          )}

          {/* 声学红温热点圆点 */}
          {points
            .filter((p) => p.isHotspot)
            .map((p) => (
              <circle
                key={p.offsetSec}
                cx={toX(p.offsetSec)}
                cy={toY(p.peakDb)}
                r={3.2}
                fill="#fb7185"
                stroke="#fff"
                strokeWidth={0.8}
              />
            ))}

          {/* 点歌时间标记 */}
          {songMarks.map((s, idx) => {
            const sx = toX(s.offsetSec);
            return (
              <g key={`${s.playedAt}-${idx}`}>
                <line
                  x1={sx}
                  y1={PAD_T}
                  x2={sx}
                  y2={PAD_T + CHART_H}
                  stroke="rgba(56, 189, 248, 0.35)"
                  strokeDasharray="2 2"
                />
                <circle cx={sx} cy={PAD_T + 4} r={3} fill="#38bdf8" />
              </g>
            );
          })}

          {/* 当前播放进度游标 */}
          <line
            x1={playheadX}
            y1={PAD_T}
            x2={playheadX}
            y2={PAD_T + CHART_H}
            stroke="#34d399"
            strokeWidth={1.8}
          />
          <circle cx={playheadX} cy={PAD_T} r={3.5} fill="#34d399" />

          {/* 底部时间刻度 */}
          {[0, 0.25, 0.5, 0.75, 1].map((r) => {
            const sec = r * safeDuration;
            const x = r === 0 ? PAD_L : r === 1 ? W - PAD_R - 28 : toX(sec) - 14;
            return (
              <text key={r} x={x} y={H - 5} fontSize={9.5} fill="rgba(148,163,184,0.75)">
                {fmtClock(sec)}
              </text>
            );
          })}
        </svg>

        {/* 悬停悬浮提示 */}
        {hoverPoint && (
          <div className="absolute top-2 right-2 px-2.5 py-1.5 rounded-lg bg-slate-900/90 border border-white/15 text-[11px] text-slate-200 pointer-events-none shadow-lg max-w-[260px]">
            <div className="flex items-center gap-2 font-medium">
              <span className="text-sky-300 font-mono">{fmtClock(hoverPoint.offsetSec)}</span>
              <span>峰值 {hoverPoint.peakDb} dB</span>
              {hoverPoint.isHotspot && <span className="text-rose-300">🔥 高能</span>}
            </div>
            {hoverPoint.speakers.length > 0 && (
              <div className="text-[10px] text-slate-400 truncate mt-0.5">
                发言: {hoverPoint.speakers.join("、")}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 关联歌曲时间点速览 */}
      {songMarks.length > 0 && (
        <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
          <span className="text-[10px] text-slate-500">本场点歌时间点:</span>
          {songMarks.slice(0, 8).map((s, idx) => (
            <button
              key={`${s.playedAt}-${idx}`}
              type="button"
              onClick={() => onSeek(s.offsetSec)}
              className="text-[10px] px-2 py-0.5 rounded-full bg-sky-500/10 hover:bg-sky-500/20 border border-sky-400/20 text-sky-200 transition-colors"
              title={`点击跳转到 ${fmtClock(s.offsetSec)} | 点歌人: ${s.requestedBy}`}
            >
              🎵 {fmtClock(s.offsetSec)} {s.title}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
