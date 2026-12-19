/** 前后端共享类型定义 */

export interface ClientInfo {
  clid: string;
  nickname: string;
  clientUniqueIdentifier?: string;
  clientDatabaseId?: string;
  channelId?: string;
  connectionClientIp?: string;
  clientVersion?: string;
  clientPlatform?: string;
  clientIdleTime?: number;
  clientCreated?: number;
  clientLastconnected?: number;
  clientTotalconnections?: number;
  clientCountry?: string;
  clientInputMuted?: boolean;
  clientOutputMuted?: boolean;
  clientAway?: boolean;
  clientAwayMessage?: string;
  /** 是否识别为音乐 Bot 本体 */
  isMusicBot?: boolean;
}

export interface ChannelInfo {
  cid: string;
  name: string;
}

export interface ChatMessage {
  id: number;
  type: "incoming" | "outgoing" | "system";
  from: string;
  text: string;
  time: string;
  channel?: "private" | "server" | "channel";
}

export type MusicSource = "netease" | "qqmusic" | "bilibili" | "url" | "local";

export type PlayMode = "order" | "repeat-all" | "repeat-one" | "shuffle";

export interface Track {
  id: string;
  title: string;
  artist: string;
  cover?: string;
  /** 时长（秒），直播或未知时长为 0 */
  duration: number;
  source: MusicSource;
  /** 各平台唯一 ID：网易云 songId / QQ mid / B站 URL / 本地库 ID / 直链 URL */
  sourceId: string;
  sourceUrl?: string;
  requestedBy: string;
  addedAt: number;
}

/** 持久化在本地的播放历史条目 */
export interface HistoryItem {
  id: string;
  title: string;
  artist: string;
  cover?: string;
  duration: number;
  source: MusicSource;
  sourceId: string;
  sourceUrl?: string;
  requestedBy: string;
  playedAt: number;
}

export interface SearchResult {
  source: MusicSource;
  sourceId: string;
  title: string;
  artist: string;
  album?: string;
  cover?: string;
  duration: number;
  sourceUrl?: string;
  vip?: boolean;
}

export type LibraryCategory = "music" | "sfx";

export interface LibraryItem {
  id: string;
  title: string;
  artist: string;
  category: LibraryCategory;
  filename: string;
  originalName: string;
  mimeType: string;
  size: number;
  duration: number;
  createdAt: number;
}

export interface SfxPlaybackState {
  active: boolean;
  itemId?: string;
  title?: string;
}

export interface MusicState {
  botConnected: boolean;
  botError?: string;
  botChannelId?: string;
  botNickname: string;
  status: "idle" | "playing" | "paused";
  currentTrack: Track | null;
  /** 当前播放进度（秒） */
  position: number;
  /** 当前曲目总时长（秒） */
  duration: number;
  volume: number;
  playMode: PlayMode;
  queue: Track[];
  sfx: SfxPlaybackState;
  /** 是否开启跨平台动态响度均衡 (EBU R128 loudnorm) */
  loudnessNormalization: boolean;
  updatedAt: number;
}

/** 持久化在 lowdb 中的动态音乐设置 */
export interface StoredSettings {
  ncmApiUrl?: string;
  ncmCookie?: string;
  qqMusicApiUrl?: string;
  qqMusicCookie?: string;
  bilibiliCookie?: string;
  defaultVolume?: number;
  defaultNickname?: string;
  autoPauseIdleSeconds?: number;
  loudnessNormalization?: boolean;
  targetLoudnessLufs?: number;
  audioBotBaseUrl?: string;
  audioBotToken?: string;
  audioBotId?: string;
  recapAiBaseUrl?: string;
  recapAiApiKey?: string;
  recapAiAudioModel?: string;
  recapAiSummaryModel?: string;
  recapSummaryReasoningEffort?: "" | "low" | "medium" | "high";
  recapCustomGlossary?: string;
  recapBotNickname?: string;
  recapRetentionDays?: number;
}

/** 返回给前端展示的脱敏设置 */
export interface MusicSettingsPublic {
  ncmApiUrl: string;
  ncmCookieSet: boolean;
  ncmCookieHint: string;
  qqMusicApiUrl: string;
  qqMusicCookieSet: boolean;
  qqMusicCookieHint: string;
  bilibiliCookieSet: boolean;
  bilibiliCookieHint: string;
  defaultVolume: number;
  defaultNickname: string;
  autoPauseIdleSeconds: number;
  loudnessNormalization: boolean;
  targetLoudnessLufs: number;
  audioBotBaseUrl: string;
  audioBotTokenSet: boolean;
  audioBotId: string;
  recapAiBaseUrl: string;
  recapAiApiKeySet: boolean;
  recapAiApiKeyHint: string;
  recapAiAudioModel: string;
  recapAiSummaryModel: string;
  recapSummaryReasoningEffort: "" | "low" | "medium" | "high";
  recapCustomGlossary: string;
  recapBotNickname: string;
  recapRetentionDays: number;
}

export interface UserPublic {
  id: string;
  username: string;
  /** 进入 TS3 服务器时展示的强制 [web] 前缀昵称 */
  ts3Nickname: string;
  ts3Uid: string;
  mustChangePassword: boolean;
  createdAt: number;
  lastLoginAt: number;
}

export interface AuthStatus {
  authenticated: boolean;
  authEnabled: boolean;
  mustChangePassword: boolean;
  user: UserPublic | null;
}

/** 网页独立 TS3 语音/聊天会话状态 */
export type VoiceAudioMode = "voice" | "music";
export type VoiceActivationMode = "vox" | "ptt" | "always";

export interface VoiceSessionState {
  connected: boolean;
  connecting: boolean;
  clid: string | null;
  channelId: string | null;
  nickname: string | null;
  uid: string | null;
  inputMuted: boolean;
  outputMuted: boolean;
  audioMode: VoiceAudioMode;
  error?: string | null;
}

export interface QqQrLoginSession {
  loginType: "qq" | "wx";
  qrImageBase64: string;
  sessionId: string;
}

export interface QqQrCheckResult {
  status: "waiting" | "scanned" | "confirmed" | "expired" | "refused" | "error";
  message: string;
  loggedIn?: boolean;
}

export interface NcmLoginStatus {
  available: boolean;
  loggedIn: boolean;
  nickname?: string;
  vipType?: number;
}

export interface NcmQrSession {
  key: string;
  qrImgDataUrl: string;
}

export interface NcmQrCheckResult {
  status: "waiting" | "scanned" | "confirmed" | "expired" | "error";
  message: string;
  nickname?: string;
  loggedIn?: boolean;
}

// =====================================================================
// 开黑日报（手动录制 + 完整录音归档 + 原生多模态总结 + 高光剪辑）
// =====================================================================

export type RecapAiStatus = "idle" | "analyzing" | "done" | "error";
export type RecapHighlightCategory = "funny" | "rage" | "quote" | "chaos" | "moment";

export interface RecapLiveStatus {
  recording: boolean;
  starting: boolean;
  stopping: boolean;
  sessionId: string | null;
  channelId: string | null;
  channelName: string | null;
  botNickname: string;
  startedAt: number | null;
  startedBy: string | null;
  elapsedSec: number;
  activeSpeakers: string[];
  utteranceCount: number;
  currentDb: number;
  peakDb: number;
  aiConfigured: boolean;
  aiAudioModel: string;
  aiSummaryModel: string;
  /** 本场是否开启随录随处理（每满 8 分钟纯人声自动后台流式听音） */
  liveAiEnabled?: boolean;
  /** 录制中用户是否已手动暂停派发新的后台听音批次（保留已完成缓存与录音） */
  liveAiPaused?: boolean;
  /** 录制中已在后台完成听音的批次数 */
  liveProcessedBatches?: number;
  /** 录制中正在后台听音中的批次数 */
  liveInFlightBatches?: number;
  /** 录制中听音失败待停录后补跑的批次数 */
  liveFailedBatches?: number;
  /** 当前尚未达到单批时长、正在累积中的有效人声秒数 */
  liveQueuedSpeechSec?: number;
  /** 单批触发听音的目标纯人声秒数（默认 480s） */
  liveBatchTargetSec?: number;
  /** 录制中已完成的轻量分段剧情草稿（零额外 Token，供实时展开预览） */
  liveDraftSummaries?: Array<{
    batchIndex: number;
    timeRange: string;
    summary: string;
  }>;
  /** 录制中后台听音最近一次非致命异常（不影响录制，停录后仍可自动补跑） */
  liveAiLastError?: string | null;
  error?: string | null;
}

export interface RecapSpeakerStat {
  speaker: string;
  uid?: string;
  speakingSec: number;
  speakingRatio: number;
  utteranceCount: number;
  avgDb: number;
  peakDb: number;
  clippingCount: number;
  overlapCount: number;
}

export interface RecapTimelinePoint {
  offsetSec: number;
  timestamp: number;
  avgDb: number;
  peakDb: number;
  activeCount: number;
  speakers: string[];
  isHotspot: boolean;
}

export interface RecapInteractionPair {
  from: string;
  to: string;
  replyCount: number;
  avgGapMs: number;
}

export interface RecapUtterance {
  id: string;
  speaker: string;
  uid?: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  avgDb: number;
  peakDb: number;
  isClipping: boolean;
  isOverlap: boolean;
  /** AI 原声理解补全的逐字稿（可选） */
  text?: string;
  /** AI 听出的真实情绪/语气标签（可选） */
  emotion?: string;
  /** 归一化后的 6 维情绪键（前后端统一，避免筛选偏差） */
  emotionKey?: RecapEmotionKey;
}

export interface RecapSongMark {
  offsetSec: number;
  title: string;
  artist: string;
  requestedBy: string;
  playedAt: number;
}

export interface RecapHighlight {
  id: string;
  title: string;
  reason: string;
  category: RecapHighlightCategory;
  speakers: string[];
  startSec: number;
  endSec: number;
  durationSec: number;
  audioFile: string;
  mimeType: string;
  size: number;
  /** 是否为用户手动自定义剪辑的高光 */
  custom?: boolean;
  /** 若已一键导入本地音效板，则记录对应的 LibraryItem ID */
  importedSfxId?: string;
}

export type RecapEmotionKey = "happy" | "rage" | "hype" | "sarcasm" | "emo" | "calm";

export interface RecapEmotionShare {
  key: RecapEmotionKey;
  label: string;
  count: number;
  percent: number;
}

export interface RecapEmotionPoint {
  offsetSec: number;
  emotionKey: RecapEmotionKey;
  emotionLabel: string;
  speaker: string;
  text: string;
}

export interface RecapPersona {
  speaker: string;
  title: string;
  badge: string;
  mood: string;
  catchphrases: string[];
  bestQuote: string;
  /** 最佳金句在完整录音中的起始秒数（用于前端一键直跳原声） */
  bestQuoteSec?: number;
  roast: string;
}

export interface RecapWordItem {
  word: string;
  weight: number;
  speaker?: string;
  /** 在真实原声逐字稿中的命中句数（保证点下去绝不搜出 0 条） */
  matchCount?: number;
}

export interface RecapEventItem {
  offsetSec: number;
  timeLabel: string;
  title: string;
  description: string;
  mood: string;
  speakers: string[];
}

export interface RecapTokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  audioBatches: number;
  effectiveAudioSec: number;
  /** 本次实际复用的缓存批次数 */
  reusedBatches?: number;
  /** 本次分析实际新消耗的 Token（区别于历史缓存复用） */
  newTokens?: number;
}

export interface RecapStoryChapter {
  title: string;
  startSec: number;
  endSec: number;
  timeRange: string;
  /** 可选：该阶段对应的真实墙钟时间范围，如 20:51 - 21:25 */
  wallTimeRange?: string;
  mood: string;
  summary: string;
  highlightNote?: string;
  /** 自动归属到该阶段的高光 ID 列表（供战报内嵌就地试听） */
  highlightIds?: string[];
}

export interface RecapAiReport {
  headline: string;
  subtitle: string;
  overallMood: string;
  summary: string;
  /** 按剧情起伏拆分的整晚分幕章节（支持点击直跳对应时间播放） */
  chapters?: RecapStoryChapter[];
  mvp?: {
    speaker: string;
    title: string;
    reason: string;
  };
  events: RecapEventItem[];
  personas: RecapPersona[];
  wordCloud: RecapWordItem[];
  speakerWords: Record<string, RecapWordItem[]>;
  /** 全频道情绪占比分布 */
  emotionBreakdown?: RecapEmotionShare[];
  /** 每位成员的情绪构成分布 */
  speakerEmotions?: Record<string, RecapEmotionShare[]>;
  /** 时间轴上的情绪采样点（供心电图叠加展示） */
  emotionTimeline?: RecapEmotionPoint[];
  tokenUsage: RecapTokenUsage;
  audioModel: string;
  summaryModel: string;
  generatedAt: number;
}

/** 紧凑片段内的单句物理开麦时间槽（TS3 服务端按独立音频流精确捕获，用于锁死说话人与 0.1s 时间戳） */
export interface RecapMicSlot {
  id: string;
  speaker: string;
  compactStartSec: number;
  compactEndSec: number;
  origStartSec: number;
  origEndSec: number;
  peakDb: number;
  isClipping: boolean;
  isOverlap: boolean;
}

export interface RecapBatchPlanSnapshot {
  batchIndex: number;
  durationSec: number;
  windowStartSec: number;
  windowEndSec: number;
  utteranceCount: number;
  fingerprint: string;
  segments: Array<{
    compactStartSec: number;
    compactEndSec: number;
    origStartSec: number;
    origEndSec: number;
    speakers: string[];
    peakDb: number;
    isClipping: boolean;
    isOverlap: boolean;
    utteranceIds: string[];
    /** 物理逐句开麦时间槽（新版本生成，旧缓存缺省时平滑降级） */
    micSlots?: RecapMicSlot[];
  }>;
}

/** 断点续传缓存：每批原声理解完成后立即持久化，异常重试绝不重复消耗音频 Token */
export interface RecapCachedAudioBatch {
  batchIndex: number;
  durationSec: number;
  /** 本批原片起止时间与唯一区间指纹（精确校验复用一致性） */
  windowStartSec?: number;
  windowEndSec?: number;
  fingerprint?: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** 本时段剧情小结（保证超长录音每一段都能完整进入最终总战报） */
  batchSummary?: string;
  entries: Array<{
    /** 对应 TS3 物理开麦槽 ID，用于 100% 精准对齐说话人与时间戳 */
    uttId?: string;
    origStartSec: number;
    origEndSec: number;
    speaker: string;
    text: string;
    emotion: string;
  }>;
  keywords: Array<{ word: string; weight: number; speaker?: string }>;
  highlightCandidates: Array<{
    startUttId?: string;
    endUttId?: string;
    origStartSec: number;
    origEndSec: number;
    title: string;
    reason: string;
    category: RecapHighlightCategory;
    speakers: string[];
  }>;
}

export interface RecapAiBatchCache {
  audioModel: string;
  /** 生成该缓存时的单批纯人声上限秒数（兼容旧 150s 缓存与新 480s 缓存） */
  maxBatchSec?: number;
  totalBatches: number;
  /** 随录阶段已提交的不可变批次计划，停录后只规划尾部，彻底杜绝前序批次偏移 */
  committedPlans?: RecapBatchPlanSnapshot[];
  completed: Record<string, RecapCachedAudioBatch>;
  /** 记录明确失败的批次错误说明，方便局部重试 */
  failedBatches?: Record<string, string>;
  updatedAt: number;
}

export interface RecapSessionListItem {
  id: string;
  /** 按凌晨 5 点切分的开黑日键 YYYY-MM-DD */
  dayKey: string;
  title: string;
  channelId: string;
  channelName: string;
  startedBy: string;
  startedAt: number;
  endedAt: number;
  durationSec: number;
  effectiveSpeechSec: number;
  speakerCount: number;
  speakers: string[];
  utteranceCount: number;
  highlightCount: number;
  audioSize: number;
  audioAvailable: boolean;
  starred: boolean;
  aiStatus: RecapAiStatus;
  aiProgress: number;
  aiStage?: string;
  aiError?: string;
  headline?: string;
  overallMood?: string;
}

export interface RecapSessionDetail extends RecapSessionListItem {
  audioFile: string;
  audioMimeType: string;
  speakerStats: RecapSpeakerStat[];
  timeline: RecapTimelinePoint[];
  interactions: RecapInteractionPair[];
  utterances: RecapUtterance[];
  songMarks: RecapSongMark[];
  highlights: RecapHighlight[];
  aiReport?: RecapAiReport;
  /** 断点续传与快速重写战报用的分段原声理解缓存 */
  aiBatchCache?: RecapAiBatchCache;
}

export interface DailyRecapReport {
  dayKey: string;
  sessionIds: string[];
  sessionCount: number;
  totalDurationSec: number;
  totalEffectiveSpeechSec: number;
  speakers: string[];
  speakerStats: RecapSpeakerStat[];
  headline: string;
  subtitle: string;
  overallMood: string;
  summary: string;
  mvp?: {
    speaker: string;
    title: string;
    reason: string;
  };
  events: Array<{
    sessionId: string;
    sessionTitle: string;
    offsetSec: number;
    timeLabel: string;
    title: string;
    description: string;
    mood: string;
  }>;
  personas: RecapPersona[];
  wordCloud: RecapWordItem[];
  songs: Array<{ title: string; artist: string; requestedBy: string; playedAt: number }>;
  tokenUsage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  modelUsed: string;
  generatedAt: number;
}
