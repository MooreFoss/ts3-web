import type { SearchResult } from "../../../shared/types.js";

const BLOCKED_HOSTS = new Set(["localhost", "0.0.0.0", "metadata.google.internal"]);

function isPrivateIp(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (BLOCKED_HOSTS.has(clean)) return true;
  if (clean === "::1" || clean.startsWith("fc") || clean.startsWith("fd") || clean.startsWith("fe80")) {
    return true;
  }
  const m = clean.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/** 校验直链安全性，防止 SSRF 访问宿主机或云厂商元数据网段 */
export function validateExternalAudioUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error("无效的音频链接格式");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("仅支持 http 或 https 音频链接");
  }
  if (isPrivateIp(parsed.hostname)) {
    throw new Error("出于安全限制，不允许播放内网或本机直链地址");
  }
  return parsed;
}

/** 从音频直链构造基础曲目元数据 */
export function resolveDirectUrlMetadata(raw: string): SearchResult {
  const url = validateExternalAudioUrl(raw);
  const lastSeg = url.pathname.split("/").filter(Boolean).pop() || "";
  let title = url.hostname;
  if (lastSeg) {
    try {
      title = decodeURIComponent(lastSeg).replace(/\.[a-z0-9]{2,5}$/i, "") || url.hostname;
    } catch {
      title = lastSeg;
    }
  }
  return {
    source: "url",
    sourceId: url.toString(),
    sourceUrl: url.toString(),
    title,
    artist: url.hostname,
    duration: 0,
  };
}
