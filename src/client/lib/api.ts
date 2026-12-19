import type {
  AuthStatus,
  ChannelInfo,
  ClientInfo,
  DailyRecapReport,
  HistoryItem,
  LibraryCategory,
  LibraryItem,
  MusicSettingsPublic,
  MusicSource,
  MusicState,
  NcmLoginStatus,
  NcmQrCheckResult,
  NcmQrSession,
  PlayMode,
  QqQrCheckResult,
  QqQrLoginSession,
  RecapLiveStatus,
  RecapSessionDetail,
  RecapSessionListItem,
  SearchResult,
  StoredSettings,
  Track,
  UserPublic,
} from "@shared/types";

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function fetchJSON<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: "same-origin",
    ...init,
  });
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new ApiError(body.error || `请求失败 (HTTP ${res.status})`, res.status);
  }
  return body;
}

// ===== 鉴权 =====

export function fetchAuthStatus(): Promise<AuthStatus> {
  return fetchJSON<AuthStatus>("/api/auth/status");
}

export function login(
  username: string,
  password: string,
  remember = true
): Promise<{ success: boolean; mustChangePassword: boolean; user: UserPublic }> {
  return fetchJSON("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password, remember }),
  });
}

export function changePassword(payload: {
  currentPassword?: string;
  newPassword: string;
  logoutOtherDevices?: boolean;
}): Promise<{ success: boolean; user: UserPublic }> {
  return fetchJSON("/api/auth/change-password", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function logout(): Promise<{ success: boolean }> {
  return fetchJSON("/api/auth/logout", { method: "POST" });
}

// ===== TeamSpeak 3 =====

export async function fetchClients(): Promise<ClientInfo[]> {
  const data = await fetchJSON<{ clients: ClientInfo[] }>("/api/ts3/clients");
  return data.clients;
}

export async function fetchChannels(): Promise<ChannelInfo[]> {
  const data = await fetchJSON<{ channels: ChannelInfo[] }>("/api/ts3/channels");
  return data.channels;
}

export async function fetchClientDetail(clid: string): Promise<ClientInfo> {
  const data = await fetchJSON<{ client: ClientInfo }>(
    `/api/ts3/clients/${encodeURIComponent(clid)}`
  );
  return data.client;
}

export async function pokeClient(
  clid: string,
  message?: string
): Promise<{ success: boolean; identity: "user" | "bot"; sender?: string }> {
  return fetchJSON("/api/ts3/poke", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clid, message }),
  });
}

export async function sendMessage(options: {
  clid?: string;
  message: string;
  server?: boolean;
  mode?: "private" | "channel" | "server";
}): Promise<{ success: boolean; identity: "user" | "bot"; sender?: string }> {
  return fetchJSON("/api/ts3/message", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(options),
  });
}

export function createEventSource(): EventSource {
  return new EventSource("/api/ts3/events");
}

// ===== 音乐播放与队列 =====

export async function fetchMusicState(): Promise<MusicState> {
  const data = await fetchJSON<{ state: MusicState }>("/api/music/state");
  return data.state;
}

export async function musicControl(
  action: "pause" | "resume" | "stop" | "skip" | "seek" | "volume" | "mode" | "move" | "loudnorm",
  value?: string | number | boolean | PlayMode
): Promise<MusicState> {
  const data = await fetchJSON<{ state: MusicState }>("/api/music/control", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, value }),
  });
  return data.state;
}

export async function searchMusicApi(
  source: "netease" | "qqmusic" | "bilibili",
  q: string
): Promise<SearchResult[]> {
  const data = await fetchJSON<{ items: SearchResult[] }>(
    `/api/music/search?source=${encodeURIComponent(source)}&q=${encodeURIComponent(q)}`
  );
  return data.items;
}

export async function addToQueue(payload: {
  item?: SearchResult;
  input?: string;
  source?: MusicSource;
  libraryId?: string;
  playNow?: boolean;
  requestedBy?: string;
}): Promise<{ track: Track; state: MusicState }> {
  return fetchJSON("/api/music/queue/add", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export async function reorderQueue(
  trackId: string,
  action: "top" | "up" | "down"
): Promise<MusicState> {
  const data = await fetchJSON<{ state: MusicState }>(
    `/api/music/queue/${encodeURIComponent(trackId)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
    }
  );
  return data.state;
}

export async function removeQueueTrack(trackId: string): Promise<MusicState> {
  const data = await fetchJSON<{ state: MusicState }>(
    `/api/music/queue/${encodeURIComponent(trackId)}`,
    { method: "DELETE" }
  );
  return data.state;
}

export async function clearQueueApi(): Promise<MusicState> {
  const data = await fetchJSON<{ state: MusicState }>("/api/music/queue", {
    method: "DELETE",
  });
  return data.state;
}

// ===== 持久化播放历史 =====

export async function fetchHistory(): Promise<HistoryItem[]> {
  const data = await fetchJSON<{ items: HistoryItem[] }>("/api/music/history");
  return data.items;
}

export async function removeHistoryApi(id: string): Promise<HistoryItem[]> {
  const data = await fetchJSON<{ items: HistoryItem[] }>(
    `/api/music/history/${encodeURIComponent(id)}`,
    { method: "DELETE" }
  );
  return data.items;
}

export async function clearHistoryApi(): Promise<HistoryItem[]> {
  const data = await fetchJSON<{ items: HistoryItem[] }>("/api/music/history", {
    method: "DELETE",
  });
  return data.items;
}

// ===== 本地曲库 & 音效板 =====

export async function fetchLibrary(): Promise<LibraryItem[]> {
  const data = await fetchJSON<{ items: LibraryItem[] }>("/api/music/library");
  return data.items;
}

export async function uploadAudioFile(
  file: File,
  options: { category: LibraryCategory; title?: string; artist?: string }
): Promise<LibraryItem> {
  const fd = new FormData();
  fd.append("file", file);
  fd.append("category", options.category);
  if (options.title) fd.append("title", options.title);
  if (options.artist) fd.append("artist", options.artist);
  const data = await fetchJSON<{ item: LibraryItem }>("/api/music/library", {
    method: "POST",
    body: fd,
  });
  return data.item;
}

export async function updateLibraryApi(
  id: string,
  patch: { title?: string; artist?: string; category?: LibraryCategory }
): Promise<LibraryItem> {
  const data = await fetchJSON<{ item: LibraryItem }>(
    `/api/music/library/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    }
  );
  return data.item;
}

export async function deleteLibraryApi(id: string): Promise<void> {
  await fetchJSON(`/api/music/library/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function playSfxApi(id: string): Promise<MusicState> {
  const data = await fetchJSON<{ state: MusicState }>(
    `/api/music/sfx/${encodeURIComponent(id)}/play`,
    { method: "POST" }
  );
  return data.state;
}

// ===== 音源设置 & QQ 音乐扫码 =====

export async function fetchMusicSettings(): Promise<MusicSettingsPublic> {
  const data = await fetchJSON<{ settings: MusicSettingsPublic }>("/api/music/settings");
  return data.settings;
}

export async function saveMusicSettings(
  patch: Partial<StoredSettings>
): Promise<MusicSettingsPublic> {
  const data = await fetchJSON<{ settings: MusicSettingsPublic }>("/api/music/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  return data.settings;
}

export function fetchQqLoginStatus(): Promise<{
  available: boolean;
  loggedIn: boolean;
  musicid?: string;
}> {
  return fetchJSON("/api/music/qq/status");
}

export function createQqQrApi(type: "qq" | "wx"): Promise<QqQrLoginSession> {
  return fetchJSON("/api/music/qq/qr", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type }),
  });
}

export function checkQqQrApi(sessionId: string): Promise<QqQrCheckResult> {
  return fetchJSON(`/api/music/qq/qr/check?sessionId=${encodeURIComponent(sessionId)}`);
}

export function fetchNcmLoginStatus(): Promise<NcmLoginStatus> {
  return fetchJSON("/api/music/ncm/status");
}

export function createNcmQrApi(): Promise<NcmQrSession> {
  return fetchJSON("/api/music/ncm/qr", { method: "POST" });
}

export function checkNcmQrApi(key: string): Promise<NcmQrCheckResult> {
  return fetchJSON(`/api/music/ncm/qr/check?key=${encodeURIComponent(key)}`);
}

// ===== 开黑日报（录制 + 完整录音 + 多模态战报 + 高光剪辑） =====

export async function fetchRecapStatus(): Promise<RecapLiveStatus> {
  const data = await fetchJSON<{ status: RecapLiveStatus }>("/api/recap/status");
  return data.status;
}

export async function startRecapRecording(payload: {
  channelId?: string;
  channelPassword?: string;
  liveAi?: boolean;
}): Promise<RecapLiveStatus> {
  const data = await fetchJSON<{ status: RecapLiveStatus }>("/api/recap/start", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return data.status;
}

export async function stopRecapRecording(): Promise<{
  session: RecapSessionDetail;
  status: RecapLiveStatus;
}> {
  return fetchJSON("/api/recap/stop", { method: "POST" });
}

export async function toggleRecapLiveAiPauseApi(paused: boolean): Promise<RecapLiveStatus> {
  const data = await fetchJSON<{ status: RecapLiveStatus }>("/api/recap/live-ai/pause", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ paused }),
  });
  return data.status;
}

export async function cancelRecapAnalyzeApi(id: string): Promise<{ cancelled: boolean }> {
  return fetchJSON(`/api/recap/sessions/${encodeURIComponent(id)}/analyze/cancel`, {
    method: "POST",
  });
}

export async function fetchRecapSessions(): Promise<{
  sessions: RecapSessionListItem[];
  dailyReports: DailyRecapReport[];
}> {
  return fetchJSON("/api/recap/sessions");
}

export async function fetchRecapSessionDetail(id: string): Promise<RecapSessionDetail> {
  const data = await fetchJSON<{ session: RecapSessionDetail }>(
    `/api/recap/sessions/${encodeURIComponent(id)}`
  );
  return data.session;
}

export async function analyzeRecapSessionApi(
  id: string,
  options?: { forceRestart?: boolean }
): Promise<{ started: boolean; session: RecapSessionDetail }> {
  return fetchJSON(`/api/recap/sessions/${encodeURIComponent(id)}/analyze`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ forceRestart: Boolean(options?.forceRestart) }),
  });
}

export async function createCustomHighlightApi(
  sessionId: string,
  payload: {
    startSec: number;
    endSec: number;
    title: string;
    reason?: string;
    category?: "funny" | "rage" | "quote" | "chaos" | "moment";
    padSec?: number;
  }
): Promise<{ highlight: RecapSessionDetail["highlights"][number]; session: RecapSessionDetail }> {
  return fetchJSON(
    `/api/recap/sessions/${encodeURIComponent(sessionId)}/highlights/custom`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
  );
}

export async function deleteHighlightApi(
  sessionId: string,
  highlightId: string
): Promise<RecapSessionDetail> {
  const data = await fetchJSON<{ session: RecapSessionDetail }>(
    `/api/recap/sessions/${encodeURIComponent(sessionId)}/highlights/${encodeURIComponent(highlightId)}`,
    { method: "DELETE" }
  );
  return data.session;
}

export async function patchRecapSessionApi(
  id: string,
  patch: { title?: string; starred?: boolean }
): Promise<RecapSessionDetail> {
  const data = await fetchJSON<{ session: RecapSessionDetail }>(
    `/api/recap/sessions/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    }
  );
  return data.session;
}

export async function deleteRecapSessionApi(id: string): Promise<void> {
  await fetchJSON(`/api/recap/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function importHighlightToSfxApi(
  sessionId: string,
  highlightId: string
): Promise<{ item: LibraryItem; session: RecapSessionDetail }> {
  return fetchJSON(
    `/api/recap/sessions/${encodeURIComponent(sessionId)}/highlights/${encodeURIComponent(highlightId)}/to-sfx`,
    { method: "POST" }
  );
}

export async function generateDailyRecapApi(dayKey: string): Promise<DailyRecapReport> {
  const data = await fetchJSON<{ report: DailyRecapReport }>(
    `/api/recap/daily/${encodeURIComponent(dayKey)}/generate`,
    { method: "POST" }
  );
  return data.report;
}

export async function testRecapAiApi(): Promise<{
  ok: boolean;
  model: string;
  reply: string;
  latencyMs: number;
}> {
  return fetchJSON("/api/recap/test-ai", { method: "POST" });
}

export function getRecapSessionAudioUrl(id: string, download = false): string {
  return `/api/recap/sessions/${encodeURIComponent(id)}/audio${download ? "?download=1" : ""}`;
}

export function getRecapHighlightAudioUrl(
  sessionId: string,
  highlightId: string,
  download = false
): string {
  return `/api/recap/sessions/${encodeURIComponent(sessionId)}/highlights/${encodeURIComponent(highlightId)}/audio${download ? "?download=1" : ""}`;
}
