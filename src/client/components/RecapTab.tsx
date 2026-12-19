import { useState, useMemo, useRef, useEffect, useCallback } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import {
  Activity,
  AudioLines,
  Calendar,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  Crown,
  Download,
  Edit3,
  Flame,
  Hash,
  History,
  ImageDown,
  Layers,
  Loader2,
  Mic,
  Pause,
  Play,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Scissors,
  Search,
  Sparkles,
  Square,
  Star,
  Trash2,
  Users,
  Volume2,
  X,
  Zap,
} from "lucide-react";
import type {
  ChannelInfo,
  DailyRecapReport,
  RecapEmotionKey,
  RecapHighlight,
  RecapHighlightCategory,
  RecapLiveStatus,
  RecapSessionDetail,
  RecapSessionListItem,
} from "@shared/types";
import { classifyEmotion, EMOTION_KEYS, EMOTION_META } from "@shared/emotion";
import * as api from "@/lib/api";
import { renderRecapPosterPng, type PosterSource } from "@/lib/recap-poster";
import GlassSelect from "@/components/GlassSelect";
import RecapAudioPlayer from "@/components/RecapAudioPlayer";
import RecapClipPanel from "@/components/RecapClipPanel";
import RecapTimelineChart from "@/components/RecapTimelineChart";

type RecapSubTab = "report" | "highlights" | "members" | "audio";
type HistoryFilter = "all" | "starred" | "highlights" | "analyzed";

const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2];
const RATE_STORAGE_KEY = "ts3web_recap_rate";
const LIVE_AI_STORAGE_KEY = "ts3web_recap_live_ai";
const POS_STORAGE_PREFIX = "ts3web_recap_pos_";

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
  onStartRecording: (channelId?: string, liveAi?: boolean) => void;
  onStopRecording: () => Promise<RecapSessionDetail | null>;
  onToggleLiveAiPause: (paused: boolean) => void;
  onCancelAnalyze: (id: string) => void;
  onTriggerAnalyze: (id: string, options?: { forceRestart?: boolean }) => void;
  onToggleStar: (id: string, nextStarred: boolean) => void;
  onRenameSession: (id: string, title: string) => void;
  onDeleteSession: (id: string) => void;
  onImportHighlightToSfx: (sessionId: string, highlightId: string) => void;
  onCreateCustomHighlight: (
    sessionId: string,
    payload: {
      startSec: number;
      endSec: number;
      title: string;
      reason?: string;
      category?: RecapHighlightCategory;
      padSec?: number;
    }
  ) => Promise<RecapHighlight | null>;
  onDeleteHighlight: (sessionId: string, highlightId: string) => void;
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

const CATEGORY_META: Record<RecapHighlightCategory, { label: string; color: string }> = {
  funny: { label: "😂 爆笑", color: "bg-amber-500/20 text-amber-200 border-amber-400/30" },
  rage: { label: "🔥 红温破防", color: "bg-rose-500/20 text-rose-200 border-rose-400/30" },
  quote: { label: "💬 名人金句", color: "bg-sky-500/20 text-sky-200 border-sky-400/30" },
  chaos: { label: "💥 团战叠麦", color: "bg-purple-500/20 text-purple-200 border-purple-400/30" },
  moment: { label: "✨ 名场面", color: "bg-emerald-500/20 text-emerald-200 border-emerald-400/30" },
};

const WORD_PALETTE = [
  "bg-sky-500/15 hover:bg-sky-500/25 text-sky-200 border-sky-400/25",
  "bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-200 border-emerald-400/25",
  "bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border-amber-400/25",
  "bg-rose-500/15 hover:bg-rose-500/25 text-rose-200 border-rose-400/25",
  "bg-purple-500/15 hover:bg-purple-500/25 text-purple-200 border-purple-400/25",
  "bg-indigo-500/15 hover:bg-indigo-500/25 text-indigo-200 border-indigo-400/25",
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
  onToggleLiveAiPause,
  onCancelAnalyze,
  onTriggerAnalyze,
  onToggleStar,
  onRenameSession,
  onDeleteSession,
  onImportHighlightToSfx,
  onCreateCustomHighlight,
  onDeleteHighlight,
  onGenerateDaily,
  onJumpToSettings,
}: Props) {
  const [targetChannelId, setTargetChannelId] = useState<string>("");
  const [liveAiOptIn, setLiveAiOptIn] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(LIVE_AI_STORAGE_KEY);
      return saved === null ? true : saved === "1";
    } catch {
      return true;
    }
  });
  const [subTab, setSubTab] = useState<RecapSubTab>("report");
  const [showLiveDrafts, setShowLiveDrafts] = useState(false);
  const [expandedChapterEvents, setExpandedChapterEvents] = useState<Record<number, boolean>>({});
  const [viewDailyKey, setViewDailyKey] = useState<string | null>(null);
  const [showAiDetails, setShowAiDetails] = useState(false);

  // 历史记录抽屉
  const [showHistoryDrawer, setShowHistoryDrawer] = useState(false);
  const [historySearch, setHistorySearch] = useState("");
  const [historyFilter, setHistoryFilter] = useState<HistoryFilter>("all");

  // 分享长图预览弹窗
  const [posterPreview, setPosterPreview] = useState<{ dataUrl: string; filename: string } | null>(null);

  // 词云与逐字稿联动检索 + 分批渲染（3000 句也丝滑不卡顿）
  const [wordFilterSpeaker, setWordFilterSpeaker] = useState<string>("__all__");
  const [transcriptQuery, setTranscriptQuery] = useState("");
  const [transcriptSpeaker, setTranscriptSpeaker] = useState("__all__");
  const [transcriptEmotion, setTranscriptEmotion] = useState<RecapEmotionKey | "__all__">("__all__");
  const [transcriptLimit, setTranscriptLimit] = useState(80);
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);

  // 高光分类筛选 + 刚保存高亮
  const [hlCategoryFilter, setHlCategoryFilter] = useState<RecapHighlightCategory | "all">("all");
  const [justCreatedHlId, setJustCreatedHlId] = useState<string | null>(null);

  // 场次重命名
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");

  // 主播放器持久化状态（由顶层隐藏 <audio> 统一驱动，切换 4 分区不断播！）
  const mainAudioRef = useRef<HTMLAudioElement | null>(null);
  const [mainPlaying, setMainPlaying] = useState(false);
  const [mainBuffering, setMainBuffering] = useState(false);
  const [mainAudioError, setMainAudioError] = useState<string | null>(null);
  const [audioCurrentTime, setAudioCurrentTime] = useState(0);
  const [realAudioDuration, setRealAudioDuration] = useState(0);
  const [playbackRate, setPlaybackRate] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem(RATE_STORAGE_KEY));
      return PLAYBACK_RATES.includes(saved) ? saved : 1;
    } catch {
      return 1;
    }
  });
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [mainPlayerInView, setMainPlayerInView] = useState(true);
  const [resumePromptSec, setResumePromptSec] = useState<number | null>(null);
  const pendingSeekSecRef = useRef<number | null>(null);
  const lastSavedPosAtRef = useRef(0);

  // 剪辑面板 + 保存前选区试听
  const [clipPanelState, setClipPanelState] = useState<{
    open: boolean;
    startSec: number;
    endSec: number;
    title: string;
  }>({ open: false, startSec: 0, endSec: 12, title: "" });
  const [previewRange, setPreviewRange] = useState<{
    startSec: number;
    endSec: number;
    loop: boolean;
  } | null>(null);

  // 独立高光试听状态（暂停绝不重置进度！）
  const hlAudioRef = useRef<HTMLAudioElement | null>(null);
  const [activeHlId, setActiveHlId] = useState<string | null>(null);
  const [hlPlaying, setHlPlaying] = useState(false);
  const [hlProgress, setHlProgress] = useState<{ cur: number; dur: number }>({ cur: 0, dur: 0 });
  const [importingSfxId, setImportingSfxId] = useState<string | null>(null);

  // 防止加载中误操作旧场次
  const isDetailReady = Boolean(detail && selectedId && detail.id === selectedId);
  const safeDetail = isDetailReady ? detail : null;

  // 自动选择默认录制频道
  useEffect(() => {
    if (targetChannelId) return;
    if (preferredChannelId && channels.some((c) => c.cid === preferredChannelId)) {
      setTargetChannelId(preferredChannelId);
    } else if (channels.length > 0) {
      setTargetChannelId(channels[0].cid);
    }
  }, [channels, preferredChannelId, targetChannelId]);

  // 切换场次时复位局部状态 & 读取上次保存的播放进度
  useEffect(() => {
    setWordFilterSpeaker("__all__");
    setTranscriptQuery("");
    setTranscriptSpeaker("__all__");
    setTranscriptEmotion("__all__");
    setTranscriptLimit(80);
    setActiveMatchIdx(0);
    setHlCategoryFilter("all");
    setClipPanelState((prev) => ({ ...prev, open: false }));
    setPreviewRange(null);
    setEditingTitle(false);
    setMainPlaying(false);
    setMainAudioError(null);
    setAudioCurrentTime(0);
    setRealAudioDuration(0);
    setActiveHlId(null);
    setHlPlaying(false);
    setHlProgress({ cur: 0, dur: 0 });
    if (hlAudioRef.current) {
      hlAudioRef.current.pause();
      hlAudioRef.current.removeAttribute("src");
    }

    if (selectedId) {
      try {
        const saved = Number(localStorage.getItem(`${POS_STORAGE_PREFIX}${selectedId}`));
        setResumePromptSec(Number.isFinite(saved) && saved > 8 ? saved : null);
      } catch {
        setResumePromptSec(null);
      }
    } else {
      setResumePromptSec(null);
    }
  }, [selectedId]);

  // 切到当日总战报时自动停止所有正在播的音频，避免“找不到暂停键”
  useEffect(() => {
    if (viewDailyKey) {
      mainAudioRef.current?.pause();
      hlAudioRef.current?.pause();
      setHlPlaying(false);
      setPreviewRange(null);
    }
  }, [viewDailyKey]);

  // 同步倍速和音量至主播放器与高光播放器
  useEffect(() => {
    if (mainAudioRef.current) {
      mainAudioRef.current.playbackRate = playbackRate;
      mainAudioRef.current.volume = volume;
      mainAudioRef.current.muted = muted;
    }
    if (hlAudioRef.current) {
      hlAudioRef.current.playbackRate = playbackRate;
      hlAudioRef.current.volume = volume;
      hlAudioRef.current.muted = muted;
    }
  }, [playbackRate, volume, muted, selectedId]);

  // 按开黑日分组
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

  // 当前所在日期（跟随当前选中场次或 viewDailyKey，默认最新一天）
  const activeDayKey = useMemo(() => {
    if (viewDailyKey) return viewDailyKey;
    const found = sessions.find((s) => s.id === selectedId);
    if (found) return found.dayKey;
    return groupedDays[0]?.[0] || null;
  }, [viewDailyKey, sessions, selectedId, groupedDays]);

  const activeDayIndex = groupedDays.findIndex(([k]) => k === activeDayKey);
  const activeDaySessions = activeDayIndex >= 0 ? groupedDays[activeDayIndex][1] : [];
  const activeDailyReport = viewDailyKey ? dailyReportMap.get(viewDailyKey) || null : null;

  // 检测当日总战报是否已过期（生成后当天又新增/删除了场次）
  const isDailyReportStale = useMemo(() => {
    if (!activeDailyReport) return false;
    const curIds = activeDaySessions.map((s) => s.id).sort().join(",");
    const repIds = [...activeDailyReport.sessionIds].sort().join(",");
    return curIds !== repIds;
  }, [activeDailyReport, activeDaySessions]);

  // 历史抽屉搜索过滤
  const filteredHistorySessions = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    return sessions.filter((s) => {
      if (historyFilter === "starred" && !s.starred) return false;
      if (historyFilter === "highlights" && s.highlightCount === 0) return false;
      if (historyFilter === "analyzed" && s.aiStatus !== "done") return false;
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        (s.headline || "").toLowerCase().includes(q) ||
        s.channelName.toLowerCase().includes(q) ||
        s.dayKey.includes(q) ||
        s.speakers.some((sp) => sp.toLowerCase().includes(q))
      );
    });
  }, [sessions, historySearch, historyFilter]);

  const channelOptions = useMemo(
    () => channels.map((ch) => ({ value: ch.cid, label: ch.name })),
    [channels]
  );

  // 零成本本地声学趣味之最
  const acousticAwards = useMemo(() => {
    if (!safeDetail || safeDetail.speakerStats.length === 0) return [];
    const stats = safeDetail.speakerStats;
    const awards: Array<{ icon: string; badge: string; winner: string; metric: string; color: string }> = [];

    const talker = stats[0];
    awards.push({
      icon: "🗣️",
      badge: "本场话痨王",
      winner: talker.speaker,
      metric: `${fmtDur(talker.speakingSec)} · ${talker.utteranceCount} 句 (${talker.speakingRatio}%)`,
      color: "from-sky-500/18 to-blue-500/10 border-sky-400/30",
    });

    const loudestPeak = [...stats].sort((a, b) =>
      b.clippingCount !== a.clippingCount ? b.clippingCount - a.clippingCount : b.peakDb - a.peakDb
    )[0];
    awards.push({
      icon: "📢",
      badge: loudestPeak.clippingCount > 0 ? "红温爆麦王" : "本场分贝王",
      winner: loudestPeak.speaker,
      metric:
        loudestPeak.clippingCount > 0
          ? `爆麦 ${loudestPeak.clippingCount} 次 · 峰值 ${loudestPeak.peakDb}dB`
          : `峰值 ${loudestPeak.peakDb}dB · 均音 ${loudestPeak.avgDb}dB`,
      color: "from-rose-500/18 to-orange-500/10 border-rose-400/30",
    });

    if (stats.length >= 2) {
      const loudestAvg = [...stats].sort((a, b) => b.avgDb - a.avgDb)[0];
      awards.push({
        icon: "🔊",
        badge: "天然大嗓门",
        winner: loudestAvg.speaker,
        metric: `平均音量 ${loudestAvg.avgDb}dB`,
        color: "from-amber-500/18 to-yellow-500/10 border-amber-400/30",
      });
    }

    const overlapper = [...stats].sort((a, b) => b.overlapCount - a.overlapCount)[0];
    if (overlapper && overlapper.overlapCount > 0) {
      awards.push({
        icon: "⚡",
        badge: "抢麦叠麦王",
        winner: overlapper.speaker,
        metric: `叠麦热度 ${overlapper.overlapCount}`,
        color: "from-purple-500/18 to-fuchsia-500/10 border-purple-400/30",
      });
    }

    if (stats.length >= 2) {
      const ghost = stats[stats.length - 1];
      awards.push({
        icon: "👻",
        badge: "幽灵队友",
        winner: ghost.speaker,
        metric: `仅说 ${ghost.utteranceCount} 句 (${fmtDur(ghost.speakingSec)})`,
        color: "from-slate-500/20 to-slate-700/10 border-white/15",
      });
    }

    if (safeDetail.interactions.length > 0) {
      const cp = safeDetail.interactions[0];
      awards.push({
        icon: "🤝",
        badge: "最强秒回捧哏",
        winner: `${cp.from} → ${cp.to}`,
        metric: `接话 ${cp.replyCount} 次 · ${(cp.avgGapMs / 1000).toFixed(1)}s响应`,
        color: "from-emerald-500/18 to-teal-500/10 border-emerald-400/30",
      });
    }

    return awards;
  }, [safeDetail]);

  // 逐字稿过滤
  const filteredUtterances = useMemo(() => {
    if (!safeDetail) return [];
    const q = transcriptQuery.trim().toLowerCase();
    return safeDetail.utterances.filter((u) => {
      if (!u.text) return false;
      if (transcriptSpeaker !== "__all__" && u.speaker !== transcriptSpeaker) return false;
      const emKey = u.emotionKey || classifyEmotion(u.emotion || "");
      if (transcriptEmotion !== "__all__" && emKey !== transcriptEmotion) return false;
      if (q && !u.text.toLowerCase().includes(q) && !u.speaker.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [safeDetail, transcriptQuery, transcriptSpeaker, transcriptEmotion]);

  // 当前播放点附近的字幕预览（用于吸底迷你播放器显示）
  const currentCaption = useMemo(() => {
    if (!safeDetail) return null;
    const hit = safeDetail.utterances.find(
      (u) => u.text && audioCurrentTime >= u.startSec - 0.5 && audioCurrentTime <= u.endSec + 1.5
    );
    return hit ? `${hit.speaker}: ${hit.text}` : null;
  }, [safeDetail, audioCurrentTime]);

  const effectiveDuration = Math.max(1, realAudioDuration || safeDetail?.durationSec || 1);

  // ===== 统一主播放器控制 =====
  const seekMainAudio = useCallback(
    (sec: number, autoPlay = true) => {
      if (!safeDetail?.audioAvailable) {
        toast.info("完整录音已过期清理，无法跳转原声（现有高光仍可试听）");
        return;
      }
      const el = mainAudioRef.current;
      if (!el) return;
      if (hlAudioRef.current && !hlAudioRef.current.paused) {
        hlAudioRef.current.pause();
        setHlPlaying(false);
      }
      setPreviewRange(null);
      const clamped = Math.max(0, Math.min(effectiveDuration, sec));
      el.currentTime = clamped;
      setAudioCurrentTime(clamped);
      setResumePromptSec(null);
      if (autoPlay) {
        el.play().catch(() => setMainAudioError("音频播放受浏览器拦截，请再点一次播放"));
      }
    },
    [safeDetail?.audioAvailable, effectiveDuration]
  );

  const toggleMainPlay = useCallback(() => {
    if (!safeDetail?.audioAvailable) return;
    const el = mainAudioRef.current;
    if (!el) return;
    if (el.paused) {
      if (hlAudioRef.current && !hlAudioRef.current.paused) {
        hlAudioRef.current.pause();
        setHlPlaying(false);
      }
      setMainAudioError(null);
      setResumePromptSec(null);
      el.play().catch(() => setMainAudioError("音频播放失败，请检查网络连接"));
    } else {
      setPreviewRange(null);
      el.pause();
    }
  }, [safeDetail?.audioAvailable]);

  const skipMain = useCallback(
    (delta: number) => {
      const el = mainAudioRef.current;
      if (!el || !safeDetail?.audioAvailable) return;
      const target = Math.max(0, Math.min(effectiveDuration, el.currentTime + delta));
      el.currentTime = target;
      setAudioCurrentTime(target);
    },
    [effectiveDuration, safeDetail?.audioAvailable]
  );

  const cycleRate = useCallback(() => {
    setPlaybackRate((prev) => {
      const next = PLAYBACK_RATES[(PLAYBACK_RATES.indexOf(prev) + 1) % PLAYBACK_RATES.length];
      try {
        localStorage.setItem(RATE_STORAGE_KEY, String(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const openCustomClipAt = useCallback(
    (anchorSec: number, defaultEndSec?: number, defaultTitle = "") => {
      if (!safeDetail?.audioAvailable) {
        toast.info("完整录音已清理，无法继续剪辑新高光");
        return;
      }
      const start = Math.max(0, Number(anchorSec.toFixed(1)));
      const end =
        defaultEndSec !== undefined
          ? Math.min(effectiveDuration, Math.max(start + 1.5, Number(defaultEndSec.toFixed(1))))
          : Math.min(effectiveDuration, Number((start + 12).toFixed(1)));
      setClipPanelState({ open: true, startSec: start, endSec: end, title: defaultTitle });
      setSubTab("highlights");
    },
    [safeDetail?.audioAvailable, effectiveDuration]
  );

  const startClipPreview = useCallback(
    (startSec: number, endSec: number, loop: boolean) => {
      const el = mainAudioRef.current;
      if (!el || !safeDetail?.audioAvailable) return;
      if (hlAudioRef.current && !hlAudioRef.current.paused) {
        hlAudioRef.current.pause();
        setHlPlaying(false);
      }
      setPreviewRange({ startSec, endSec, loop });
      el.currentTime = startSec;
      setAudioCurrentTime(startSec);
      el.play().catch(() => {});
    },
    [safeDetail?.audioAvailable]
  );

  const stopClipPreview = useCallback(() => {
    setPreviewRange(null);
    mainAudioRef.current?.pause();
  }, []);

  // ===== 键盘快捷键（Esc 始终生效以关闭弹窗/抽屉/剪辑；播放快捷键仅在非输入控件聚焦时生效） =====
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (posterPreview) {
          setPosterPreview(null);
          return;
        }
        if (showHistoryDrawer) {
          setShowHistoryDrawer(false);
          return;
        }
        if (clipPanelState.open) {
          stopClipPreview();
          setClipPanelState((p) => ({ ...p, open: false }));
          return;
        }
      }

      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if ((e.target as HTMLElement | null)?.isContentEditable) return;

      if (viewDailyKey || !safeDetail?.audioAvailable) return;

      if (e.code === "Space") {
        e.preventDefault();
        toggleMainPlay();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        skipMain(e.shiftKey ? -30 : -5);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        skipMain(e.shiftKey ? 30 : 5);
      } else if (e.key === "j" || e.key === "J") {
        skipMain(-10);
      } else if (e.key === "l" || e.key === "L") {
        skipMain(10);
      } else if (e.key === "i" || e.key === "I") {
        setClipPanelState((p) => ({
          ...p,
          open: true,
          startSec: Number(audioCurrentTime.toFixed(1)),
          endSec: Math.max(p.endSec, Math.min(effectiveDuration, Number((audioCurrentTime + 10).toFixed(1)))),
        }));
        setSubTab("highlights");
      } else if (e.key === "o" || e.key === "O") {
        setClipPanelState((p) => ({
          ...p,
          open: true,
          endSec: Number(audioCurrentTime.toFixed(1)),
        }));
        setSubTab("highlights");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    posterPreview,
    showHistoryDrawer,
    clipPanelState.open,
    viewDailyKey,
    safeDetail?.audioAvailable,
    toggleMainPlay,
    skipMain,
    stopClipPreview,
    audioCurrentTime,
    effectiveDuration,
  ]);

  // ===== 独立高光试听（真正的暂停/继续，不再重置进度） =====
  const togglePlayHighlight = (sessionId: string, hl: RecapHighlight) => {
    const el = hlAudioRef.current;
    if (!el) return;

    // 同一条高光：直接暂停或续播，不重新赋 src
    if (activeHlId === hl.id) {
      if (el.paused) {
        if (mainAudioRef.current && !mainAudioRef.current.paused) mainAudioRef.current.pause();
        setPreviewRange(null);
        el.play().catch(() => toast.error("高光音频加载失败"));
      } else {
        el.pause();
      }
      return;
    }

    // 切换新一条高光
    if (mainAudioRef.current && !mainAudioRef.current.paused) mainAudioRef.current.pause();
    setPreviewRange(null);
    el.src = api.getRecapHighlightAudioUrl(sessionId, hl.id);
    el.playbackRate = playbackRate;
    el.volume = volume;
    el.muted = muted;
    setActiveHlId(hl.id);
    setHlProgress({ cur: 0, dur: hl.durationSec });
    el.play().catch(() => {
      setHlPlaying(false);
      toast.error("高光音频加载失败");
    });
  };

  const seekHighlightBar = (e: React.MouseEvent<HTMLDivElement>, hl: RecapHighlight) => {
    const el = hlAudioRef.current;
    if (!el || activeHlId !== hl.id) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : hl.durationSec;
    el.currentTime = ratio * dur;
    setHlProgress({ cur: el.currentTime, dur });
  };

  const handleDeleteHighlightWithConfirm = (sessionId: string, hl: RecapHighlight) => {
    const warn = safeDetail?.audioAvailable
      ? `确定删除高光「${hl.title}」吗？`
      : `完整录音已清理，删除高光「${hl.title}」后将无法重新剪辑！确定删除吗？`;
    if (!window.confirm(warn)) return;
    if (activeHlId === hl.id) {
      hlAudioRef.current?.pause();
      setActiveHlId(null);
      setHlPlaying(false);
    }
    onDeleteHighlight(sessionId, hl.id);
  };

  const handleWordClick = (word: string, explicitSpeaker?: string) => {
    setTranscriptQuery(word);
    setTranscriptSpeaker(explicitSpeaker || (wordFilterSpeaker === "__all__" ? "__all__" : wordFilterSpeaker));
    setTranscriptEmotion("__all__");
    setActiveMatchIdx(0);
    setTranscriptLimit(80);
    setSubTab("audio");
  };

  const handleEmotionFilterClick = (key: RecapEmotionKey) => {
    setTranscriptEmotion((prev) => (prev === key ? "__all__" : key));
    setTranscriptLimit(80);
    setSubTab("audio");
  };

  const handleStopRecordingClick = async () => {
    const created = await onStopRecording();
    if (created) {
      setViewDailyKey(null);
      setSubTab("report");
    }
  };

  const handleJumpDailyEvent = (sessionId: string, offsetSec: number) => {
    setViewDailyKey(null);
    if (selectedId === sessionId) {
      seekMainAudio(offsetSec, true);
    } else {
      pendingSeekSecRef.current = offsetSec;
      onSelectSession(sessionId);
    }
  };

  const openPosterPreview = (src: PosterSource) => {
    try {
      const rendered = renderRecapPosterPng(src);
      setPosterPreview(rendered);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "生成分享长图失败");
    }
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

  const liveLevelPct = Math.max(0, Math.min(100, ((status.currentDb + 60) / 60) * 100));
  const estimatedAudioTokens = safeDetail
    ? Math.round(Math.max(5, safeDetail.effectiveSpeechSec || safeDetail.durationSec) * 20)
    : 0;
  const cachedBatchCount = safeDetail?.aiBatchCache
    ? Object.keys(safeDetail.aiBatchCache.completed || {}).length
    : 0;
  const cachedTotalBatches = safeDetail?.aiBatchCache?.totalBatches || 0;

  // 是否展示吸底迷你播放器：主播放器不在视野（或当前不在「录音与检索」分区）且已经开始播放/有当前进度
  const showStickyPlayer =
    Boolean(safeDetail?.audioAvailable) &&
    !viewDailyKey &&
    (subTab !== "audio" || !mainPlayerInView) &&
    (mainPlaying || audioCurrentTime > 0);

  const visibleHighlights = useMemo(() => {
    if (!safeDetail) return [];
    if (hlCategoryFilter === "all") return safeDetail.highlights;
    return safeDetail.highlights.filter((h) => h.category === hlCategoryFilter);
  }, [safeDetail, hlCategoryFilter]);

  return (
    <div className={`p-4 sm:p-5 space-y-4 ${showStickyPlayer ? "pb-20" : ""}`}>
      {/* 常驻主完整录音 <audio>（跨 4 分区无缝续播，绝不中断） */}
      {safeDetail?.audioAvailable && (
        <audio
          ref={mainAudioRef}
          src={api.getRecapSessionAudioUrl(safeDetail.id)}
          preload="metadata"
          onLoadedMetadata={(e) => {
            const el = e.currentTarget;
            if (Number.isFinite(el.duration) && el.duration > 0) {
              setRealAudioDuration(el.duration);
            }
            el.playbackRate = playbackRate;
            el.volume = volume;
            el.muted = muted;
            if (pendingSeekSecRef.current !== null) {
              const target = Math.max(0, Math.min(el.duration || effectiveDuration, pendingSeekSecRef.current));
              pendingSeekSecRef.current = null;
              el.currentTime = target;
              setAudioCurrentTime(target);
              el.play().catch(() => {});
            }
          }}
          onPlay={() => {
            setMainPlaying(true);
            setMainBuffering(false);
          }}
          onPause={() => setMainPlaying(false)}
          onWaiting={() => setMainBuffering(true)}
          onPlaying={() => setMainBuffering(false)}
          onEnded={() => {
            setMainPlaying(false);
            setPreviewRange(null);
          }}
          onError={() => {
            setMainPlaying(false);
            setMainBuffering(false);
            setMainAudioError("完整录音加载失败，请刷新重试");
          }}
          onTimeUpdate={(e) => {
            const cur = e.currentTarget.currentTime;
            setAudioCurrentTime(cur);
            // 剪辑选区试听到达终点时自动停止或循环
            if (previewRange && cur >= previewRange.endSec) {
              if (previewRange.loop) {
                e.currentTarget.currentTime = previewRange.startSec;
              } else {
                e.currentTarget.pause();
                setPreviewRange(null);
              }
            }
            // 每 3 秒记忆一次播放进度供刷新续听
            const now = Date.now();
            if (now - lastSavedPosAtRef.current > 3000 && safeDetail) {
              lastSavedPosAtRef.current = now;
              try {
                localStorage.setItem(`${POS_STORAGE_PREFIX}${safeDetail.id}`, String(Math.floor(cur)));
              } catch {
                // ignore
              }
            }
          }}
          className="hidden"
        />
      )}

      {/* 独立高光试听 <audio> */}
      <audio
        ref={hlAudioRef}
        onPlay={() => setHlPlaying(true)}
        onPause={() => setHlPlaying(false)}
        onTimeUpdate={(e) => {
          const el = e.currentTarget;
          setHlProgress((prev) => ({
            cur: el.currentTime,
            dur: Number.isFinite(el.duration) && el.duration > 0 ? el.duration : prev.dur,
          }));
        }}
        onEnded={() => {
          setHlPlaying(false);
          setHlProgress((prev) => ({ ...prev, cur: 0 }));
        }}
        onError={() => {
          setHlPlaying(false);
          toast.error("高光音频播放失败");
        }}
        className="hidden"
      />

      {/* ==================== 1. 顶部紧凑单行录制控制条 ==================== */}
      <div
        className={`rounded-2xl border px-3.5 py-2.5 transition-all ${
          status.recording
            ? "bg-gradient-to-r from-rose-500/15 via-slate-900/60 to-amber-500/10 border-rose-400/35 shadow-lg shadow-rose-950/30"
            : "bg-white/[0.04] border-white/10"
        }`}
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div className="flex items-center gap-2.5 min-w-0">
            <div
              className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${
                status.recording
                  ? "bg-rose-500/25 text-rose-300 ring-2 ring-rose-400/30"
                  : "bg-sky-500/15 text-sky-300"
              }`}
            >
              {status.recording ? (
                <Radio className="w-4 h-4 animate-pulse" />
              ) : (
                <AudioLines className="w-4 h-4" />
              )}
            </div>
            <div className="min-w-0 flex items-center gap-2 flex-wrap">
              <span className="text-xs font-semibold text-white">
                {status.recording ? `录制中 · ${status.channelName}` : "开黑记录员"}
              </span>
              {status.recording ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-mono bg-rose-500/25 text-rose-200 border border-rose-400/30">
                  <span className="w-1.5 h-1.5 rounded-full bg-rose-400 animate-ping" />
                  REC {fmtDur(status.elapsedSec)}
                </span>
              ) : (
                <span className="text-[11px] text-slate-400 hidden md:inline">
                  手动开关 · 不限时长 · 频道空 10 分钟自动停录
                </span>
              )}
              {!status.aiConfigured && (
                <button
                  type="button"
                  onClick={onJumpToSettings}
                  className="text-[11px] px-2 py-0.5 rounded-full bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-400/30"
                >
                  未配置 AI Key
                </button>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
            {!status.recording && (
              <>
                <div className="w-40">
                  <GlassSelect
                    size="sm"
                    accent="blue"
                    value={targetChannelId}
                    options={channelOptions}
                    placeholder="选择频道"
                    icon={<Hash className="w-3.5 h-3.5 text-sky-300" />}
                    onChange={setTargetChannelId}
                  />
                </div>
                {status.aiConfigured && (
                  <button
                    type="button"
                    aria-pressed={liveAiOptIn}
                    onClick={() => {
                      setLiveAiOptIn((prev) => {
                        const next = !prev;
                        try {
                          localStorage.setItem(LIVE_AI_STORAGE_KEY, next ? "1" : "0");
                        } catch {
                          // ignore
                        }
                        return next;
                      });
                    }}
                    title={
                      liveAiOptIn
                        ? "已开启随录随处理：每满约 8 分钟有效语音发送至 AI 流式听音（产生模型调用费用），停录后自动完成战报"
                        : "已切换为仅录音模式：只保存本地完整录音与免费声学统计，停录后按需手动生成战报"
                    }
                    className={`px-2.5 py-1.5 rounded-xl text-[11px] font-medium border flex items-center gap-1 transition-all ${
                      liveAiOptIn
                        ? "bg-amber-500/18 border-amber-400/35 text-amber-200 hover:bg-amber-500/25"
                        : "bg-white/[0.04] border-white/10 text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    <Zap className="w-3 h-3" />
                    <span>{liveAiOptIn ? "边录边分析" : "仅录音"}</span>
                  </button>
                )}
              </>
            )}

            {status.recording ? (
              <div className="flex items-center gap-1.5">
                {status.liveAiEnabled && (
                  <button
                    type="button"
                    onClick={() => onToggleLiveAiPause(!status.liveAiPaused)}
                    className={`px-2.5 py-1.5 rounded-xl text-[11px] font-medium border flex items-center gap-1 transition-all ${
                      status.liveAiPaused
                        ? "bg-amber-500/20 border-amber-400/35 text-amber-200 hover:bg-amber-500/30"
                        : "bg-white/6 border-white/12 text-slate-300 hover:bg-white/12"
                    }`}
                    title={
                      status.liveAiPaused
                        ? "点击恢复后台派发新的随录听音批次"
                        : "暂停派发新的后台听音批次（保留已完成缓存并继续录音）"
                    }
                  >
                    {status.liveAiPaused ? (
                      <>
                        <Play className="w-3 h-3" />
                        恢复分析
                      </>
                    ) : (
                      <>
                        <Pause className="w-3 h-3" />
                        暂停分析
                      </>
                    )}
                  </button>
                )}
                <button
                  type="button"
                  disabled={status.stopping}
                  onClick={handleStopRecordingClick}
                  className="px-3 py-1.5 rounded-xl bg-rose-500 hover:bg-rose-400 disabled:opacity-50 text-white text-xs font-medium flex items-center gap-1.5 transition-all"
                >
                  {status.stopping ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Square className="w-3.5 h-3.5 fill-current" />
                  )}
                  {status.stopping ? "正在封装..." : "停止并保存"}
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={status.starting || !targetChannelId}
                onClick={() => onStartRecording(targetChannelId || undefined, liveAiOptIn)}
                className="px-3 py-1.5 rounded-xl bg-gradient-to-r from-sky-500 to-blue-600 hover:from-sky-400 hover:to-blue-500 disabled:opacity-50 text-white text-xs font-medium flex items-center gap-1.5 transition-all"
              >
                {status.starting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Mic className="w-3.5 h-3.5" />
                )}
                {status.starting
                  ? "进入频道..."
                  : status.aiConfigured && liveAiOptIn
                  ? "开始录制并分析"
                  : "开始仅录音"}
              </button>
            )}
          </div>
        </div>

        {/* 录制中实时声学条 + 随录随处理进度 + 免费剧情草稿预览 */}
        {status.recording && (
          <div className="mt-2.5 pt-2.5 border-t border-white/10 space-y-2">
            <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
              <div className="flex items-center gap-2 flex-1 min-w-0">
                <Volume2 className="w-3.5 h-3.5 text-rose-300 shrink-0" />
                <div className="flex-1 h-1.5 rounded-full bg-black/40 overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-150 ${
                      status.currentDb > -6
                        ? "bg-gradient-to-r from-amber-400 to-rose-500"
                        : "bg-gradient-to-r from-emerald-400 to-sky-400"
                    }`}
                    style={{ width: `${liveLevelPct}%` }}
                  />
                </div>
                <span className="text-[11px] font-mono text-slate-300 w-16 text-right">
                  {status.currentDb > -85 ? `${status.currentDb}dB` : "静音"}
                </span>
              </div>
              <div className="flex items-center gap-1.5 flex-wrap text-[11px]">
                <span className="text-slate-400">已录 {status.utteranceCount} 句</span>
                {status.liveAiEnabled && (
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-mono ${
                      status.liveAiPaused
                        ? "bg-slate-500/15 text-slate-300 border-white/15"
                        : "bg-amber-500/15 text-amber-200 border-amber-400/25"
                    }`}
                    title="每累积满约 8 分钟有效语音即自动后台流式听音，停录后自动完成战报"
                  >
                    {(status.liveInFlightBatches || 0) > 0 ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <Zap className="w-3 h-3" />
                    )}
                    <span>
                      已完成 {status.liveProcessedBatches || 0} 批
                      {(status.liveInFlightBatches || 0) > 0
                        ? ` · 听音中 ${status.liveInFlightBatches}`
                        : ""}
                      {(status.liveFailedBatches || 0) > 0
                        ? ` · 待补跑 ${status.liveFailedBatches}`
                        : ""}
                      {status.liveAiPaused
                        ? " · 已暂停派发"
                        : ` · 下一批 ${fmtDur(status.liveQueuedSpeechSec || 0)}/${fmtDur(
                            status.liveBatchTargetSec || 480
                          )}`}
                    </span>
                  </span>
                )}
                {status.liveDraftSummaries && status.liveDraftSummaries.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowLiveDrafts((v) => !v)}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-sky-500/18 hover:bg-sky-500/28 text-sky-200 border border-sky-400/30 transition-colors"
                  >
                    <Sparkles className="w-3 h-3" />
                    <span>实时剧情草稿 ({status.liveDraftSummaries.length})</span>
                    {showLiveDrafts ? (
                      <ChevronUp className="w-3 h-3" />
                    ) : (
                      <ChevronDown className="w-3 h-3" />
                    )}
                  </button>
                )}
                {status.activeSpeakers.map((sp) => (
                  <span
                    key={sp}
                    className="px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-200 border border-emerald-400/30"
                  >
                    🎙 {sp}
                  </span>
                ))}
              </div>
            </div>

            {status.error && (
              <div className="text-[11px] text-rose-200 bg-rose-500/15 border border-rose-400/30 rounded-lg px-2.5 py-1.5">
                ⚠ {status.error}
              </div>
            )}

            {/* 录制中免费实时分段剧情草稿（零额外总结 Token） */}
            {showLiveDrafts &&
              status.liveDraftSummaries &&
              status.liveDraftSummaries.length > 0 && (
                <div className="rounded-xl bg-black/30 border border-white/10 p-3 space-y-2 max-h-56 overflow-y-auto scrollbar-thin">
                  <div className="flex items-center justify-between text-[11px] text-slate-400">
                    <span>今晚分段剧情草稿（已听完批次自动汇总，停录后生成正式分幕战报）</span>
                  </div>
                  {status.liveDraftSummaries.map((d) => (
                    <div
                      key={d.batchIndex}
                      className="text-xs rounded-lg bg-white/[0.03] border border-white/6 px-2.5 py-2 space-y-0.5"
                    >
                      <div className="flex items-center gap-2 text-[10px] font-mono text-sky-300">
                        <span>第 {d.batchIndex + 1} 段</span>
                        <span className="text-slate-400">{d.timeRange}</span>
                      </div>
                      <p className="text-slate-200 leading-relaxed">{d.summary}</p>
                    </div>
                  ))}
                </div>
              )}
          </div>
        )}
      </div>

      {/* ==================== 2. 固定高度的日期切换器 + 当日场次胶囊（存 100 天也不占首屏！） ==================== */}
      {groupedDays.length === 0 ? (
        <div className="rounded-2xl bg-white/[0.03] border border-dashed border-white/10 py-14 px-6 text-center space-y-2">
          <AudioLines className="w-9 h-9 text-slate-500 mx-auto" />
          <p className="text-sm text-slate-300 font-medium">还没有任何开黑记录</p>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            点击上方「开始记录」让记录员进入开黑频道，结束停录即存完整录音与声学统计，并可随时生成 AI 原声战报与高光剪辑。
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="rounded-xl bg-white/[0.03] border border-white/8 p-2.5 space-y-2">
            {/* 第一行：上一天 / 当前开黑日 / 下一天 + 历史抽屉 + 当日合并按钮 */}
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={activeDayIndex < 0 || activeDayIndex >= groupedDays.length - 1}
                  onClick={() => {
                    const older = groupedDays[activeDayIndex + 1];
                    if (older) {
                      setViewDailyKey(null);
                      onSelectSession(older[1][0].id);
                    }
                  }}
                  className="p-1 rounded-lg bg-white/5 hover:bg-white/10 disabled:opacity-30 text-slate-300"
                  title="前一个开黑日"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <div className="flex items-center gap-1.5 px-2 py-1 rounded-lg bg-black/25 border border-white/8 text-xs font-medium text-white">
                  <Calendar className="w-3.5 h-3.5 text-sky-300" />
                  <span>{activeDayKey} 开黑日</span>
                  <span className="text-[10px] text-slate-400">({activeDaySessions.length} 场)</span>
                </div>
                <button
                  type="button"
                  disabled={activeDayIndex <= 0}
                  onClick={() => {
                    const newer = groupedDays[activeDayIndex - 1];
                    if (newer) {
                      setViewDailyKey(null);
                      onSelectSession(newer[1][0].id);
                    }
                  }}
                  className="p-1 rounded-lg bg-white/5 hover:bg-white/10 disabled:opacity-30 text-slate-300"
                  title="后一个开黑日"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>

              <div className="flex items-center gap-1.5 flex-wrap">
                {activeDayKey && (
                  <button
                    type="button"
                    disabled={generatingDay === activeDayKey || !status.aiConfigured}
                    onClick={() => handleGenerateDailyClick(activeDayKey)}
                    className="px-2.5 py-1 rounded-lg text-[11px] bg-sky-500/15 hover:bg-sky-500/25 disabled:opacity-40 text-sky-200 border border-sky-400/25 flex items-center gap-1 transition-colors"
                  >
                    {generatingDay === activeDayKey ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <Sparkles className="w-3 h-3" />
                    )}
                    {dailyReportMap.has(activeDayKey) ? "刷新当日总战报" : "生成当日总战报"}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShowHistoryDrawer(true)}
                  className="px-2.5 py-1 rounded-lg text-[11px] bg-white/6 hover:bg-white/12 border border-white/10 text-slate-200 flex items-center gap-1 transition-colors"
                >
                  <History className="w-3.5 h-3.5 text-sky-300" />
                  历史记录 ({sessions.length})
                </button>
              </div>
            </div>

            {/* 第二行：仅展示当前开黑日的场次胶囊（使用用户真实场次名 title，与 AI 头条解耦） */}
            <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-thin pb-0.5">
              {activeDaySessions.map((s) => {
                const active = !viewDailyKey && selectedId === s.id;
                return (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => {
                      setViewDailyKey(null);
                      onSelectSession(s.id);
                    }}
                    className={`shrink-0 px-3 py-1.5 rounded-xl border text-left transition-all flex items-center gap-2 ${
                      active
                        ? "bg-sky-500/20 border-sky-400/45 text-white shadow-sm"
                        : "bg-black/20 hover:bg-white/[0.06] border-white/8 text-slate-300"
                    }`}
                  >
                    <span className="text-xs font-medium max-w-[180px] truncate">
                      {s.starred && <span className="text-amber-300 mr-1">★</span>}
                      {s.title}
                    </span>
                    <span className="text-[10px] text-slate-400 font-mono">{fmtDur(s.durationSec)}</span>
                    {s.aiStatus === "analyzing" && (
                      <span className="text-[10px] text-sky-300 flex items-center gap-0.5">
                        <Loader2 className="w-2.5 h-2.5 animate-spin" />
                        {s.aiProgress}%
                      </span>
                    )}
                    {s.aiStatus === "done" && (
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" title="已生成战报" />
                    )}
                  </button>
                );
              })}

              {activeDayKey && dailyReportMap.has(activeDayKey) && (
                <button
                  type="button"
                  onClick={() => setViewDailyKey(viewDailyKey === activeDayKey ? null : activeDayKey)}
                  className={`shrink-0 px-3 py-1.5 rounded-xl border text-xs font-medium flex items-center gap-1 transition-all ${
                    viewDailyKey === activeDayKey
                      ? "bg-amber-500/25 border-amber-400/45 text-amber-100"
                      : "bg-amber-500/10 hover:bg-amber-500/18 border-amber-400/25 text-amber-200"
                  }`}
                >
                  <Layers className="w-3 h-3" />
                  当日总战报
                </button>
              )}
            </div>
          </div>

          {/* ==================== 3A. 当日合并总战报视图 ==================== */}
          {activeDailyReport && (
            <DailyReportView
              report={activeDailyReport}
              isStale={isDailyReportStale}
              refreshing={generatingDay === activeDailyReport.dayKey}
              onRefresh={() => handleGenerateDailyClick(activeDailyReport.dayKey)}
              onBack={() => setViewDailyKey(null)}
              onExportPoster={() => openPosterPreview({ kind: "daily", data: activeDailyReport })}
              onJumpEvent={handleJumpDailyEvent}
            />
          )}

          {/* ==================== 3B. 单场详情工作区（首屏聚焦「今晚发生了什么」 + 4 分区） ==================== */}
          {!activeDailyReport && (
            <>
              {(loadingDetail || loadingList) && !safeDetail ? (
                <div className="py-12 flex items-center justify-center gap-2 text-xs text-slate-400">
                  <Loader2 className="w-4 h-4 animate-spin text-sky-400" />
                  正在加载场次详情...
                </div>
              ) : safeDetail ? (
                <div className="space-y-4">
                  {/* 场次头图卡片：场次名与 AI 战报标题清晰分层 + 快捷分享/下载/分析触发 */}
                  <div className="rounded-2xl bg-gradient-to-br from-white/[0.06] via-slate-900/45 to-sky-500/[0.06] border border-white/10 p-4 space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-1">
                        {/* 场次自定义名称（独立于 AI 头条，重命名立刻可见！） */}
                        {editingTitle ? (
                          <div className="flex items-center gap-2">
                            <input
                              type="text"
                              maxLength={80}
                              value={titleDraft}
                              onChange={(e) => setTitleDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" && titleDraft.trim()) {
                                  onRenameSession(safeDetail.id, titleDraft.trim());
                                  setEditingTitle(false);
                                } else if (e.key === "Escape") {
                                  setEditingTitle(false);
                                }
                              }}
                              autoFocus
                              className="flex-1 bg-black/40 border border-sky-400/50 rounded-lg px-2.5 py-1 text-xs text-white outline-none"
                            />
                            <button
                              type="button"
                              onClick={() => {
                                if (titleDraft.trim()) onRenameSession(safeDetail.id, titleDraft.trim());
                                setEditingTitle(false);
                              }}
                              className="px-2.5 py-1 rounded-lg bg-sky-500 text-white text-xs"
                            >
                              保存
                            </button>
                          </div>
                        ) : (
                          <div className="flex items-center gap-2 flex-wrap text-xs text-slate-400">
                            <span className="font-medium text-slate-300">{safeDetail.title}</span>
                            <button
                              type="button"
                              onClick={() => {
                                setTitleDraft(safeDetail.title);
                                setEditingTitle(true);
                              }}
                              className="text-slate-500 hover:text-white"
                              title="重命名场次"
                            >
                              <Edit3 className="w-3 h-3" />
                            </button>
                            <span>·</span>
                            <span>
                              {new Date(safeDetail.startedAt).toLocaleTimeString("zh-CN", {
                                hour: "2-digit",
                                minute: "2-digit",
                                hour12: false,
                              })}
                            </span>
                            <span>·</span>
                            <span>总长 {fmtDur(safeDetail.durationSec)}</span>
                            <span>·</span>
                            <span>{safeDetail.speakerCount} 人参战</span>
                            {safeDetail.audioAvailable ? (
                              <span className="text-slate-500">({fmtBytes(safeDetail.audioSize)})</span>
                            ) : (
                              <span className="text-amber-300/80">(完整录音已过期清理)</span>
                            )}
                          </div>
                        )}

                        {/* AI 战报大标题 */}
                        <div className="flex items-center gap-2 flex-wrap pt-0.5">
                          <h3 className="text-lg font-bold text-white leading-snug">
                            {safeDetail.aiReport?.headline || "本场录音与声学档案已就绪"}
                          </h3>
                          {safeDetail.aiReport?.overallMood && (
                            <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-200 border border-emerald-400/30">
                              {safeDetail.aiReport.overallMood}
                            </span>
                          )}
                        </div>
                        {safeDetail.aiReport?.subtitle && (
                          <p className="text-xs text-sky-300/90">{safeDetail.aiReport.subtitle}</p>
                        )}
                      </div>

                      {/* 顶部高频操作按钮 */}
                      <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
                        <button
                          type="button"
                          onClick={() => openPosterPreview({ kind: "session", data: safeDetail })}
                          className="px-2.5 py-1.5 rounded-xl text-xs bg-sky-500/15 hover:bg-sky-500/25 border border-sky-400/30 text-sky-200 font-medium flex items-center gap-1 transition-colors"
                        >
                          <ImageDown className="w-3.5 h-3.5" />
                          分享长图
                        </button>
                        {safeDetail.audioAvailable && (
                          <button
                            type="button"
                            onClick={() => onToggleStar(safeDetail.id, !safeDetail.starred)}
                            className={`px-2.5 py-1.5 rounded-xl text-xs border transition-colors flex items-center gap-1 ${
                              safeDetail.starred
                                ? "bg-amber-500/20 border-amber-400/40 text-amber-200"
                                : "bg-white/5 hover:bg-white/10 border-white/10 text-slate-300"
                            }`}
                            title="星标锁定后永久保留完整录音"
                          >
                            <Star className={`w-3.5 h-3.5 ${safeDetail.starred ? "fill-current" : ""}`} />
                            {safeDetail.starred ? "已锁" : "星标"}
                          </button>
                        )}
                        {safeDetail.audioAvailable && (
                          <a
                            href={api.getRecapSessionAudioUrl(safeDetail.id, true)}
                            className="p-1.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-emerald-300 transition-colors"
                            title="下载完整录音"
                          >
                            <Download className="w-3.5 h-3.5" />
                          </a>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            if (window.confirm(`确定删除「${safeDetail.title}」及其完整录音与高光吗？`)) {
                              onDeleteSession(safeDetail.id);
                            }
                          }}
                          className="p-1.5 rounded-xl bg-white/5 hover:bg-rose-500/20 border border-white/10 hover:border-rose-400/30 text-slate-400 hover:text-rose-200 transition-colors"
                          title="删除该场次"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* AI 分析状态条：分析中支持取消；有旧战报时重写失败仍独立显式告警 */}
                    {safeDetail.aiStatus === "analyzing" ? (
                      <div className="rounded-xl bg-sky-500/12 border border-sky-400/25 p-3 space-y-2">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="text-sky-200 font-medium flex items-center gap-2 min-w-0">
                            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                            <span className="truncate">
                              {safeDetail.aiStage || "正在流式原声分析..."}
                            </span>
                          </span>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className="font-mono text-sky-300">{safeDetail.aiProgress}%</span>
                            <button
                              type="button"
                              onClick={() => onCancelAnalyze(safeDetail.id)}
                              className="px-2 py-0.5 rounded-lg bg-white/8 hover:bg-rose-500/25 border border-white/10 hover:border-rose-400/35 text-[11px] text-slate-300 hover:text-rose-200 transition-colors"
                              title="停止后续分析（已完成听音批次会保留在断点缓存中）"
                            >
                              停止
                            </button>
                          </div>
                        </div>
                        <div className="h-1.5 rounded-full bg-black/40 overflow-hidden">
                          <div
                            className="h-full rounded-full bg-gradient-to-r from-sky-400 via-indigo-400 to-purple-400 transition-all duration-300"
                            style={{ width: `${Math.max(5, safeDetail.aiProgress)}%` }}
                          />
                        </div>
                      </div>
                    ) : !safeDetail.aiReport ? (
                      <div className="rounded-xl bg-indigo-500/12 border border-sky-400/25 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                        <div className="text-xs space-y-0.5">
                          <div className="font-medium text-white flex items-center gap-1.5">
                            <Sparkles className="w-3.5 h-3.5 text-amber-300" />
                            {safeDetail.aiStatus === "error"
                              ? "上次 AI 分析中断（已完成批次已自动断点存档）"
                              : safeDetail.aiStage || "手动触发 AI 原声多模态分析 & 自动剪辑高光"}
                          </div>
                          <p className="text-[11px] text-slate-400">
                            {safeDetail.aiStatus === "error"
                              ? safeDetail.aiError
                              : `剔除静音后约 ${fmtDur(safeDetail.effectiveSpeechSec)} 有效人声（预估音频输入 ~${estimatedAudioTokens.toLocaleString()} tokens）`}
                          </p>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {!status.aiConfigured ? (
                            <button
                              type="button"
                              onClick={onJumpToSettings}
                              className="px-3 py-1.5 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/35 text-amber-200 text-xs"
                            >
                              先去配置 AI 接口
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={!safeDetail.audioAvailable && cachedBatchCount === 0}
                              onClick={() => onTriggerAnalyze(safeDetail.id, { forceRestart: false })}
                              className="px-3.5 py-2 rounded-xl bg-gradient-to-r from-indigo-500 to-sky-500 hover:from-indigo-400 hover:to-sky-400 disabled:opacity-40 text-white text-xs font-medium flex items-center gap-1.5 shadow-md"
                            >
                              <Sparkles className="w-3.5 h-3.5" />
                              {cachedBatchCount > 0
                                ? `继续生成 (${cachedBatchCount}${cachedTotalBatches > 0 ? `/${cachedTotalBatches}` : ""} 批已存档)`
                                : "生成 AI 原声战报 & 剪高光"}
                            </button>
                          )}
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {safeDetail.aiStatus === "error" && (
                          <div className="rounded-xl bg-rose-500/12 border border-rose-400/30 px-3 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                            <div className="space-y-0.5 min-w-0">
                              <div className="text-rose-200 font-medium">
                                上次战报重写未完成（当前仍显示旧版战报）
                              </div>
                              <p className="text-[11px] text-rose-200/75 truncate">
                                {safeDetail.aiError || "请检查接口配置后重试"}
                              </p>
                            </div>
                            <button
                              type="button"
                              onClick={() => onTriggerAnalyze(safeDetail.id, { forceRestart: false })}
                              className="px-2.5 py-1 rounded-lg bg-rose-500/25 hover:bg-rose-500/35 border border-rose-400/35 text-rose-100 text-[11px] shrink-0"
                            >
                              重新生成战报
                            </button>
                          </div>
                        )}
                        <div className="pt-1 border-t border-white/8 flex items-center justify-between gap-2 flex-wrap text-[11px] text-slate-400">
                          <button
                            type="button"
                            onClick={() => setShowAiDetails((v) => !v)}
                            className="hover:text-slate-200 flex items-center gap-1 transition-colors"
                          >
                            <Sparkles className="w-3 h-3 text-amber-300" />
                            <span>分析详情与重写</span>
                            {showAiDetails ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                          </button>
                          {showAiDetails && (
                            <div className="flex items-center gap-2 flex-wrap">
                              <span>
                                {safeDetail.aiReport.audioModel} ·{" "}
                                {typeof safeDetail.aiReport.tokenUsage.newTokens === "number"
                                  ? `本次新增 ${safeDetail.aiReport.tokenUsage.newTokens.toLocaleString()} / 累计 ${safeDetail.aiReport.tokenUsage.totalTokens.toLocaleString()} tokens`
                                  : `${safeDetail.aiReport.tokenUsage.totalTokens.toLocaleString()} tokens`}{" "}
                                · 缓存 {cachedBatchCount}/{cachedTotalBatches || safeDetail.aiReport.tokenUsage.audioBatches} 批
                              </span>
                              <button
                                type="button"
                                onClick={() => onTriggerAnalyze(safeDetail.id, { forceRestart: false })}
                                className="px-2 py-0.5 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 text-sky-200 flex items-center gap-1"
                              >
                                <RefreshCw className="w-3 h-3" />
                                复用缓存重写
                              </button>
                              <button
                                type="button"
                                disabled={!safeDetail.audioAvailable}
                                onClick={() => {
                                  if (window.confirm("清空原声缓存并从头重新听音频分析吗？")) {
                                    onTriggerAnalyze(safeDetail.id, { forceRestart: true });
                                  }
                                }}
                                className="px-2 py-0.5 rounded-lg bg-white/8 hover:bg-white/15 disabled:opacity-35 text-slate-300"
                              >
                                从头重听
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* ==================== 4 分区切换导航 ==================== */}
                  <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-thin pb-0.5">
                    {(
                      [
                        { id: "report" as const, label: "战报", icon: <Crown className="w-3.5 h-3.5" /> },
                        {
                          id: "highlights" as const,
                          label: "高光",
                          badge: safeDetail.highlights.length || undefined,
                          icon: <Scissors className="w-3.5 h-3.5" />,
                        },
                        {
                          id: "members" as const,
                          label: "成员",
                          badge: safeDetail.speakerCount || undefined,
                          icon: <Users className="w-3.5 h-3.5" />,
                        },
                        {
                          id: "audio" as const,
                          label: "录音与检索",
                          icon: <AudioLines className="w-3.5 h-3.5" />,
                        },
                      ]
                    ).map((item) => {
                      const active = subTab === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => setSubTab(item.id)}
                          className={`px-3.5 py-2 rounded-xl text-xs font-medium transition-all flex items-center gap-1.5 shrink-0 border ${
                            active
                              ? "bg-sky-500/20 border-sky-400/45 text-white shadow-sm"
                              : "bg-white/[0.04] hover:bg-white/[0.08] border-white/8 text-slate-400 hover:text-white"
                          }`}
                        >
                          {item.icon}
                          <span>{item.label}</span>
                          {item.badge !== undefined && (
                            <span className="text-[10px] px-1.5 py-0.2 rounded-full bg-white/10 text-slate-200">
                              {item.badge}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  {/* ==================== 分区 1：战报（首屏直达乐子） ==================== */}
                  {subTab === "report" && (
                    <div className="space-y-4">
                      {/* 综述 & MVP */}
                      {safeDetail.aiReport && (
                        <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-3">
                          <p className="text-sm text-slate-200 leading-relaxed whitespace-pre-line">
                            {safeDetail.aiReport.summary}
                          </p>
                          {safeDetail.aiReport.mvp && (
                            <div className="rounded-xl bg-gradient-to-r from-amber-500/15 via-orange-500/10 to-rose-500/15 border border-amber-400/30 p-3 flex items-start gap-3">
                              <Crown className="w-5 h-5 text-amber-300 shrink-0 mt-0.5" />
                              <div className="text-xs space-y-0.5">
                                <div className="text-amber-200 font-semibold">
                                  本场 MVP：{safeDetail.aiReport.mvp.speaker} ·「{safeDetail.aiReport.mvp.title}」
                                </div>
                                <p className="text-amber-100/80">{safeDetail.aiReport.mvp.reason}</p>
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                      {/* 整晚分幕剧情 + 归属事件合一时间轴（播放中自动高亮当前章节；旧战报无分幕时回退下方独立事件线） */}
                      {safeDetail.aiReport?.chapters && safeDetail.aiReport.chapters.length > 0 && (() => {
                        const chapters = safeDetail.aiReport!.chapters!;
                        const allEvents = safeDetail.aiReport!.events || [];
                        // 按时间区间把每个大事件精准归属到对应章节
                        const chapterEvents: Array<typeof allEvents> = chapters.map(() => []);
                        for (const ev of allEvents) {
                          let targetIdx = chapters.findIndex(
                            (ch, i) =>
                              ev.offsetSec >= ch.startSec &&
                              (ev.offsetSec <= ch.endSec || i === chapters.length - 1)
                          );
                          if (targetIdx < 0) {
                            targetIdx = chapters.reduce(
                              (best, ch, i) =>
                                Math.abs(ev.offsetSec - ch.startSec) <
                                Math.abs(ev.offsetSec - chapters[best].startSec)
                                  ? i
                                  : best,
                              0
                            );
                          }
                          chapterEvents[targetIdx].push(ev);
                        }

                        return (
                          <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-3">
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                              <h4 className="text-sm font-semibold text-white flex items-center gap-1.5">
                                <Sparkles className="w-4 h-4 text-sky-300" />
                                整晚剧情分幕
                              </h4>
                              <span className="text-[11px] text-slate-400">
                                {safeDetail.audioAvailable
                                  ? `共 ${chapters.length} 幕 · 点击播放直跳该幕，展开可定位具体事件`
                                  : `共 ${chapters.length} 幕 · 完整录音已过期${
                                      safeDetail.highlights.length > 0
                                        ? `（仍可播放 ${safeDetail.highlights.length} 段高光）`
                                        : ""
                                    }`}
                              </span>
                            </div>
                            <div className="space-y-2.5">
                              {chapters.map((ch, idx) => {
                                const evs = chapterEvents[idx] || [];
                                const isPlayingHere =
                                  mainPlaying &&
                                  audioCurrentTime >= ch.startSec &&
                                  audioCurrentTime <= Math.max(ch.endSec, ch.startSec + 1);
                                const isExpanded = Boolean(expandedChapterEvents[idx]);
                                return (
                                  <div
                                    key={`${ch.startSec}-${idx}`}
                                    className={`relative pl-4 py-3 pr-3 rounded-xl border transition-colors ${
                                      isPlayingHere
                                        ? "bg-sky-500/12 border-sky-400/45 shadow-sm shadow-sky-950/40"
                                        : "bg-black/22 border-white/8 hover:border-sky-400/30"
                                    }`}
                                  >
                                    <span
                                      className={`absolute left-0 top-3 bottom-3 w-1 rounded-r-full ${
                                        isPlayingHere
                                          ? "bg-sky-400"
                                          : "bg-gradient-to-b from-sky-400/80 to-indigo-500/60"
                                      }`}
                                    />
                                    <div className="flex items-center justify-between gap-2 flex-wrap">
                                      <div className="flex items-center gap-2 min-w-0 flex-wrap">
                                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-200 border border-sky-400/30">
                                          {String(idx + 1).padStart(2, "0")}
                                        </span>
                                        <span className="text-xs sm:text-sm font-semibold text-white">
                                          {ch.title}
                                        </span>
                                        {ch.mood && (
                                          <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-white/8 text-slate-300">
                                            {ch.mood}
                                          </span>
                                        )}
                                        {isPlayingHere && (
                                          <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-sky-500/25 text-sky-200">
                                            播放中
                                          </span>
                                        )}
                                      </div>
                                      <div className="flex items-center gap-1.5 shrink-0">
                                        {evs.length > 0 && (
                                          <button
                                            type="button"
                                            onClick={() =>
                                              setExpandedChapterEvents((prev) => ({
                                                ...prev,
                                                [idx]: !prev[idx],
                                              }))
                                            }
                                            className="px-2 py-1 rounded-lg bg-white/6 hover:bg-white/12 text-[11px] text-slate-300 flex items-center gap-1 transition-colors"
                                          >
                                            <span>{evs.length} 事件</span>
                                            {isExpanded ? (
                                              <ChevronUp className="w-3 h-3" />
                                            ) : (
                                              <ChevronDown className="w-3 h-3" />
                                            )}
                                          </button>
                                        )}
                                        <button
                                          type="button"
                                          disabled={!safeDetail.audioAvailable}
                                          onClick={() => seekMainAudio(ch.startSec, true)}
                                          className="font-mono text-xs px-2.5 py-1 rounded-lg bg-sky-500/18 hover:bg-sky-500/30 disabled:opacity-40 text-sky-200 transition-colors"
                                          title={
                                            safeDetail.audioAvailable
                                              ? "点击从本幕开头播放原声"
                                              : "完整录音已过期"
                                          }
                                        >
                                          ▶ {ch.timeRange}
                                        </button>
                                      </div>
                                    </div>
                                    <p className="text-xs text-slate-300 leading-relaxed mt-1.5">
                                      {ch.summary}
                                    </p>
                                    {ch.highlightNote && (
                                      <div className="mt-1.5 text-[11px] text-amber-200/90 bg-amber-500/10 border border-amber-400/20 rounded-lg px-2.5 py-1">
                                        💡 {ch.highlightNote}
                                      </div>
                                    )}
                                    {isExpanded && evs.length > 0 && (
                                      <div className="mt-2.5 pt-2 border-t border-white/8 space-y-1.5">
                                        {evs.map((ev, eIdx) => (
                                          <div
                                            key={`${ev.offsetSec}-${eIdx}`}
                                            className="flex items-start gap-2 p-2 rounded-lg bg-black/25 border border-white/5"
                                          >
                                            <button
                                              type="button"
                                              disabled={!safeDetail.audioAvailable}
                                              onClick={() => seekMainAudio(ev.offsetSec, true)}
                                              className="shrink-0 font-mono text-[11px] px-2 py-0.5 rounded bg-sky-500/15 hover:bg-sky-500/28 disabled:opacity-40 text-sky-300"
                                            >
                                              ▶ {ev.timeLabel}
                                            </button>
                                            <div className="min-w-0 flex-1 text-xs">
                                              <div className="flex items-center gap-1.5 flex-wrap">
                                                <span className="font-medium text-white">
                                                  {ev.title}
                                                </span>
                                                {ev.mood && (
                                                  <span className="text-[10px] px-1.5 py-0.2 rounded bg-white/8 text-slate-300">
                                                    {ev.mood}
                                                  </span>
                                                )}
                                              </div>
                                              {ev.description && (
                                                <p className="text-[11px] text-slate-400 mt-0.5">
                                                  {ev.description}
                                                </p>
                                              )}
                                            </div>
                                            {safeDetail.audioAvailable && (
                                              <button
                                                type="button"
                                                onClick={() =>
                                                  openCustomClipAt(
                                                    Math.max(0, ev.offsetSec - 2),
                                                    ev.offsetSec + 12,
                                                    ev.title
                                                  )
                                                }
                                                className="shrink-0 p-1.5 rounded-lg bg-white/5 hover:bg-amber-500/20 text-slate-400 hover:text-amber-200"
                                                title="把这一段剪成高光"
                                              >
                                                <Scissors className="w-3.5 h-3.5" />
                                              </button>
                                            )}
                                          </div>
                                        ))}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })()}

                      {/* 精选 Top 3 高光速听入口 */}
                      {safeDetail.highlights.length > 0 && (
                        <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-2.5">
                          <div className="flex items-center justify-between">
                            <h4 className="text-sm font-semibold text-white flex items-center gap-1.5">
                              <Sparkles className="w-4 h-4 text-amber-300" />
                              今晚最值得回听的片段
                            </h4>
                            <button
                              type="button"
                              onClick={() => setSubTab("highlights")}
                              className="text-xs text-sky-300 hover:text-sky-200"
                            >
                              查看全部 {safeDetail.highlights.length} 段 →
                            </button>
                          </div>
                          <div className="space-y-1.5">
                            {safeDetail.highlights.slice(0, 3).map((hl) => {
                              const isCurrent = activeHlId === hl.id;
                              const isPlaying = isCurrent && hlPlaying;
                              return (
                                <div
                                  key={hl.id}
                                  className="flex items-center gap-2.5 p-2.5 rounded-xl bg-black/25 border border-white/8 hover:border-white/15 transition-colors"
                                >
                                  <button
                                    type="button"
                                    onClick={() => togglePlayHighlight(safeDetail.id, hl)}
                                    className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 transition-colors ${
                                      isPlaying
                                        ? "bg-amber-400 text-slate-950"
                                        : "bg-white/10 hover:bg-white/18 text-white"
                                    }`}
                                  >
                                    {isPlaying ? (
                                      <Pause className="w-3.5 h-3.5" />
                                    ) : (
                                      <Play className="w-3.5 h-3.5 ml-0.5" />
                                    )}
                                  </button>
                                  <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-2">
                                      <span className="text-xs font-semibold text-white truncate">
                                        {hl.title}
                                      </span>
                                      <span className="text-[10px] font-mono text-slate-400 shrink-0">
                                        {fmtDur(hl.startSec)} · {Math.round(hl.durationSec)}s
                                      </span>
                                    </div>
                                    <p className="text-[11px] text-slate-400 truncate">{hl.reason}</p>
                                  </div>
                                  <button
                                    type="button"
                                    disabled={Boolean(hl.importedSfxId) || importingSfxId === hl.id}
                                    onClick={() => handleImportSfx(safeDetail.id, hl.id)}
                                    className={`px-2 py-1 rounded-lg text-[11px] shrink-0 flex items-center gap-1 ${
                                      hl.importedSfxId
                                        ? "bg-emerald-500/18 text-emerald-300"
                                        : "bg-purple-500/20 hover:bg-purple-500/30 text-purple-200"
                                    }`}
                                  >
                                    {hl.importedSfxId ? <Check className="w-3 h-3" /> : <Zap className="w-3 h-3" />}
                                    {hl.importedSfxId ? "已存音效" : "存音效"}
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {/* 零成本「本场趣味声学之最」徽章墙 */}
                      {acousticAwards.length > 0 && (
                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                          {acousticAwards.map((aw) => (
                            <div
                              key={aw.badge}
                              className={`rounded-xl bg-gradient-to-br ${aw.color} border p-3 space-y-1`}
                            >
                              <div className="text-[11px] text-slate-300 flex items-center gap-1.5">
                                <span>{aw.icon}</span>
                                <span className="font-medium">{aw.badge}</span>
                              </div>
                              <div className="text-sm font-bold text-white truncate">{aw.winner}</div>
                              <div className="text-[10px] text-slate-300/80 truncate">{aw.metric}</div>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* 兼容旧战报（无 chapters 时才展示独立大事件时间线，避免与分幕重复） */}
                      {safeDetail.aiReport &&
                        (!safeDetail.aiReport.chapters || safeDetail.aiReport.chapters.length === 0) &&
                        safeDetail.aiReport.events.length > 0 && (
                        <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-2.5">
                          <h4 className="text-sm font-semibold text-white flex items-center gap-1.5">
                            <Activity className="w-4 h-4 text-sky-300" />
                            本场大事件时间线
                          </h4>
                          <div className="space-y-1.5">
                            {safeDetail.aiReport.events.map((ev, idx) => (
                              <div
                                key={`${ev.offsetSec}-${idx}`}
                                className="flex items-start gap-2.5 p-2.5 rounded-xl bg-black/20 border border-white/5 hover:border-white/12 transition-colors"
                              >
                                <button
                                  type="button"
                                  disabled={!safeDetail.audioAvailable}
                                  onClick={() => seekMainAudio(ev.offsetSec, true)}
                                  className="shrink-0 font-mono text-[11px] px-2 py-0.5 rounded bg-sky-500/15 hover:bg-sky-500/28 disabled:opacity-40 text-sky-300"
                                  title={safeDetail.audioAvailable ? "点击从此处播放原声" : "完整录音已过期"}
                                >
                                  ▶ {ev.timeLabel}
                                </button>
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
                                {safeDetail.audioAvailable && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      openCustomClipAt(
                                        Math.max(0, ev.offsetSec - 2),
                                        ev.offsetSec + 12,
                                        ev.title
                                      )
                                    }
                                    className="shrink-0 p-1.5 rounded-lg bg-white/5 hover:bg-amber-500/20 text-slate-400 hover:text-amber-200"
                                    title="把这一段剪成高光"
                                  >
                                    <Scissors className="w-3.5 h-3.5" />
                                  </button>
                                )}
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* 未生成战报时直接在首屏提供完整录音快捷播放入口 */}
                      {!safeDetail.aiReport && safeDetail.audioAvailable && (
                        <RecapAudioPlayer
                          sessionId={safeDetail.id}
                          durationSec={effectiveDuration}
                          currentTimeSec={audioCurrentTime}
                          playing={mainPlaying}
                          buffering={mainBuffering}
                          audioError={mainAudioError}
                          playbackRate={playbackRate}
                          volume={volume}
                          muted={muted}
                          highlights={safeDetail.highlights}
                          resumePromptSec={resumePromptSec}
                          onTogglePlay={toggleMainPlay}
                          onSeek={seekMainAudio}
                          onSkip={skipMain}
                          onCycleRate={cycleRate}
                          onVolumeChange={(v) => {
                            setVolume(v);
                            setMuted(v === 0);
                          }}
                          onToggleMute={() => setMuted((m) => !m)}
                          onOpenCustomClip={(sec) => openCustomClipAt(sec)}
                          onResumeSaved={() => {
                            if (resumePromptSec !== null) seekMainAudio(resumePromptSec, true);
                          }}
                          onDismissResume={() => setResumePromptSec(null)}
                          onVisibilityChange={setMainPlayerInView}
                        />
                      )}
                    </div>
                  )}

                  {/* ==================== 分区 2：高光（全部高光 + 手动剪辑试听 + 存音效板） ==================== */}
                  {subTab === "highlights" && (
                    <div className="space-y-4">
                      {/* 内联手动剪辑与选区试听面板 */}
                      {clipPanelState.open && safeDetail.audioAvailable && (
                        <RecapClipPanel
                          durationSec={effectiveDuration}
                          currentTimeSec={audioCurrentTime}
                          initialStartSec={clipPanelState.startSec}
                          initialEndSec={clipPanelState.endSec}
                          initialTitle={clipPanelState.title}
                          previewing={Boolean(previewRange) && mainPlaying}
                          previewLoop={Boolean(previewRange?.loop)}
                          onStartPreview={startClipPreview}
                          onStopPreview={stopClipPreview}
                          onSave={async (payload) => {
                            const created = await onCreateCustomHighlight(safeDetail.id, payload);
                            if (created) {
                              setJustCreatedHlId(created.id);
                              setTimeout(() => setJustCreatedHlId(null), 3500);
                              return true;
                            }
                            return false;
                          }}
                          onClose={() => setClipPanelState((p) => ({ ...p, open: false }))}
                        />
                      )}

                      <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-3">
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <button
                              type="button"
                              onClick={() => setHlCategoryFilter("all")}
                              className={`text-[11px] px-2.5 py-1 rounded-lg ${
                                hlCategoryFilter === "all"
                                  ? "bg-sky-500/25 text-sky-200 border border-sky-400/35"
                                  : "bg-white/5 text-slate-400 hover:text-white"
                              }`}
                            >
                              全部 ({safeDetail.highlights.length})
                            </button>
                            {(Object.keys(CATEGORY_META) as RecapHighlightCategory[]).map((cat) => {
                              const count = safeDetail.highlights.filter((h) => h.category === cat).length;
                              if (count === 0) return null;
                              return (
                                <button
                                  key={cat}
                                  type="button"
                                  onClick={() => setHlCategoryFilter(cat)}
                                  className={`text-[11px] px-2.5 py-1 rounded-lg border ${
                                    hlCategoryFilter === cat
                                      ? CATEGORY_META[cat].color
                                      : "bg-white/5 border-transparent text-slate-400 hover:text-white"
                                  }`}
                                >
                                  {CATEGORY_META[cat].label} ({count})
                                </button>
                              );
                            })}
                          </div>

                          {safeDetail.audioAvailable && !clipPanelState.open && (
                            <button
                              type="button"
                              onClick={() => openCustomClipAt(audioCurrentTime)}
                              className="px-3 py-1.5 rounded-xl bg-amber-500/18 hover:bg-amber-500/28 border border-amber-400/35 text-amber-200 text-xs font-medium flex items-center gap-1"
                            >
                              <Plus className="w-3.5 h-3.5" />
                              手动剪一段高光
                            </button>
                          )}
                        </div>

                        {visibleHighlights.length === 0 ? (
                          <div className="text-xs text-slate-500 bg-black/20 rounded-xl py-8 text-center border border-dashed border-white/10">
                            当前没有高光片段：可点击「手动剪一段高光」自由截取，或在「战报」中生成 AI 原声分析自动剪辑
                          </div>
                        ) : (
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                            {visibleHighlights.map((hl) => {
                              const cat = CATEGORY_META[hl.category] || CATEGORY_META.moment;
                              const isCurrent = activeHlId === hl.id;
                              const isPlaying = isCurrent && hlPlaying;
                              const hlPct =
                                isCurrent && hlProgress.dur > 0
                                  ? Math.min(100, (hlProgress.cur / hlProgress.dur) * 100)
                                  : 0;
                              const isNew = justCreatedHlId === hl.id;

                              return (
                                <div
                                  key={hl.id}
                                  className={`rounded-xl bg-black/25 border p-3.5 space-y-2.5 flex flex-col justify-between transition-all ${
                                    isNew
                                      ? "border-amber-400 ring-2 ring-amber-400/35"
                                      : "border-white/10"
                                  }`}
                                >
                                  <div className="space-y-1.5">
                                    <div className="flex items-center justify-between gap-2">
                                      <div className="flex items-center gap-1.5">
                                        <span className={`text-[10px] px-2 py-0.5 rounded-full border ${cat.color}`}>
                                          {cat.label}
                                        </span>
                                        {hl.custom && (
                                          <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-purple-500/20 text-purple-200 border border-purple-400/30">
                                            手动剪辑
                                          </span>
                                        )}
                                      </div>
                                      <button
                                        type="button"
                                        disabled={!safeDetail.audioAvailable}
                                        onClick={() => seekMainAudio(hl.startSec, true)}
                                        className="text-[10px] font-mono text-slate-400 hover:text-sky-300 disabled:opacity-45"
                                        title={safeDetail.audioAvailable ? "在完整录音中听前后文" : "完整录音已过期"}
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

                                  {/* 可点击拖拽的高光独立进度条（暂停不消失！） */}
                                  {isCurrent && (
                                    <div className="flex items-center gap-2 text-[10px] font-mono text-amber-200">
                                      <span>{fmtDur(hlProgress.cur)}</span>
                                      <div
                                        onClick={(e) => seekHighlightBar(e, hl)}
                                        className="flex-1 h-2 py-0.5 cursor-pointer flex items-center"
                                      >
                                        <div className="w-full h-1.5 rounded-full bg-white/12 overflow-hidden">
                                          <div
                                            className="h-full bg-amber-400 transition-all duration-100"
                                            style={{ width: `${hlPct}%` }}
                                          />
                                        </div>
                                      </div>
                                      <span>{fmtDur(hlProgress.dur || hl.durationSec)}</span>
                                    </div>
                                  )}

                                  <div className="flex items-center gap-1.5 pt-1.5 border-t border-white/8">
                                    <button
                                      type="button"
                                      onClick={() => togglePlayHighlight(safeDetail.id, hl)}
                                      className={`px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1 transition-colors ${
                                        isPlaying
                                          ? "bg-amber-400 text-slate-950"
                                          : "bg-white/10 hover:bg-white/15 text-white"
                                      }`}
                                    >
                                      {isPlaying ? (
                                        <Pause className="w-3.5 h-3.5" />
                                      ) : (
                                        <Play className="w-3.5 h-3.5" />
                                      )}
                                      {isPlaying ? "暂停" : isCurrent && hlProgress.cur > 0 ? "继续" : "试听"}
                                    </button>
                                    <a
                                      href={api.getRecapHighlightAudioUrl(safeDetail.id, hl.id, true)}
                                      className="px-2 py-1.5 rounded-lg text-xs bg-white/5 hover:bg-white/10 text-slate-300 flex items-center gap-1"
                                    >
                                      <Download className="w-3.5 h-3.5" />
                                    </a>
                                    <button
                                      type="button"
                                      disabled={Boolean(hl.importedSfxId) || importingSfxId === hl.id}
                                      onClick={() => handleImportSfx(safeDetail.id, hl.id)}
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
                                    <button
                                      type="button"
                                      onClick={() => handleDeleteHighlightWithConfirm(safeDetail.id, hl)}
                                      className="p-1.5 rounded-lg bg-white/5 hover:bg-rose-500/20 text-slate-500 hover:text-rose-300 transition-colors"
                                      title="删除高光（带确认）"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {/* ==================== 分区 3：成员（个人画像 + 情绪分布 + 声学排行 + 接话榜） ==================== */}
                  {subTab === "members" && (
                    <div className="space-y-4">
                      {/* 全频道 6 维情绪构成分布 */}
                      {safeDetail.aiReport?.emotionBreakdown &&
                        safeDetail.aiReport.emotionBreakdown.length > 0 && (
                          <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-3">
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                              <h4 className="text-sm font-semibold text-white">💓 全场情绪构成分布</h4>
                              <span className="text-[11px] text-slate-400">
                                点击任意情绪可直筛原声逐字稿
                              </span>
                            </div>
                            <div className="h-3 rounded-full overflow-hidden flex bg-black/35">
                              {safeDetail.aiReport.emotionBreakdown.map((item) => (
                                <button
                                  key={item.key}
                                  type="button"
                                  onClick={() => handleEmotionFilterClick(item.key)}
                                  style={{ width: `${Math.max(4, item.percent)}%` }}
                                  className={`${EMOTION_META[item.key].barClass} hover:brightness-110 transition-all`}
                                  title={`${item.label}: ${item.percent}% (${item.count}段)`}
                                />
                              ))}
                            </div>
                            <div className="flex items-center gap-2 flex-wrap">
                              {safeDetail.aiReport.emotionBreakdown.map((item) => (
                                <button
                                  key={item.key}
                                  type="button"
                                  onClick={() => handleEmotionFilterClick(item.key)}
                                  className={`text-xs px-2.5 py-1 rounded-full border flex items-center gap-1.5 ${EMOTION_META[item.key].chipClass}`}
                                >
                                  <span>{EMOTION_META[item.key].emoji}</span>
                                  <span>{item.label}</span>
                                  <span className="font-mono font-semibold">{item.percent}%</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}

                      {/* 成员战报画像 */}
                      {safeDetail.aiReport && safeDetail.aiReport.personas.length > 0 && (
                        <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-3">
                          <h4 className="text-sm font-semibold text-white">🎭 成员战报画像</h4>
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                            {safeDetail.aiReport.personas.map((p) => {
                              const stat = safeDetail.speakerStats.find((s) => s.speaker === p.speaker);
                              const spEmotions = safeDetail.aiReport?.speakerEmotions?.[p.speaker] || [];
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
                                      <span>
                                        发言 {fmtDur(stat.speakingSec)} · {stat.utteranceCount}句 ({stat.speakingRatio}%)
                                      </span>
                                      <span>·</span>
                                      <span>均 {stat.avgDb}dB / 峰 {stat.peakDb}dB</span>
                                      {stat.clippingCount > 0 && (
                                        <span className="text-rose-300">🔥 爆麦 {stat.clippingCount} 次</span>
                                      )}
                                    </div>
                                  )}

                                  {spEmotions.length > 0 && (
                                    <div className="space-y-1">
                                      <div className="h-1.5 rounded-full overflow-hidden flex bg-white/8">
                                        {spEmotions.map((em) => (
                                          <div
                                            key={em.key}
                                            style={{ width: `${Math.max(5, em.percent)}%` }}
                                            className={EMOTION_META[em.key].barClass}
                                            title={`${em.label} ${em.percent}%`}
                                          />
                                        ))}
                                      </div>
                                      <div className="flex items-center gap-2 flex-wrap text-[10px] text-slate-400">
                                        {spEmotions.slice(0, 3).map((em) => (
                                          <span key={em.key}>
                                            {EMOTION_META[em.key].emoji} {em.label} {em.percent}%
                                          </span>
                                        ))}
                                      </div>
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
                                        <button
                                          key={c}
                                          type="button"
                                          onClick={() => handleWordClick(c, p.speaker)}
                                          className="text-[10px] px-1.5 py-0.5 rounded bg-white/6 hover:bg-white/15 text-slate-300 transition-colors"
                                          title={`点击检索 ${p.speaker} 说的「${c}」`}
                                        >
                                          #{c}
                                        </button>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {/* 免费本地声学排行 + 互动接话 CP 榜 */}
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-3">
                          <h4 className="text-sm font-semibold text-white flex items-center gap-1.5">
                            <Flame className="w-4 h-4 text-rose-300" />
                            成员声学排行（零成本本地统计）
                          </h4>
                          {safeDetail.speakerStats.length === 0 ? (
                            <p className="text-xs text-slate-500 py-4 text-center">本场未捕捉到有效人声</p>
                          ) : (
                            <div className="space-y-3">
                              {safeDetail.speakerStats.map((s) => (
                                <div key={s.speaker} className="space-y-1">
                                  <div className="flex items-center justify-between gap-2 text-xs">
                                    <span className="text-white font-medium truncate">{s.speaker}</span>
                                    <span className="text-[11px] text-slate-300 shrink-0">
                                      {fmtDur(s.speakingSec)} · {s.utteranceCount}句 ({s.speakingRatio}%)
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
                                  <div className="flex items-center gap-2.5 flex-wrap text-[10px] text-slate-400">
                                    <span>均音 {s.avgDb}dB</span>
                                    <span>峰值 {s.peakDb}dB</span>
                                    {s.overlapCount > 0 && (
                                      <span className="text-purple-300">⚡叠麦 {s.overlapCount}</span>
                                    )}
                                    {s.clippingCount > 0 && (
                                      <span className="text-rose-300">🔥爆麦 {s.clippingCount}次</span>
                                    )}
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
                          {safeDetail.interactions.length === 0 ? (
                            <p className="text-xs text-slate-500 py-4 text-center">
                              多人对话后自动统计谁最爱接谁的话
                            </p>
                          ) : (
                            <div className="space-y-2">
                              {safeDetail.interactions.slice(0, 6).map((pair) => (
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
                                    接话 <b className="text-white">{pair.replyCount}</b> 次 ·{" "}
                                    <span className="text-sky-300">
                                      {(pair.avgGapMs / 1000).toFixed(1)}s响应
                                    </span>
                                  </span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* ==================== 分区 4：录音与检索（完整播放器 + 心电图 + 词云 + 分页检索逐字稿） ==================== */}
                  {subTab === "audio" && (
                    <div className="space-y-4">
                      {/* 完整录音播放器 + 精准可拖拽缩放心电图 */}
                      <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-3">
                        {safeDetail.audioAvailable ? (
                          <>
                            <RecapAudioPlayer
                              sessionId={safeDetail.id}
                              durationSec={effectiveDuration}
                              currentTimeSec={audioCurrentTime}
                              playing={mainPlaying}
                              buffering={mainBuffering}
                              audioError={mainAudioError}
                              playbackRate={playbackRate}
                              volume={volume}
                              muted={muted}
                              highlights={safeDetail.highlights}
                              resumePromptSec={resumePromptSec}
                              onTogglePlay={toggleMainPlay}
                              onSeek={seekMainAudio}
                              onSkip={skipMain}
                              onCycleRate={cycleRate}
                              onVolumeChange={(v) => {
                                setVolume(v);
                                setMuted(v === 0);
                              }}
                              onToggleMute={() => setMuted((m) => !m)}
                              onOpenCustomClip={(sec) => openCustomClipAt(sec)}
                              onResumeSaved={() => {
                                if (resumePromptSec !== null) seekMainAudio(resumePromptSec, true);
                              }}
                              onDismissResume={() => setResumePromptSec(null)}
                              onVisibilityChange={setMainPlayerInView}
                            />
                            <RecapTimelineChart
                              sessionId={safeDetail.id}
                              timeline={safeDetail.timeline}
                              durationSec={effectiveDuration}
                              currentTimeSec={audioCurrentTime}
                              highlights={safeDetail.highlights}
                              songMarks={safeDetail.songMarks}
                              emotionTimeline={safeDetail.aiReport?.emotionTimeline}
                              onSeek={(sec) => seekMainAudio(sec, true)}
                            />
                          </>
                        ) : (
                          <div className="text-xs text-slate-400 bg-black/25 rounded-xl px-3.5 py-3 border border-white/8">
                            该场次完整录音文件已过期清理，无法拖动回听整场（已剪辑的高光仍可在「高光」分区试听）。
                          </div>
                        )}
                      </div>

                      {/* 词云区（点击直接定位下方逐字稿） */}
                      {safeDetail.aiReport && safeDetail.aiReport.wordCloud.length > 0 && (
                        <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-2.5">
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <div className="flex items-center gap-2">
                              <h4 className="text-sm font-semibold text-white">☁️ 高频词云 & 新梗</h4>
                              <span className="text-[11px] text-slate-400">点击词条直接过滤下方原声</span>
                            </div>
                            <div className="flex items-center gap-1 flex-wrap">
                              <button
                                type="button"
                                onClick={() => setWordFilterSpeaker("__all__")}
                                className={`text-[11px] px-2 py-0.5 rounded-lg ${
                                  wordFilterSpeaker === "__all__"
                                    ? "bg-sky-500/25 text-sky-200 border border-sky-400/35"
                                    : "bg-white/5 text-slate-400 hover:text-white"
                                }`}
                              >
                                全频道
                              </button>
                              {Object.keys(safeDetail.aiReport.speakerWords || {}).map((sp) => (
                                <button
                                  key={sp}
                                  type="button"
                                  onClick={() => setWordFilterSpeaker(sp)}
                                  className={`text-[11px] px-2 py-0.5 rounded-lg ${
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
                          <div className="flex items-center gap-2 flex-wrap py-0.5">
                            {(wordFilterSpeaker === "__all__"
                              ? safeDetail.aiReport.wordCloud
                              : safeDetail.aiReport.speakerWords?.[wordFilterSpeaker] ||
                                safeDetail.aiReport.wordCloud
                            ).map((w, idx) => {
                              const sizeClass =
                                w.weight >= 8
                                  ? "text-sm font-bold px-3 py-1"
                                  : w.weight >= 5
                                  ? "text-xs font-semibold px-2.5 py-0.5"
                                  : "text-[11px] px-2 py-0.5";
                              return (
                                <button
                                  key={`${w.word}-${idx}`}
                                  type="button"
                                  onClick={() => handleWordClick(w.word)}
                                  className={`rounded-full border transition-transform hover:scale-105 cursor-pointer ${sizeClass} ${WORD_PALETTE[idx % WORD_PALETTE.length]}`}
                                >
                                  {w.word}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {/* 原声情绪对话逐字稿（默认展开 + 上/下一条快速跳转 + 分批加载防卡顿 + 每句直剪） */}
                      <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-3">
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <h4 className="text-sm font-semibold text-white">
                            原声情绪对话检索 ({filteredUtterances.length} 条)
                          </h4>
                          {filteredUtterances.length > 0 && safeDetail.audioAvailable && (
                            <div className="flex items-center gap-1.5 text-[11px]">
                              <span className="text-slate-400 font-mono">
                                {Math.min(activeMatchIdx + 1, filteredUtterances.length)} /{" "}
                                {filteredUtterances.length}
                              </span>
                              <button
                                type="button"
                                onClick={() => {
                                  const next =
                                    (activeMatchIdx - 1 + filteredUtterances.length) %
                                    filteredUtterances.length;
                                  setActiveMatchIdx(next);
                                  seekMainAudio(filteredUtterances[next].startSec, true);
                                }}
                                className="px-2 py-0.5 rounded bg-white/8 hover:bg-white/15 text-slate-200"
                              >
                                ‹ 上一句
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  const next = (activeMatchIdx + 1) % filteredUtterances.length;
                                  setActiveMatchIdx(next);
                                  seekMainAudio(filteredUtterances[next].startSec, true);
                                }}
                                className="px-2 py-0.5 rounded bg-white/8 hover:bg-white/15 text-slate-200"
                              >
                                下一句 ›
                              </button>
                            </div>
                          )}
                        </div>

                        {/* 搜索框 + 说话人过滤 + 情绪过滤 */}
                        <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                          <div className="relative flex-1">
                            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                            <input
                              type="text"
                              value={transcriptQuery}
                              onChange={(e) => {
                                setTranscriptQuery(e.target.value);
                                setActiveMatchIdx(0);
                                setTranscriptLimit(80);
                              }}
                              placeholder="搜原话关键词、梗或成员名..."
                              className="w-full bg-black/30 border border-white/10 rounded-lg pl-8 pr-7 py-1.5 text-xs text-white outline-none focus:border-sky-400/50"
                            />
                            {transcriptQuery && (
                              <button
                                type="button"
                                onClick={() => setTranscriptQuery("")}
                                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white"
                              >
                                <X className="w-3 h-3" />
                              </button>
                            )}
                          </div>
                          <div className="flex items-center gap-1 flex-wrap">
                            <button
                              type="button"
                              onClick={() => setTranscriptSpeaker("__all__")}
                              className={`text-[11px] px-2 py-1 rounded-lg ${
                                transcriptSpeaker === "__all__"
                                  ? "bg-sky-500/25 text-sky-200"
                                  : "bg-white/5 text-slate-400 hover:text-white"
                              }`}
                            >
                              全员
                            </button>
                            {safeDetail.speakers.map((sp) => (
                              <button
                                key={sp}
                                type="button"
                                onClick={() =>
                                  setTranscriptSpeaker((prev) => (prev === sp ? "__all__" : sp))
                                }
                                className={`text-[11px] px-2 py-1 rounded-lg ${
                                  transcriptSpeaker === sp
                                    ? "bg-sky-500/25 text-sky-200"
                                    : "bg-white/5 text-slate-400 hover:text-white"
                                }`}
                              >
                                {sp}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 flex-wrap">
                          <button
                            type="button"
                            onClick={() => setTranscriptEmotion("__all__")}
                            className={`text-[10px] px-2 py-0.5 rounded-full border ${
                              transcriptEmotion === "__all__"
                                ? "bg-white/15 text-white border-white/25"
                                : "bg-white/5 text-slate-400 border-white/8 hover:text-white"
                            }`}
                          >
                            全部情绪
                          </button>
                          {EMOTION_KEYS.map((key) => (
                            <button
                              key={key}
                              type="button"
                              onClick={() =>
                                setTranscriptEmotion((prev) => (prev === key ? "__all__" : key))
                              }
                              className={`text-[10px] px-2 py-0.5 rounded-full border transition-all ${
                                transcriptEmotion === key
                                  ? EMOTION_META[key].chipClass
                                  : "bg-white/5 text-slate-400 border-white/8 hover:text-white"
                              }`}
                            >
                              {EMOTION_META[key].emoji} {EMOTION_META[key].label}
                            </button>
                          ))}
                        </div>

                        {filteredUtterances.length === 0 ? (
                          <div className="text-xs text-slate-500 py-8 text-center">
                            {safeDetail.utterances.some((u) => u.text)
                              ? "没有匹配当前筛选条件的原声对话（若点击了 AI 概括梗词，可尝试清空或缩短关键词）"
                              : "尚未进行 AI 原声转写，生成战报后即可按关键词/情绪检索每一句原声"}
                          </div>
                        ) : (
                          <div className="space-y-1.5 max-h-[420px] overflow-y-auto scrollbar-thin pr-1">
                            {filteredUtterances.slice(0, transcriptLimit).map((u, idx) => {
                              const emKey = u.emotionKey || classifyEmotion(u.emotion || "");
                              const isActiveRow =
                                audioCurrentTime >= u.startSec - 0.3 &&
                                audioCurrentTime <= u.endSec + 0.5;
                              return (
                                <div
                                  key={u.id}
                                  className={`flex items-start gap-2 text-xs rounded-lg px-2 py-1.5 transition-colors border ${
                                    isActiveRow
                                      ? "bg-sky-500/15 border-sky-400/35"
                                      : "bg-black/15 border-transparent hover:bg-white/[0.06]"
                                  }`}
                                >
                                  <button
                                    type="button"
                                    disabled={!safeDetail.audioAvailable}
                                    onClick={() => {
                                      setActiveMatchIdx(idx);
                                      seekMainAudio(u.startSec, true);
                                    }}
                                    className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-sky-500/15 hover:bg-sky-500/30 disabled:opacity-40 text-sky-300 shrink-0 mt-0.5"
                                  >
                                    ▶ {fmtDur(u.startSec)}
                                  </button>
                                  <span className="font-medium text-emerald-300 shrink-0 mt-0.5">
                                    {u.speaker}:
                                  </span>
                                  <span className="text-slate-200 flex-1 mt-0.5">
                                    <HighlightText text={u.text || ""} query={transcriptQuery} />
                                  </span>
                                  {u.emotion && (
                                    <span
                                      className={`text-[10px] px-1.5 py-0.5 rounded-full border shrink-0 ${EMOTION_META[emKey].chipClass}`}
                                    >
                                      {u.emotion}
                                    </span>
                                  )}
                                  {safeDetail.audioAvailable && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        openCustomClipAt(
                                          u.startSec,
                                          Math.max(u.endSec, u.startSec + 4),
                                          (u.text || "").slice(0, 20)
                                        )
                                      }
                                      className="p-1 rounded bg-white/5 hover:bg-amber-500/20 text-slate-400 hover:text-amber-200 shrink-0"
                                      title="直接把这句剪成高光"
                                    >
                                      <Scissors className="w-3 h-3" />
                                    </button>
                                  )}
                                </div>
                              );
                            })}

                            {filteredUtterances.length > transcriptLimit && (
                              <button
                                type="button"
                                onClick={() => setTranscriptLimit((n) => n + 100)}
                                className="w-full py-2 rounded-xl bg-white/5 hover:bg-white/10 text-xs text-sky-300 font-medium"
                              >
                                加载更多（剩余 {filteredUtterances.length - transcriptLimit} 条）
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              ) : null}
            </>
          )}
        </div>
      )}

      {/* ==================== 全局吸底迷你播放器（Portal 到 body，跨分区永不失联） ==================== */}
      {showStickyPlayer &&
        safeDetail &&
        createPortal(
          <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[60] w-[min(94vw,680px)] rounded-2xl bg-slate-900/95 backdrop-blur-xl border border-sky-400/35 shadow-2xl shadow-black/70 px-3.5 py-2.5">
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={toggleMainPlay}
                className="w-8 h-8 rounded-full bg-sky-500 hover:bg-sky-400 text-white flex items-center justify-center shrink-0"
              >
                {mainPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 ml-0.5" />}
              </button>
              <button
                type="button"
                onClick={() => skipMain(-5)}
                className="p-1 rounded-lg bg-white/8 hover:bg-white/15 text-slate-200 text-[10px] flex items-center gap-0.5 shrink-0"
                title="后退 5 秒"
              >
                <RotateCcw className="w-3 h-3" />
                5s
              </button>
              <button
                type="button"
                onClick={() => skipMain(5)}
                className="p-1 rounded-lg bg-white/8 hover:bg-white/15 text-slate-200 text-[10px] flex items-center gap-0.5 shrink-0"
                title="前进 5 秒"
              >
                5s
                <RotateCw className="w-3 h-3" />
              </button>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="text-slate-200 truncate">
                    {currentCaption || safeDetail.title}
                  </span>
                  <span className="font-mono text-sky-300 shrink-0">
                    {fmtDur(audioCurrentTime)} / {fmtDur(effectiveDuration)}
                  </span>
                </div>
                <div
                  onClick={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    if (rect.width > 0) {
                      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                      seekMainAudio(ratio * effectiveDuration, mainPlaying);
                    }
                  }}
                  className="h-1.5 rounded-full bg-white/12 cursor-pointer overflow-hidden"
                >
                  <div
                    style={{
                      width: `${Math.min(100, (audioCurrentTime / effectiveDuration) * 100)}%`,
                    }}
                    className="h-full bg-gradient-to-r from-sky-400 to-emerald-400"
                  />
                </div>
              </div>
              <button
                type="button"
                onClick={() => openCustomClipAt(audioCurrentTime)}
                className="px-2 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/30 text-amber-200 text-[11px] flex items-center gap-1 shrink-0"
                title="直接从当前位置剪一段高光"
              >
                <Scissors className="w-3 h-3" />
                剪
              </button>
            </div>
          </div>,
          document.body
        )}

      {/* ==================== 历史记录搜索抽屉（Portal 到 body，全屏覆盖不截断） ==================== */}
      {showHistoryDrawer &&
        createPortal(
          <div
            className="fixed inset-0 z-[70] bg-black/65 backdrop-blur-sm flex justify-end"
            onClick={() => setShowHistoryDrawer(false)}
          >
            <div
              className="w-full max-w-md bg-slate-950/95 border-l border-white/12 h-full flex flex-col shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="p-4 border-b border-white/10 flex items-center justify-between">
                <div className="flex items-center gap-2 text-sm font-semibold text-white">
                  <History className="w-4 h-4 text-sky-300" />
                  全部开黑历史 ({sessions.length} 场)
                </div>
                <button
                  type="button"
                  onClick={() => setShowHistoryDrawer(false)}
                  className="p-1 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-3 border-b border-white/8 space-y-2">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={historySearch}
                    onChange={(e) => setHistorySearch(e.target.value)}
                    placeholder="搜索场次名、AI头条、频道、日期或成员..."
                    autoFocus
                    className="w-full bg-white/5 border border-white/10 rounded-xl pl-8 pr-3 py-2 text-xs text-white outline-none focus:border-sky-400/50"
                  />
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  {(
                    [
                      { id: "all", label: "全部" },
                      { id: "starred", label: "★ 已收藏" },
                      { id: "highlights", label: "有高光" },
                      { id: "analyzed", label: "已分析" },
                    ] as const
                  ).map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setHistoryFilter(f.id)}
                      className={`text-[11px] px-2.5 py-1 rounded-lg ${
                        historyFilter === f.id
                          ? "bg-sky-500/25 text-sky-200 border border-sky-400/35"
                          : "bg-white/5 text-slate-400 hover:text-white"
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex-1 overflow-y-auto scrollbar-thin p-3 space-y-2">
                {filteredHistorySessions.length === 0 ? (
                  <div className="text-xs text-slate-500 text-center py-10">没有符合条件的历史记录</div>
                ) : (
                  filteredHistorySessions.map((s) => {
                    const active = selectedId === s.id && !viewDailyKey;
                    return (
                      <button
                        key={s.id}
                        type="button"
                        onClick={() => {
                          setViewDailyKey(null);
                          onSelectSession(s.id);
                          setShowHistoryDrawer(false);
                        }}
                        className={`w-full text-left p-3 rounded-xl border transition-all space-y-1 ${
                          active
                            ? "bg-sky-500/20 border-sky-400/45"
                            : "bg-white/[0.03] hover:bg-white/[0.07] border-white/8"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 text-[10px] text-slate-400">
                          <span>
                            {s.dayKey} · #{s.channelName}
                          </span>
                          <span className="font-mono">{fmtDur(s.durationSec)}</span>
                        </div>
                        <div className="text-xs font-semibold text-white truncate">
                          {s.starred && <span className="text-amber-300 mr-1">★</span>}
                          {s.title}
                        </div>
                        {s.headline && (
                          <div className="text-[11px] text-sky-300/90 truncate">{s.headline}</div>
                        )}
                        <div className="flex items-center gap-2 text-[10px] text-slate-400">
                          <span>{s.speakerCount} 人</span>
                          {s.highlightCount > 0 && (
                            <span className="text-amber-300">{s.highlightCount} 高光</span>
                          )}
                          {s.aiStatus === "done" && <span className="text-emerald-300">已生成战报</span>}
                          {!s.audioAvailable && <span className="text-slate-500">原音已过期</span>}
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* ==================== 高清分享长图预览弹窗（Portal 到 body） ==================== */}
      {posterPreview &&
        createPortal(
          <div
            className="fixed inset-0 z-[70] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
            onClick={() => setPosterPreview(null)}
          >
            <div
              className="w-full max-w-2xl max-h-[90vh] bg-slate-950 border border-white/15 rounded-2xl flex flex-col overflow-hidden shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="px-4 py-3 border-b border-white/10 flex items-center justify-between">
                <span className="text-sm font-semibold text-white flex items-center gap-2">
                  <ImageDown className="w-4 h-4 text-sky-300" />
                  战报分享长图预览
                </span>
                <div className="flex items-center gap-2">
                  <a
                    href={posterPreview.dataUrl}
                    download={posterPreview.filename}
                    onClick={() => toast.success("高清战报长图已开始下载！")}
                    className="px-3.5 py-1.5 rounded-xl bg-sky-500 hover:bg-sky-400 text-white text-xs font-medium flex items-center gap-1.5"
                  >
                    <Download className="w-3.5 h-3.5" />
                    下载高清 PNG
                  </a>
                  <button
                    type="button"
                    onClick={() => setPosterPreview(null)}
                    className="p-1 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>
              <div className="flex-1 overflow-y-auto scrollbar-thin p-4 bg-black/40 flex justify-center">
                <img
                  src={posterPreview.dataUrl}
                  alt="开黑战报分享图预览"
                  className="w-full max-w-[540px] h-auto rounded-xl border border-white/10 shadow-xl"
                />
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}

/** 关键词高亮渲染 */
function HighlightText({ text, query }: { text: string; query: string }) {
  const q = query.trim();
  if (!q) return <>{text}</>;
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = text.split(new RegExp(`(${escaped})`, "gi"));
  return (
    <>
      {parts.map((part, i) =>
        part.toLowerCase() === q.toLowerCase() ? (
          <mark key={i} className="bg-amber-400/35 text-amber-100 rounded px-0.5">
            {part}
          </mark>
        ) : (
          <span key={i}>{part}</span>
        )
      )}
    </>
  );
}

/** 同日多场合并的「当日开黑总战报」视图 */
function DailyReportView({
  report,
  isStale,
  refreshing,
  onRefresh,
  onBack,
  onExportPoster,
  onJumpEvent,
}: {
  report: DailyRecapReport;
  isStale: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  onBack: () => void;
  onExportPoster: () => void;
  onJumpEvent: (sessionId: string, offsetSec: number) => void;
}) {
  return (
    <div className="rounded-2xl bg-gradient-to-br from-amber-500/10 via-slate-900/60 to-sky-500/10 border border-amber-400/25 p-4 sm:p-5 space-y-4">
      {isStale && (
        <div className="flex items-center justify-between gap-2 text-xs bg-amber-500/15 border border-amber-400/30 rounded-xl px-3 py-2 text-amber-200">
          <span>当天场次已有新增或删除，当前总战报可能不是最新结果</span>
          <button
            type="button"
            disabled={refreshing}
            onClick={onRefresh}
            className="px-2.5 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold text-[11px] shrink-0"
          >
            {refreshing ? "更新中..." : "立即刷新"}
          </button>
        </div>
      )}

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
            onClick={onExportPoster}
            className="px-3 py-1.5 rounded-xl bg-sky-500/20 hover:bg-sky-500/30 border border-sky-400/35 text-xs text-sky-100 flex items-center gap-1.5"
          >
            <ImageDown className="w-3.5 h-3.5" />
            分享当日长图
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
          <div className="text-xs font-semibold text-slate-300">全天关键大事件（点击直跳对应场次原声）</div>
          {report.events.map((ev, i) => (
            <button
              key={`${ev.sessionId}-${i}`}
              type="button"
              onClick={() => ev.sessionId && onJumpEvent(ev.sessionId, ev.offsetSec || 0)}
              className="w-full text-left flex items-start gap-2 p-2 rounded-xl bg-black/25 hover:bg-white/[0.06] border border-white/5 text-xs"
            >
              <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-200 shrink-0">
                ▶ {ev.timeLabel}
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
