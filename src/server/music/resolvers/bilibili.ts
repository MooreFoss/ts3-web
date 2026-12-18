import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { baseConfig, getRuntimeSettings } from "../../config.js";
import type { SearchResult } from "../../../shared/types.js";

const execFileAsync = promisify(execFile);

export const BILIBILI_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

const BV_REGEX = /\b(BV[0-9A-Za-z]{10})\b/;

/** 判断输入是否为 B站链接或 BV 号 */
export function isBilibiliInput(input: string): boolean {
  const s = input.trim();
  return (
    BV_REGEX.test(s) ||
    /(?:^https?:\/\/)?(?:www\.|m\.)?bilibili\.com\//i.test(s) ||
    /(?:^https?:\/\/)?b23\.tv\//i.test(s)
  );
}

/** 规范化 B站输入为标准 URL */
export function normalizeBilibiliUrl(input: string): string {
  const s = input.trim();
  if (/^https?:\/\//i.test(s)) return s;
  const bv = s.match(BV_REGEX);
  if (bv) return `https://www.bilibili.com/video/${bv[1]}`;
  if (/^(?:www\.|m\.)?bilibili\.com|b23\.tv/i.test(s)) return `https://${s}`;
  return s;
}

function stripHtmlTags(str: string): string {
  return str.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"');
}

function parseBiliDuration(dur: string | number | undefined): number {
  if (typeof dur === "number") return Math.round(dur);
  if (!dur) return 0;
  const parts = String(dur).split(":").map(Number);
  if (parts.some((n) => Number.isNaN(n))) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return parts[0] || 0;
}

function buildBiliHeaders(cookie?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": BILIBILI_UA,
    Referer: "https://www.bilibili.com/",
  };
  if (cookie && cookie.trim()) {
    headers.Cookie = cookie.includes("=") ? cookie.trim() : `SESSDATA=${cookie.trim()}`;
  }
  return headers;
}

/** 构造 yt-dlp 通用参数（附带可选 B站 SESSDATA Cookie） */
async function buildYtDlpBaseArgs(): Promise<string[]> {
  const { bilibiliCookie } = await getRuntimeSettings();
  const args = [
    "--no-warnings",
    "--no-playlist",
    "--user-agent",
    BILIBILI_UA,
    "--add-header",
    "Referer:https://www.bilibili.com/",
  ];
  if (bilibiliCookie && bilibiliCookie.trim()) {
    const cookieVal = bilibiliCookie.includes("=")
      ? bilibiliCookie.trim()
      : `SESSDATA=${bilibiliCookie.trim()}`;
    args.push("--add-header", `Cookie:${cookieVal}`);
  }
  return args;
}

/** B站关键词搜索（优先使用 Web 搜索 API，自动处理 buvid3 基础 Cookie） */
export async function searchBilibili(keyword: string, limit = 15): Promise<SearchResult[]> {
  const { bilibiliCookie } = await getRuntimeSettings();
  const headers = buildBiliHeaders(bilibiliCookie);

  // 未配置 Cookie 时先向首页换取基础 buvid3，避免搜索接口返回 -412
  if (!headers.Cookie) {
    try {
      const homeRes = await fetch("https://www.bilibili.com/", {
        headers: { "User-Agent": BILIBILI_UA },
        signal: AbortSignal.timeout(6000),
      });
      const setCookies = homeRes.headers.getSetCookie?.() || [];
      const kv = setCookies.map((c) => c.split(";")[0]).filter(Boolean);
      if (kv.length > 0) headers.Cookie = kv.join("; ");
    } catch {
      // 忽略预热失败，继续尝试搜索
    }
  }

  const url = `https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(
    keyword
  )}&page=1&page_size=${limit}`;

  const res = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
  if (!res.ok) {
    throw new Error(`B站搜索请求失败 (HTTP ${res.status})`);
  }
  const json = (await res.json()) as {
    code: number;
    message?: string;
    data?: {
      result?: Array<{
        bvid?: string;
        title?: string;
        author?: string;
        pic?: string;
        duration?: string;
      }>;
    };
  };

  if (json.code !== 0) {
    throw new Error(`B站搜索受限 (${json.code}: ${json.message || "可在音源设置中填写 SESSDATA 解决"})`);
  }

  const list = json.data?.result || [];
  return list
    .filter((item) => Boolean(item.bvid))
    .slice(0, limit)
    .map((item) => {
      const pic = item.pic
        ? item.pic.startsWith("//")
          ? `https:${item.pic}`
          : item.pic.replace(/^http:\/\//, "https://")
        : undefined;
      const videoUrl = `https://www.bilibili.com/video/${item.bvid}`;
      return {
        source: "bilibili",
        sourceId: videoUrl,
        sourceUrl: videoUrl,
        title: stripHtmlTags(item.title || item.bvid || "未知视频"),
        artist: item.author || "B站 UP主",
        cover: pic,
        duration: parseBiliDuration(item.duration),
      };
    });
}

/** 解析单个 B站链接 / BV号 / b23.tv 短链的元数据（不下载文件） */
export async function resolveBilibiliMetadata(input: string): Promise<SearchResult> {
  const normalizedUrl = normalizeBilibiliUrl(input);

  // 如果是标准 BV 链接，先尝试超快的官方 view API（~150ms），失败再回退 yt-dlp
  const bvMatch = normalizedUrl.match(BV_REGEX);
  const pMatch = normalizedUrl.match(/[?&]p=(\d+)/i);
  const pageNum = pMatch ? Math.max(1, Number(pMatch[1])) : 1;

  if (bvMatch && !normalizedUrl.includes("b23.tv")) {
    try {
      const { bilibiliCookie } = await getRuntimeSettings();
      const res = await fetch(
        `https://api.bilibili.com/x/web-interface/view?bvid=${bvMatch[1]}`,
        {
          headers: buildBiliHeaders(bilibiliCookie),
          signal: AbortSignal.timeout(6000),
        }
      );
      if (res.ok) {
        const json = (await res.json()) as {
          code: number;
          data?: {
            bvid: string;
            title: string;
            pic?: string;
            duration?: number;
            owner?: { name?: string };
            pages?: Array<{ page: number; part: string; duration: number }>;
          };
        };
        if (json.code === 0 && json.data) {
          const d = json.data;
          const pageInfo = d.pages?.find((p) => p.page === pageNum);
          const title =
            d.pages && d.pages.length > 1 && pageInfo
              ? `${d.title} [P${pageNum}: ${pageInfo.part}]`
              : d.title;
          const canonicalUrl =
            pageNum > 1
              ? `https://www.bilibili.com/video/${d.bvid}?p=${pageNum}`
              : `https://www.bilibili.com/video/${d.bvid}`;
          return {
            source: "bilibili",
            sourceId: canonicalUrl,
            sourceUrl: canonicalUrl,
            title,
            artist: d.owner?.name || "B站 UP主",
            cover: d.pic ? d.pic.replace(/^http:\/\//, "https://") : undefined,
            duration: pageInfo?.duration ?? d.duration ?? 0,
          };
        }
      }
    } catch {
      // 回退到 yt-dlp
    }
  }

  // 使用 yt-dlp 解析 b23.tv 短链或复杂分 P 链接
  const args = [...(await buildYtDlpBaseArgs()), "--dump-single-json", normalizedUrl];
  const { stdout } = await execFileAsync(baseConfig.music.ytDlpPath, args, {
    timeout: 20000,
    maxBuffer: 8 * 1024 * 1024,
  });

  const info = JSON.parse(stdout) as {
    title?: string;
    uploader?: string;
    thumbnail?: string;
    duration?: number;
    webpage_url?: string;
  };
  const finalUrl = info.webpage_url || normalizedUrl;

  return {
    source: "bilibili",
    sourceId: finalUrl,
    sourceUrl: finalUrl,
    title: info.title || "B站音频",
    artist: info.uploader || "B站 UP主",
    cover: info.thumbnail?.replace(/^http:\/\//, "https://"),
    duration: Math.round(info.duration || 0),
  };
}

/** 开播时实时提取 B站纯音频 DASH CDN 直链（后续由服务端代理注入 Referer） */
export async function extractBilibiliAudioUrl(videoUrl: string): Promise<string> {
  const args = [
    ...(await buildYtDlpBaseArgs()),
    "-f",
    "bestaudio[ext=m4a]/bestaudio/best",
    "--get-url",
    videoUrl,
  ];
  const { stdout } = await execFileAsync(baseConfig.music.ytDlpPath, args, {
    timeout: 25000,
  });
  const streamUrl = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith("http"));

  if (!streamUrl) {
    throw new Error("yt-dlp 未能提取到 B站音频流地址");
  }
  return streamUrl;
}
