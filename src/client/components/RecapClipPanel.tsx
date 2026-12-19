import { useState, useEffect, useMemo } from "react";
import { AlertCircle, Loader2, Play, Repeat, Scissors, Square, X } from "lucide-react";
import type { RecapHighlightCategory } from "@shared/types";

const CATEGORY_META: Record<RecapHighlightCategory, { label: string; color: string }> = {
  funny: { label: "😂 爆笑", color: "bg-amber-500/20 text-amber-200 border-amber-400/30" },
  rage: { label: "🔥 红温破防", color: "bg-rose-500/20 text-rose-200 border-rose-400/30" },
  quote: { label: "💬 名人金句", color: "bg-sky-500/20 text-sky-200 border-sky-400/30" },
  chaos: { label: "💥 团战叠麦", color: "bg-purple-500/20 text-purple-200 border-purple-400/30" },
  moment: { label: "✨ 名场面", color: "bg-emerald-500/20 text-emerald-200 border-emerald-400/30" },
};

function fmtPrecise(sec: number): string {
  const clamped = Math.max(0, sec);
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = clamped % 60;
  const secStr = s.toFixed(1).padStart(4, "0");
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${secStr}`;
  return `${String(m).padStart(2, "0")}:${secStr}`;
}

/** 严格时间解析：拒绝 "1:" / "1:90" / "1::2" 等非法格式并给出明确中文错误原因 */
function parseStrictTime(raw: string): { sec: number | null; error: string | null } {
  const s = raw.trim();
  if (!s) return { sec: null, error: "请输入时间" };
  if (/^\d+(\.\d+)?$/.test(s)) {
    return { sec: Number(s), error: null };
  }
  const parts = s.split(":");
  if (parts.length !== 2 && parts.length !== 3) {
    return { sec: null, error: "格式应为 分:秒（如 01:25）或 时:分:秒" };
  }
  if (parts.some((p) => p === "" || !/^\d+(\.\d+)?$/.test(p))) {
    return { sec: null, error: "时间格式不完整，请检查冒号前后数字" };
  }
  const nums = parts.map(Number);
  if (parts.length === 2) {
    if (nums[1] >= 60) return { sec: null, error: "秒数必须小于 60" };
    return { sec: nums[0] * 60 + nums[1], error: null };
  }
  if (nums[1] >= 60 || nums[2] >= 60) {
    return { sec: null, error: "分钟和秒数必须小于 60" };
  }
  return { sec: nums[0] * 3600 + nums[1] * 60 + nums[2], error: null };
}

interface Props {
  durationSec: number;
  currentTimeSec: number;
  initialStartSec: number;
  initialEndSec: number;
  initialTitle?: string;
  previewing: boolean;
  previewLoop: boolean;
  onStartPreview: (startSec: number, endSec: number, loop: boolean) => void;
  onStopPreview: () => void;
  onSave: (payload: {
    startSec: number;
    endSec: number;
    title: string;
    category: RecapHighlightCategory;
    padSec: number;
  }) => Promise<boolean>;
  onClose: () => void;
}

/**
 * 独立手动剪辑高光面板：
 * - ±1s 微调 + 「取当前」一键锚定 + 严格时间校验标红提示
 * - 完整保留用户选区，支持开关「前后各保留 2 秒铺垫」并实时展示成片范围
 * - 支持保存前直接「试听选区 / 循环试听」
 */
export default function RecapClipPanel({
  durationSec,
  currentTimeSec,
  initialStartSec,
  initialEndSec,
  initialTitle = "",
  previewing,
  previewLoop,
  onStartPreview,
  onStopPreview,
  onSave,
  onClose,
}: Props) {
  const [startInput, setStartInput] = useState(fmtPrecise(initialStartSec));
  const [endInput, setEndInput] = useState(fmtPrecise(initialEndSec));
  const [title, setTitle] = useState(initialTitle);
  const [category, setCategory] = useState<RecapHighlightCategory>("funny");
  const [withPad, setWithPad] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setStartInput(fmtPrecise(initialStartSec));
    setEndInput(fmtPrecise(initialEndSec));
    if (initialTitle) setTitle(initialTitle);
  }, [initialStartSec, initialEndSec, initialTitle]);

  const validation = useMemo(() => {
    const pStart = parseStrictTime(startInput);
    const pEnd = parseStrictTime(endInput);
    if (pStart.error) return { ok: false as const, error: `开始时间：${pStart.error}` };
    if (pEnd.error) return { ok: false as const, error: `结束时间：${pEnd.error}` };
    const startSec = pStart.sec!;
    const endSec = pEnd.sec!;
    if (startSec < 0 || startSec >= durationSec) {
      return { ok: false as const, error: `开始时间须在 0 ~ ${fmtPrecise(durationSec)} 之间` };
    }
    if (endSec > durationSec + 0.5) {
      return { ok: false as const, error: `结束时间不能超过录音总长 ${fmtPrecise(durationSec)}` };
    }
    const clampedEnd = Math.min(durationSec, endSec);
    if (clampedEnd <= startSec + 0.5) {
      return { ok: false as const, error: "结束时间必须比开始时间至少晚 0.5 秒" };
    }
    const selDur = Number((clampedEnd - startSec).toFixed(1));
    if (selDur > 45) {
      return { ok: false as const, error: `当前选区 ${selDur} 秒，单段手动高光最长支持 45 秒` };
    }

    const padSec = withPad ? Math.min(2, Math.max(0, (50 - selDur) / 2)) : 0;
    const finalStart = Math.max(0, Number((startSec - padSec).toFixed(1)));
    const finalEnd = Math.min(durationSec, Number((clampedEnd + padSec).toFixed(1)));
    const finalDur = Number((finalEnd - finalStart).toFixed(1));

    return {
      ok: true as const,
      startSec,
      endSec: clampedEnd,
      selDur,
      finalStart,
      finalEnd,
      finalDur,
      padSec: withPad ? 2 : 0,
    };
  }, [startInput, endInput, durationSec, withPad]);

  const nudge = (which: "start" | "end", delta: number) => {
    const parsed = parseStrictTime(which === "start" ? startInput : endInput);
    const base = parsed.sec ?? currentTimeSec;
    const next = Math.max(0, Math.min(durationSec, Number((base + delta).toFixed(1))));
    if (which === "start") setStartInput(fmtPrecise(next));
    else setEndInput(fmtPrecise(next));
  };

  const handleSave = async () => {
    if (!validation.ok || !title.trim()) return;
    onStopPreview();
    setSaving(true);
    try {
      const ok = await onSave({
        startSec: validation.startSec,
        endSec: validation.endSec,
        title: title.trim(),
        category,
        padSec: validation.padSec,
      });
      if (ok) onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rounded-xl bg-amber-500/10 border border-amber-400/35 p-3.5 space-y-3 shadow-lg shadow-amber-950/20">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-amber-200 flex items-center gap-1.5">
          <Scissors className="w-3.5 h-3.5" />
          手动剪辑高光（完整保留所选片段，绝不截断尾音）
        </span>
        <button
          type="button"
          onClick={() => {
            onStopPreview();
            onClose();
          }}
          className="text-slate-400 hover:text-white p-0.5"
          title="关闭剪辑面板 (Esc)"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
        {/* 开始时间 + ±1s 微调 */}
        <div className="space-y-1">
          <div className="flex items-center justify-between text-[11px] text-slate-400">
            <span>开始时间</span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => nudge("start", -1)}
                className="px-1.5 py-0.5 rounded bg-white/8 hover:bg-white/15 text-slate-200"
              >
                -1s
              </button>
              <button
                type="button"
                onClick={() => nudge("start", 1)}
                className="px-1.5 py-0.5 rounded bg-white/8 hover:bg-white/15 text-slate-200"
              >
                +1s
              </button>
              <button
                type="button"
                onClick={() => setStartInput(fmtPrecise(currentTimeSec))}
                className="px-1.5 py-0.5 rounded bg-sky-500/20 hover:bg-sky-500/30 text-sky-200"
              >
                取当前 (I)
              </button>
            </div>
          </div>
          <input
            type="text"
            value={startInput}
            onChange={(e) => setStartInput(e.target.value)}
            placeholder="00:10.0"
            className="w-full bg-black/35 border border-white/15 rounded-lg px-2.5 py-1.5 text-white font-mono outline-none focus:border-amber-400/60"
          />
        </div>

        {/* 结束时间 + ±1s 微调 */}
        <div className="space-y-1">
          <div className="flex items-center justify-between text-[11px] text-slate-400">
            <span>结束时间</span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => nudge("end", -1)}
                className="px-1.5 py-0.5 rounded bg-white/8 hover:bg-white/15 text-slate-200"
              >
                -1s
              </button>
              <button
                type="button"
                onClick={() => nudge("end", 1)}
                className="px-1.5 py-0.5 rounded bg-white/8 hover:bg-white/15 text-slate-200"
              >
                +1s
              </button>
              <button
                type="button"
                onClick={() => setEndInput(fmtPrecise(currentTimeSec))}
                className="px-1.5 py-0.5 rounded bg-sky-500/20 hover:bg-sky-500/30 text-sky-200"
              >
                取当前 (O)
              </button>
            </div>
          </div>
          <input
            type="text"
            value={endInput}
            onChange={(e) => setEndInput(e.target.value)}
            placeholder="00:22.0"
            className="w-full bg-black/35 border border-white/15 rounded-lg px-2.5 py-1.5 text-white font-mono outline-none focus:border-amber-400/60"
          />
        </div>
      </div>

      {/* 选区成片预览与校验提示 */}
      {validation.ok ? (
        <div className="flex items-center justify-between gap-2 flex-wrap text-[11px] bg-black/25 rounded-lg px-2.5 py-1.5 border border-white/8">
          <div className="text-slate-300 flex items-center gap-3 flex-wrap">
            <span>
              选区 <b className="text-white">{validation.selDur}s</b> · 实际成片{" "}
              <b className="text-amber-200">
                {fmtPrecise(validation.finalStart)} ~ {fmtPrecise(validation.finalEnd)} ({validation.finalDur}s)
              </b>
            </span>
            <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-300 select-none">
              <input
                type="checkbox"
                checked={withPad}
                onChange={(e) => setWithPad(e.target.checked)}
                className="accent-amber-400"
              />
              前后各留 2s 铺垫
            </label>
          </div>

          <div className="flex items-center gap-1.5">
            {previewing ? (
              <button
                type="button"
                onClick={onStopPreview}
                className="px-2 py-1 rounded-lg bg-rose-500/25 hover:bg-rose-500/35 text-rose-200 flex items-center gap-1"
              >
                <Square className="w-3 h-3 fill-current" />
                停止试听
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => onStartPreview(validation.finalStart, validation.finalEnd, false)}
                  className="px-2 py-1 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 text-sky-200 flex items-center gap-1"
                >
                  <Play className="w-3 h-3" />
                  试听成片
                </button>
                <button
                  type="button"
                  onClick={() => onStartPreview(validation.finalStart, validation.finalEnd, true)}
                  className={`px-2 py-1 rounded-lg flex items-center gap-1 ${
                    previewLoop
                      ? "bg-amber-500/30 text-amber-100"
                      : "bg-white/8 hover:bg-white/15 text-slate-300"
                  }`}
                >
                  <Repeat className="w-3 h-3" />
                  循环试听
                </button>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-1.5 text-[11px] text-rose-300 bg-rose-500/12 border border-rose-400/30 rounded-lg px-2.5 py-1.5">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span>{validation.error}</span>
        </div>
      )}

      {/* 标题输入与分类选择 */}
      <div className="space-y-2">
        <div className="relative">
          <input
            type="text"
            maxLength={40}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="给这段名场面起个骚气的标题（必填，最多 40 字）..."
            className="w-full bg-black/35 border border-white/15 rounded-lg px-2.5 py-1.5 pr-12 text-xs text-white outline-none focus:border-amber-400/60"
          />
          <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[10px] text-slate-500 font-mono">
            {title.length}/40
          </span>
        </div>

        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 flex-wrap">
            {(Object.keys(CATEGORY_META) as RecapHighlightCategory[]).map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setCategory(cat)}
                className={`text-[11px] px-2 py-0.5 rounded-full border transition-all ${
                  category === cat
                    ? CATEGORY_META[cat].color
                    : "bg-white/5 border-white/10 text-slate-400 hover:text-white"
                }`}
              >
                {CATEGORY_META[cat].label}
              </button>
            ))}
          </div>

          <button
            type="button"
            disabled={saving || !validation.ok || !title.trim()}
            onClick={handleSave}
            className="px-3.5 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-slate-950 text-xs font-semibold flex items-center gap-1.5 transition-colors"
          >
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Scissors className="w-3.5 h-3.5" />}
            保存高光
          </button>
        </div>
      </div>
    </div>
  );
}
