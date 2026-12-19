import { useState, useEffect, useMemo } from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  Loader2,
  Play,
  Repeat,
  Scissors,
  Square,
  X,
  Zap,
} from "lucide-react";
import type { RecapHighlightCategory, RecapUtterance } from "@shared/types";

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

function fmtShortClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

/** 严格时间解析：拒绝非法格式并给出明确中文提示 */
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
  /** 本场对话句子列表（用于直接在剪辑抽屉里点选起始句与结束句，告别盲填秒数！） */
  utterances?: RecapUtterance[];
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
    importToSfx?: boolean;
  }) => Promise<boolean>;
  onClose: () => void;
}

/**
 * 第一性原理重做的「点选对话式剪辑浮层」：
 * - 任意页面打开都不踢走当前视图，直接浮层呈现前后 ±45 秒真实对话句
 * - 点一下起始句、点一下结束句即可精准卡点，支持 ±0.5s / ±1s 微调与成片循环试听
 * - 支持勾选「保存并直接存入音效板」，5 秒完成剪辑→处刑队友闭环
 */
export default function RecapClipPanel({
  durationSec,
  currentTimeSec,
  initialStartSec,
  initialEndSec,
  initialTitle = "",
  utterances = [],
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
  const [alsoImportSfx, setAlsoImportSfx] = useState(false);
  const [saving, setSaving] = useState(false);

  // 分别同步起止点与标题，避免快捷键 I/O 仅调整单侧边界时覆盖用户刚输入的标题或另一侧时间
  useEffect(() => {
    setStartInput(fmtPrecise(initialStartSec));
  }, [initialStartSec]);

  useEffect(() => {
    setEndInput(fmtPrecise(initialEndSec));
  }, [initialEndSec]);

  useEffect(() => {
    setTitle(initialTitle);
  }, [initialTitle]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onStopPreview();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, onStopPreview]);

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
    if (selDur > 60) {
      return { ok: false as const, error: `当前选区 ${selDur} 秒，单段手动高光最长支持 60 秒` };
    }

    const padSec = withPad ? Math.min(1.5, Math.max(0, (65 - selDur) / 2)) : 0;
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
      padSec: withPad ? 1.5 : 0,
    };
  }, [startInput, endInput, durationSec, withPad]);

  // 列出选区中点前后 ±45 秒的真实对话句，供两步点选起止点
  const nearbyUtterances = useMemo(() => {
    const voiced = utterances.filter((u) => Boolean(u.text));
    if (voiced.length === 0) return [];
    const anchorMid = validation.ok
      ? (validation.startSec + validation.endSec) / 2
      : (initialStartSec + initialEndSec) / 2;
    const minT = Math.max(0, anchorMid - 45);
    const maxT = Math.min(durationSec, anchorMid + 45);
    return voiced.filter((u) => u.endSec >= minT && u.startSec <= maxT).slice(0, 40);
  }, [utterances, validation, initialStartSec, initialEndSec, durationSec]);

  const nudge = (which: "start" | "end", delta: number) => {
    const parsed = parseStrictTime(which === "start" ? startInput : endInput);
    const base = parsed.sec ?? currentTimeSec;
    const next = Math.max(0, Math.min(durationSec, Number((base + delta).toFixed(1))));
    if (which === "start") setStartInput(fmtPrecise(next));
    else setEndInput(fmtPrecise(next));
  };

  const applySentenceAsStart = (u: RecapUtterance) => {
    setStartInput(fmtPrecise(u.startSec));
    const curEnd = parseStrictTime(endInput).sec;
    if (curEnd === null || curEnd <= u.startSec + 0.5 || curEnd - u.startSec > 58) {
      setEndInput(fmtPrecise(Math.min(durationSec, Math.max(u.endSec, u.startSec + 10))));
    }
    if (!title.trim() && u.text) {
      setTitle(u.text.slice(0, 22));
    }
  };

  const applySentenceAsEnd = (u: RecapUtterance) => {
    setEndInput(fmtPrecise(u.endSec));
    const curStart = parseStrictTime(startInput).sec;
    if (curStart === null || curStart >= u.endSec - 0.5 || u.endSec - curStart > 58) {
      setStartInput(fmtPrecise(Math.max(0, Math.min(u.startSec, u.endSec - 12))));
    }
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
        importToSfx: alsoImportSfx,
      });
      if (ok) onClose();
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[75] bg-black/70 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onStopPreview();
          onClose();
        }
      }}
    >
      <div className="w-full max-w-2xl max-h-[90vh] flex flex-col rounded-2xl bg-slate-900 border border-amber-400/35 shadow-2xl overflow-hidden text-white">
        {/* 顶部标题栏 */}
        <div className="flex items-center justify-between gap-2 px-4 py-3 bg-amber-500/10 border-b border-white/10 shrink-0">
          <span className="text-sm font-semibold text-amber-200 flex items-center gap-2">
            <Scissors className="w-4 h-4" />
            点选对话剪辑高光
          </span>
          <button
            type="button"
            aria-label="关闭剪辑窗口"
            onClick={() => {
              onStopPreview();
              onClose();
            }}
            className="p-1.5 rounded-lg bg-white/5 hover:bg-white/15 text-slate-300 hover:text-white transition-colors"
            title="关闭 (Esc)"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* 主体滚动区 */}
        <div className="p-4 space-y-3.5 overflow-y-auto scrollbar-thin">
          {/* 上下文对话点选列表（点一下起始句、点一下结束句，5 秒精准卡点！） */}
          {nearbyUtterances.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span>附近原声对话（点击「设开头 / 设结尾」一键卡准句子边界）</span>
                <span className="font-mono text-slate-500">{nearbyUtterances.length} 句</span>
              </div>
              <div className="max-h-52 overflow-y-auto scrollbar-thin rounded-xl bg-black/35 border border-white/10 p-2 space-y-1">
                {nearbyUtterances.map((u) => {
                  const inSel =
                    validation.ok &&
                    u.endSec >= validation.startSec - 0.1 &&
                    u.startSec <= validation.endSec + 0.1;
                  return (
                    <div
                      key={u.id}
                      className={`flex items-start gap-2 rounded-lg px-2 py-1.5 text-xs transition-colors border ${
                        inSel
                          ? "bg-amber-500/16 border-amber-400/35"
                          : "bg-white/[0.02] border-transparent hover:bg-white/[0.06]"
                      }`}
                    >
                      <span className="font-mono text-[10px] text-sky-300 shrink-0 mt-0.5">
                        {fmtShortClock(u.startSec)}
                      </span>
                      <span className="font-medium text-emerald-300 shrink-0 mt-0.5">
                        {u.speaker}:
                      </span>
                      <span className="text-slate-200 flex-1 leading-snug">{u.text}</span>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => applySentenceAsStart(u)}
                          className="px-1.5 py-0.5 rounded text-[10px] bg-sky-500/20 hover:bg-sky-500/35 text-sky-200"
                          title="从这句开始剪"
                        >
                          设开头
                        </button>
                        <button
                          type="button"
                          onClick={() => applySentenceAsEnd(u)}
                          className="px-1.5 py-0.5 rounded text-[10px] bg-amber-500/20 hover:bg-amber-500/35 text-amber-200"
                          title="剪到这句结束"
                        >
                          设结尾
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* 精确时间微调 */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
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
                    onClick={() => nudge("start", -0.5)}
                    className="px-1.5 py-0.5 rounded bg-white/8 hover:bg-white/15 text-slate-200"
                  >
                    -0.5s
                  </button>
                  <button
                    type="button"
                    onClick={() => nudge("start", 0.5)}
                    className="px-1.5 py-0.5 rounded bg-white/8 hover:bg-white/15 text-slate-200"
                  >
                    +0.5s
                  </button>
                  <button
                    type="button"
                    onClick={() => setStartInput(fmtPrecise(currentTimeSec))}
                    className="px-1.5 py-0.5 rounded bg-sky-500/20 hover:bg-sky-500/30 text-sky-200"
                  >
                    取当前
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

            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span>结束时间</span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => nudge("end", -0.5)}
                    className="px-1.5 py-0.5 rounded bg-white/8 hover:bg-white/15 text-slate-200"
                  >
                    -0.5s
                  </button>
                  <button
                    type="button"
                    onClick={() => nudge("end", 0.5)}
                    className="px-1.5 py-0.5 rounded bg-white/8 hover:bg-white/15 text-slate-200"
                  >
                    +0.5s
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
                    取当前
                  </button>
                </div>
              </div>
              <input
                type="text"
                value={endInput}
                onChange={(e) => setEndInput(e.target.value)}
                placeholder="00:25.0"
                className="w-full bg-black/35 border border-white/15 rounded-lg px-2.5 py-1.5 text-white font-mono outline-none focus:border-amber-400/60"
              />
            </div>
          </div>

          {/* 试听与成片预览条 */}
          {validation.ok ? (
            <div className="flex items-center justify-between gap-2 flex-wrap text-[11px] bg-black/30 rounded-xl px-3 py-2 border border-white/8">
              <div className="text-slate-300 flex items-center gap-3 flex-wrap">
                <span>
                  成片{" "}
                  <b className="text-amber-200 font-mono">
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
                  前后各留 1.5s 呼吸缓冲
                </label>
              </div>

              <div className="flex items-center gap-1.5">
                {previewing ? (
                  <button
                    type="button"
                    onClick={onStopPreview}
                    className="px-2.5 py-1 rounded-lg bg-rose-500/25 hover:bg-rose-500/35 text-rose-200 flex items-center gap-1"
                  >
                    <Square className="w-3 h-3 fill-current" />
                    停止试听
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => onStartPreview(validation.finalStart, validation.finalEnd, false)}
                      className="px-2.5 py-1 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 text-sky-200 flex items-center gap-1"
                    >
                      <Play className="w-3 h-3" />
                      试听成片
                    </button>
                    <button
                      type="button"
                      onClick={() => onStartPreview(validation.finalStart, validation.finalEnd, true)}
                      className={`px-2.5 py-1 rounded-lg flex items-center gap-1 ${
                        previewLoop
                          ? "bg-amber-500/30 text-amber-100"
                          : "bg-white/8 hover:bg-white/15 text-slate-300"
                      }`}
                    >
                      <Repeat className="w-3 h-3" />
                      循环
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

          {/* 标题、分类与一键存音效板 */}
          <div className="space-y-2.5">
            <div className="relative">
              <input
                type="text"
                maxLength={40}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="给这段名场面起个好玩的标题（必填，最多 40 字）..."
                className="w-full bg-black/35 border border-white/15 rounded-xl px-3 py-2 pr-12 text-xs text-white outline-none focus:border-amber-400/60"
              />
              <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[10px] text-slate-500 font-mono">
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
                    className={`text-[11px] px-2.5 py-1 rounded-full border transition-all ${
                      category === cat
                        ? CATEGORY_META[cat].color
                        : "bg-white/5 border-white/10 text-slate-400 hover:text-white"
                    }`}
                  >
                    {CATEGORY_META[cat].label}
                  </button>
                ))}
              </div>

              <label className="inline-flex items-center gap-1.5 text-xs text-purple-200 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={alsoImportSfx}
                  onChange={(e) => setAlsoImportSfx(e.target.checked)}
                  className="accent-purple-400"
                />
                <Zap className="w-3.5 h-3.5 text-purple-300" />
                保存后直接存入音效板
              </label>
            </div>
          </div>
        </div>

        {/* 底部保存栏 */}
        <div className="flex items-center justify-end gap-2 px-4 py-3 bg-black/25 border-t border-white/10 shrink-0">
          <button
            type="button"
            onClick={() => {
              onStopPreview();
              onClose();
            }}
            className="px-3.5 py-1.5 rounded-xl bg-white/6 hover:bg-white/12 text-slate-300 text-xs"
          >
            取消
          </button>
          <button
            type="button"
            disabled={saving || !validation.ok || !title.trim()}
            onClick={handleSave}
            className="px-4 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-slate-950 text-xs font-semibold flex items-center gap-1.5 transition-colors"
          >
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Scissors className="w-3.5 h-3.5" />}
            {alsoImportSfx ? "保存并存入音效板" : "保存高光"}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
