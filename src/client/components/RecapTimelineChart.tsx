import { useState, useMemo, useRef, useEffect } from "react";
import { Crosshair, Flame, Music2, Sparkles } from "lucide-react";
import type {
  RecapEmotionPoint,
  RecapHighlight,
  RecapSongMark,
  RecapTimelinePoint,
} from "@shared/types";
import { EMOTION_META } from "@shared/emotion";

interface Props {
  sessionId: string;
  timeline: RecapTimelinePoint[];
  durationSec: number;
  currentTimeSec: number;
  highlights: RecapHighlight[];
  songMarks: RecapSongMark[];
  emotionTimeline?: RecapEmotionPoint[];
  onSeek: (sec: number) => void;
}

type WindowPreset = "all" | "30m" | "5m" | "1m";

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

/**
 * 精准交互式分贝与情绪心电图：
 * - 分桶保留每桶最高峰值 & 单独保留全部红温热点（通宵 10 小时最响尖叫也绝不被抽丢）
 * - 使用 getScreenCTM().inverse() 精准换算点击/悬停坐标（零留白偏差）
 * - 支持画布内直接拖拽平移、滚轮缩放、全场/30分/5分/1分视窗切换与一键回到播放位置
 */
export default function RecapTimelineChart({
  sessionId,
  timeline,
  durationSec,
  currentTimeSec,
  highlights,
  songMarks,
  emotionTimeline = [],
  onSeek,
}: Props) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [hoverPoint, setHoverPoint] = useState<RecapTimelinePoint | null>(null);
  const [hoverEmotion, setHoverEmotion] = useState<RecapEmotionPoint | null>(null);
  const [windowDurSec, setWindowDurSec] = useState<number>(Math.max(1, durationSec));
  const [viewStart, setViewStart] = useState<number>(0);

  // 画布内拖拽平移状态（区分点击跳转 vs 拖拽平移）
  const dragRef = useRef<{
    pointerId: number;
    startClientX: number;
    startViewStart: number;
    moved: boolean;
  } | null>(null);

  const safeDuration = Math.max(1, durationSec);
  const clampedWindow = Math.max(Math.min(20, safeDuration), Math.min(safeDuration, windowDurSec));
  const maxStart = Math.max(0, safeDuration - clampedWindow);
  const safeViewStart = Math.max(0, Math.min(maxStart, viewStart));
  const viewEnd = Math.min(safeDuration, safeViewStart + clampedWindow);
  const isZoomed = clampedWindow < safeDuration - 0.5;

  // 切换场次时重置缩放与视窗，不继承上一场状态
  useEffect(() => {
    setWindowDurSec(Math.max(1, durationSec));
    setViewStart(0);
    setHoverPoint(null);
    setHoverEmotion(null);
  }, [sessionId, durationSec]);

  const W = 720;
  const H = 148;
  const PAD_L = 36;
  const PAD_R = 8;
  const PAD_T = 18;
  const PAD_B = 24;
  const CHART_W = W - PAD_L - PAD_R;
  const CHART_H = H - PAD_T - PAD_B;

  const toX = (sec: number) =>
    PAD_L +
    Math.max(0, Math.min(1, (sec - safeViewStart) / Math.max(0.5, viewEnd - safeViewStart))) *
      CHART_W;
  const toY = (db: number) => PAD_T + CHART_H * (1 - dbToNorm(db));

  /** 使用 SVG CTM 将屏幕 clientX 精确转换到 SVG 内部 X 坐标与对应秒数 */
  const clientXToSec = (clientX: number, clientY: number): number => {
    const svg = svgRef.current;
    if (!svg) return safeViewStart;
    const ctm = svg.getScreenCTM();
    let svgX: number;
    if (ctm) {
      const pt = svg.createSVGPoint();
      pt.x = clientX;
      pt.y = clientY;
      svgX = pt.matrixTransform(ctm.inverse()).x;
    } else {
      const rect = svg.getBoundingClientRect();
      svgX = rect.width > 0 ? ((clientX - rect.left) / rect.width) * W : PAD_L;
    }
    const ratio = Math.max(0, Math.min(1, (svgX - PAD_L) / CHART_W));
    return safeViewStart + ratio * (viewEnd - safeViewStart);
  };

  // 原始视窗内数据（用于精确悬停查找与热点保留）
  const rawInRange = useMemo(
    () =>
      timeline.filter((p) => p.offsetSec >= safeViewStart - 5 && p.offsetSec <= viewEnd + 5),
    [timeline, safeViewStart, viewEnd]
  );

  // 分桶保峰值绘制点（每桶保留最高 peakDb，绝不因等距抽样把最响尖叫抽丢）
  const plottedPoints = useMemo(() => {
    const src = rawInRange.length > 0 ? rawInRange : timeline;
    const maxBuckets = 180;
    if (src.length <= maxBuckets) return src;

    const span = Math.max(1, viewEnd - safeViewStart);
    const bucketWidth = span / maxBuckets;
    const buckets = new Map<number, RecapTimelinePoint>();

    for (const p of src) {
      const bIdx = Math.max(
        0,
        Math.min(maxBuckets - 1, Math.floor((p.offsetSec - safeViewStart) / bucketWidth))
      );
      const cur = buckets.get(bIdx);
      if (!cur || p.peakDb > cur.peakDb || (p.isHotspot && !cur.isHotspot)) {
        buckets.set(bIdx, p);
      }
    }
    return Array.from(buckets.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, p]) => p);
  }, [rawInRange, timeline, safeViewStart, viewEnd]);

  // 热点独立从原始数据提取并去重聚合，确保全场每一个重要尖峰都能显示
  const visibleHotspots = useMemo(() => {
    const raw = rawInRange.filter((p) => p.isHotspot);
    if (raw.length <= 45) return raw;
    // 过密时按 45 桶每桶保留最响热点
    const span = Math.max(1, viewEnd - safeViewStart);
    const map = new Map<number, RecapTimelinePoint>();
    for (const p of raw) {
      const idx = Math.floor(((p.offsetSec - safeViewStart) / span) * 45);
      const cur = map.get(idx);
      if (!cur || p.peakDb > cur.peakDb) map.set(idx, p);
    }
    return Array.from(map.values());
  }, [rawInRange, safeViewStart, viewEnd]);

  const lineCoords = plottedPoints.map(
    (p) => `${toX(p.offsetSec).toFixed(1)},${toY(p.peakDb).toFixed(1)}`
  );
  const areaPath =
    plottedPoints.length > 1
      ? `M ${toX(plottedPoints[0].offsetSec).toFixed(1)},${PAD_T + CHART_H} L ${lineCoords.join(" L ")} L ${toX(plottedPoints[plottedPoints.length - 1].offsetSec).toFixed(1)},${PAD_T + CHART_H} Z`
      : "";
  const polylinePoints = lineCoords.join(" ");

  const playheadVisible = currentTimeSec >= safeViewStart && currentTimeSec <= viewEnd;
  const playheadX = toX(currentTimeSec);

  /** 应用视窗预设（0 秒时精准聚焦开头，绝不误跳中点！） */
  const applyPreset = (preset: WindowPreset) => {
    const targetDur =
      preset === "all"
        ? safeDuration
        : preset === "30m"
        ? Math.min(safeDuration, 1800)
        : preset === "5m"
        ? Math.min(safeDuration, 300)
        : Math.min(safeDuration, 60);

    setWindowDurSec(targetDur);
    if (targetDur >= safeDuration) {
      setViewStart(0);
      return;
    }
    // 以当前播放点为中心（若当前为 0 秒，自然夹紧在 0 开头！）
    const centered = currentTimeSec - targetDur / 2;
    setViewStart(Math.max(0, Math.min(safeDuration - targetDur, centered)));
  };

  const centerOnPlayhead = () => {
    if (!isZoomed) return;
    const centered = currentTimeSec - clampedWindow / 2;
    setViewStart(Math.max(0, Math.min(safeDuration - clampedWindow, centered)));
  };

  const handleWheel = (e: React.WheelEvent<SVGSVGElement>) => {
    if (safeDuration < 30) return;
    e.preventDefault();
    const anchorSec = clientXToSec(e.clientX, e.clientY);
    const factor = e.deltaY > 0 ? 1.35 : 0.74;
    const nextDur = Math.max(Math.min(30, safeDuration), Math.min(safeDuration, clampedWindow * factor));
    const anchorRatio = (anchorSec - safeViewStart) / Math.max(0.5, viewEnd - safeViewStart);
    const nextStart = Math.max(0, Math.min(safeDuration - nextDur, anchorSec - anchorRatio * nextDur));
    setWindowDurSec(nextDur);
    setViewStart(nextStart);
  };

  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startViewStart: safeViewStart,
      moved: false,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    // 1. 放大状态下支持画布内直接拖拽平移
    const d = dragRef.current;
    if (d && isZoomed) {
      const dx = e.clientX - d.startClientX;
      if (Math.abs(dx) > 4) d.moved = true;
      if (d.moved && svgRef.current) {
        const rect = svgRef.current.getBoundingClientRect();
        const secPerPx = clampedWindow / Math.max(1, rect.width);
        const nextStart = Math.max(0, Math.min(maxStart, d.startViewStart - dx * secPerPx));
        setViewStart(nextStart);
        return;
      }
    }

    // 2. 从未抽样的原始数据精准查找悬停点
    const searchPool = rawInRange.length > 0 ? rawInRange : timeline;
    if (searchPool.length === 0) return;
    const sec = clientXToSec(e.clientX, e.clientY);
    let nearest = searchPool[0];
    let minDiff = Math.abs(searchPool[0].offsetSec - sec);
    for (const p of searchPool) {
      const diff = Math.abs(p.offsetSec - sec);
      if (diff < minDiff) {
        minDiff = diff;
        nearest = p;
      }
    }
    setHoverPoint(nearest);

    if (emotionTimeline.length > 0) {
      let nearEm: RecapEmotionPoint | null = null;
      let nearDiff = Math.max(10, clampedWindow * 0.04);
      for (const em of emotionTimeline) {
        const diff = Math.abs(em.offsetSec - sec);
        if (diff < nearDiff) {
          nearDiff = diff;
          nearEm = em;
        }
      }
      setHoverEmotion(nearEm);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    const d = dragRef.current;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    // 仅在未发生拖拽平移时判定为点击跳转
    if (!d?.moved) {
      const sec = clientXToSec(e.clientX, e.clientY);
      onSeek(Number(sec.toFixed(1)));
    }
  };

  const visibleEmotions = emotionTimeline.filter(
    (em) => em.offsetSec >= safeViewStart && em.offsetSec <= viewEnd
  );

  // 可用视窗预设（根据实际总时长动态展示有意义的档位）
  const presets: Array<{ id: WindowPreset; label: string; active: boolean }> = [
    { id: "all", label: "全场", active: !isZoomed },
  ];
  if (safeDuration > 2400) {
    presets.push({ id: "30m", label: "30分", active: isZoomed && Math.abs(clampedWindow - 1800) < 60 });
  }
  if (safeDuration > 420) {
    presets.push({ id: "5m", label: "5分", active: isZoomed && Math.abs(clampedWindow - 300) < 30 });
  }
  if (safeDuration > 90) {
    presets.push({ id: "1m", label: "1分", active: isZoomed && clampedWindow <= 75 });
  }

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 flex-wrap text-[11px] text-slate-400">
        <span className="flex items-center gap-2">
          <span>分贝与情绪心电图</span>
          <span className="text-slate-500 hidden sm:inline">
            {isZoomed ? "拖拽平移 · 滚轮缩放 · 点击跳转" : "点击任意位置直跳播放 · 滚轮可放大"}
          </span>
        </span>
        <div className="flex items-center gap-2.5 flex-wrap text-[10px]">
          <span className="flex items-center gap-1 text-rose-300">
            <Flame className="w-3 h-3" /> 红温热点
          </span>
          {highlights.length > 0 && (
            <span className="flex items-center gap-1 text-amber-300">
              <Sparkles className="w-3 h-3" /> 高光
            </span>
          )}
          {songMarks.length > 0 && (
            <span className="flex items-center gap-1 text-sky-300">
              <Music2 className="w-3 h-3" /> 歌曲
            </span>
          )}

          {presets.length > 1 && (
            <div className="flex items-center gap-1 bg-white/5 rounded-lg px-1.5 py-0.5 border border-white/10">
              {presets.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => applyPreset(p.id)}
                  className={`px-1.5 py-0.5 rounded text-[10px] transition-colors ${
                    p.active
                      ? "bg-sky-500/35 text-sky-100 font-semibold"
                      : "text-slate-400 hover:text-white"
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          )}

          {isZoomed && !playheadVisible && (
            <button
              type="button"
              onClick={centerOnPlayhead}
              className="px-2 py-0.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/35 text-emerald-200 flex items-center gap-1"
            >
              <Crosshair className="w-3 h-3" />
              回到播放位置
            </button>
          )}
        </div>
      </div>

      <div className="relative rounded-xl bg-slate-950/65 border border-white/10 overflow-hidden">
        <svg
          ref={svgRef}
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          className={`w-full h-36 select-none block touch-none ${
            isZoomed ? "cursor-grab active:cursor-grabbing" : "cursor-pointer"
          }`}
          onWheel={handleWheel}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerLeave={() => {
            if (!dragRef.current) {
              setHoverPoint(null);
              setHoverEmotion(null);
            }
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
            if (hl.endSec < safeViewStart || hl.startSec > viewEnd) return null;
            const x1 = toX(Math.max(safeViewStart, hl.startSec));
            const x2 = Math.max(x1 + 3, toX(Math.min(viewEnd, hl.endSec)));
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

          {/* 情绪彩色色点 */}
          {visibleEmotions.map((em, idx) => (
            <circle
              key={`${em.offsetSec}-${idx}`}
              cx={toX(em.offsetSec)}
              cy={PAD_T + CHART_H - 4}
              r={2.8}
              fill={EMOTION_META[em.emotionKey]?.colorHex || "#34d399"}
              opacity={0.9}
            />
          ))}

          {/* 独立保留的声学红温热点 */}
          {visibleHotspots.map((p) => (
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
            .filter((s) => s.offsetSec >= safeViewStart && s.offsetSec <= viewEnd)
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
            const sec = safeViewStart + r * (viewEnd - safeViewStart);
            const x = r === 0 ? PAD_L : r === 1 ? W - PAD_R - 36 : toX(sec) - 14;
            return (
              <text key={r} x={x} y={H - 6} fontSize={9.5} fill="rgba(148,163,184,0.75)">
                {fmtClock(sec)}
              </text>
            );
          })}
        </svg>

        {hoverPoint && (
          <div className="absolute top-2 right-2 px-2.5 py-1.5 rounded-lg bg-slate-900/92 border border-white/15 text-[11px] text-slate-200 pointer-events-none shadow-lg max-w-[310px]">
            <div className="flex items-center gap-2 font-medium">
              <span className="text-sky-300 font-mono">{fmtClock(hoverPoint.offsetSec)}</span>
              {hoverPoint.isHotspot && <span className="text-rose-300">🔥 高能瞬间</span>}
            </div>
            {hoverPoint.speakers.length > 0 &&
              (!hoverEmotion || hoverPoint.speakers.length > 1) && (
                <div className="text-[10px] text-slate-400 truncate mt-0.5">
                  在麦: {hoverPoint.speakers.join("、")}
                </div>
              )}
            {hoverEmotion && (
              <div className="text-[10px] text-amber-200/95 truncate mt-0.5">
                [{hoverEmotion.emotionLabel}] {hoverEmotion.speaker}: {hoverEmotion.text}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 放大模式下的精细视窗平移滑块 */}
      {isZoomed && maxStart > 0 && (
        <div className="flex items-center gap-2 text-[10px] text-slate-400">
          <span className="shrink-0">视窗平移:</span>
          <input
            type="range"
            min={0}
            max={maxStart}
            step={Math.max(1, Math.round(clampedWindow / 100))}
            value={safeViewStart}
            onChange={(e) => setViewStart(Number(e.target.value))}
            className="flex-1 h-1 accent-sky-400 cursor-pointer"
          />
          <span className="font-mono shrink-0">
            {fmtClock(safeViewStart)} - {fmtClock(viewEnd)}
          </span>
        </div>
      )}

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
