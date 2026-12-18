import { getRuntimeSettings } from "../../config.js";
import type { QqQrCheckResult, QqQrLoginSession, SearchResult } from "../../../shared/types.js";

async function qqFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const { qqMusicApiUrl } = await getRuntimeSettings();
  const res = await fetch(`${qqMusicApiUrl}${path}`, {
    ...init,
    signal: AbortSignal.timeout(12000),
  });
  const body = (await res.json().catch(() => ({}))) as T & { error?: string; detail?: string };
  if (!res.ok) {
    throw new Error(body.error || body.detail || `QQ 音乐微服务请求失败 (HTTP ${res.status})`);
  }
  return body;
}

/** 通过 L-1124/QQMusicApi FastAPI 微服务搜索歌曲 */
export async function searchQqMusic(keyword: string, limit = 15): Promise<SearchResult[]> {
  const data = await qqFetch<{ items: SearchResult[] }>(
    `/api/search?keyword=${encodeURIComponent(keyword)}&limit=${limit}`
  );
  return (data.items || []).map((item) => ({
    ...item,
    source: "qqmusic",
  }));
}

/** 开播时实时解析 QQ 音乐音频直链 */
export async function resolveQqMusicPlayUrl(songMid: string): Promise<string> {
  const { qqMusicCookie } = await getRuntimeSettings();
  const data = await qqFetch<{ url?: string; error?: string }>("/api/url", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mid: songMid,
      cookie: qqMusicCookie || undefined,
    }),
  });
  if (!data.url) {
    throw new Error(data.error || "无法获取 QQ 音乐播放链接（可能需要绿钻或重新扫码登录）");
  }
  return data.url;
}

/** 将网页中手动粘贴的 Cookie 同步到 QQ 音乐微服务 */
export async function syncQqMusicCookie(cookie: string): Promise<void> {
  await qqFetch("/api/credential/cookie", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cookie }),
  });
}

/** 获取 QQ 音乐扫码登录二维码 */
export async function createQqQrLogin(loginType: "qq" | "wx"): Promise<QqQrLoginSession> {
  return qqFetch<QqQrLoginSession>(`/api/login/qr?type=${loginType}`);
}

/** 轮询 QQ 音乐扫码状态 */
export async function checkQqQrLogin(sessionId: string): Promise<QqQrCheckResult> {
  return qqFetch<QqQrCheckResult>(
    `/api/login/qr/check?session_id=${encodeURIComponent(sessionId)}`
  );
}

/** 查询 QQ 音乐微服务当前登录态 */
export async function getQqLoginStatus(): Promise<{
  available: boolean;
  loggedIn: boolean;
  musicid?: string;
}> {
  try {
    const data = await qqFetch<{ loggedIn: boolean; musicid?: string }>("/api/login/status");
    return { available: true, loggedIn: Boolean(data.loggedIn), musicid: data.musicid };
  } catch {
    return { available: false, loggedIn: false };
  }
}

/** 从 QQ 音乐歌曲分享链接提取 songmid */
export function extractQqSongMid(input: string): string | null {
  const match = input.match(/y\.qq\.com\/n\/ryqq\/songDetail\/([a-zA-Z0-9]+)/i);
  if (match) return match[1];
  const match2 = input.match(/songmid=([a-zA-Z0-9]+)/i);
  return match2 ? match2[1] : null;
}
