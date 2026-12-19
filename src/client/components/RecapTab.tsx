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

/** 将正文中的 MM:SS 或 H:MM:SS 时间标签解析为秒数 */
function parseClockTokenToSec(token: string): number | null {
  const parts = token.split(":").map((n) => Number(n));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 2) {
    return parts[0] * 60 + parts[1];
  }
  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  return null;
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
  const [viewDailyKey, setViewDailyKey] = useState<string | null>(null);
  const [showAiDetails, setShowAiDetails] = useState(false);
  const [stickyDismissed, setStickyDismissed] = useState(false);
  const [followPlayback, setFollowPlayback] = useState(true);
  const [showEventAnchors, setShowEventAnchors] = useState(false);
  const transcriptSectionRef = useRef<HTMLDivElement | null>(null);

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
  const pendingSeekRef = useRef<{ sessionId: string; offsetSec: number } | null>(null);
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
    setTranscriptLimit(60);
    setActiveMatchIdx(0);
    setHlCategoryFilter("all");
    setClipPanelState({ open: false, startSec: 0, endSec: 15, title: "" });
    setPreviewRange(null);
    if (pendingSeekRef.current && pendingSeekRef.current.sessionId !== selectedId) {
      pendingSeekRef.current = null;
    }
    setEditingTitle(false);
    setStickyDismissed(false);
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

  // 仅当真正满足有意义的门槛时才生成紧凑趣闻条（不再硬凑 6 张彩卡，也不把 48% 占比颁成幽灵队友）
  const memberHighlights = useMemo(() => {
    if (!safeDetail || safeDetail.speakerStats.length === 0) return [];
    const stats = safeDetail.speakerStats;
    const list: Array<{ icon: string; label: string; value: string; tone: string }> = [];

    if (stats.length >= 2 && stats[0].speakingRatio >= 40) {
      list.push({
        icon: "🗣️",
        label: "话最多",
        value: `${stats[0].speaker} (${stats[0].speakingRatio}%)`,
        tone: "bg-sky-500/12 border-sky-400/25 text-sky-200",
      });
    }

    const clipper = [...stats].sort((a, b) => b.clippingCount - a.clippingCount)[0];
    if (clipper && clipper.clippingCount >= 2) {
      list.push({
        icon: "🔥",
        label: "爆麦达人",
        value: `${clipper.speaker} (${clipper.clippingCount}次)`,
        tone: "bg-rose-500/12 border-rose-400/25 text-rose-200",
      });
    }

    const overlapper = [...stats].sort((a, b) => b.overlapCount - a.overlapCount)[0];
    if (overlapper && overlapper.overlapCount >= 10) {
      list.push({
        icon: "⚡",
        label: "最爱抢话",
        value: overlapper.speaker,
        tone: "bg-purple-500/12 border-purple-400/25 text-purple-200",
      });
    }

    if (stats.length >= 3) {
      const quiet = stats[stats.length - 1];
      if (quiet.speakingRatio < 12) {
        list.push({
          icon: "👻",
          label: "最安静",
          value: `${quiet.speaker} (${fmtDur(quiet.speakingSec)})`,
          tone: "bg-white/6 border-white/12 text-slate-300",
        });
      }
    }

    if (safeDetail.interactions.length > 0 && safeDetail.interactions[0].replyCount >= 5) {
      const cp = safeDetail.interactions[0];
      list.push({
        icon: "🤝",
        label: "最爱接话",
        value: `${cp.from} → ${cp.to} (${cp.replyCount}次)`,
        tone: "bg-emerald-500/12 border-emerald-400/25 text-emerald-200",
      });
    }

    return list;
  }, [safeDetail]);

  // 相对显著度冠军计算（避免全员都贴“爱抢话”导致标签通货膨胀失去意义）
  const relativeLeaders = useMemo(() => {
    const stats = safeDetail?.speakerStats || [];
    if (stats.length === 0) {
      return { topOverlapper: null as string | null, topClipper: null as string | null };
    }
    const byOverlap = [...stats].sort((a, b) => b.overlapCount - a.overlapCount);
    const medianOverlap = byOverlap[Math.floor(byOverlap.length / 2)]?.overlapCount ?? 0;
    const topOverlapper =
      byOverlap[0] &&
      byOverlap[0].overlapCount >= 20 &&
      (stats.length === 1 || byOverlap[0].overlapCount >= medianOverlap * 1.12)
        ? byOverlap[0].speaker
        : null;

    const byClip = [...stats].sort((a, b) => b.clippingCount - a.clippingCount);
    const topClipper = byClip[0] && byClip[0].clippingCount >= 5 ? byClip[0].speaker : null;
    return { topOverlapper, topClipper };
  }, [safeDetail]);

  // 合并后的成员列表（发言统计 + AI 个人点评合二为一，不再在成员页重复展示两遍）
  const mergedMembers = useMemo(() => {
    if (!safeDetail) return [];
    const personaMap = new Map(
      (safeDetail.aiReport?.personas || []).map((p) => [p.speaker, p])
    );
    const seen = new Set<string>();
    const list: Array<{
      speaker: string;
      stat?: RecapSessionDetail["speakerStats"][number];
      persona?: NonNullable<RecapSessionDetail["aiReport"]>["personas"][number];
    }> = [];

    for (const st of safeDetail.speakerStats) {
      seen.add(st.speaker);
      list.push({ speaker: st.speaker, stat: st, persona: personaMap.get(st.speaker) });
    }
    for (const p of safeDetail.aiReport?.personas || []) {
      if (!seen.has(p.speaker)) {
        list.push({ speaker: p.speaker, persona: p });
      }
    }
    return list;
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

  const hasActiveTranscriptFilter = Boolean(
    transcriptQuery.trim() || transcriptSpeaker !== "__all__" || transcriptEmotion !== "__all__"
  );

  // 播放时自动展开并定位当前播放的那一句（仅当在原声检索页且开启跟随模式、无搜索筛选时生效）
  useEffect(() => {
    if (subTab !== "audio" || !mainPlaying || !followPlayback || hasActiveTranscriptFilter) return;
    const curIdx = filteredUtterances.findIndex(
      (u) => audioCurrentTime >= u.startSec - 0.3 && audioCurrentTime <= u.endSec + 0.5
    );
    if (curIdx >= 0 && curIdx >= transcriptLimit - 5) {
      setTranscriptLimit(Math.min(filteredUtterances.length, curIdx + 30));
    }
  }, [subTab, mainPlaying, followPlayback, hasActiveTranscriptFilter, filteredUtterances, audioCurrentTime, transcriptLimit]);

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
      setStickyDismissed(false);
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
      setStickyDismissed(false);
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
          : Math.min(effectiveDuration, Number((start + 15).toFixed(1)));
      // 以浮层打开点选句子剪辑面板，留在当前页面不踢走上下文！
      setClipPanelState({ open: true, startSec: start, endSec: end, title: defaultTitle });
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
          endSec: Math.max(p.endSec, Math.min(effectiveDuration, Number((audioCurrentTime + 12).toFixed(1)))),
        }));
      } else if (e.key === "o" || e.key === "O") {
        setClipPanelState((p) => ({
          ...p,
          open: true,
          endSec: Number(audioCurrentTime.toFixed(1)),
        }));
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

  const scrollToTranscript = () => {
    setTimeout(() => {
      transcriptSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 60);
  };

  const handleWordClick = (word: string, explicitSpeaker?: string) => {
    const targetSp = explicitSpeaker || (wordFilterSpeaker === "__all__" ? "__all__" : wordFilterSpeaker);
    setTranscriptQuery(word);
    setTranscriptSpeaker(targetSp);
    setTranscriptEmotion("__all__");
    setActiveMatchIdx(0);
    setTranscriptLimit(60);
    setSubTab("audio");
    scrollToTranscript();
    toast.info(`已筛选原声关键词「${word}」${targetSp !== "__all__" ? ` (${targetSp})` : ""}`);
  };

  const handleEmotionFilterClick = (key: RecapEmotionKey) => {
    const next = transcriptEmotion === key ? "__all__" : key;
    setTranscriptEmotion(next);
    setTranscriptLimit(60);
    setSubTab("audio");
    scrollToTranscript();
    if (next !== "__all__") {
      toast.info(`已按「${EMOTION_META[next].label}」筛选原声对话`);
    }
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
      pendingSeekRef.current = { sessionId, offsetSec };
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

  // 是否展示吸底迷你播放器：主播放器不在视野（或当前不在「原声检索」分区）且已播放/有进度且未被用户手动关闭
  const showStickyPlayer =
    Boolean(safeDetail?.audioAvailable) &&
    !viewDailyKey &&
    !stickyDismissed &&
    (subTab !== "audio" || !mainPlayerInView) &&
    (mainPlaying || audioCurrentTime > 0);

  /** 将文中的 [MM:SS] 或 [H:MM:SS] 渲染为可点击直跳原声的小胶囊 */
  const renderProseWithTimestamps = (rawText: string, keyPrefix: string) => {
    return rawText
      .split(/\r?\n/)
      .map((rawLine) => rawLine.trim())
      .filter(Boolean)
      .map((line, lineIdx) => {
        const headingMatch = line.match(/^#{2,4}\s+(.+)$/);
        if (headingMatch) {
          return (
            <h4
              key={`${keyPrefix}-h-${lineIdx}`}
              className="text-xs sm:text-sm font-semibold text-sky-200 pt-2 first:pt-0 flex items-center gap-1.5"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-sky-400/80 shrink-0" />
              <span>{headingMatch[1].trim()}</span>
            </h4>
          );
        }
        const tokenRegex = /[\[【](\d{1,2}:\d{2}(?::\d{2})?)[\]】]/g;
        const nodes: React.ReactNode[] = [];
        let lastPos = 0;
        let m: RegExpExecArray | null;
        while ((m = tokenRegex.exec(line)) !== null) {
          if (m.index > lastPos) nodes.push(line.slice(lastPos, m.index));
          const clockStr = m[1];
          const sec = parseClockTokenToSec(clockStr);
          if (sec !== null && sec <= effectiveDuration + 10) {
            const clampedSec = Math.min(effectiveDuration, sec);
            const isNearNow = mainPlaying && Math.abs(audioCurrentTime - clampedSec) <= 8;
            nodes.push(
              safeDetail?.audioAvailable ? (
                <button
                  key={`${keyPrefix}-${lineIdx}-${m.index}`}
                  type="button"
                  onClick={() => seekMainAudio(clampedSec, true)}
                  className={`inline-flex items-center gap-0.5 mx-1 px-1.5 py-0.5 rounded-md font-mono text-[11px] align-baseline border transition-colors ${
                    isNearNow
                      ? "bg-sky-400/30 border-sky-300/60 text-white"
                      : "bg-sky-500/15 hover:bg-sky-500/30 border-sky-400/25 text-sky-200"
                  }`}
                  title={`点击从 ${clockStr} 听原声`}
                >
                  ▶ {clockStr}
                </button>
              ) : (
                <span
                  key={`${keyPrefix}-${lineIdx}-${m.index}`}
                  className="inline-block mx-1 px-1.5 py-0.5 rounded-md font-mono text-[11px] bg-white/6 text-slate-400"
                >
                  {clockStr}
                </span>
              )
            );
          } else {
            nodes.push(m[0]);
          }
          lastPos = m.index + m[0].length;
        }
        if (lastPos < line.length) nodes.push(line.slice(lastPos));
        return (
          <p
            key={`${keyPrefix}-p-${lineIdx}`}
            className="text-[14px] text-slate-200 leading-7 tracking-[0.01em]"
          >
            {nodes}
          </p>
        );
      });
  };

  const visibleHighlights = useMemo(() => {
    if (!safeDetail) return [];
    if (hlCategoryFilter === "all") return safeDetail.highlights;
    return safeDetail.highlights.filter((h) => h.category === hlCategoryFilter);
  }, [safeDetail, hlCategoryFilter]);

  return (
    <div className={`p-3.5 sm:p-5 space-y-3.5 ${showStickyPlayer ? "pb-32 sm:pb-32" : ""}`}>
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
            if (pendingSeekRef.current) {
              if (pendingSeekRef.current.sessionId === safeDetail.id) {
                const target = Math.max(
                  0,
                  Math.min(el.duration || effectiveDuration, pendingSeekRef.current.offsetSec)
                );
                pendingSeekRef.current = null;
                el.currentTime = target;
                setAudioCurrentTime(target);
                el.play().catch(() => {});
              } else {
                pendingSeekRef.current = null;
              }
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
            pendingSeekRef.current = null;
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

      {/* ==================== 1. 顶部紧凑合并工具条（日期/场次切换 + 录制开关合一，把首屏空间还给故事！） ==================== */}
      <div
        className={`rounded-2xl border px-3.5 py-2.5 transition-all space-y-2.5 ${
          status.recording
            ? "bg-gradient-to-r from-rose-500/15 via-slate-900/60 to-amber-500/10 border-rose-400/35 shadow-lg shadow-rose-950/30"
            : "bg-white/[0.03] border-white/10"
        }`}
      >
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
          {/* 左侧：日期与场次切换 / 或录制中实时徽章 */}
          <div className="flex items-center gap-2 flex-wrap min-w-0">
            {status.recording ? (
              <div className="flex items-center gap-2 flex-wrap">
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl text-xs font-semibold bg-rose-500/25 text-rose-100 border border-rose-400/35">
                  <Radio className="w-3.5 h-3.5 animate-pulse text-rose-300" />
                  <span>录制中 · #{status.channelName}</span>
                  <span className="font-mono text-rose-200">{fmtDur(status.elapsedSec)}</span>
                </span>
              </div>
            ) : groupedDays.length > 0 ? (
              <>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    aria-label="前一个开黑日"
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
                    <ChevronLeft className="w-3.5 h-3.5" />
                  </button>
                  <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-black/25 border border-white/8 text-xs font-medium text-white">
                    <Calendar className="w-3.5 h-3.5 text-sky-300" />
                    <span>{activeDayKey}</span>
                    {activeDaySessions.length > 1 && (
                      <span className="text-[10px] text-slate-400">({activeDaySessions.length} 场)</span>
                    )}
                  </div>
                  <button
                    type="button"
                    aria-label="后一个开黑日"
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
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>

                {activeDaySessions.length > 1 && (
                  <div className="flex items-center gap-1 overflow-x-auto scrollbar-thin">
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
                          className={`shrink-0 px-2.5 py-1 rounded-lg border text-xs transition-all flex items-center gap-1.5 ${
                            active
                              ? "bg-sky-500/22 border-sky-400/45 text-white"
                              : "bg-black/20 hover:bg-white/[0.06] border-white/8 text-slate-300"
                          }`}
                        >
                          <span className="max-w-[140px] truncate">
                            {s.starred && <span className="text-amber-300 mr-0.5">★</span>}
                            {s.title}
                          </span>
                          <span className="text-[10px] text-slate-400 font-mono">{fmtDur(s.durationSec)}</span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {activeDayKey && activeDaySessions.length > 1 && (
                  <button
                    type="button"
                    disabled={generatingDay === activeDayKey || !status.aiConfigured}
                    onClick={() =>
                      dailyReportMap.has(activeDayKey)
                        ? setViewDailyKey(viewDailyKey === activeDayKey ? null : activeDayKey)
                        : handleGenerateDailyClick(activeDayKey)
                    }
                    className={`px-2.5 py-1 rounded-lg text-[11px] border flex items-center gap-1 transition-colors ${
                      viewDailyKey === activeDayKey
                        ? "bg-amber-500/25 border-amber-400/45 text-amber-100"
                        : "bg-sky-500/12 hover:bg-sky-500/22 disabled:opacity-40 text-sky-200 border-sky-400/25"
                    }`}
                  >
                    {generatingDay === activeDayKey ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <Layers className="w-3 h-3" />
                    )}
                    {dailyReportMap.has(activeDayKey) ? "当日总战报" : "合并当日"}
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setShowHistoryDrawer(true)}
                  className="px-2.5 py-1 rounded-lg text-[11px] bg-white/5 hover:bg-white/12 border border-white/10 text-slate-300 hover:text-white flex items-center gap-1 transition-colors"
                >
                  <History className="w-3.5 h-3.5 text-sky-300" />
                  历史 ({sessions.length})
                </button>
              </>
            ) : (
              <div className="flex items-center gap-2 text-xs text-slate-300">
                <AudioLines className="w-4 h-4 text-sky-300" />
                <span className="font-semibold text-white">开黑记录员</span>
                <span className="text-[11px] text-slate-400 hidden sm:inline">
                  手动开关 · 不限时长 · 空频道 10 分钟自动停录
                </span>
              </div>
            )}

            {!status.aiConfigured && (
              <button
                type="button"
                onClick={onJumpToSettings}
                className="text-[11px] px-2 py-0.5 rounded-full bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-400/30"
                title="点击去「音源设置」配置 AI 接口地址与 API Key"
              >
                未配置 AI Key
              </button>
            )}
          </div>

          {/* 右侧：录制控制区 */}
          <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
            {!status.recording && (
              <>
                <div className="w-32 sm:w-36">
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
                        ? "已开启随录随处理：每满约 8 分钟有效语音自动后台听音，停录快速出战报"
                        : "已切换为仅录音模式：只保存本地录音与声学统计，停录后按需手动生成战报"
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
                  ? "开始录制"
                  : "仅录音"}
              </button>
            )}
          </div>
        </div>

        {/* 录制中实时声学条 + 随录随处理进度 + 免费剧情草稿预览 */}
        {status.recording && (
          <div className="pt-2 border-t border-white/10 space-y-2">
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
                    title="每累积满一段有效语音即自动后台听音，停录后自动完成战报"
                  >
                    {(status.liveInFlightBatches || 0) > 0 ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <Zap className="w-3 h-3" />
                    )}
                    <span>
                      已听完 {status.liveProcessedBatches || 0} 段
                      {(status.liveInFlightBatches || 0) > 0 ? " · 听音中" : ""}
                      {(status.liveFailedBatches || 0) > 0 ? ` · 待补听 ${status.liveFailedBatches}` : ""}
                      {status.liveAiPaused
                        ? " · 已暂停"
                        : ` · 下一段 ${fmtDur(status.liveQueuedSpeechSec || 0)}/${fmtDur(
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
                    <span>已听片段速览 ({status.liveDraftSummaries.length})</span>
                    {showLiveDrafts ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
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

            {showLiveDrafts && status.liveDraftSummaries && status.liveDraftSummaries.length > 0 && (
              <div className="rounded-xl bg-black/30 border border-white/10 p-3 space-y-2 max-h-64 overflow-y-auto scrollbar-thin">
                <div className="text-[11px] text-slate-400">
                  录制中实时速览（已听完段落自动汇总，停录后整理成完整阶段战报）
                </div>
                {status.liveDraftSummaries.map((d) => (
                  <div
                    key={d.batchIndex}
                    className="text-xs rounded-lg bg-white/[0.03] border border-white/6 px-2.5 py-2 space-y-1"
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

      {/* ==================== 2. 主内容区 ==================== */}
      {groupedDays.length === 0 ? (
        <div className="rounded-2xl bg-white/[0.03] border border-dashed border-white/10 py-14 px-6 text-center space-y-2">
          <AudioLines className="w-9 h-9 text-slate-500 mx-auto" />
          <p className="text-sm text-slate-300 font-medium">还没有任何开黑记录</p>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            点击上方「开始录制」让记录员进入开黑频道，停录即存完整录音并生成阶段故事战报与精选高光。
          </p>
        </div>
      ) : (
        <div className="space-y-3.5">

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
                              aria-label="重命名场次"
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
                              {safeDetail.endedAt
                                ? ` - ${new Date(safeDetail.endedAt).toLocaleTimeString("zh-CN", {
                                    hour: "2-digit",
                                    minute: "2-digit",
                                    hour12: false,
                                  })}`
                                : ""}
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
                            aria-label="下载完整录音"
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
                          aria-label="删除该场次"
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
                              ? "上次生成中断，可从已完成进度继续"
                              : safeDetail.aiStage || "完整录音已保存，随时可生成今晚回顾与高光"}
                          </div>
                          <p className="text-[11px] text-slate-400">
                            {safeDetail.aiStatus === "error"
                              ? safeDetail.aiError
                              : `本场有效发言约 ${fmtDur(safeDetail.effectiveSpeechSec)} · ${safeDetail.speakerCount} 人参与`}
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
                              title={`预估音频输入约 ${estimatedAudioTokens.toLocaleString()} tokens`}
                              className="px-3.5 py-2 rounded-xl bg-gradient-to-r from-indigo-500 to-sky-500 hover:from-indigo-400 hover:to-sky-400 disabled:opacity-40 text-white text-xs font-medium flex items-center gap-1.5 shadow-md"
                            >
                              <Sparkles className="w-3.5 h-3.5" />
                              {cachedBatchCount > 0
                                ? `继续生成 (${cachedBatchCount}${cachedTotalBatches > 0 ? `/${cachedTotalBatches}` : ""} 段已听完)`
                                : "生成今晚回顾 & 剪高光"}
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
                  <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-none pb-0.5">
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

                  {/* ==================== 分区 1：战报（阶段故事流 + 内嵌可听高光 + MVP 焦点） ==================== */}
                  {subTab === "report" && (() => {
                    const chapters = safeDetail.aiReport?.chapters || [];
                    const hasChapters = chapters.length > 0;
                    const hlMap = new Map(safeDetail.highlights.map((h) => [h.id, h]));
                    const assignedHlIds = new Set<string>();

                    // 为每个阶段匹配对应的内嵌高光，避免同一段高光在两个阶段重复出现
                    const chapterEntries = chapters.map((ch, idx) => {
                      const matched: RecapHighlight[] = [];
                      if (ch.highlightIds && ch.highlightIds.length > 0) {
                        for (const hid of ch.highlightIds) {
                          const found = hlMap.get(hid);
                          if (found && !assignedHlIds.has(found.id)) {
                            assignedHlIds.add(found.id);
                            matched.push(found);
                          }
                        }
                      }
                      if (matched.length === 0) {
                        for (const hl of safeDetail.highlights) {
                          if (assignedHlIds.has(hl.id)) continue;
                          if (hl.startSec >= ch.startSec - 15 && hl.startSec <= ch.endSec + 15) {
                            assignedHlIds.add(hl.id);
                            matched.push(hl);
                          }
                        }
                      }
                      return { ch, idx, highlights: matched };
                    });
                    const extraHighlights = hasChapters
                      ? safeDetail.highlights.filter((h) => !assignedHlIds.has(h.id))
                      : [];

                    const renderEmbeddedHighlight = (hl: RecapHighlight) => {
                      const cat = CATEGORY_META[hl.category] || CATEGORY_META.moment;
                      const isCurrent = activeHlId === hl.id;
                      const isPlaying = isCurrent && hlPlaying;
                      const hlPct =
                        isCurrent && hlProgress.dur > 0
                          ? Math.min(100, (hlProgress.cur / hlProgress.dur) * 100)
                          : 0;
                      return (
                        <div
                          key={hl.id}
                          className={`rounded-xl border px-3 py-2.5 transition-colors space-y-2 ${
                            isCurrent
                              ? "bg-amber-500/[0.08] border-amber-400/35"
                              : "bg-black/30 border-white/8 hover:border-white/15"
                          }`}
                        >
                          <div className="flex items-center gap-2.5">
                            <button
                              type="button"
                              onClick={() => togglePlayHighlight(safeDetail.id, hl)}
                              aria-label={isPlaying ? `暂停高光 ${hl.title}` : `试听高光 ${hl.title}`}
                              className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 transition-colors ${
                                isPlaying
                                  ? "bg-amber-400 text-slate-950"
                                  : "bg-white/10 hover:bg-amber-400/25 text-white"
                              }`}
                            >
                              {isPlaying ? (
                                <Pause className="w-3.5 h-3.5" />
                              ) : (
                                <Play className="w-3.5 h-3.5 ml-0.5" />
                              )}
                            </button>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className={`text-[10px] px-1.5 py-0.2 rounded-full border shrink-0 ${cat.color}`}>
                                  {cat.label}
                                </span>
                                <span className="text-xs font-semibold text-white truncate">
                                  {hl.title}
                                </span>
                                <button
                                  type="button"
                                  disabled={!safeDetail.audioAvailable}
                                  onClick={() => seekMainAudio(hl.startSec, true)}
                                  className="text-[10px] font-mono text-sky-300/90 hover:text-sky-200 disabled:opacity-45 shrink-0"
                                  title="在完整录音里听前后文"
                                >
                                  {fmtDur(hl.startSec)} · {Math.round(hl.durationSec)}s
                                </button>
                              </div>
                              {hl.reason && (
                                <p className="text-[11px] text-slate-400 leading-relaxed mt-0.5 line-clamp-2">
                                  {hl.reason}
                                </p>
                              )}
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                              {safeDetail.audioAvailable && (
                                <button
                                  type="button"
                                  onClick={() => openCustomClipAt(hl.startSec, hl.endSec, hl.title)}
                                  className="p-1.5 rounded-lg bg-white/5 hover:bg-amber-500/20 text-slate-400 hover:text-amber-200 transition-colors"
                                  title="微调起止点重新剪辑"
                                  aria-label={`微调剪辑 ${hl.title}`}
                                >
                                  <Scissors className="w-3.5 h-3.5" />
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={Boolean(hl.importedSfxId) || importingSfxId === hl.id}
                                onClick={() => handleImportSfx(safeDetail.id, hl.id)}
                                className={`px-2 py-1 rounded-lg text-[11px] flex items-center gap-1 transition-colors ${
                                  hl.importedSfxId
                                    ? "bg-emerald-500/18 text-emerald-300"
                                    : "bg-purple-500/20 hover:bg-purple-500/30 text-purple-200"
                                }`}
                              >
                                {importingSfxId === hl.id ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : hl.importedSfxId ? (
                                  <Check className="w-3 h-3" />
                                ) : (
                                  <Zap className="w-3 h-3" />
                                )}
                                <span className="hidden sm:inline">{hl.importedSfxId ? "已存音效" : "存音效"}</span>
                              </button>
                            </div>
                          </div>

                          {isCurrent && (
                            <div className="flex items-center gap-2 text-[10px] font-mono text-amber-200 pl-10">
                              <span>{fmtDur(hlProgress.cur)}</span>
                              <div
                                onClick={(e) => seekHighlightBar(e, hl)}
                                className="flex-1 h-3.5 py-1 cursor-pointer flex items-center"
                              >
                                <div className="w-full h-1.5 rounded-full bg-white/15 overflow-hidden">
                                  <div
                                    className="h-full bg-amber-400 transition-all duration-100"
                                    style={{ width: `${hlPct}%` }}
                                  />
                                </div>
                              </div>
                              <span>{fmtDur(hlProgress.dur || hl.durationSec)}</span>
                            </div>
                          )}
                        </div>
                      );
                    };

                    return (
                      <div className="space-y-4">
                        {safeDetail.aiReport && hasChapters ? (
                          <>
                            {/* 整晚叙事总览（独立于分阶段卡片保留展示，绝不静默丢弃 summary） */}
                            {safeDetail.aiReport.summary && safeDetail.aiReport.summary.trim() && (
                              <div className="rounded-2xl bg-gradient-to-br from-sky-500/[0.07] via-white/[0.03] to-indigo-500/[0.05] border border-sky-400/20 p-4 sm:p-5 space-y-2.5">
                                <div className="flex items-center justify-between gap-2">
                                  <h4 className="text-xs font-semibold text-sky-200 flex items-center gap-1.5">
                                    <Sparkles className="w-3.5 h-3.5 text-sky-300" />
                                    整晚回顾总览
                                  </h4>
                                  <span className="text-[11px] text-slate-400">
                                    共 {chapters.length} 个阶段 · {safeDetail.highlights.length} 段高光
                                  </span>
                                </div>
                                <div className="space-y-2">
                                  {renderProseWithTimestamps(safeDetail.aiReport.summary, "overview")}
                                </div>
                              </div>
                            )}

                            {/* 阶段目录速览条：桌面端平铺换行一眼看清全部阶段，移动端流畅横滑无丑陋滚动条 */}
                            {chapters.length >= 2 && (
                              <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-none sm:overflow-visible sm:flex-wrap pb-0.5">
                                {chapterEntries.map(({ ch, idx, highlights }) => (
                                  <button
                                    key={`nav-${idx}`}
                                    type="button"
                                    onClick={() => {
                                      document
                                        .getElementById(`recap-chapter-${idx}`)
                                        ?.scrollIntoView({ behavior: "smooth", block: "start" });
                                    }}
                                    className="shrink-0 px-2.5 py-1.5 rounded-xl bg-white/[0.04] hover:bg-sky-500/15 border border-white/10 hover:border-sky-400/35 text-xs text-slate-200 transition-colors flex items-center gap-1.5"
                                  >
                                    <span className="font-mono text-[10px] text-sky-300">
                                      {ch.wallTimeRange || fmtDur(ch.startSec)}
                                    </span>
                                    <span className="font-medium max-w-[160px] truncate">{ch.title}</span>
                                    {highlights.length > 0 && (
                                      <span className="text-[10px] px-1.5 py-0.2 rounded-full bg-amber-500/20 text-amber-200">
                                        {highlights.length}
                                      </span>
                                    )}
                                  </button>
                                ))}
                              </div>
                            )}

                            {/* 阶段故事流卡片（正文与对应高光直接嵌在一起，读完立刻点听） */}
                            <div className="space-y-3.5">
                              {chapterEntries.map(({ ch, idx, highlights }) => (
                                <section
                                  id={`recap-chapter-${idx}`}
                                  key={`chapter-${idx}`}
                                  className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 sm:p-5 space-y-3.5 scroll-mt-4"
                                >
                                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2.5 border-b border-white/8">
                                    <div className="flex items-center gap-2 flex-wrap min-w-0">
                                      <span className="text-[11px] font-mono px-2 py-0.5 rounded-lg bg-sky-500/15 border border-sky-400/25 text-sky-200 shrink-0">
                                        {ch.wallTimeRange || `${fmtDur(ch.startSec)} - ${fmtDur(ch.endSec)}`}
                                      </span>
                                      <h4 className="text-sm sm:text-base font-bold text-white leading-snug">
                                        {ch.title}
                                      </h4>
                                      {ch.mood && (
                                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-indigo-500/18 text-indigo-200 border border-indigo-400/25">
                                          {ch.mood}
                                        </span>
                                      )}
                                    </div>
                                    {safeDetail.audioAvailable && (
                                      <button
                                        type="button"
                                        onClick={() => seekMainAudio(ch.startSec, true)}
                                        className="self-start sm:self-auto px-2.5 py-1 rounded-lg bg-white/[0.06] hover:bg-sky-500/20 border border-white/10 text-[11px] text-sky-200 flex items-center gap-1 shrink-0 transition-colors"
                                        title={`从 ${fmtDur(ch.startSec)} 开始听这一段原声`}
                                      >
                                        <Play className="w-3 h-3" />
                                        从此听 ({fmtDur(ch.startSec)})
                                      </button>
                                    )}
                                  </div>

                                  <div className="space-y-2.5">
                                    {renderProseWithTimestamps(ch.summary, `ch-${idx}`)}
                                  </div>

                                  {ch.highlightNote && (
                                    <div className="text-xs text-sky-200/90 bg-sky-500/[0.08] border border-sky-400/20 rounded-xl px-3 py-2 flex items-start gap-2">
                                      <Sparkles className="w-3.5 h-3.5 text-sky-300 shrink-0 mt-0.5" />
                                      <span className="leading-relaxed">{ch.highlightNote}</span>
                                    </div>
                                  )}

                                  {highlights.length > 0 && (
                                    <div className="pt-1 space-y-2">
                                      <div className="text-[11px] text-amber-200/80 font-medium flex items-center gap-1.5">
                                        <Sparkles className="w-3 h-3 text-amber-300" />
                                        本段名场面原声 ({highlights.length})
                                      </div>
                                      <div className="grid grid-cols-1 xl:grid-cols-2 gap-2">
                                        {highlights.map((hl) => renderEmbeddedHighlight(hl))}
                                      </div>
                                    </div>
                                  )}
                                </section>
                              ))}
                            </div>

                            {/* 未归入特定阶段的额外高光（含用户手动剪辑） */}
                            {extraHighlights.length > 0 && (
                              <div className="rounded-2xl bg-white/[0.03] border border-white/10 p-4 space-y-2.5">
                                <div className="flex items-center justify-between">
                                  <h4 className="text-xs sm:text-sm font-semibold text-white flex items-center gap-1.5">
                                    <Scissors className="w-3.5 h-3.5 text-amber-300" />
                                    更多精选与手动剪辑 ({extraHighlights.length})
                                  </h4>
                                  <button
                                    type="button"
                                    onClick={() => setSubTab("highlights")}
                                    className="text-xs text-sky-300 hover:text-sky-200"
                                  >
                                    进入高光墙 →
                                  </button>
                                </div>
                                <div className="grid grid-cols-1 xl:grid-cols-2 gap-2">
                                  {extraHighlights.map((hl) => renderEmbeddedHighlight(hl))}
                                </div>
                              </div>
                            )}

                            {/* 仅当 AI 确实认为有出彩 MVP 时才展示 */}
                            {safeDetail.aiReport.mvp && safeDetail.aiReport.mvp.speaker && (
                              <div className="rounded-2xl bg-gradient-to-r from-amber-500/14 via-orange-500/8 to-rose-500/12 border border-amber-400/25 p-4 flex items-start gap-3">
                                <Crown className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
                                <div className="text-xs space-y-1">
                                  <div className="text-amber-200 font-semibold">
                                    今晚焦点：{safeDetail.aiReport.mvp.speaker}
                                    {safeDetail.aiReport.mvp.title ? ` ·「${safeDetail.aiReport.mvp.title}」` : ""}
                                  </div>
                                  {safeDetail.aiReport.mvp.reason && (
                                    <p className="text-amber-100/85 leading-relaxed">
                                      {safeDetail.aiReport.mvp.reason}
                                    </p>
                                  )}
                                </div>
                              </div>
                            )}
                          </>
                        ) : (
                          <>
                            {/* 旧版无 chapters 数据的优雅兼容视图 */}
                            {safeDetail.aiReport && (
                              <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 sm:p-5 space-y-4">
                                <div className="space-y-2.5">
                                  {renderProseWithTimestamps(safeDetail.aiReport.summary, "legacy")}
                                </div>
                                {safeDetail.aiReport.mvp && safeDetail.aiReport.mvp.speaker && (
                                  <div className="rounded-xl bg-gradient-to-r from-amber-500/14 via-orange-500/8 to-rose-500/12 border border-amber-400/25 p-3 flex items-start gap-3">
                                    <Crown className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
                                    <div className="text-xs space-y-0.5">
                                      <div className="text-amber-200 font-semibold">
                                        今晚焦点：{safeDetail.aiReport.mvp.speaker}
                                        {safeDetail.aiReport.mvp.title ? ` ·「${safeDetail.aiReport.mvp.title}」` : ""}
                                      </div>
                                      {safeDetail.aiReport.mvp.reason && (
                                        <p className="text-amber-100/80 leading-relaxed">
                                          {safeDetail.aiReport.mvp.reason}
                                        </p>
                                      )}
                                    </div>
                                  </div>
                                )}
                              </div>
                            )}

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
                                <div className="grid grid-cols-1 xl:grid-cols-2 gap-2">
                                  {safeDetail.highlights.slice(0, 4).map((hl) => renderEmbeddedHighlight(hl))}
                                </div>
                              </div>
                            )}

                            {safeDetail.aiReport && safeDetail.aiReport.events.length > 0 && (
                              <div className="rounded-2xl bg-white/[0.03] border border-white/8 overflow-hidden">
                                <button
                                  type="button"
                                  onClick={() => setShowEventAnchors((v) => !v)}
                                  className="w-full px-4 py-3 flex items-center justify-between gap-2 text-xs text-slate-300 hover:bg-white/[0.03] transition-colors"
                                >
                                  <span className="flex items-center gap-1.5 font-medium text-slate-200">
                                    <Activity className="w-3.5 h-3.5 text-sky-300" />
                                    关键时间点速跳 ({safeDetail.aiReport.events.length} 处)
                                  </span>
                                  <span className="flex items-center gap-1 text-[11px] text-slate-400">
                                    {showEventAnchors ? "收起" : "展开定位 / 剪辑"}
                                    {showEventAnchors ? (
                                      <ChevronUp className="w-3.5 h-3.5" />
                                    ) : (
                                      <ChevronDown className="w-3.5 h-3.5" />
                                    )}
                                  </span>
                                </button>
                                {showEventAnchors && (
                                  <div className="px-4 pb-3.5 space-y-1.5 border-t border-white/6 pt-2.5">
                                    {safeDetail.aiReport.events.map((ev, idx) => (
                                      <div
                                        key={`${ev.offsetSec}-${idx}`}
                                        className="flex items-start gap-2.5 p-2 rounded-xl bg-black/20 border border-white/5 hover:border-white/12 transition-colors"
                                      >
                                        <button
                                          type="button"
                                          disabled={!safeDetail.audioAvailable}
                                          onClick={() => seekMainAudio(ev.offsetSec, true)}
                                          className="shrink-0 font-mono text-[11px] px-2 py-0.5 rounded bg-sky-500/15 hover:bg-sky-500/28 disabled:opacity-40 text-sky-300"
                                          title={safeDetail.audioAvailable ? "点击从此处听原声" : "完整录音已过期"}
                                        >
                                          ▶ {ev.timeLabel}
                                        </button>
                                        <div className="min-w-0 flex-1 text-xs">
                                          <div className="flex items-center gap-2 flex-wrap">
                                            <span className="font-medium text-white">{ev.title}</span>
                                            {ev.mood && (
                                              <span className="text-[10px] px-1.5 py-0.2 rounded bg-white/8 text-slate-300">
                                                {ev.mood}
                                              </span>
                                            )}
                                          </div>
                                          {ev.description && (
                                            <p className="text-slate-400 text-[11px] mt-0.5">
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
                                            aria-label={`剪辑事件 ${ev.title}`}
                                          >
                                            <Scissors className="w-3.5 h-3.5" />
                                          </button>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )}
                          </>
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
                    );
                  })()}

                  {/* ==================== 分区 2：高光（宽屏高光墙 + 浮层点选句子剪辑 + 存音效板） ==================== */}
                  {subTab === "highlights" && (
                    <div className="space-y-4">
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

                          {safeDetail.audioAvailable && (
                            <button
                              type="button"
                              onClick={() => openCustomClipAt(audioCurrentTime)}
                              className="px-3 py-1.5 rounded-xl bg-amber-500/18 hover:bg-amber-500/28 border border-amber-400/35 text-amber-200 text-xs font-medium flex items-center gap-1"
                            >
                              <Plus className="w-3.5 h-3.5" />
                              点选句子剪一段
                            </button>
                          )}
                        </div>

                        {visibleHighlights.length === 0 ? (
                          <div className="text-xs text-slate-500 bg-black/20 rounded-xl py-8 text-center border border-dashed border-white/10">
                            当前没有高光片段：可点击「点选句子剪一段」自由截取，或在「战报」中生成 AI 原声分析自动剪辑
                          </div>
                        ) : (
                          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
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
                                      : isCurrent
                                      ? "border-amber-400/40 bg-amber-500/[0.06]"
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
                                        className="flex-1 h-3.5 py-1 cursor-pointer flex items-center"
                                      >
                                        <div className="w-full h-1.5 rounded-full bg-white/15 overflow-hidden">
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
                                    {safeDetail.audioAvailable && (
                                      <button
                                        type="button"
                                        onClick={() => openCustomClipAt(hl.startSec, hl.endSec, hl.title)}
                                        className="p-1.5 rounded-lg bg-white/5 hover:bg-amber-500/20 text-slate-400 hover:text-amber-200 transition-colors"
                                        title="微调起止时间另剪一段"
                                        aria-label={`微调剪辑 ${hl.title}`}
                                      >
                                        <Scissors className="w-3.5 h-3.5" />
                                      </button>
                                    )}
                                    <a
                                      href={api.getRecapHighlightAudioUrl(safeDetail.id, hl.id, true)}
                                      className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-300 flex items-center"
                                      title="下载该段高光 MP3"
                                      aria-label={`下载高光 ${hl.title}`}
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
                                      {hl.importedSfxId ? "已存音效板" : "存音效板"}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleDeleteHighlightWithConfirm(safeDetail.id, hl)}
                                      className="p-1.5 rounded-lg bg-white/5 hover:bg-rose-500/20 text-slate-500 hover:text-rose-300 transition-colors"
                                      title="删除高光（带确认）"
                                      aria-label={`删除高光 ${hl.title}`}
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

                  {/* ==================== 分区 3：成员（合并成员表现 + 情绪分布 + 默契接话榜） ==================== */}
                  {subTab === "members" && (
                    <div className="space-y-4">
                      {/* 满足真实门槛才出现的紧凑趣闻条（绝不硬凑） */}
                      {memberHighlights.length > 0 && (
                        <div className="flex items-center gap-2 flex-wrap">
                          {memberHighlights.map((item) => (
                            <div
                              key={item.label}
                              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs ${item.tone}`}
                            >
                              <span>{item.icon}</span>
                              <span className="opacity-75">{item.label}</span>
                              <span className="font-semibold text-white">{item.value}</span>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* 全频道 6 维情绪构成分布 */}
                      {safeDetail.aiReport?.emotionBreakdown &&
                        safeDetail.aiReport.emotionBreakdown.length > 0 && (
                          <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-3">
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                              <h4 className="text-sm font-semibold text-white">💓 全场情绪氛围</h4>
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

                      {/* 合一的成员表现与点评（发言排行与 AI 点评融合，不再重复画两遍） */}
                      <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-3">
                        <h4 className="text-sm font-semibold text-white flex items-center gap-1.5">
                          <Flame className="w-4 h-4 text-sky-300" />
                          成员表现与发言排行
                        </h4>
                        {mergedMembers.length === 0 ? (
                          <p className="text-xs text-slate-500 py-6 text-center">
                            本场暂未捕捉到有效人声
                          </p>
                        ) : (
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                            {mergedMembers.map(({ speaker, stat, persona }) => {
                              const spEmotions = safeDetail.aiReport?.speakerEmotions?.[speaker] || [];
                              return (
                                <div
                                  key={speaker}
                                  className="rounded-xl bg-black/25 border border-white/10 p-3.5 space-y-2.5"
                                >
                                  <div className="flex items-start justify-between gap-2">
                                    <div className="min-w-0">
                                      <div className="text-sm font-bold text-white flex items-center gap-1.5">
                                        {persona?.badge && <span>{persona.badge}</span>}
                                        <span className="truncate">{speaker}</span>
                                      </div>
                                      {persona?.title && (
                                        <div className="text-xs text-sky-300 font-medium mt-0.5">
                                          「{persona.title}」
                                        </div>
                                      )}
                                    </div>
                                    <div className="flex items-center gap-1.5 shrink-0">
                                      {persona?.mood && (
                                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-white/8 text-slate-300">
                                          {persona.mood}
                                        </span>
                                      )}
                                      {stat && (
                                        <span
                                          className="text-[11px] font-mono text-slate-300"
                                          title={`平均音量 ${stat.avgDb}dB / 峰值 ${stat.peakDb}dB`}
                                        >
                                          {stat.speakingRatio}%
                                        </span>
                                      )}
                                    </div>
                                  </div>

                                  {stat && (
                                    <div className="space-y-1">
                                      <div className="h-1.5 rounded-full bg-white/8 overflow-hidden">
                                        <div
                                          className={`h-full rounded-full ${
                                            relativeLeaders.topClipper === speaker
                                              ? "bg-gradient-to-r from-amber-400 to-rose-500"
                                              : "bg-gradient-to-r from-sky-400 to-indigo-400"
                                          }`}
                                          style={{ width: `${Math.max(4, stat.speakingRatio)}%` }}
                                        />
                                      </div>
                                      <div className="flex items-center gap-2 flex-wrap text-[11px] text-slate-400">
                                        <span>
                                          发言 {fmtDur(stat.speakingSec)} · {stat.utteranceCount} 句
                                        </span>
                                        {stat.clippingCount > 0 && (
                                          <span
                                            className={
                                              relativeLeaders.topClipper === speaker
                                                ? "text-rose-300 font-medium"
                                                : "text-slate-400"
                                            }
                                          >
                                            {relativeLeaders.topClipper === speaker ? "🔥 爆麦王 " : "爆麦 "}
                                            {stat.clippingCount} 次
                                          </span>
                                        )}
                                        {relativeLeaders.topOverlapper === speaker && (
                                          <span className="text-purple-300 font-medium">⚡ 最爱抢话</span>
                                        )}
                                      </div>
                                    </div>
                                  )}

                                  {spEmotions.length > 0 && (
                                    <div className="flex items-center gap-2 flex-wrap text-[10px] text-slate-400">
                                      {spEmotions.slice(0, 3).map((em) => (
                                        <span key={em.key}>
                                          {EMOTION_META[em.key].emoji} {em.label} {em.percent}%
                                        </span>
                                      ))}
                                    </div>
                                  )}

                                  {persona?.bestQuote && (
                                    <div className="text-xs text-amber-200/95 bg-amber-500/10 border border-amber-400/20 rounded-lg px-2.5 py-2 flex items-start justify-between gap-2">
                                      <span className="italic leading-relaxed">“{persona.bestQuote}”</span>
                                      {typeof persona.bestQuoteSec === "number" && safeDetail.audioAvailable && (
                                        <button
                                          type="button"
                                          onClick={() => seekMainAudio(persona.bestQuoteSec!, true)}
                                          className="shrink-0 px-2 py-0.5 rounded-md bg-amber-500/20 hover:bg-amber-400/35 border border-amber-400/35 text-[10px] font-mono text-amber-100 not-italic flex items-center gap-1 transition-colors"
                                          title={`点击直听 ${speaker} 说这句原声 (${fmtDur(persona.bestQuoteSec)})`}
                                        >
                                          ▶ 听原声
                                        </button>
                                      )}
                                    </div>
                                  )}

                                  {persona?.roast && (
                                    <p className="text-xs text-slate-300 leading-relaxed">
                                      {persona.roast}
                                    </p>
                                  )}

                                  {persona && persona.catchphrases.length > 0 && (
                                    <div className="flex items-center gap-1 flex-wrap pt-0.5">
                                      <span className="text-[10px] text-slate-500">常说:</span>
                                      {persona.catchphrases.map((c) => (
                                        <button
                                          key={c}
                                          type="button"
                                          onClick={() => handleWordClick(c, speaker)}
                                          className="text-[10px] px-1.5 py-0.5 rounded bg-white/6 hover:bg-white/15 text-slate-300 transition-colors"
                                          title={`点击检索 ${speaker} 说的「${c}」`}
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
                        )}
                      </div>

                      {/* 频道接话默契榜 */}
                      {safeDetail.interactions.length > 0 && (
                        <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-3">
                          <h4 className="text-sm font-semibold text-white flex items-center gap-1.5">
                            <Users className="w-4 h-4 text-emerald-300" />
                            接话默契榜
                          </h4>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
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
                                    {(pair.avgGapMs / 1000).toFixed(1)}s
                                  </span>
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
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
                              {Object.entries(safeDetail.aiReport.speakerWords || {})
                                .filter(([, list]) => Array.isArray(list) && list.length > 0)
                                .map(([sp]) => (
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
                                  className={`rounded-full border transition-transform hover:scale-105 cursor-pointer inline-flex items-center gap-1 ${sizeClass} ${WORD_PALETTE[idx % WORD_PALETTE.length]}`}
                                  title={
                                    typeof w.matchCount === "number" && w.matchCount > 0
                                      ? `点击检索原声中出现 ${w.matchCount} 次的「${w.word}」`
                                      : `点击检索「${w.word}」`
                                  }
                                >
                                  <span>{w.word}</span>
                                  {typeof w.matchCount === "number" && w.matchCount > 0 && (
                                    <span className="text-[10px] opacity-70 font-mono font-normal">
                                      {w.matchCount}
                                    </span>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {/* 原声情绪对话逐字稿（无嵌套双滚动条 + 筛选条件匹配跳读 + 跟随播放 + 每句直剪） */}
                      <div
                        ref={transcriptSectionRef}
                        className="rounded-2xl bg-white/[0.04] border border-white/10 p-4 space-y-3 scroll-mt-4"
                      >
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <div className="flex items-center gap-2 flex-wrap">
                            <h4 className="text-sm font-semibold text-white">
                              原声情绪对话检索 ({filteredUtterances.length} 条)
                            </h4>
                            {hasActiveTranscriptFilter && (
                              <button
                                type="button"
                                onClick={() => {
                                  setTranscriptQuery("");
                                  setTranscriptSpeaker("__all__");
                                  setTranscriptEmotion("__all__");
                                  setActiveMatchIdx(0);
                                  setTranscriptLimit(60);
                                }}
                                className="text-[11px] px-2 py-0.5 rounded-lg bg-white/8 hover:bg-white/15 text-slate-300"
                              >
                                清空筛选
                              </button>
                            )}
                          </div>
                          <div className="flex items-center gap-2 flex-wrap">
                            {safeDetail.audioAvailable && !hasActiveTranscriptFilter && (
                              <button
                                type="button"
                                onClick={() => setFollowPlayback((v) => !v)}
                                className={`text-[11px] px-2 py-0.5 rounded-lg border transition-colors ${
                                  followPlayback
                                    ? "bg-sky-500/20 border-sky-400/35 text-sky-200"
                                    : "bg-white/5 border-white/10 text-slate-400 hover:text-white"
                                }`}
                                title="播放完整录音时自动展开到当前正在播的那一句"
                              >
                                {followPlayback ? "● 跟随播放中" : "○ 跟随播放"}
                              </button>
                            )}
                            {hasActiveTranscriptFilter &&
                              filteredUtterances.length > 0 &&
                              safeDetail.audioAvailable && (
                                <div className="flex items-center gap-1.5 text-[11px]">
                                  <span className="text-slate-400 font-mono">
                                    匹配 {Math.min(activeMatchIdx + 1, filteredUtterances.length)} /{" "}
                                    {filteredUtterances.length}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const next =
                                        (activeMatchIdx - 1 + filteredUtterances.length) %
                                        filteredUtterances.length;
                                      setActiveMatchIdx(next);
                                      if (next >= transcriptLimit) setTranscriptLimit(next + 30);
                                      seekMainAudio(filteredUtterances[next].startSec, true);
                                    }}
                                    className="px-2 py-0.5 rounded bg-white/8 hover:bg-white/15 text-slate-200"
                                  >
                                    ‹ 上一处
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const next = (activeMatchIdx + 1) % filteredUtterances.length;
                                      setActiveMatchIdx(next);
                                      if (next >= transcriptLimit) setTranscriptLimit(next + 30);
                                      seekMainAudio(filteredUtterances[next].startSec, true);
                                    }}
                                    className="px-2 py-0.5 rounded bg-white/8 hover:bg-white/15 text-slate-200"
                                  >
                                    下一处 ›
                                  </button>
                                </div>
                              )}
                          </div>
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
                                aria-label="清空搜索关键词"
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
                          <div className="space-y-1.5">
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
                                      aria-label={`把 ${u.speaker} 这句剪成高光`}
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

      {/* ==================== 全局点选句子剪辑浮层（Portal 到 body，任意页面点剪不踢走上下文） ==================== */}
      {clipPanelState.open && safeDetail?.audioAvailable && (
        <RecapClipPanel
          durationSec={effectiveDuration}
          currentTimeSec={audioCurrentTime}
          initialStartSec={clipPanelState.startSec}
          initialEndSec={clipPanelState.endSec}
          initialTitle={clipPanelState.title}
          utterances={safeDetail.utterances}
          previewing={Boolean(previewRange) && mainPlaying}
          previewLoop={Boolean(previewRange?.loop)}
          onStartPreview={startClipPreview}
          onStopPreview={stopClipPreview}
          onSave={async (payload) => {
            const { importToSfx, ...clipPayload } = payload;
            const created = await onCreateCustomHighlight(safeDetail.id, clipPayload);
            if (created) {
              setJustCreatedHlId(created.id);
              setTimeout(() => setJustCreatedHlId(null), 3500);
              if (importToSfx) {
                await handleImportSfx(safeDetail.id, created.id);
              }
              return true;
            }
            return false;
          }}
          onClose={() => {
            stopClipPreview();
            setClipPanelState((p) => ({ ...p, open: false }));
          }}
        />
      )}

      {/* ==================== 全局吸底迷你播放器（Portal 到 body，可关闭，±10s 步进，跨分区永不失联） ==================== */}
      {showStickyPlayer &&
        safeDetail &&
        createPortal(
          <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[60] w-[min(94vw,720px)] rounded-2xl bg-slate-900/95 backdrop-blur-xl border border-sky-400/35 shadow-2xl shadow-black/70 px-3.5 py-2.5">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={toggleMainPlay}
                aria-label={mainPlaying ? "暂停播放" : "继续播放"}
                className="w-8 h-8 rounded-full bg-sky-500 hover:bg-sky-400 text-white flex items-center justify-center shrink-0"
              >
                {mainPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 ml-0.5" />}
              </button>
              <button
                type="button"
                onClick={() => skipMain(-10)}
                aria-label="后退 10 秒"
                className="px-1.5 py-1 rounded-lg bg-white/8 hover:bg-white/15 text-slate-200 text-[10px] flex items-center gap-0.5 shrink-0"
                title="后退 10 秒"
              >
                <RotateCcw className="w-3 h-3" />
                -10s
              </button>
              <button
                type="button"
                onClick={() => skipMain(10)}
                aria-label="前进 10 秒"
                className="px-1.5 py-1 rounded-lg bg-white/8 hover:bg-white/15 text-slate-200 text-[10px] flex items-center gap-0.5 shrink-0"
                title="前进 10 秒"
              >
                +10s
                <RotateCw className="w-3 h-3" />
              </button>
              <div className="min-w-0 flex-1 space-y-0.5">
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
                  className="h-4 py-1.5 flex items-center cursor-pointer"
                >
                  <div className="w-full h-1.5 rounded-full bg-white/15 overflow-hidden">
                    <div
                      style={{
                        width: `${Math.min(100, (audioCurrentTime / effectiveDuration) * 100)}%`,
                      }}
                      className="h-full bg-gradient-to-r from-sky-400 to-emerald-400"
                    />
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => openCustomClipAt(audioCurrentTime)}
                aria-label="从当前位置剪辑高光"
                className="px-2 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/30 text-amber-200 text-[11px] flex items-center gap-1 shrink-0"
                title="直接从当前位置点选句子剪一段高光"
              >
                <Scissors className="w-3 h-3" />
                剪
              </button>
              <button
                type="button"
                onClick={() => {
                  mainAudioRef.current?.pause();
                  setPreviewRange(null);
                  setStickyDismissed(true);
                }}
                aria-label="关闭迷你播放器"
                title="暂停并收起迷你播放器"
                className="p-1.5 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white shrink-0"
              >
                <X className="w-3.5 h-3.5" />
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
                    aria-label="关闭长图预览"
                    className="p-1 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>
              <div className="flex-1 overflow-y-auto scrollbar-thin p-4 bg-black/40 block">
                <img
                  src={posterPreview.dataUrl}
                  alt="开黑战报分享图预览"
                  className="block mx-auto w-full max-w-[560px] h-auto rounded-xl border border-white/10 shadow-xl"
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
