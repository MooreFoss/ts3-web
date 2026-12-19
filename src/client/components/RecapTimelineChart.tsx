import { useState, useMemo } from "react";
import { Flame, Music2, Sparkles, ZoomIn, ZoomOut } from "lucide-react";
import type {
  RecapEmotionKey,
  RecapEmotionPoint,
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
  emotionTimeline?: RecapEmotionPoint[];
  onSeek: (sec: number) => void;
}

const EMOTION_COLOR: Record<RecapEmotionKey, string> = {
  happy: "#fbbf24", // amber
  rage: "#fb7185", // rose
  hype: "#c084fc", // purple
  sarcasm: "#f97316", // orange
  emo: "#60a5fa", // blue
  calm: "#34d399", // emerald
};

function fmtClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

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
  emotionTimeline = [],
  onSeek,
}: Props) {
  const [hoverPoint, setHoverPoint] = useState<RecapTimelinePoint | null>(null);
  const [hoverEmotion, setHoverEmotion] = useState<RecapEmotionPoint | null>(null);
  const [zoom, setZoom] = useState<1 | 2 | 4>(1);
  const [viewCenterRatio, setViewCenterRatio] = useState(0.5);

  const safeDuration = Math.max(1, durationSec);
  const windowDur = safeDuration / zoom;
  const maxStart = Math.max(0, safeDuration - windowDur);
  const viewStart = Math.max(0, Math.min(maxStart, viewCenterRatio * safeDuration - windowDur / 2));
  const viewEnd = Math.min(safeDuration, viewStart + windowDur);

  const W = 720;
  const H = 148;
  const PAD_L = 36;
  const PAD_R = 8;
  const PAD_T = 18;
  const PAD_B = 24;
  const CHART_W = W - PAD_L - PAD_R;
  const CHART_H = H - PAD_T - PAD_B;

  const toX = (sec: number) =>
    PAD_L + Math.max(0, Math.min(1, (sec - viewStart) / Math.max(0.5, viewEnd - viewStart))) * CHART_W;
  const toY = (db: number) => PAD_T + CHART_H * (1 - dbToNorm(db));

  const visiblePoints = useMemo(() => {
    const inRange = timeline.filter((p) => p.offsetSec >= viewStart - 5 && p.offsetSec <= viewEnd + 5);
    const list = inRange.length > 0 ? inRange : timeline;
    if (list.length <= 180) return list;
    const step = Math.ceil(list.length / 180);
    return list.filter((_, i) => i % step === 0 || i === list.length - 1);
  }, [timeline, viewStart, viewEnd]);

  const lineCoords = visiblePoints.map(
    (p) => `${toX(p.offsetSec).toFixed(1)},${toY(p.peakDb).toFixed(1)}`
  );
  const areaPath =
    visiblePoints.length > 1
      ? `M ${toX(visiblePoints[0].offsetSec).toFixed(1)},${PAD_T + CHART_H} L ${lineCoords.join(" L ")} L ${toX(visiblePoints[visiblePoints.length - 1].offsetSec).toFixed(1)},${PAD_T + CHART_H} Z`
      : "";
  const polylinePoints = lineCoords.join(" ");

  const playheadVisible = currentTimeSec >= viewStart && currentTimeSec <= viewEnd;
  const playheadX = toX(currentTimeSec);

  const handleSvgClick = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const svgX = ((e.clientX - rect.left) / rect.width) * W;
    const ratio = Math.max(0, Math.min(1, (svgX - PAD_L) / CHART_W));
    const sec = viewStart + ratio * (viewEnd - viewStart);
    onSeek(Number(sec.toFixed(1)));
  };

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (visiblePoints.length === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const svgX = ((e.clientX - rect.left) / rect.width) * W;
    const ratio = Math.max(0, Math.min(1, (svgX - PAD_L) / CHART_W));
    const sec = viewStart + ratio * (viewEnd - viewStart);

    let nearest = visiblePoints[0];
    let minDiff = Math.abs(visiblePoints[0].offsetSec - sec);
    for (const p of visiblePoints) {
      const diff = Math.abs(p.offsetSec - sec);
      if (diff < minDiff) {
        minDiff = diff;
        nearest = p;
      }
    }
    setHoverPoint(nearest);

    if (emotionTimeline.length > 0) {
      let nearEm: RecapEmotionPoint | null = null;
      let nearDiff = 12;
      for (const em of emotionTimeline) {
        const d = Math.abs(em.offsetSec - sec);
        if (d < nearDiff) {
          nearDiff = d;
          nearEm = em;
        }
      }
      setHoverEmotion(nearEm);
    }
  };

  const visibleEmotions = emotionTimeline.filter(
    (em) => em.offsetSec >= viewStart && em.offsetSec <= viewEnd
  );

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 flex-wrap text-[11px] text-slate-400">
        <span className="flex items-center gap-2">
          <span>分贝与情绪心电图</span>
          <span className="text-slate-500">点击任意位置直跳播放</span>
        </span>
        <div className="flex items-center gap-3 flex-wrap text-[10px]">
          <span className="flex items-center gap-1 text-rose-300">
            <Flame className="w-3 h-3" /> 红温热点
          </span>
          {highlights.length > 0 && (
            <span className="flex items-center gap-1 text-amber-300">
              <Sparkles className="w-3 h-3" /> 高光区
            </span>
          )}
          {songMarks.length > 0 && (
            <span className="flex items-center gap-1 text-sky-300">
              <Music2 className="w-3 h-3" /> 歌曲
            </span>
          )}
          {safeDuration >= 30 && (
            <div className="flex items-center gap-1 bg-white/5 rounded-lg px-1.5 py-0.5 border border-white/10">
              <ZoomOut className="w-2.5 h-2.5 text-slate-400" />
              {([1, 2, 4] as const).map((z) => (
                <button
                  key={z}
                  type="button"
                  onClick={() => {
                    setZoom(z);
                    if (z > 1) setViewCenterRatio(currentTimeSec / safeDuration || 0.5);
                  }}
                  className={`px-1 rounded text-[10px] transition-colors ${
                    zoom === z ? "bg-sky-500/35 text-sky-100 font-semibold" : "text-slate-400 hover:text-white"
                  }`}
                >
                  {z}x
                </button>
              ))}
              <ZoomIn className="w-2.5 h-2.5 text-slate-400" />
            </div>
          )}
        </div>
      </div>

      <div className="relative rounded-xl bg-slate-950/65 border border-white/10 overflow-hidden">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="w-full h-36 cursor-pointer select-none block"
          onClick={handleSvgClick}
          onMouseMove={handleMouseMove}
          onMouseLeave={() => {
            setHoverPoint(null);
            setHoverEmotion(null);
          }}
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

          {/* 高光区间背景带 */}
          {highlights.map((hl) => {
            if (hl.endSec < viewStart || hl.startSec > viewEnd) return null;
            const x1 = toX(Math.max(viewStart, hl.startSec));
            const x2 = Math.max(x1 + 4, toX(Math.min(viewEnd, hl.endSec)));
            return (
              <rect
                key={hl.id}
                x={x1}
                y={PAD_T}
                width={x2 - x1}
                height={CHART_H}
                fill={hl.custom ? "rgba(192, 132, 252, 0.18)" : "rgba(251, 191, 36, 0.16)"}
                stroke={hl.custom ? "rgba(192, 132, 252, 0.5)" : "rgba(251, 191, 36, 0.45)"}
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

          {/* AI 听出的情绪彩色色带（底部细条，直观看出情绪起伏） */}
          {visibleEmotions.map((em, idx) => (
            <circle
              key={`${em.offsetSec}-${idx}`}
              cx={toX(em.offsetSec)}
              cy={PAD_T + CHART_H - 4}
              r={2.8}
              fill={EMOTION_COLOR[em.emotionKey] || "#34d399"}
              opacity={0.9}
            />
          ))}

          {/* 声学红温热点圆点 */}
          {visiblePoints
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
          {songMarks
            .filter((s) => s.offsetSec >= viewStart && s.offsetSec <= viewEnd)
            .map((s, idx) => {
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
          {playheadVisible && (
            <>
              <line
                x1={playheadX}
                y1={PAD_T}
                x2={playheadX}
                y2={PAD_T + CHART_H}
                stroke="#34d399"
                strokeWidth={1.8}
              />
              <circle cx={playheadX} cy={PAD_T} r={3.5} fill="#34d399" />
            </>
          )}

          {/* 底部时间刻度 */}
          {[0, 0.25, 0.5, 0.75, 1].map((r) => {
            const sec = viewStart + r * (viewEnd - viewStart);
            const x = r === 0 ? PAD_L : r === 1 ? W - PAD_R - 28 : toX(sec) - 14;
            return (
              <text key={r} x={x} y={H - 6} fontSize={9.5} fill="rgba(148,163,184,0.75)">
                {fmtClock(sec)}
              </text>
            );
          })}
        </svg>

        {/* 悬停悬浮提示（合并声学数据与当时情绪/原声内容） */}
        {hoverPoint && (
          <div className="absolute top-2 right-2 px-2.5 py-1.5 rounded-lg bg-slate-900/92 border border-white/15 text-[11px] text-slate-200 pointer-events-none shadow-lg max-w-[290px]">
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
            {hoverEmotion && (
              <div className="text-[10px] text-amber-200/90 truncate mt-0.5">
                [{hoverEmotion.emotionLabel}] {hoverEmotion.speaker}: {hoverEmotion.text}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 放大模式下的视窗滑动条 */}
      {zoom > 1 && (
        <div className="flex items-center gap-2 text-[10px] text-slate-400">
          <span className="shrink-0">缩放平移:</span>
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={viewCenterRatio}
            onChange={(e) => setViewCenterRatio(Number(e.target.value))}
            className="flex-1 h-1 accent-sky-400 cursor-pointer"
          />
          <span className="font-mono shrink-0">
            {fmtClock(viewStart)} - {fmtClock(viewEnd)}
          </span>
        </div>
      )}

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
