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

export interface LiveStreamState {
  active: boolean;
  streamer?: string;
  deviceLabel?: string;
  startedAt?: number;
  muted: boolean;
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
  status: "idle" | "playing" | "paused" | "live";
  currentTrack: Track | null;
  /** 当前播放进度（秒） */
  position: number;
  /** 当前曲目总时长（秒） */
  duration: number;
  volume: number;
  playMode: PlayMode;
  queue: Track[];
  liveStream: LiveStreamState;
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
