import { getRuntimeSettings, updateStoredSettings } from "../../config.js";
import type {
  NcmLoginStatus,
  NcmQrCheckResult,
  NcmQrSession,
  SearchResult,
} from "../../../shared/types.js";

interface NcmArtist {
  name?: string;
}

interface NcmSong {
  id: number;
  name: string;
  ar?: NcmArtist[];
  artists?: NcmArtist[];
  al?: { name?: string; picUrl?: string };
  album?: { name?: string; picUrl?: string };
  dt?: number;
  duration?: number;
  fee?: number;
}

async function ncmFetch<T>(pathWithQuery: string): Promise<T> {
  const { ncmApiUrl, ncmCookie } = await getRuntimeSettings();
  const sep = pathWithQuery.includes("?") ? "&" : "?";
  const url = `${ncmApiUrl}${pathWithQuery}${sep}timestamp=${Date.now()}`;

  const headers: Record<string, string> = {};
  if (ncmCookie) {
    headers.Cookie = ncmCookie;
  }

  const res = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
  if (!res.ok) {
    throw new Error(`网易云 API 请求失败 (HTTP ${res.status})`);
  }
  return (await res.json()) as T;
}

function mapSong(song: NcmSong): SearchResult {
  const artists = (song.ar || song.artists || [])
    .map((a) => a.name)
    .filter(Boolean)
    .join(" / ");
  const album = song.al || song.album;
  const durationMs = song.dt ?? song.duration ?? 0;

  return {
    source: "netease",
    sourceId: String(song.id),
    title: song.name || "未知曲目",
    artist: artists || "未知歌手",
    album: album?.name,
    cover: album?.picUrl ? album.picUrl.replace(/^http:\/\//, "https://") : undefined,
    duration: Math.round(durationMs / 1000),
    sourceUrl: `https://music.163.com/#/song?id=${song.id}`,
    vip: song.fee === 1,
  };
}

/** 网易云关键词搜索 */
export async function searchNetease(keyword: string, limit = 15): Promise<SearchResult[]> {
  const data = await ncmFetch<{ result?: { songs?: NcmSong[] } }>(
    `/cloudsearch?keywords=${encodeURIComponent(keyword)}&type=1&limit=${limit}`
  );
  const songs = data.result?.songs || [];
  return songs.map(mapSong);
}

/** 根据网易云单曲 ID 获取歌曲元数据 */
export async function getNeteaseSongDetail(songId: string): Promise<SearchResult | null> {
  const data = await ncmFetch<{ songs?: NcmSong[] }>(
    `/song/detail?ids=${encodeURIComponent(songId)}`
  );
  const song = data.songs?.[0];
  return song ? mapSong(song) : null;
}

/** 开播时实时解析网易云音频直链（exhigh 优先，自动降级 standard） */
export async function resolveNeteasePlayUrl(songId: string): Promise<string> {
  for (const level of ["exhigh", "higher", "standard"]) {
    const data = await ncmFetch<{
      data?: Array<{ url?: string | null; freeTrialInfo?: unknown }>;
    }>(`/song/url/v1?id=${encodeURIComponent(songId)}&level=${level}`);
    const item = data.data?.[0];
    if (item?.url) {
      return item.url;
    }
  }
  throw new Error("无法获取网易云播放链接（可能需要 VIP 版权或更新网易云 Cookie）");
}

/** 从网易云分享链接中提取单曲 ID */
export function extractNeteaseSongId(input: string): string | null {
  const match = input.match(/music\.163\.com\/(?:#\/|m\/)?song\?(?:[^#]*&)?id=(\d+)/i);
  return match ? match[1] : null;
}

/** 将 ncm-api 返回的 Set-Cookie 拼接串清洗为标准请求头 Cookie (k=v; k2=v2) */
function sanitizeNcmCookieString(raw: string): string {
  const ignoredKeys = new Set([
    "max-age",
    "expires",
    "path",
    "domain",
    "httponly",
    "secure",
    "samesite",
    "priority",
  ]);
  const map = new Map<string, string>();
  for (const part of raw.split(/;+/)) {
    const seg = part.trim();
    const eq = seg.indexOf("=");
    if (eq <= 0) continue;
    const key = seg.slice(0, eq).trim();
    const val = seg.slice(eq + 1).trim();
    if (!key || ignoredKeys.has(key.toLowerCase())) continue;
    map.set(key, val);
  }
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

/** 查询当前网易云登录状态（昵称 / VIP 类型） */
export async function getNcmLoginStatus(): Promise<NcmLoginStatus> {
  try {
    const { ncmCookie } = await getRuntimeSettings();
    if (!ncmCookie) {
      // 顺便检查 ncm-api 服务是否存活
      await ncmFetch("/login/status");
      return { available: true, loggedIn: false };
    }
    const data = await ncmFetch<{
      data?: {
        account?: { id?: number; status?: number; anonimousUser?: boolean } | null;
        profile?: { nickname?: string; vipType?: number } | null;
      };
    }>("/login/status");
    const profile = data.data?.profile;
    const account = data.data?.account;
    const loggedIn = Boolean(profile?.nickname && !account?.anonimousUser);
    return {
      available: true,
      loggedIn,
      nickname: profile?.nickname,
      vipType: profile?.vipType,
    };
  } catch {
    return { available: false, loggedIn: false };
  }
}

/** 生成网易云 App 扫码登录二维码 */
export async function createNcmQrLogin(): Promise<NcmQrSession> {
  const keyRes = await ncmFetch<{ data?: { unikey?: string } }>("/login/qr/key");
  const key = keyRes.data?.unikey;
  if (!key) throw new Error("获取网易云二维码 key 失败");

  const createRes = await ncmFetch<{ data?: { qrimg?: string } }>(
    `/login/qr/create?key=${encodeURIComponent(key)}&qrimg=true`
  );
  const qrImgDataUrl = createRes.data?.qrimg;
  if (!qrImgDataUrl) throw new Error("生成网易云二维码图片失败");

  return { key, qrImgDataUrl };
}

/** 轮询网易云扫码状态；登录成功 (803) 时自动清洗并持久化 Cookie */
export async function checkNcmQrLogin(key: string): Promise<NcmQrCheckResult> {
  const data = await ncmFetch<{
    code?: number;
    message?: string;
    cookie?: string;
    nickname?: string;
  }>(`/login/qr/check?key=${encodeURIComponent(key)}`);

  if (data.code === 803) {
    if (data.cookie) {
      const clean = sanitizeNcmCookieString(data.cookie);
      if (clean) {
        await updateStoredSettings({ ncmCookie: clean });
      }
    }
    return {
      status: "confirmed",
      message: "网易云扫码登录成功，Cookie 已自动保存",
      loggedIn: true,
    };
  }
  if (data.code === 802) {
    return {
      status: "scanned",
      message: data.nickname
        ? `已扫码（${data.nickname}），请在网易云 App 上点击确认`
        : "已扫码，请在网易云 App 上点击确认",
      nickname: data.nickname,
    };
  }
  if (data.code === 800) {
    return { status: "expired", message: "二维码已过期，请重新生成" };
  }
  return { status: "waiting", message: data.message || "请使用网易云音乐 App 扫码登录" };
}
