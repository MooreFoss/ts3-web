import { useState, useMemo, useRef, useEffect } from "react";
import {
  Activity,
  AudioLines,
  Calendar,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Crown,
  Download,
  Edit3,
  Flame,
  Hash,
  ImageDown,
  Layers,
  Loader2,
  Mic,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Scissors,
  Sparkles,
  Square,
  Star,
  Trash2,
  Users,
  Volume2,
  Zap,
} from "lucide-react";
import type {
  ChannelInfo,
  DailyRecapReport,
  RecapHighlight,
  RecapHighlightCategory,
  RecapLiveStatus,
  RecapSessionDetail,
  RecapSessionListItem,
} from "@shared/types";
import * as api from "@/lib/api";
import { exportRecapPosterPng } from "@/lib/recap-poster";
import GlassSelect from "@/components/GlassSelect";
import RecapTimelineChart from "@/components/RecapTimelineChart";

interface Props {
  status: RecapLiveStatus;
  sessions: RecapSessionListItem[];
  dailyReports: DailyRecapReport[];
  selectedId: string | null;
  detail: RecapSessionDetail | null;
  loadingList: boolean;
  loadingDetail: boolean;
  generatingDay: string | null;
  channels: ChannelInfo[];
  preferredChannelId?: string | null;
  onSelectSession: (id: string) => void;
  onStartRecording: (channelId?: string) => void;
  onStopRecording: () => void;
  onTriggerAnalyze: (id: string) => void;
  onToggleStar: (id: string, nextStarred: boolean) => void;
  onRenameSession: (id: string, title: string) => void;
  onDeleteSession: (id: string) => void;
  onImportHighlightToSfx: (sessionId: string, highlightId: string) => void;
  onGenerateDaily: (dayKey: string) => Promise<DailyRecapReport | null>;
  onJumpToSettings: () => void;
}

function fmtDur(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function fmtBytes(bytes: number): string {
  if (!bytes) return "0 KB";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const CATEGORY_META: Record<
  RecapHighlightCategory,
  { label: string; color: string }
> = {
  funny: { label: "😂 爆笑", color: "bg-amber-500/20 text-amber-200 border-amber-400/30" },
  rage: { label: "🔥 红温破防", color: "bg-rose-500/20 text-rose-200 border-rose-400/30" },
  quote: { label: "💬 名人金句", color: "bg-sky-500/20 text-sky-200 border-sky-400/30" },
  chaos: { label: "💥 团战叠麦", color: "bg-purple-500/20 text-purple-200 border-purple-400/30" },
  moment: { label: "✨ 名场面", color: "bg-emerald-500/20 text-emerald-200 border-emerald-400/30" },
};

const WORD_PALETTE = [
  "bg-sky-500/15 text-sky-200 border-sky-400/25",
  "bg-emerald-500/15 text-emerald-200 border-emerald-400/25",
  "bg-amber-500/15 text-amber-200 border-amber-400/25",
  "bg-rose-500/15 text-rose-200 border-rose-400/25",
  "bg-purple-500/15 text-purple-200 border-purple-400/25",
  "bg-indigo-500/15 text-indigo-200 border-indigo-400/25",
];

export default function RecapTab({
  status,
  sessions,
  dailyReports,
  selectedId,
  detail,
  loadingList,
  loadingDetail,
  generatingDay,
  channels,
  preferredChannelId,
  onSelectSession,
  onStartRecording,
  onStopRecording,
  onTriggerAnalyze,
  onToggleStar,
  onRenameSession,
  onDeleteSession,
  onImportHighlightToSfx,
  onGenerateDaily,
  onJumpToSettings,
}: Props) {
  const [targetChannelId, setTargetChannelId] = useState<string>("");
  const [viewDailyKey, setViewDailyKey] = useState<string | null>(null);
  const [wordFilterSpeaker, setWordFilterSpeaker] = useState<string>("__all__");
  const [showTranscript, setShowTranscript] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [audioCurrentTime, setAudioCurrentTime] = useState(0);
  const [playingHighlightId, setPlayingHighlightId] = useState<string | null>(null);
  const [importingSfxId, setImportingSfxId] = useState<string | null>(null);

  const mainAudioRef = useRef<HTMLAudioElement | null>(null);
  const hlAudioRef = useRef<HTMLAudioElement | null>(null);

  // 自动选择默认录制频道（优先当前语音频道，否则第一个频道）
  useEffect(() => {
    if (targetChannelId) return;
    if (preferredChannelId && channels.some((c) => c.cid === preferredChannelId)) {
      setTargetChannelId(preferredChannelId);
    } else if (channels.length > 0) {
      setTargetChannelId(channels[0].cid);
    }
  }, [channels, preferredChannelId, targetChannelId]);

  // 切换场次时重置局部状态
  useEffect(() => {
    setWordFilterSpeaker("__all__");
    setShowTranscript(false);
    setEditingTitle(false);
    setAudioCurrentTime(0);
    setPlayingHighlightId(null);
    if (hlAudioRef.current) {
      hlAudioRef.current.pause();
    }
  }, [selectedId]);

  // 按“开黑日 (YYYY-MM-DD)”分组历史场次
  const groupedDays = useMemo(() => {
    const map = new Map<string, RecapSessionListItem[]>();
    for (const s of sessions) {
      const list = map.get(s.dayKey) || [];
      list.push(s);
      map.set(s.dayKey, list);
    }
    return Array.from(map.entries()).sort((a, b) => b[0].localeCompare(a[0]));
  }, [sessions]);

  const dailyReportMap = useMemo(() => {
    const m = new Map<string, DailyRecapReport>();
    for (const r of dailyReports) m.set(r.dayKey, r);
    return m;
  }, [dailyReports]);

  const activeDailyReport = viewDailyKey ? dailyReportMap.get(viewDailyKey) || null : null;

  const channelOptions = useMemo(
    () =>
      channels.map((ch) => ({
        value: ch.cid,
        label: ch.name,
      })),
    [channels]
  );

  const seekFullAudio = (sec: number) => {
    const el = mainAudioRef.current;
    if (!el) return;
    if (hlAudioRef.current) {
      hlAudioRef.current.pause();
      setPlayingHighlightId(null);
    }
    el.currentTime = Math.max(0, sec);
    el.play().catch(() => {});
  };

  const togglePlayHighlight = (sessionId: string, hl: RecapHighlight) => {
    const el = hlAudioRef.current;
    if (!el) return;
    if (playingHighlightId === hl.id && !el.paused) {
      el.pause();
      setPlayingHighlightId(null);
      return;
    }
    if (mainAudioRef.current && !mainAudioRef.current.paused) {
      mainAudioRef.current.pause();
    }
    el.src = api.getRecapHighlightAudioUrl(sessionId, hl.id);
    setPlayingHighlightId(hl.id);
    el.play().catch(() => setPlayingHighlightId(null));
  };

  const handleImportSfx = async (sessionId: string, hlId: string) => {
    setImportingSfxId(hlId);
    try {
      await onImportHighlightToSfx(sessionId, hlId);
    } finally {
      setImportingSfxId(null);
    }
  };

  const handleGenerateDailyClick = async (dayKey: string) => {
    const report = await onGenerateDaily(dayKey);
    if (report) setViewDailyKey(dayKey);
  };

  // 实时电平条百分比
  const liveLevelPct = Math.max(0, Math.min(100, ((status.currentDb + 60) / 60) * 100));

  // 预估本次手动分析的大致输入 Token（仅作参考提示）
  const estimatedAudioTokens = detail
    ? Math.round(Math.max(5, detail.effectiveSpeechSec || detail.durationSec) * 20)
    : 0;

  return (
    <div className="p-4 sm:p-5 space-y-5">
      {/* 隐藏的高光播放器实例 */}
      <audio
        ref={hlAudioRef}
        onEnded={() => setPlayingHighlightId(null)}
        onError={() => setPlayingHighlightId(null)}
        className="hidden"
      />

      {/* ==================== 1. 顶部手动录制控制台 ==================== */}
      <div
        className={`rounded-2xl border p-4 transition-all ${
          status.recording
            ? "bg-gradient-to-r from-rose-500/15 via-slate-900/60 to-amber-500/10 border-rose-400/35 shadow-lg shadow-rose-950/30"
            : "bg-white/[0.04] border-white/10"
        }`}
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div
              className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                status.recording
                  ? "bg-rose-500/25 text-rose-300 ring-2 ring-rose-400/30"
                  : "bg-sky-500/15 text-sky-300"
              }`}
            >
              {status.recording ? (
                <Radio className="w-5 h-5 animate-pulse" />
              ) : (
                <AudioLines className="w-5 h-5" />
              )}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-sm font-semibold text-white">
                  {status.recording ? "正在记录频道语音" : "开黑语音记录员"}
                </h3>
                {status.recording && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-mono bg-rose-500/25 text-rose-200 border border-rose-400/30">
                    <span className="w-1.5 h-1.5 rounded-full bg-rose-400 animate-ping" />
                    REC {fmtDur(status.elapsedSec)}
                  </span>
                )}
                {!status.aiConfigured && (
                  <button
                    type="button"
                    onClick={onJumpToSettings}
                    className="text-[11px] px-2 py-0.5 rounded-full bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-400/30 transition-colors"
                  >
                    未配置 AI Key（点击前往设置）
                  </button>
                )}
              </div>
              <p className="text-xs text-slate-400 mt-0.5 truncate">
                {status.recording
                  ? `频道「${status.channelName}」 · 已捕捉 ${status.utteranceCount} 段发言 · 峰值 ${status.peakDb} dB · 自动过滤音乐 Bot`
                  : "手动开启后记录员进入指定频道静默旁听，停录自动保存完整录音与免费声学统计，再按需手动触发 AI 战报与高光剪辑"}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {!status.recording && (
              <div className="w-44">
                <GlassSelect
                  size="sm"
                  accent="blue"
                  value={targetChannelId}
                  options={channelOptions}
                  placeholder="选择录制频道"
                  icon={<Hash className="w-3.5 h-3.5 text-sky-300" />}
                  onChange={setTargetChannelId}
                />
              </div>
            )}

            {status.recording ? (
              <button
                type="button"
                disabled={status.stopping}
                onClick={onStopRecording}
                className="px-3.5 py-2 rounded-xl bg-rose-500 hover:bg-rose-400 disabled:opacity-50 text-white text-xs font-medium flex items-center gap-1.5 shadow-lg shadow-rose-900/40 transition-all"
              >
                {status.stopping ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Square className="w-3.5 h-3.5 fill-current" />
                )}
                {status.stopping ? "正在封装录音..." : "停止并保存录音"}
              </button>
            ) : (
              <button
                type="button"
                disabled={status.starting || !targetChannelId}
                onClick={() => onStartRecording(targetChannelId || undefined)}
                className="px-3.5 py-2 rounded-xl bg-gradient-to-r from-sky-500 to-blue-600 hover:from-sky-400 hover:to-blue-500 disabled:opacity-50 text-white text-xs font-medium flex items-center gap-1.5 shadow-lg shadow-blue-950/40 transition-all"
              >
                {status.starting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Mic className="w-3.5 h-3.5" />
                )}
                {status.starting ? "正在进入频道..." : "开始记录"}
              </button>
            )}
          </div>
        </div>

        {/* 录制中实时声学电平与当前说话人胶囊 */}
        {status.recording && (
          <div className="mt-3 pt-3 border-t border-white/10 flex flex-col sm:flex-row sm:items-center gap-3">
            <div className="flex items-center gap-2 flex-1 min-w-0">
              <Volume2 className="w-3.5 h-3.5 text-rose-300 shrink-0" />
              <div className="flex-1 h-2 rounded-full bg-black/40 overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-150 ${
                    status.currentDb > -6
                      ? "bg-gradient-to-r from-amber-400 to-rose-500"
                      : "bg-gradient-to-r from-emerald-400 to-sky-400"
                  }`}
                  style={{ width: `${liveLevelPct}%` }}
                />
              </div>
              <span className="text-[11px] font-mono text-slate-300 w-14 text-right">
                {status.currentDb > -85 ? `${status.currentDb}dB` : "静音"}
              </span>
            </div>
            <div className="flex items-center gap-1.5 flex-wrap">
              {status.activeSpeakers.length > 0 ? (
                status.activeSpeakers.map((sp) => (
                  <span
                    key={sp}
                    className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-200 border border-emerald-400/30"
                  >
                    🎙 {sp}
                  </span>
                ))
              ) : (
                <span className="text-[11px] text-slate-500">当前无人说话...</span>
              )}
            </div>
          </div>
        )}
      </div>

      {/* ==================== 2. 历史日期与场次导航条 ==================== */}
      {groupedDays.length === 0 ? (
        <div className="rounded-2xl bg-white/[0.03] border border-dashed border-white/10 py-14 px-6 text-center space-y-2">
          <AudioLines className="w-9 h-9 text-slate-500 mx-auto" />
          <p className="text-sm text-slate-300 font-medium">还没有任何开黑记录</p>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            点击上方「开始记录」让记录员进入开黑频道，结束后会立即保存完整录音与分贝/时长统计，并可按需手动生成 AI 原声战报与高光名场面剪辑。
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {/* 按日分组紧凑选择区 */}
          <div className="space-y-2">
            {groupedDays.map(([dayKey, daySessions]) => {
              const hasDaily = dailyReportMap.has(dayKey);
              const isViewingThisDay = viewDailyKey === dayKey;
              return (
                <div
                  key={dayKey}
                  className="rounded-xl bg-white/[0.03] border border-white/8 p-2.5 space-y-2"
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2 text-xs font-medium text-slate-200">
                      <Calendar className="w-3.5 h-3.5 text-sky-300" />
                      <span>{dayKey} 开黑日</span>
                      <span className="text-[10px] text-slate-500">
                        ({daySessions.length} 场 · 凌晨 5 点切分)
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {hasDaily && (
                        <button
                          type="button"
                          onClick={() => setViewDailyKey(isViewingThisDay ? null : dayKey)}
                          className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors flex items-center gap-1 ${
                            isViewingThisDay
                              ? "bg-amber-500/25 text-amber-200 border border-amber-400/40"
                              : "bg-white/5 hover:bg-white/10 text-amber-200/90 border border-white/10"
                          }`}
                        >
                          <Layers className="w-3 h-3" />
                          {isViewingThisDay ? "返回单场详情" : "查看当日总战报"}
                        </button>
                      )}
                      {daySessions.length >= 1 && (
                        <button
                          type="button"
                          disabled={generatingDay === dayKey || !status.aiConfigured}
                          onClick={() => handleGenerateDailyClick(dayKey)}
                          className="px-2.5 py-1 rounded-lg text-[11px] bg-sky-500/15 hover:bg-sky-500/25 disabled:opacity-40 text-sky-200 border border-sky-400/25 transition-colors flex items-center gap-1"
                        >
                          {generatingDay === dayKey ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Sparkles className="w-3 h-3" />
                          )}
                          {hasDaily ? "刷新当日合并总结" : "合并生成当日总战报"}
                        </button>
                      )}
                    </div>
                  </div>

                  {/* 当天各场次卡片 */}
                  <div className="flex items-center gap-2 overflow-x-auto pb-0.5 scrollbar-thin">
                    {daySessions.map((s) => {
                      const active = !viewDailyKey && selectedId === s.id;
                      return (
                        <button
                          key={s.id}
                          type="button"
                          onClick={() => {
                            setViewDailyKey(null);
                            onSelectSession(s.id);
                          }}
                          className={`shrink-0 text-left px-3 py-2 rounded-xl border transition-all min-w-[210px] max-w-[270px] ${
                            active
                              ? "bg-sky-500/18 border-sky-400/45 shadow-sm"
                              : "bg-black/20 hover:bg-white/[0.06] border-white/8"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-medium text-white truncate">
                              {s.starred && <span className="text-amber-300 mr-1">★</span>}
                              {s.headline || s.title}
                            </span>
                            {s.aiStatus === "done" && (
                              <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300">
                                已分析
                              </span>
                            )}
                            {s.aiStatus === "analyzing" && (
                              <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-200 flex items-center gap-1">
                                <Loader2 className="w-2.5 h-2.5 animate-spin" />
                                {s.aiProgress}%
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-2 text-[10px] text-slate-400 mt-1">
                            <span>{fmtDur(s.durationSec)}</span>
                            <span>·</span>
                            <span>{s.speakerCount} 人</span>
                            {s.highlightCount > 0 && (
                              <>
                                <span>·</span>
                                <span className="text-amber-300">{s.highlightCount} 高光</span>
                              </>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>

          {/* ==================== 3A. 当日合并总战报视图 ==================== */}
          {activeDailyReport && (
            <DailyReportView
              report={activeDailyReport}
              onBack={() => setViewDailyKey(null)}
              onJumpSession={(sid) => {
                setViewDailyKey(null);
                onSelectSession(sid);
              }}
            />
          )}

          {/* ==================== 3B. 单场详情工作区 ==================== */}
          {!activeDailyReport && (
            <>
              {(loadingDetail || loadingList) && !detail ? (
                <div className="py-12 flex items-center justify-center gap-2 text-xs text-slate-400">
                  <Loader2 className="w-4 h-4 animate-spin text-sky-400" />
                  正在加载场次详情...
                </div>
              ) : detail ? (
                <div className="space-y-4">
                  {/* 顶栏信息与操作 */}
                  <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-4">
                    <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-1">
                        {editingTitle ? (
                          <div className="flex items-center gap-2">
                            <input
                              type="text"
                              value={titleDraft}
                              onChange={(e) => setTitleDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" && titleDraft.trim()) {
                                  onRenameSession(detail.id, titleDraft.trim());
                                  setEditingTitle(false);
                                } else if (e.key === "Escape") {
                                  setEditingTitle(false);
                                }
                              }}
                              autoFocus
                              className="flex-1 bg-black/40 border border-sky-400/50 rounded-lg px-2.5 py-1 text-sm text-white outline-none"
                            />
                            <button
                              type="button"
                              onClick={() => {
                                if (titleDraft.trim()) {
                                  onRenameSession(detail.id, titleDraft.trim());
                                }
                                setEditingTitle(false);
                              }}
                              className="px-2.5 py-1 rounded-lg bg-sky-500 text-white text-xs"
                            >
                              保存
                            </button>
                          </div>
                        ) : (
                          <div className="flex items-center gap-2 flex-wrap">
                            <h3 className="text-base font-bold text-white">
                              {detail.aiReport?.headline || detail.title}
                            </h3>
                            {detail.aiReport?.overallMood && (
                              <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-200 border border-emerald-400/30">
                                {detail.aiReport.overallMood}
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                setTitleDraft(detail.title);
                                setEditingTitle(true);
                              }}
                              className="text-slate-400 hover:text-white p-1"
                              title="重命名场次"
                            >
                              <Edit3 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        )}
                        <div className="flex items-center gap-3 flex-wrap text-xs text-slate-400">
                          <span className="flex items-center gap-1">
                            <Hash className="w-3 h-3" /> {detail.channelName}
                          </span>
                          <span className="flex items-center gap-1">
                            <Clock className="w-3 h-3" />
                            {new Date(detail.startedAt).toLocaleString("zh-CN", {
                              month: "2-digit",
                              day: "2-digit",
                              hour: "2-digit",
                              minute: "2-digit",
                              hour12: false,
                            })}{" "}
                            · 总长 {fmtDur(detail.durationSec)}（有效人声 {fmtDur(detail.effectiveSpeechSec)}）
                          </span>
                          <span className="flex items-center gap-1">
                            <Users className="w-3 h-3" /> {detail.speakerCount} 位成员
                          </span>
                          {detail.audioAvailable && (
                            <span className="text-slate-500">录音 {fmtBytes(detail.audioSize)}</span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
                        <button
                          type="button"
                          onClick={() => onToggleStar(detail.id, !detail.starred)}
                          className={`px-2.5 py-1.5 rounded-xl text-xs border transition-colors flex items-center gap-1 ${
                            detail.starred
                              ? "bg-amber-500/20 border-amber-400/40 text-amber-200"
                              : "bg-white/5 hover:bg-white/10 border-white/10 text-slate-300"
                          }`}
                          title="星标锁定后不会随自动清理删除完整录音"
                        >
                          <Star className={`w-3.5 h-3.5 ${detail.starred ? "fill-current" : ""}`} />
                          {detail.starred ? "永久锁定" : "星标"}
                        </button>
                        <button
                          type="button"
                          onClick={() => exportRecapPosterPng({ kind: "session", data: detail })}
                          className="px-2.5 py-1.5 rounded-xl text-xs bg-white/5 hover:bg-white/10 border border-white/10 text-slate-200 flex items-center gap-1 transition-colors"
                          title="导出高清 PNG 分享长图发群里"
                        >
                          <ImageDown className="w-3.5 h-3.5 text-sky-300" />
                          导出长图
                        </button>
                        {detail.audioAvailable && (
                          <a
                            href={api.getRecapSessionAudioUrl(detail.id, true)}
                            className="px-2.5 py-1.5 rounded-xl text-xs bg-white/5 hover:bg-white/10 border border-white/10 text-slate-200 flex items-center gap-1 transition-colors"
                          >
                            <Download className="w-3.5 h-3.5 text-emerald-300" />
                            完整录音
                          </a>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            if (window.confirm(`确定删除「${detail.title}」及其完整录音与高光吗？`)) {
                              onDeleteSession(detail.id);
                            }
                          }}
                          className="p-1.5 rounded-xl bg-white/5 hover:bg-rose-500/20 border border-white/10 hover:border-rose-400/30 text-slate-400 hover:text-rose-200 transition-colors"
                          title="删除该场次"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* 完整录音播放器 + 交互式分贝心电图 */}
                    {detail.audioAvailable ? (
                      <div className="space-y-3">
                        <audio
                          ref={mainAudioRef}
                          controls
                          preload="metadata"
                          src={api.getRecapSessionAudioUrl(detail.id)}
                          onTimeUpdate={(e) => setAudioCurrentTime(e.currentTarget.currentTime)}
                          className="w-full h-10 rounded-xl accent-sky-400"
                        />
                        <RecapTimelineChart
                          timeline={detail.timeline}
                          durationSec={detail.durationSec}
                          currentTimeSec={audioCurrentTime}
                          highlights={detail.highlights}
                          songMarks={detail.songMarks}
                          onSeek={seekFullAudio}
                        />
                      </div>
                    ) : (
                      <div className="text-xs text-slate-500 bg-black/25 rounded-xl px-3 py-2.5 border border-white/5">
                        该场次完整录音文件已过期清理，以下保留历史战报与声学数据。
                      </div>
                    )}

                    {/* 手动触发 AI 原声分析与高光剪辑控制栏 */}
                    <div className="rounded-xl bg-gradient-to-r from-indigo-500/12 via-sky-500/10 to-purple-500/12 border border-sky-400/20 p-3.5">
                      {detail.aiStatus === "analyzing" ? (
                        <div className="space-y-2">
                          <div className="flex items-center justify-between text-xs">
                            <span className="text-sky-200 font-medium flex items-center gap-2">
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              {detail.aiStage || "正在进行原声多模态分析..."}
                            </span>
                            <span className="font-mono text-sky-300">{detail.aiProgress}%</span>
                          </div>
                          <div className="h-1.5 rounded-full bg-black/40 overflow-hidden">
                            <div
                              className="h-full rounded-full bg-gradient-to-r from-sky-400 via-indigo-400 to-purple-400 transition-all duration-300"
                              style={{ width: `${Math.max(5, detail.aiProgress)}%` }}
                            />
                          </div>
                        </div>
                      ) : (
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                          <div className="space-y-0.5 text-xs">
                            <div className="font-medium text-white flex items-center gap-1.5">
                              <Sparkles className="w-3.5 h-3.5 text-amber-300" />
                              {detail.aiReport
                                ? `已由 ${detail.aiReport.audioModel} 原声生成战报与 ${detail.highlights.length} 段高光`
                                : "手动触发 AI 原声多模态分析 & 自动剪辑高光"}
                            </div>
                            <p className="text-[11px] text-slate-400">
                              {detail.aiReport
                                ? `本次消耗 ${detail.aiReport.tokenUsage.totalTokens.toLocaleString()} tokens（有效人声 ${detail.aiReport.tokenUsage.effectiveAudioSec}s，分 ${detail.aiReport.tokenUsage.audioBatches} 批原声直听）`
                                : detail.aiStatus === "error"
                                ? `上次分析失败：${detail.aiError}`
                                : `将自动剔除静音后原生听音分析（约 ${fmtDur(detail.effectiveSpeechSec)} 有效人声，预估音频输入 ~${estimatedAudioTokens.toLocaleString()} tokens）`}
                            </p>
                          </div>

                          <div className="flex items-center gap-2 shrink-0">
                            {!status.aiConfigured ? (
                              <button
                                type="button"
                                onClick={onJumpToSettings}
                                className="px-3 py-1.5 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/35 text-amber-200 text-xs font-medium transition-colors"
                              >
                                先去配置 AI 接口
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={!detail.audioAvailable}
                                onClick={() => onTriggerAnalyze(detail.id)}
                                className="px-3.5 py-2 rounded-xl bg-gradient-to-r from-indigo-500 to-sky-500 hover:from-indigo-400 hover:to-sky-400 disabled:opacity-40 text-white text-xs font-medium flex items-center gap-1.5 shadow-lg shadow-indigo-950/40 transition-all"
                              >
                                {detail.aiReport ? (
                                  <RefreshCw className="w-3.5 h-3.5" />
                                ) : (
                                  <Sparkles className="w-3.5 h-3.5" />
                                )}
                                {detail.aiReport ? "重新分析并剪辑高光" : "开始 AI 原声分析 & 剪辑高光"}
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* ==================== AI 战报主体（若已生成） ==================== */}
                  {detail.aiReport && (
                    <>
                      {/* 综述 & MVP */}
                      <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-3">
                        {detail.aiReport.subtitle && (
                          <p className="text-xs text-sky-300 font-medium">{detail.aiReport.subtitle}</p>
                        )}
                        <p className="text-sm text-slate-200 leading-relaxed whitespace-pre-line">
                          {detail.aiReport.summary}
                        </p>

                        {detail.aiReport.mvp && (
                          <div className="rounded-xl bg-gradient-to-r from-amber-500/15 via-orange-500/10 to-rose-500/15 border border-amber-400/30 p-3 flex items-start gap-3">
                            <Crown className="w-5 h-5 text-amber-300 shrink-0 mt-0.5" />
                            <div className="text-xs space-y-0.5">
                              <div className="text-amber-200 font-semibold">
                                本场 MVP：{detail.aiReport.mvp.speaker} ·「{detail.aiReport.mvp.title}」
                              </div>
                              <p className="text-amber-100/80">{detail.aiReport.mvp.reason}</p>
                            </div>
                          </div>
                        )}

                        {/* 大事件时间线（点击直跳录音） */}
                        {detail.aiReport.events.length > 0 && (
                          <div className="pt-2 space-y-2">
                            <div className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
                              <Activity className="w-3.5 h-3.5 text-sky-300" />
                              本场大事件时间线
                            </div>
                            <div className="space-y-1.5">
                              {detail.aiReport.events.map((ev, idx) => (
                                <button
                                  key={`${ev.offsetSec}-${idx}`}
                                  type="button"
                                  onClick={() => seekFullAudio(ev.offsetSec)}
                                  className="w-full text-left flex items-start gap-2.5 p-2 rounded-xl bg-black/20 hover:bg-white/[0.07] border border-white/5 transition-colors group"
                                >
                                  <span className="shrink-0 font-mono text-[11px] px-2 py-0.5 rounded bg-sky-500/15 text-sky-300 group-hover:bg-sky-500/25">
                                    {ev.timeLabel}
                                  </span>
                                  <div className="min-w-0 flex-1 text-xs">
                                    <div className="flex items-center gap-2 flex-wrap">
                                      <span className="font-medium text-white">{ev.title}</span>
                                      {ev.mood && (
                                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-white/8 text-slate-300">
                                          {ev.mood}
                                        </span>
                                      )}
                                    </div>
                                    <p className="text-slate-400 text-[11px] mt-0.5">{ev.description}</p>
                                  </div>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>

                      {/* 高光名场面剪辑卡片墙 */}
                      {detail.highlights.length > 0 && (
                        <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-3">
                          <div className="flex items-center justify-between">
                            <h4 className="text-sm font-semibold text-white flex items-center gap-2">
                              <Scissors className="w-4 h-4 text-amber-300" />
                              高光名场面剪辑 ({detail.highlights.length})
                            </h4>
                            <span className="text-[11px] text-slate-400">
                              可一键存入音效板，下次开黑直接在 TS3 频道公开处刑
                            </span>
                          </div>
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                            {detail.highlights.map((hl) => {
                              const cat = CATEGORY_META[hl.category] || CATEGORY_META.moment;
                              const isPlaying = playingHighlightId === hl.id;
                              return (
                                <div
                                  key={hl.id}
                                  className="rounded-xl bg-black/25 border border-white/10 p-3 space-y-2.5 flex flex-col justify-between"
                                >
                                  <div className="space-y-1.5">
                                    <div className="flex items-center justify-between gap-2">
                                      <span className={`text-[10px] px-2 py-0.5 rounded-full border ${cat.color}`}>
                                        {cat.label}
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() => seekFullAudio(hl.startSec)}
                                        className="text-[10px] font-mono text-slate-400 hover:text-sky-300"
                                        title="在完整录音中定位这段"
                                      >
                                        {fmtDur(hl.startSec)} - {fmtDur(hl.endSec)} ({Math.round(hl.durationSec)}s)
                                      </button>
                                    </div>
                                    <div className="text-sm font-semibold text-white">{hl.title}</div>
                                    <p className="text-xs text-slate-400 leading-relaxed">{hl.reason}</p>
                                    {hl.speakers.length > 0 && (
                                      <div className="flex items-center gap-1 flex-wrap">
                                        {hl.speakers.map((sp) => (
                                          <span
                                            key={sp}
                                            className="text-[10px] px-1.5 py-0.5 rounded bg-white/6 text-slate-300"
                                          >
                                            {sp}
                                          </span>
                                        ))}
                                      </div>
                                    )}
                                  </div>

                                  <div className="flex items-center gap-1.5 pt-1 border-t border-white/8">
                                    <button
                                      type="button"
                                      onClick={() => togglePlayHighlight(detail.id, hl)}
                                      className={`px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1 transition-colors ${
                                        isPlaying
                                          ? "bg-amber-500 text-slate-950"
                                          : "bg-white/10 hover:bg-white/15 text-white"
                                      }`}
                                    >
                                      {isPlaying ? (
                                        <Pause className="w-3.5 h-3.5" />
                                      ) : (
                                        <Play className="w-3.5 h-3.5" />
                                      )}
                                      {isPlaying ? "暂停" : "试听"}
                                    </button>
                                    <a
                                      href={api.getRecapHighlightAudioUrl(detail.id, hl.id, true)}
                                      className="px-2.5 py-1.5 rounded-lg text-xs bg-white/5 hover:bg-white/10 text-slate-300 flex items-center gap-1 transition-colors"
                                    >
                                      <Download className="w-3.5 h-3.5" />
                                      下载
                                    </a>
                                    <button
                                      type="button"
                                      disabled={Boolean(hl.importedSfxId) || importingSfxId === hl.id}
                                      onClick={() => handleImportSfx(detail.id, hl.id)}
                                      className={`ml-auto px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1 transition-colors ${
                                        hl.importedSfxId
                                          ? "bg-emerald-500/20 text-emerald-300 border border-emerald-400/30"
                                          : "bg-purple-500/20 hover:bg-purple-500/30 text-purple-200 border border-purple-400/30"
                                      }`}
                                    >
                                      {importingSfxId === hl.id ? (
                                        <Loader2 className="w-3 h-3 animate-spin" />
                                      ) : hl.importedSfxId ? (
                                        <Check className="w-3 h-3" />
                                      ) : (
                                        <Zap className="w-3 h-3" />
                                      )}
                                      {hl.importedSfxId ? "已存音效板" : "存入音效板"}
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {/* 个人战报画像卡片 */}
                      {detail.aiReport.personas.length > 0 && (
                        <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-3">
                          <h4 className="text-sm font-semibold text-white">🎭 成员战报画像</h4>
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                            {detail.aiReport.personas.map((p) => {
                              const stat = detail.speakerStats.find((s) => s.speaker === p.speaker);
                              return (
                                <div
                                  key={p.speaker}
                                  className="rounded-xl bg-black/25 border border-white/10 p-3.5 space-y-2"
                                >
                                  <div className="flex items-start justify-between gap-2">
                                    <div>
                                      <div className="text-sm font-bold text-white flex items-center gap-1.5">
                                        <span>{p.badge || "🎮"}</span>
                                        <span>{p.speaker}</span>
                                      </div>
                                      <div className="text-xs text-sky-300 font-medium mt-0.5">
                                        「{p.title}」
                                      </div>
                                    </div>
                                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-white/8 text-slate-300 shrink-0">
                                      {p.mood}
                                    </span>
                                  </div>

                                  {stat && (
                                    <div className="flex items-center gap-2 flex-wrap text-[10px] text-slate-400">
                                      <span>发言 {fmtDur(stat.speakingSec)} ({stat.speakingRatio}%)</span>
                                      <span>·</span>
                                      <span>峰值 {stat.peakDb}dB</span>
                                      {stat.clippingCount > 0 && (
                                        <span className="text-rose-300">🔥 爆麦 {stat.clippingCount} 次</span>
                                      )}
                                    </div>
                                  )}

                                  {p.bestQuote && (
                                    <div className="text-xs text-amber-200/95 bg-amber-500/10 border border-amber-400/20 rounded-lg px-2.5 py-1.5 italic">
                                      “{p.bestQuote}”
                                    </div>
                                  )}

                                  <p className="text-xs text-slate-300 leading-relaxed">{p.roast}</p>

                                  {p.catchphrases.length > 0 && (
                                    <div className="flex items-center gap-1 flex-wrap pt-0.5">
                                      <span className="text-[10px] text-slate-500">口头禅:</span>
                                      {p.catchphrases.map((c) => (
                                        <span
                                          key={c}
                                          className="text-[10px] px-1.5 py-0.5 rounded bg-white/6 text-slate-300"
                                        >
                                          #{c}
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {/* 词云区（支持切换全频道或个人词云） */}
                      {detail.aiReport.wordCloud.length > 0 && (
                        <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-3">
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <h4 className="text-sm font-semibold text-white">☁️ 高频词云 & 新梗</h4>
                            <div className="flex items-center gap-1 flex-wrap">
                              <button
                                type="button"
                                onClick={() => setWordFilterSpeaker("__all__")}
                                className={`text-[11px] px-2 py-0.5 rounded-lg transition-colors ${
                                  wordFilterSpeaker === "__all__"
                                    ? "bg-sky-500/25 text-sky-200 border border-sky-400/35"
                                    : "bg-white/5 text-slate-400 hover:text-white"
                                }`}
                              >
                                全频道
                              </button>
                              {Object.keys(detail.aiReport.speakerWords || {}).map((sp) => (
                                <button
                                  key={sp}
                                  type="button"
                                  onClick={() => setWordFilterSpeaker(sp)}
                                  className={`text-[11px] px-2 py-0.5 rounded-lg transition-colors ${
                                    wordFilterSpeaker === sp
                                      ? "bg-sky-500/25 text-sky-200 border border-sky-400/35"
                                      : "bg-white/5 text-slate-400 hover:text-white"
                                  }`}
                                >
                                  {sp}
                                </button>
                              ))}
                            </div>
                          </div>
                          <div className="flex items-center gap-2 flex-wrap py-1">
                            {(wordFilterSpeaker === "__all__"
                              ? detail.aiReport.wordCloud
                              : detail.aiReport.speakerWords?.[wordFilterSpeaker] || detail.aiReport.wordCloud
                            ).map((w, idx) => {
                              const sizeClass =
                                w.weight >= 8
                                  ? "text-base font-bold px-3 py-1"
                                  : w.weight >= 5
                                  ? "text-sm font-semibold px-2.5 py-0.5"
                                  : "text-xs px-2 py-0.5";
                              return (
                                <span
                                  key={`${w.word}-${idx}`}
                                  className={`rounded-full border ${sizeClass} ${WORD_PALETTE[idx % WORD_PALETTE.length]}`}
                                >
                                  {w.word}
                                </span>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </>
                  )}

                  {/* ==================== 免费本地声学统计与互动关系 ==================== */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-3">
                      <h4 className="text-sm font-semibold text-white flex items-center gap-1.5">
                        <Flame className="w-4 h-4 text-rose-300" />
                        成员声学排行（零成本本地统计）
                      </h4>
                      {detail.speakerStats.length === 0 ? (
                        <p className="text-xs text-slate-500 py-4 text-center">本场未捕捉到有效人声</p>
                      ) : (
                        <div className="space-y-2.5">
                          {detail.speakerStats.map((s) => (
                            <div key={s.speaker} className="space-y-1">
                              <div className="flex items-center justify-between text-xs">
                                <span className="text-white font-medium truncate">{s.speaker}</span>
                                <span className="text-[11px] text-slate-400 shrink-0">
                                  {fmtDur(s.speakingSec)} ({s.speakingRatio}%) · 峰值 {s.peakDb}dB
                                  {s.clippingCount > 0 && (
                                    <span className="text-rose-300 ml-1">🔥爆麦{s.clippingCount}</span>
                                  )}
                                </span>
                              </div>
                              <div className="h-1.5 rounded-full bg-white/8 overflow-hidden">
                                <div
                                  className={`h-full rounded-full ${
                                    s.clippingCount > 0
                                      ? "bg-gradient-to-r from-amber-400 to-rose-500"
                                      : "bg-gradient-to-r from-sky-400 to-indigo-400"
                                  }`}
                                  style={{ width: `${Math.max(4, s.speakingRatio)}%` }}
                                />
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-3">
                      <h4 className="text-sm font-semibold text-white flex items-center gap-1.5">
                        <Users className="w-4 h-4 text-emerald-300" />
                        频道接话关系榜（最佳捧哏 / 互怼 CP）
                      </h4>
                      {detail.interactions.length === 0 ? (
                        <p className="text-xs text-slate-500 py-4 text-center">
                          多人对话后自动统计谁最爱接谁的话
                        </p>
                      ) : (
                        <div className="space-y-2">
                          {detail.interactions.slice(0, 6).map((pair) => (
                            <div
                              key={`${pair.from}-${pair.to}`}
                              className="flex items-center justify-between gap-2 text-xs bg-black/20 rounded-xl px-3 py-2 border border-white/5"
                            >
                              <span className="text-slate-200 truncate">
                                <span className="font-medium text-white">{pair.from}</span>
                                <span className="text-slate-500 mx-1.5">→</span>
                                <span className="font-medium text-emerald-300">{pair.to}</span>
                              </span>
                              <span className="text-[11px] text-slate-400 shrink-0">
                                接话 <b className="text-white">{pair.replyCount}</b> 次
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* ==================== 可折叠的原声情绪逐字稿 ==================== */}
                  {detail.utterances.some((u) => u.text) && (
                    <div className="rounded-2xl bg-white/[0.03] border border-white/10 overflow-hidden">
                      <button
                        type="button"
                        onClick={() => setShowTranscript((v) => !v)}
                        className="w-full px-4 py-3 flex items-center justify-between text-xs font-medium text-slate-300 hover:bg-white/[0.04] transition-colors"
                      >
                        <span>
                          原声情绪对话记录（已转写 {detail.utterances.filter((u) => u.text).length} 条，点击时间戳跳转播放）
                        </span>
                        {showTranscript ? (
                          <ChevronUp className="w-4 h-4" />
                        ) : (
                          <ChevronDown className="w-4 h-4" />
                        )}
                      </button>
                      {showTranscript && (
                        <div className="px-4 pb-4 max-h-80 overflow-y-auto scrollbar-thin space-y-1.5 border-t border-white/8 pt-3">
                          {detail.utterances
                            .filter((u) => u.text)
                            .map((u) => (
                              <button
                                key={u.id}
                                type="button"
                                onClick={() => seekFullAudio(u.startSec)}
                                className="w-full text-left flex items-start gap-2 text-xs hover:bg-white/[0.05] rounded-lg px-2 py-1 transition-colors"
                              >
                                <span className="font-mono text-[10px] text-sky-300 shrink-0 mt-0.5">
                                  {fmtDur(u.startSec)}
                                </span>
                                <span className="font-medium text-emerald-300 shrink-0">
                                  {u.speaker}:
                                </span>
                                <span className="text-slate-200 flex-1">{u.text}</span>
                                {u.emotion && (
                                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-white/8 text-slate-400 shrink-0">
                                    {u.emotion}
                                  </span>
                                )}
                              </button>
                            ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ) : null}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** 同日多场合并的「当日开黑总战报」视图 */
function DailyReportView({
  report,
  onBack,
  onJumpSession,
}: {
  report: DailyRecapReport;
  onBack: () => void;
  onJumpSession: (sessionId: string) => void;
}) {
  return (
    <div className="rounded-2xl bg-gradient-to-br from-amber-500/10 via-slate-900/60 to-sky-500/10 border border-amber-400/25 p-4 sm:p-5 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-200 border border-amber-400/30">
              {report.dayKey} 当日合并总战报 ({report.sessionCount} 场)
            </span>
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-200">
              {report.overallMood}
            </span>
          </div>
          <h3 className="text-lg font-bold text-white mt-2">{report.headline}</h3>
          {report.subtitle && <p className="text-xs text-sky-300 mt-0.5">{report.subtitle}</p>}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => exportRecapPosterPng({ kind: "daily", data: report })}
            className="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/15 text-xs text-white flex items-center gap-1.5"
          >
            <ImageDown className="w-3.5 h-3.5 text-sky-300" />
            导出当日长图
          </button>
          <button
            type="button"
            onClick={onBack}
            className="px-3 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 text-xs text-slate-300"
          >
            返回单场
          </button>
        </div>
      </div>

      <p className="text-sm text-slate-200 leading-relaxed whitespace-pre-line">{report.summary}</p>

      {report.mvp && (
        <div className="rounded-xl bg-amber-500/15 border border-amber-400/30 p-3 flex items-start gap-2.5 text-xs">
          <Crown className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
          <div>
            <div className="font-semibold text-amber-200">
              今日总 MVP：{report.mvp.speaker} ·「{report.mvp.title}」
            </div>
            <div className="text-amber-100/80 mt-0.5">{report.mvp.reason}</div>
          </div>
        </div>
      )}

      {report.events.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-xs font-semibold text-slate-300">全天关键大事件</div>
          {report.events.map((ev, i) => (
            <button
              key={`${ev.sessionId}-${i}`}
              type="button"
              onClick={() => ev.sessionId && onJumpSession(ev.sessionId)}
              className="w-full text-left flex items-start gap-2 p-2 rounded-xl bg-black/25 hover:bg-white/[0.06] border border-white/5 text-xs"
            >
              <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-200 shrink-0">
                {ev.timeLabel}
              </span>
              <div className="min-w-0">
                <div className="font-medium text-white">{ev.title}</div>
                <div className="text-[11px] text-slate-400">{ev.description}</div>
              </div>
            </button>
          ))}
        </div>
      )}

      {report.personas.length > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {report.personas.map((p) => (
            <div
              key={p.speaker}
              className="rounded-xl bg-black/25 border border-white/10 p-3 space-y-1 text-xs"
            >
              <div className="font-bold text-white">
                {p.badge || "🎮"} {p.speaker}{" "}
                <span className="text-sky-300 font-medium">「{p.title}」</span>
              </div>
              {p.bestQuote && <div className="text-amber-200/90 italic">“{p.bestQuote}”</div>}
              <p className="text-slate-300">{p.roast}</p>
            </div>
          ))}
        </div>
      )}

      {report.wordCloud.length > 0 && (
        <div className="flex items-center gap-1.5 flex-wrap pt-1">
          {report.wordCloud.map((w, i) => (
            <span
              key={`${w.word}-${i}`}
              className={`text-xs px-2.5 py-0.5 rounded-full border ${WORD_PALETTE[i % WORD_PALETTE.length]}`}
            >
              {w.word}
            </span>
          ))}
        </div>
      )}

      <div className="text-[11px] text-slate-500 pt-1">
        模型: {report.modelUsed} · 消耗 {report.tokenUsage.totalTokens.toLocaleString()} tokens
      </div>
    </div>
  );
}
