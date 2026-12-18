import crypto from "node:crypto";
import { baseConfig, getRuntimeSettings } from "../../config.js";
import { createInternalStreamToken } from "../../auth.js";
import { getLibraryFilePath, getLibraryItem } from "../library.js";
import type { MusicSource, SearchResult, Track } from "../../../shared/types.js";
import {
  extractNeteaseSongId,
  getNeteaseSongDetail,
  resolveNeteasePlayUrl,
  searchNetease,
} from "./netease.js";
import {
  extractQqSongMid,
  resolveQqMusicPlayUrl,
  searchQqMusic,
} from "./qqmusic.js";
import {
  BILIBILI_UA,
  extractBilibiliAudioUrl,
  isBilibiliInput,
  resolveBilibiliMetadata,
  searchBilibili,
} from "./bilibili.js";
import { resolveDirectUrlMetadata, validateExternalAudioUrl } from "./url.js";

/** 统一搜索入口 */
export async function searchMusic(
  source: "netease" | "qqmusic" | "bilibili",
  keyword: string,
  limit = 15
): Promise<SearchResult[]> {
  const q = keyword.trim();
  if (!q) return [];
  if (source === "netease") return searchNetease(q, limit);
  if (source === "qqmusic") return searchQqMusic(q, limit);
  return searchBilibili(q, limit);
}

/** 将 SearchResult 转换为入队 Track */
export function searchResultToTrack(item: SearchResult, requestedBy: string): Track {
  return {
    id: crypto.randomUUID(),
    title: item.title,
    artist: item.artist,
    cover: item.cover,
    duration: item.duration || 0,
    source: item.source,
    sourceId: item.sourceId,
    sourceUrl: item.sourceUrl,
    requestedBy,
    addedAt: Date.now(),
  };
}

/**
 * 智能识别任意输入（BV号 / B站链接 / 网易云链接 / QQ链接 / 音频直链 / 歌名关键词）
 * 并返回可直接入队的 Track
 */
export async function resolveSmartInputToTrack(
  input: string,
  requestedBy: string,
  preferredSource: MusicSource = "netease"
): Promise<Track> {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("请输入歌曲名称或链接");

  // 1. B站链接 / b23.tv / BV 号
  if (isBilibiliInput(trimmed)) {
    const meta = await resolveBilibiliMetadata(trimmed);
    return searchResultToTrack(meta, requestedBy);
  }

  // 2. 网易云单曲链接
  const ncmId = extractNeteaseSongId(trimmed);
  if (ncmId) {
    const detail = await getNeteaseSongDetail(ncmId);
    if (!detail) throw new Error("未找到对应的网易云歌曲");
    return searchResultToTrack(detail, requestedBy);
  }

  // 3. QQ 音乐单曲链接
  const qqMid = extractQqSongMid(trimmed);
  if (qqMid) {
    return {
      id: crypto.randomUUID(),
      title: `QQ音乐 (${qqMid})`,
      artist: "QQ音乐",
      duration: 0,
      source: "qqmusic",
      sourceId: qqMid,
      sourceUrl: trimmed,
      requestedBy,
      addedAt: Date.now(),
    };
  }

  // 4. 通用 HTTP/HTTPS 音频直链或电台流
  if (/^https?:\/\//i.test(trimmed)) {
    const meta = resolveDirectUrlMetadata(trimmed);
    return searchResultToTrack(meta, requestedBy);
  }

  // 5. 纯文本关键词：按优先音源搜索并取第一条
  const searchSource: "netease" | "qqmusic" | "bilibili" =
    preferredSource === "qqmusic" || preferredSource === "bilibili" ? preferredSource : "netease";
  const results = await searchMusic(searchSource, trimmed, 5);
  if (results.length === 0) {
    throw new Error(`未在 ${searchSource} 找到「${trimmed}」相关歌曲`);
  }
  return searchResultToTrack(results[0], requestedBy);
}

/** 缓存最近一次 B站实时音频 CDN 直链，供内网代理路由流式拉取 */
const biliProxyCache = new Map<string, { url: string; expiresAt: number }>();

/** 缓存曲目封面来源（远程图片 URL 或本地库 ID），供内网缩放后设为 TS3 头像 */
const coverCache = new Map<string, { coverUrl?: string; localId?: string; expiresAt: number }>();

export function registerTrackCover(track: Track): string | null {
  if (!track.cover && track.source !== "local") return null;
  coverCache.set(track.id, {
    coverUrl: track.cover,
    localId: track.source === "local" ? track.sourceId : undefined,
    expiresAt: Date.now() + 6 * 60 * 60 * 1000,
  });
  const internalBase = baseConfig.server.internalBaseUrl.replace(/\/+$/, "");
  const token = createInternalStreamToken(`cover:${track.id}`);
  return `${internalBase}/api/music/cover/${encodeURIComponent(track.id)}?token=${encodeURIComponent(token)}`;
}

export function getTrackCoverSource(trackId: string): { coverUrl?: string; localId?: string } | null {
  const entry = coverCache.get(trackId);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    coverCache.delete(trackId);
    return null;
  }
  return entry;
}

export function getBilibiliProxyTarget(trackId: string): string | null {
  const entry = biliProxyCache.get(trackId);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    biliProxyCache.delete(trackId);
    return null;
  }
  return entry.url;
}

export interface NormalizedStreamSource {
  input: string;
  isLocal: boolean;
  headers?: Record<string, string>;
  targetLufs: number;
  expiresAt: number;
}

/** 缓存响度均衡流对应的底层源地址（支持同曲目秒级 Seek 无需重新解析） */
const normStreamCache = new Map<string, NormalizedStreamSource>();

export function getNormalizedStreamSource(trackId: string): NormalizedStreamSource | null {
  const entry = normStreamCache.get(trackId);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    normStreamCache.delete(trackId);
    return null;
  }
  return entry;
}

/** 构造已缓存响度均衡曲目的指定秒数 Seek 播放地址 */
export function buildNormalizedStreamUrl(trackId: string, seekSec = 0): string {
  const internalBase = baseConfig.server.internalBaseUrl.replace(/\/+$/, "");
  const token = createInternalStreamToken(`norm:${trackId}`);
  const ss = Math.max(0, Math.floor(seekSec));
  return `${internalBase}/api/music/norm/${encodeURIComponent(trackId)}?token=${encodeURIComponent(
    token
  )}&ss=${ss}&r=${Date.now()}`;
}

/**
 * 开播时实时解析交给 TS3AudioBot 的最终可播放 URL
 * - 开启响度均衡时：统一经 /api/music/norm/:trackId 走 FFmpeg EBU R128 loudnorm 流式转码（防不同平台切歌炸麦）
 * - 关闭响度均衡时：走直链 / Range 本地文件 / B站直通代理
 */
export async function resolvePlayableUrl(
  track: Track,
  options?: { seekSec?: number }
): Promise<{ url: string; normalized: boolean }> {
  const internalBase = baseConfig.server.internalBaseUrl.replace(/\/+$/, "");
  const settings = await getRuntimeSettings();
  const seekSec = Math.max(0, Math.floor(options?.seekSec || 0));

  if (settings.loudnessNormalization) {
    let input = "";
    let isLocal = false;
    let headers: Record<string, string> | undefined;

    switch (track.source) {
      case "local": {
        const item = await getLibraryItem(track.sourceId);
        if (!item) throw new Error("本地音频文件不存在");
        input = getLibraryFilePath(item);
        isLocal = true;
        break;
      }
      case "netease": {
        input = await resolveNeteasePlayUrl(track.sourceId);
        break;
      }
      case "qqmusic": {
        input = await resolveQqMusicPlayUrl(track.sourceId);
        break;
      }
      case "bilibili": {
        input = await extractBilibiliAudioUrl(track.sourceId);
        headers = {
          "User-Agent": BILIBILI_UA,
          Referer: "https://www.bilibili.com/",
        };
        if (settings.bilibiliCookie && settings.bilibiliCookie.trim()) {
          headers.Cookie = settings.bilibiliCookie.includes("=")
            ? settings.bilibiliCookie.trim()
            : `SESSDATA=${settings.bilibiliCookie.trim()}`;
        }
        break;
      }
      case "url": {
        validateExternalAudioUrl(track.sourceId);
        input = track.sourceId;
        break;
      }
    }

    normStreamCache.set(track.id, {
      input,
      isLocal,
      headers,
      targetLufs: settings.targetLoudnessLufs,
      expiresAt: Date.now() + 2 * 60 * 60 * 1000,
    });

    return {
      url: buildNormalizedStreamUrl(track.id, seekSec),
      normalized: true,
    };
  }

  switch (track.source) {
    case "local": {
      const token = createInternalStreamToken(`file:${track.sourceId}`);
      return {
        url: `${internalBase}/api/music/files/${encodeURIComponent(track.sourceId)}?token=${encodeURIComponent(token)}`,
        normalized: false,
      };
    }
    case "netease": {
      return { url: await resolveNeteasePlayUrl(track.sourceId), normalized: false };
    }
    case "qqmusic": {
      return { url: await resolveQqMusicPlayUrl(track.sourceId), normalized: false };
    }
    case "bilibili": {
      const rawAudioUrl = await extractBilibiliAudioUrl(track.sourceId);
      biliProxyCache.set(track.id, {
        url: rawAudioUrl,
        expiresAt: Date.now() + 2 * 60 * 60 * 1000,
      });
      const token = createInternalStreamToken(`proxy:${track.id}`);
      return {
        url: `${internalBase}/api/music/proxy/${encodeURIComponent(track.id)}?token=${encodeURIComponent(token)}`,
        normalized: false,
      };
    }
    case "url": {
      validateExternalAudioUrl(track.sourceId);
      return { url: track.sourceId, normalized: false };
    }
  }
}
