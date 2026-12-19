import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { getRequestUser, requireAuth } from "../auth.js";
import { importServerFileToLibrary } from "../music/library.js";
import { ts3Manager } from "../ts3.js";
import { clipHighlightAudio } from "../recap/audio-utils.js";
import {
  cancelAnalyzeRecapSession,
  generateDailySummary,
  isSessionAnalyzing,
  testRecapAiConnection,
  tryStartAnalyzeRecapSession,
} from "../recap/analyzer.js";
import { recapRecorder } from "../recap/recorder.js";
import {
  deleteRecapSession,
  getHighlightAudioPath,
  getRecapSession,
  getSessionAudioPath,
  getSessionHighlightsDir,
  listDailyReports,
  listRecapSessions,
  mutateRecapSession,
  resolveFastSessionAudio,
} from "../recap/storage.js";

const startSchema = z.object({
  channelId: z.string().optional(),
  channelPassword: z.string().optional(),
  liveAi: z.boolean().optional(),
});

const patchSessionSchema = z.object({
  title: z.string().min(1).max(80).optional(),
  starred: z.boolean().optional(),
});

const customHighlightSchema = z.object({
  startSec: z.coerce.number().min(0),
  endSec: z.coerce.number().min(0.5),
  title: z.string().min(1).max(40),
  reason: z.string().max(120).optional(),
  category: z.enum(["funny", "rage", "quote", "chaos", "moment"]).optional().default("moment"),
  padSec: z.coerce.number().min(0).max(5).optional().default(2),
  speakers: z.array(z.string()).optional(),
});

/** 通用音频流式响应（完整支持 HTTP Range 206 拖拽进度条与下载） */
async function serveAudioFile(
  c: Context,
  filePath: string,
  mimeType: string,
  downloadName?: string
): Promise<Response> {
  if (!fs.existsSync(filePath)) {
    return c.json({ error: "音频文件不存在或已被清理" }, 404);
  }

  const stat = await fs.promises.stat(filePath);
  const fileSize = stat.size;
  const rangeHeader = c.req.header("range");
  const wantDownload = c.req.query("download") === "1";

  const baseHeaders: Record<string, string> = {
    "Content-Type": mimeType || "audio/mpeg",
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=3600",
  };
  if (wantDownload && downloadName) {
    baseHeaders["Content-Disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`;
  }

  if (rangeHeader && fileSize > 0 && !rangeHeader.includes(",")) {
    const match = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/);
    if (match && (match[1] !== "" || match[2] !== "")) {
      let start = 0;
      let end = fileSize - 1;
      let valid = true;
      if (match[1] === "" && match[2] !== "") {
        // RFC 7233 后缀范围 bytes=-N：返回文件末尾 N 字节
        const suffixLen = Number(match[2]);
        if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
          valid = false;
        } else {
          start = Math.max(0, fileSize - suffixLen);
          end = fileSize - 1;
        }
      } else {
        start = Number(match[1]);
        end = match[2] !== "" ? Math.min(Number(match[2]), fileSize - 1) : fileSize - 1;
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= fileSize || start > end) {
          valid = false;
        }
      }
      if (valid) {
        if (c.req.method === "HEAD") {
          return new Response(null, {
            status: 206,
            headers: {
              ...baseHeaders,
              "Content-Range": `bytes ${start}-${end}/${fileSize}`,
              "Content-Length": String(end - start + 1),
            },
          });
        }
        const nodeStream = fs.createReadStream(filePath, { start, end });
        const webStream = Readable.toWeb(nodeStream) as ReadableStream;
        return new Response(webStream, {
          status: 206,
          headers: {
            ...baseHeaders,
            "Content-Range": `bytes ${start}-${end}/${fileSize}`,
            "Content-Length": String(end - start + 1),
          },
        });
      }
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${fileSize}` },
      });
    }
  }

  if (c.req.method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: {
        ...baseHeaders,
        "Content-Length": String(fileSize),
      },
    });
  }

  const nodeStream = fs.createReadStream(filePath);
  const webStream = Readable.toWeb(nodeStream) as ReadableStream;
  return new Response(webStream, {
    status: 200,
    headers: {
      ...baseHeaders,
      "Content-Length": String(fileSize),
    },
  });
}

export const recapRoutes = new Hono();
recapRoutes.use("*", requireAuth);

/** 当前录制器状态 */
recapRoutes.get("/status", async (c) => {
  const status = await recapRecorder.getStatus();
  return c.json({ status });
});

/** 手动开启旁听录制 */
recapRoutes.post("/start", zValidator("json", startSchema), async (c) => {
  const body = c.req.valid("json");
  const user = getRequestUser(c);
  try {
    const status = await recapRecorder.start({
      channelId: body.channelId,
      channelPassword: body.channelPassword,
      startedBy: user?.username || "Web用户",
      liveAi: body.liveAi,
    });
    return c.json({ status });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

/** 录制中暂停/继续派发新的后台听音批次（保留录音与已完成缓存） */
recapRoutes.post(
  "/live-ai/pause",
  zValidator("json", z.object({ paused: z.boolean() })),
  async (c) => {
    try {
      const { paused } = c.req.valid("json");
      const status = await recapRecorder.setLiveAiPaused(paused);
      return c.json({ status });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  }
);

/** 手动停止录制并保存完整录音与零成本声学统计（若开启随录随处理则自动后台收尾战报） */
recapRoutes.post("/stop", async (c) => {
  try {
    const session = await recapRecorder.stop("用户手动停止");
    const status = await recapRecorder.getStatus();
    return c.json({ session, status });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

/** 列出全部历史场次与已生成的每日合并战报 */
recapRoutes.get("/sessions", async (c) => {
  const [sessions, dailyReports] = await Promise.all([listRecapSessions(), listDailyReports()]);
  return c.json({ sessions, dailyReports });
});

/** 获取单场完整详情（含心电图、声学统计、高光与 AI 战报） */
recapRoutes.get("/sessions/:id", async (c) => {
  const session = await getRecapSession(c.req.param("id"));
  if (!session) return c.json({ error: "找不到该录制场次" }, 404);
  return c.json({ session });
});

/** 手动触发（或重新触发）AI 多模态原声分析 + 高光剪辑（同步占位消除并发双击竞态） */
recapRoutes.post("/sessions/:id/analyze", async (c) => {
  const id = c.req.param("id");
  const existing = await getRecapSession(id);
  if (!existing) return c.json({ error: "找不到该录制场次" }, 404);

  let forceRestart = false;
  try {
    const body = (await c.req.json().catch(() => ({}))) as { forceRestart?: boolean };
    forceRestart = Boolean(body?.forceRestart);
  } catch {
    // 兼容空 body 请求
  }

  const launch = tryStartAnalyzeRecapSession(id, { forceRestart });
  if (!launch.started) {
    return c.json({ error: "该场次正在分析中，请稍候" }, 409);
  }

  launch.promise?.catch((err) => {
    console.error(`[Recap] 场次 ${id} AI 分析失败:`, err);
  });

  const preview: typeof existing = {
    ...existing,
    aiStatus: "analyzing",
    aiProgress: Math.max(5, existing.aiProgress || 0),
    aiStage: forceRestart ? "正在清空缓存并重新听音..." : "已提交分析任务...",
    aiError: undefined,
  };
  return c.json({ started: true, session: preview }, 202);
});

/** 安全停止正在运行的后续 AI 分析任务（保留已完成批次断点缓存） */
recapRoutes.post("/sessions/:id/analyze/cancel", async (c) => {
  const id = c.req.param("id");
  const cancelled = cancelAnalyzeRecapSession(id);
  if (!cancelled) {
    return c.json({ error: "该场次当前没有正在运行的分析任务" }, 400);
  }
  return c.json({ cancelled: true });
});

/** 手动自定义剪辑一段高光音频（完整保留用户选区，串行写盘绝不被 AI 分析进度覆盖） */
recapRoutes.post(
  "/sessions/:id/highlights/custom",
  zValidator("json", customHighlightSchema),
  async (c) => {
    const id = c.req.param("id");
    const session = await getRecapSession(id);
    if (!session) return c.json({ error: "找不到该录制场次" }, 404);
    const audioPath = getSessionAudioPath(session);
    if (!session.audioFile || !fs.existsSync(audioPath)) {
      return c.json({ error: "完整录音文件不存在，无法剪辑" }, 400);
    }

    const body = c.req.valid("json");
    if (body.endSec <= body.startSec) {
      return c.json({ error: "结束时间必须大于开始时间" }, 400);
    }
    if (body.startSec >= session.durationSec) {
      return c.json({ error: "开始时间超出了录音总时长" }, 400);
    }
    const clampedEnd = Math.min(session.durationSec, body.endSec);
    if (clampedEnd - body.startSec > 60) {
      return c.json({ error: "单段自定义高光选区最长支持 60 秒" }, 400);
    }

    try {
      const hid = `hl-custom-${crypto.randomBytes(4).toString("hex")}`;
      const highlightsDir = getSessionHighlightsDir(session.id);
      const clipped = await clipHighlightAudio(
        audioPath,
        body.startSec,
        clampedEnd,
        session.durationSec,
        highlightsDir,
        hid,
        { padSec: body.padSec, maxDurationSec: 65, preserveSelection: true }
      );

      const inferredSpeakers =
        body.speakers && body.speakers.length > 0
          ? body.speakers
          : Array.from(
              new Set(
                session.utterances
                  .filter((u) => u.endSec >= body.startSec && u.startSec <= clampedEnd)
                  .map((u) => u.speaker)
              )
            );

      const user = getRequestUser(c);
      const highlight = {
        id: hid,
        title: body.title.trim(),
        reason: body.reason?.trim() || `由 ${user?.username || "成员"} 手动精选剪辑`,
        category: body.category,
        speakers: inferredSpeakers,
        startSec: clipped.startSec,
        endSec: clipped.endSec,
        durationSec: clipped.durationSec,
        audioFile: clipped.audioFile,
        mimeType: clipped.mimeType,
        size: clipped.size,
        custom: true,
      };

      const saved = await mutateRecapSession(id, (cur) => {
        cur.highlights = [...cur.highlights, highlight].sort((a, b) => a.startSec - b.startSec);
        cur.highlightCount = cur.highlights.length;
      });
      if (!saved) return c.json({ error: "场次已被删除" }, 404);

      ts3Manager.broadcast("recap_updated", { sessionId: id });
      return c.json({ highlight, session: saved.session }, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  }
);

/** 删除单条高光片段及磁盘音频（串行写盘） */
recapRoutes.delete("/sessions/:id/highlights/:hid", async (c) => {
  const id = c.req.param("id");
  const hid = c.req.param("hid");
  let removedFile = "";

  const updated = await mutateRecapSession(id, (cur) => {
    const idx = cur.highlights.findIndex((h) => h.id === hid);
    if (idx === -1) return false;
    const [removed] = cur.highlights.splice(idx, 1);
    removedFile = removed.audioFile;
    cur.highlightCount = cur.highlights.length;
    return true;
  });

  if (!updated) return c.json({ error: "场次不存在" }, 404);
  if (!updated.result) return c.json({ error: "高光片段不存在" }, 404);

  if (removedFile) {
    await fs.promises.unlink(getHighlightAudioPath(id, removedFile)).catch(() => {});
  }
  ts3Manager.broadcast("recap_updated", { sessionId: id });
  return c.json({ session: updated.session });
});

/** 编辑场次标题或切换星标锁定（串行写盘） */
recapRoutes.patch("/sessions/:id", zValidator("json", patchSessionSchema), async (c) => {
  const id = c.req.param("id");
  const patch = c.req.valid("json");
  const updated = await mutateRecapSession(id, (cur) => {
    if (patch.title !== undefined) cur.title = patch.title.trim();
    if (patch.starred !== undefined) cur.starred = patch.starred;
  });
  if (!updated) return c.json({ error: "找不到该录制场次" }, 404);
  ts3Manager.broadcast("recap_updated", { sessionId: id });
  return c.json({ session: updated.session });
});

/** 删除录制场次及其完整录音和高光音频 */
recapRoutes.delete("/sessions/:id", async (c) => {
  const id = c.req.param("id");
  const status = await recapRecorder.getStatus();
  if (status.recording && status.sessionId === id) {
    return c.json({ error: "无法删除正在录制中的场次，请先停止录制" }, 400);
  }
  if (isSessionAnalyzing(id)) {
    return c.json({ error: "该场次正在进行 AI 分析，请等待完成后再删除" }, 409);
  }
  const ok = await deleteRecapSession(id);
  if (!ok) return c.json({ error: "场次不存在" }, 404);
  ts3Manager.broadcast("recap_updated", { deletedSessionId: id });
  return c.json({ success: true });
});

/** 完整录音流式播放 / 下载（走轻量索引缓存，避免每次 Range 拖拽解析大体积 meta.json） */
recapRoutes.get("/sessions/:id/audio", async (c) => {
  const fast = await resolveFastSessionAudio(c.req.param("id"));
  if (!fast) {
    return c.json({ error: "找不到完整录音" }, 404);
  }
  return serveAudioFile(c, fast.filePath, fast.mimeType, fast.downloadName);
});

/** 高光音频片段流式播放 / 下载 */
recapRoutes.get("/sessions/:id/highlights/:hid/audio", async (c) => {
  const session = await getRecapSession(c.req.param("id"));
  if (!session) return c.json({ error: "场次不存在" }, 404);
  const hl = session.highlights.find((h) => h.id === c.req.param("hid"));
  if (!hl) return c.json({ error: "高光片段不存在" }, 404);
  const filePath = getHighlightAudioPath(session.id, hl.audioFile);
  const ext = path.extname(hl.audioFile) || ".mp3";
  const downloadName = `${session.dayKey}_高光_${hl.title.replace(/[\\/:*?"<>|]/g, "_")}${ext}`;
  return serveAudioFile(c, filePath, hl.mimeType, downloadName);
});

/** 一键将高光片段导入现有本地音效板（下次开黑可直接在 TS3 频道公开处刑！） */
recapRoutes.post("/sessions/:id/highlights/:hid/to-sfx", async (c) => {
  const session = await getRecapSession(c.req.param("id"));
  if (!session) return c.json({ error: "场次不存在" }, 404);
  const hl = session.highlights.find((h) => h.id === c.req.param("hid"));
  if (!hl) return c.json({ error: "高光片段不存在" }, 404);

  const filePath = getHighlightAudioPath(session.id, hl.audioFile);
  try {
    const item = await importServerFileToLibrary(filePath, {
      title: hl.title,
      artist: hl.speakers.length > 0 ? `${hl.speakers.join("/")} · ${session.dayKey}` : `开黑高光 · ${session.dayKey}`,
      category: "sfx",
    });
    const saved = await mutateRecapSession(session.id, (cur) => {
      const target = cur.highlights.find((h) => h.id === hl.id);
      if (target) target.importedSfxId = item.id;
    });
    ts3Manager.broadcast("recap_updated", { sessionId: session.id });
    return c.json({ item, session: saved?.session || session });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

/** 合并指定开黑日 (YYYY-MM-DD) 下的多场记录，生成当日总战报 */
recapRoutes.post("/daily/:dayKey/generate", async (c) => {
  const dayKey = c.req.param("dayKey");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) {
    return c.json({ error: "日期格式不正确，应为 YYYY-MM-DD" }, 400);
  }
  try {
    const report = await generateDailySummary(dayKey);
    return c.json({ report });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

/** 测试开黑日报 AI 接口连通性 */
recapRoutes.post("/test-ai", async (c) => {
  try {
    const result = await testRecapAiConnection();
    return c.json(result);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});
