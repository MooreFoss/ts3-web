import fs from "node:fs";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { Hono } from "hono";
import { stream } from "hono/streaming";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { parseFile } from "music-metadata";
import { getRequestUser, requireAuth, verifyInternalStreamToken } from "../auth.js";
import { baseConfig, getPublicSettings, getRuntimeSettings, updateStoredSettings } from "../config.js";
import { musicManager } from "../music/manager.js";
import {
  deleteLibraryItem,
  getLibraryFilePath,
  getLibraryItem,
  libraryItemToTrack,
  listLibrary,
  saveUploadedAudio,
  updateLibraryItem,
} from "../music/library.js";
import { liveStreamManager } from "../music/live-stream.js";
import {
  getBilibiliProxyTarget,
  getNormalizedStreamSource,
  getTrackCoverSource,
  resolveSmartInputToTrack,
  searchMusic,
  searchResultToTrack,
} from "../music/resolvers/index.js";
import {
  clearHistory,
  listHistory,
  removeHistoryItem,
} from "../music/history.js";
import { BILIBILI_UA } from "../music/resolvers/bilibili.js";
import {
  checkQqQrLogin,
  createQqQrLogin,
  getQqLoginStatus,
  syncQqMusicCookie,
} from "../music/resolvers/qqmusic.js";
import {
  checkNcmQrLogin,
  createNcmQrLogin,
  getNcmLoginStatus,
} from "../music/resolvers/netease.js";

const controlSchema = z.object({
  action: z.enum(["pause", "resume", "stop", "skip", "seek", "volume", "mode", "move", "loudnorm"]),
  value: z.union([z.string(), z.number(), z.boolean()]).optional(),
});

const searchResultSchema = z.object({
  source: z.enum(["netease", "qqmusic", "bilibili", "url", "local"]),
  sourceId: z.string().min(1),
  title: z.string().min(1),
  artist: z.string(),
  album: z.string().optional(),
  cover: z.string().optional(),
  duration: z.number().default(0),
  sourceUrl: z.string().optional(),
  vip: z.boolean().optional(),
});

const queueAddSchema = z.object({
  item: searchResultSchema.optional(),
  input: z.string().optional(),
  source: z.enum(["netease", "qqmusic", "bilibili", "url", "local"]).optional(),
  libraryId: z.string().optional(),
  playNow: z.boolean().optional().default(false),
  requestedBy: z.string().optional(),
});

const queueReorderSchema = z.object({
  action: z.enum(["top", "up", "down"]),
});

const libraryUpdateSchema = z.object({
  title: z.string().min(1).optional(),
  artist: z.string().optional(),
  category: z.enum(["music", "sfx"]).optional(),
});

const settingsUpdateSchema = z.object({
  ncmApiUrl: z.string().optional(),
  ncmCookie: z.string().optional(),
  qqMusicApiUrl: z.string().optional(),
  qqMusicCookie: z.string().optional(),
  bilibiliCookie: z.string().optional(),
  defaultVolume: z.coerce.number().min(0).max(100).optional(),
  defaultNickname: z.string().min(1).max(30).optional(),
  autoPauseIdleSeconds: z.coerce.number().min(0).max(3600).optional(),
  loudnessNormalization: z.boolean().optional(),
  targetLoudnessLufs: z.coerce.number().min(-24).max(-10).optional(),
  audioBotBaseUrl: z.string().optional(),
  audioBotToken: z.string().optional(),
  audioBotId: z.string().optional(),
});

export const musicRoutes = new Hono();

// =====================================================================
// 一、内网拉流路由（供容器内 TS3AudioBot 携带签名 Token 拉取，不走浏览器 Cookie）
// =====================================================================

/** 本地持久曲库 / 音效文件读取（完整支持 HTTP Range，确保 TS3AudioBot Seek 正常） */
musicRoutes.get("/files/:id", async (c) => {
  const id = c.req.param("id");
  const token = c.req.query("token");
  if (!verifyInternalStreamToken(`file:${id}`, token)) {
    return c.json({ error: "无效或过期的内部拉流令牌" }, 403);
  }

  const item = await getLibraryItem(id);
  if (!item) return c.json({ error: "文件不存在" }, 404);

  const filePath = getLibraryFilePath(item);
  if (!fs.existsSync(filePath)) return c.json({ error: "磁盘文件缺失" }, 404);

  const stat = await fs.promises.stat(filePath);
  const fileSize = stat.size;
  const rangeHeader = c.req.header("range");

  if (rangeHeader) {
    const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(Number(match[2]), fileSize - 1) : fileSize - 1;
      if (start <= end && start < fileSize) {
        const nodeStream = fs.createReadStream(filePath, { start, end });
        const webStream = Readable.toWeb(nodeStream) as ReadableStream;
        return new Response(webStream, {
          status: 206,
          headers: {
            "Content-Type": item.mimeType,
            "Content-Range": `bytes ${start}-${end}/${fileSize}`,
            "Accept-Ranges": "bytes",
            "Content-Length": String(end - start + 1),
          },
        });
      }
    }
  }

  const nodeStream = fs.createReadStream(filePath);
  const webStream = Readable.toWeb(nodeStream) as ReadableStream;
  return new Response(webStream, {
    status: 200,
    headers: {
      "Content-Type": item.mimeType,
      "Content-Length": String(fileSize),
      "Accept-Ranges": "bytes",
    },
  });
});

/** B站 DASH 纯音频流代理（自动注入防盗链 Referer / UA / SESSDATA，并透传 Range） */
musicRoutes.get("/proxy/:trackId", async (c) => {
  const trackId = c.req.param("trackId");
  const token = c.req.query("token");
  if (!verifyInternalStreamToken(`proxy:${trackId}`, token)) {
    return c.json({ error: "无效或过期的代理令牌" }, 403);
  }

  const targetUrl = getBilibiliProxyTarget(trackId);
  if (!targetUrl) {
    return c.json({ error: "音频代理会话不存在或已过期" }, 404);
  }

  const { bilibiliCookie } = await getRuntimeSettings();
  const headers: Record<string, string> = {
    "User-Agent": BILIBILI_UA,
    Referer: "https://www.bilibili.com/",
  };
  const range = c.req.header("range");
  if (range) headers.Range = range;
  if (bilibiliCookie && bilibiliCookie.trim()) {
    headers.Cookie = bilibiliCookie.includes("=")
      ? bilibiliCookie.trim()
      : `SESSDATA=${bilibiliCookie.trim()}`;
  }

  const upstream = await fetch(targetUrl, { headers });
  if (!upstream.ok && upstream.status !== 206) {
    return c.json({ error: `上游 B站音频拉取失败 (HTTP ${upstream.status})` }, 502);
  }

  const respHeaders = new Headers();
  for (const key of ["content-type", "content-length", "content-range", "accept-ranges"]) {
    const v = upstream.headers.get(key);
    if (v) respHeaders.set(key, v);
  }
  if (!respHeaders.has("content-type")) {
    respHeaders.set("content-type", "audio/mp4");
  }

  return new Response(upstream.body, {
    status: upstream.status,
    headers: respHeaders,
  });
});

/** 曲目封面代理与自动压缩（缩放为 300x300 JPEG，兼容 B站防盗链、本地音频内嵌封面与 TS3 头像体积限制） */
musicRoutes.get("/cover/:trackId", async (c) => {
  const trackId = c.req.param("trackId");
  const token = c.req.query("token");
  if (!verifyInternalStreamToken(`cover:${trackId}`, token)) {
    return c.json({ error: "无效或过期的封面令牌" }, 403);
  }

  const src = getTrackCoverSource(trackId);
  if (!src) return c.json({ error: "封面不存在" }, 404);

  let rawImage: Buffer | null = null;
  if (src.coverUrl) {
    try {
      const res = await fetch(src.coverUrl, {
        headers: { "User-Agent": BILIBILI_UA },
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        rawImage = Buffer.from(await res.arrayBuffer());
      }
    } catch {
      rawImage = null;
    }
  } else if (src.localId) {
    const item = await getLibraryItem(src.localId);
    if (item) {
      try {
        const meta = await parseFile(getLibraryFilePath(item));
        const pic = meta.common.picture?.[0];
        if (pic?.data) rawImage = Buffer.from(pic.data);
      } catch {
        rawImage = null;
      }
    }
  }

  if (!rawImage || rawImage.length === 0) {
    return c.json({ error: "无可用封面" }, 404);
  }

  // 使用 ffmpeg 统一压缩为 <= 300x300 JPEG，确保不超出 TS3 服务器头像大小限制
  const resized = await new Promise<Buffer>((resolve) => {
    const ff = spawn(
      baseConfig.music.ffmpegPath,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        "pipe:0",
        "-vf",
        "scale=300:300:force_original_aspect_ratio=decrease",
        "-frames:v",
        "1",
        "-q:v",
        "4",
        "-f",
        "image2",
        "-vcodec",
        "mjpeg",
        "pipe:1",
      ],
      { stdio: ["pipe", "pipe", "ignore"] }
    );
    const chunks: Buffer[] = [];
    ff.stdout.on("data", (d: Buffer) => chunks.push(d));
    ff.on("close", (code) => {
      const out = Buffer.concat(chunks);
      resolve(code === 0 && out.length > 0 ? out : rawImage!);
    });
    ff.on("error", () => resolve(rawImage!));
    ff.stdin.on("error", () => {});
    ff.stdin.end(rawImage);
  });

  return new Response(new Uint8Array(resized), {
    status: 200,
    headers: {
      "Content-Type": "image/jpeg",
      "Content-Length": String(resized.length),
      "Cache-Control": "public, max-age=3600",
    },
  });
});

/** 跨平台响度均衡转码流（FFmpeg EBU R128 loudnorm -> 48kHz 立体声 Ogg/Opus，支持 -ss 快速 Seek） */
musicRoutes.get("/norm/:trackId", (c) => {
  const trackId = c.req.param("trackId");
  const token = c.req.query("token");
  if (!verifyInternalStreamToken(`norm:${trackId}`, token)) {
    return c.json({ error: "无效或过期的响度均衡流令牌" }, 403);
  }

  const src = getNormalizedStreamSource(trackId);
  if (!src) {
    return c.json({ error: "响度均衡会话不存在或已过期" }, 404);
  }

  const seekSec = Math.max(0, Math.floor(Number(c.req.query("ss") || 0) || 0));
  const args: string[] = ["-hide_banner", "-loglevel", "error"];

  if (!src.isLocal) {
    args.push("-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5");
    if (src.headers && Object.keys(src.headers).length > 0) {
      const headerStr =
        Object.entries(src.headers)
          .map(([k, v]) => `${k}: ${v}`)
          .join("\r\n") + "\r\n";
      args.push("-headers", headerStr);
    }
  }

  if (seekSec > 0) {
    args.push("-ss", String(seekSec));
  }

  const targetLufs = Math.max(-24, Math.min(-10, src.targetLufs || -16));
  args.push(
    "-i",
    src.input,
    "-vn",
    "-af",
    `loudnorm=I=${targetLufs}:TP=-1.5:LRA=11`,
    "-c:a",
    "libopus",
    "-b:a",
    "128k",
    "-ar",
    "48000",
    "-ac",
    "2",
    "-application",
    "audio",
    "-frame_duration",
    "20",
    "-f",
    "ogg",
    "pipe:1"
  );

  const ffmpeg = spawn(baseConfig.music.ffmpegPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
  });

  ffmpeg.stderr.on("data", (d: Buffer) => {
    const msg = d.toString().trim();
    if (msg) console.warn("[Loudnorm FFmpeg]", msg);
  });

  const killFfmpeg = () => {
    if (!ffmpeg.killed) {
      ffmpeg.kill("SIGTERM");
      setTimeout(() => {
        if (!ffmpeg.killed) ffmpeg.kill("SIGKILL");
      }, 1500);
    }
  };

  c.header("Content-Type", "audio/ogg");
  c.header("Cache-Control", "no-cache, no-store");

  return stream(c, async (s) => {
    s.onAbort(() => {
      killFfmpeg();
    });

    await new Promise<void>((resolve) => {
      ffmpeg.stdout.on("data", (chunk: Buffer) => {
        s.write(chunk).catch(() => {
          killFfmpeg();
          resolve();
        });
      });
      ffmpeg.stdout.on("end", () => resolve());
      ffmpeg.stdout.on("error", () => {
        killFfmpeg();
        resolve();
      });
      ffmpeg.on("error", () => resolve());
    });
  });
});

/** VoiceMeeter 实时推流 HTTP 消费端（TS3AudioBot 拉取 Ogg/Opus 实时流） */
musicRoutes.get("/live/:token", (c) => {
  const token = c.req.param("token");
  const consumer = liveStreamManager.attachHttpConsumer(token);
  if (!consumer) {
    return c.json({ error: "实时推流会话不存在或已结束" }, 404);
  }

  c.header("Content-Type", "audio/ogg");
  c.header("Cache-Control", "no-cache, no-store");
  c.header("Transfer-Encoding", "chunked");

  return stream(c, async (s) => {
    s.onAbort(() => {
      consumer.cleanup();
    });

    await new Promise<void>((resolve) => {
      consumer.stream.on("data", (chunk: Buffer) => {
        s.write(chunk).catch(() => {
          consumer.cleanup();
          resolve();
        });
      });
      consumer.stream.on("end", () => {
        consumer.cleanup();
        resolve();
      });
      consumer.stream.on("error", () => {
        consumer.cleanup();
        resolve();
      });
    });
  });
});

// =====================================================================
// 二、前端用户受保护路由（需通过 30 天签名 Cookie 鉴权）
// =====================================================================

const protectedRoutes = new Hono();
protectedRoutes.use("*", requireAuth);

protectedRoutes.get("/state", (c) => {
  return c.json({ state: musicManager.getState() });
});

protectedRoutes.post("/control", zValidator("json", controlSchema), async (c) => {
  const { action, value } = c.req.valid("json");
  try {
    let state;
    switch (action) {
      case "pause":
        state = await musicManager.pause();
        break;
      case "resume":
        state = await musicManager.resume();
        break;
      case "stop":
        state = await musicManager.stop();
        break;
      case "skip":
        state = await musicManager.skip();
        break;
      case "seek":
        state = await musicManager.seek(Number(value ?? 0));
        break;
      case "volume":
        state = await musicManager.setVolume(Number(value ?? 50));
        break;
      case "mode":
        if (
          value !== "order" &&
          value !== "repeat-all" &&
          value !== "repeat-one" &&
          value !== "shuffle"
        ) {
          return c.json({ error: "无效的播放模式" }, 400);
        }
        state = musicManager.setPlayMode(value);
        break;
      case "move":
        if (!value) return c.json({ error: "缺少目标频道 ID" }, 400);
        state = await musicManager.moveToChannel(String(value));
        break;
      case "loudnorm":
        state = await musicManager.setLoudnessNormalization(Boolean(value));
        break;
    }
    return c.json({ state });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

protectedRoutes.get("/search", async (c) => {
  const source = c.req.query("source") || "netease";
  const q = c.req.query("q") || "";
  if (source !== "netease" && source !== "qqmusic" && source !== "bilibili") {
    return c.json({ error: "不支持的搜索音源" }, 400);
  }
  try {
    const items = await searchMusic(source, q, 15);
    return c.json({ items });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
  }
});

protectedRoutes.post("/queue/add", zValidator("json", queueAddSchema), async (c) => {
  const body = c.req.valid("json");
  const requestedBy = getRequestUser(c)?.username || body.requestedBy || "网页点歌";
  try {
    let track;
    if (body.libraryId) {
      const lib = await getLibraryItem(body.libraryId);
      if (!lib) return c.json({ error: "本地音频不存在" }, 404);
      track = libraryItemToTrack(lib, requestedBy);
    } else if (body.item) {
      track = searchResultToTrack(body.item, requestedBy);
    } else if (body.input) {
      track = await resolveSmartInputToTrack(body.input, requestedBy, body.source || "netease");
    } else {
      return c.json({ error: "请提供歌曲、链接或本地曲库 ID" }, 400);
    }

    const state = await musicManager.enqueue(track, body.playNow);
    return c.json({ track, state });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

protectedRoutes.patch("/queue/:id", zValidator("json", queueReorderSchema), (c) => {
  const { action } = c.req.valid("json");
  const state = musicManager.moveInQueue(c.req.param("id"), action);
  return c.json({ state });
});

protectedRoutes.delete("/queue/:id", (c) => {
  const state = musicManager.removeFromQueue(c.req.param("id"));
  return c.json({ state });
});

protectedRoutes.delete("/queue", (c) => {
  const state = musicManager.clearQueue();
  return c.json({ state });
});

/** 持久化本地播放历史 */
protectedRoutes.get("/history", async (c) => {
  const items = await listHistory();
  return c.json({ items });
});

protectedRoutes.delete("/history/:id", async (c) => {
  const items = await removeHistoryItem(c.req.param("id"));
  return c.json({ items });
});

protectedRoutes.delete("/history", async (c) => {
  const items = await clearHistory();
  return c.json({ items });
});

/** 本地曲库与音效板 CRUD */
protectedRoutes.get("/library", async (c) => {
  const items = await listLibrary();
  return c.json({ items });
});

protectedRoutes.post("/library", async (c) => {
  try {
    const formData = await c.req.formData();
    const file = formData.get("file");
    if (!(file instanceof File)) {
      return c.json({ error: "请选择要上传的音频文件" }, 400);
    }
    const category = formData.get("category") === "sfx" ? "sfx" : "music";
    const title = typeof formData.get("title") === "string" ? String(formData.get("title")) : undefined;
    const artist = typeof formData.get("artist") === "string" ? String(formData.get("artist")) : undefined;

    const item = await saveUploadedAudio(file, { category, title, artist });
    return c.json({ item }, 201);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

protectedRoutes.patch("/library/:id", zValidator("json", libraryUpdateSchema), async (c) => {
  const patch = c.req.valid("json");
  const item = await updateLibraryItem(c.req.param("id"), patch);
  if (!item) return c.json({ error: "条目不存在" }, 404);
  return c.json({ item });
});

protectedRoutes.delete("/library/:id", async (c) => {
  const ok = await deleteLibraryItem(c.req.param("id"));
  if (!ok) return c.json({ error: "条目不存在" }, 404);
  return c.json({ success: true });
});

/** 音效板一键插播（自动断点续播原歌） */
protectedRoutes.post("/sfx/:id/play", async (c) => {
  try {
    const state = await musicManager.playSfx(c.req.param("id"));
    return c.json({ state });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

/** 音源与播控动态设置 */
protectedRoutes.get("/settings", async (c) => {
  const settings = await getPublicSettings();
  return c.json({ settings });
});

protectedRoutes.put("/settings", zValidator("json", settingsUpdateSchema), async (c) => {
  const patch = c.req.valid("json");
  const settings = await updateStoredSettings(patch);
  if (patch.loudnessNormalization !== undefined) {
    musicManager.syncLoudnessSetting(patch.loudnessNormalization);
  }
  if (patch.qqMusicCookie !== undefined && patch.qqMusicCookie.trim()) {
    // 同步粘贴的 QQ 音乐 Cookie 到 FastAPI 微服务（失败不阻断保存）
    syncQqMusicCookie(patch.qqMusicCookie.trim()).catch((err) => {
      console.warn("[QQMusic] 同步 Cookie 到微服务失败:", err);
    });
  }
  return c.json({ settings });
});

/** QQ 音乐扫码登录（L-1124/QQMusicApi 微服务透传） */
protectedRoutes.get("/qq/status", async (c) => {
  return c.json(await getQqLoginStatus());
});

protectedRoutes.post(
  "/qq/qr",
  zValidator("json", z.object({ type: z.enum(["qq", "wx"]).default("qq") })),
  async (c) => {
    try {
      const { type } = c.req.valid("json");
      const session = await createQqQrLogin(type);
      return c.json(session);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
  }
);

protectedRoutes.get("/qq/qr/check", async (c) => {
  const sessionId = c.req.query("sessionId") || "";
  if (!sessionId) return c.json({ error: "缺少 sessionId" }, 400);
  try {
    return c.json(await checkQqQrLogin(sessionId));
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
  }
});

/** 网易云音乐扫码登录（ncm-api 透传，成功后自动保存 Cookie） */
protectedRoutes.get("/ncm/status", async (c) => {
  return c.json(await getNcmLoginStatus());
});

protectedRoutes.post("/ncm/qr", async (c) => {
  try {
    return c.json(await createNcmQrLogin());
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
  }
});

protectedRoutes.get("/ncm/qr/check", async (c) => {
  const key = c.req.query("key") || "";
  if (!key) return c.json({ error: "缺少 key" }, 400);
  try {
    return c.json(await checkNcmQrLogin(key));
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
  }
});

musicRoutes.route("/", protectedRoutes);
