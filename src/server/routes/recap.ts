import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { getRequestUser, requireAuth } from "../auth.js";
import { importServerFileToLibrary } from "../music/library.js";
import { ts3Manager } from "../ts3.js";
import {
  analyzeRecapSession,
  generateDailySummary,
  testRecapAiConnection,
} from "../recap/analyzer.js";
import { recapRecorder } from "../recap/recorder.js";
import {
  deleteRecapSession,
  getHighlightAudioPath,
  getRecapSession,
  getSessionAudioPath,
  listDailyReports,
  listRecapSessions,
  saveRecapSession,
} from "../recap/storage.js";

const startSchema = z.object({
  channelId: z.string().optional(),
  channelPassword: z.string().optional(),
});

const patchSessionSchema = z.object({
  title: z.string().min(1).max(80).optional(),
  starred: z.boolean().optional(),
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
            ...baseHeaders,
            "Content-Range": `bytes ${start}-${end}/${fileSize}`,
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
    });
    return c.json({ status });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

/** 手动停止录制并保存完整录音与零成本声学统计（不自动扣费调 AI） */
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

/** 手动触发（或重新触发）AI 多模态原声分析 + 高光剪辑（异步执行，立即返回） */
recapRoutes.post("/sessions/:id/analyze", async (c) => {
  const id = c.req.param("id");
  const session = await getRecapSession(id);
  if (!session) return c.json({ error: "找不到该录制场次" }, 404);
  if (session.aiStatus === "analyzing") {
    return c.json({ error: "该场次正在分析中，请稍候" }, 409);
  }

  // 立即更新为 analyzing 状态并在后台执行，避免公网 Nginx 反代长连接超时
  session.aiStatus = "analyzing";
  session.aiProgress = 5;
  session.aiStage = "已提交分析任务...";
  session.aiError = undefined;
  await saveRecapSession(session);
  ts3Manager.broadcast("recap_updated", {
    sessionId: session.id,
    aiStatus: "analyzing",
    aiProgress: 5,
    aiStage: session.aiStage,
  });

  analyzeRecapSession(id).catch((err) => {
    console.error(`[Recap] 场次 ${id} AI 分析失败:`, err);
  });

  return c.json({ started: true, session }, 202);
});

/** 编辑场次标题或切换星标锁定（星标场次永久保留完整录音） */
recapRoutes.patch("/sessions/:id", zValidator("json", patchSessionSchema), async (c) => {
  const session = await getRecapSession(c.req.param("id"));
  if (!session) return c.json({ error: "找不到该录制场次" }, 404);
  const patch = c.req.valid("json");
  if (patch.title !== undefined) session.title = patch.title.trim();
  if (patch.starred !== undefined) session.starred = patch.starred;
  await saveRecapSession(session);
  ts3Manager.broadcast("recap_updated", { sessionId: session.id });
  return c.json({ session });
});

/** 删除录制场次及其完整录音和高光音频 */
recapRoutes.delete("/sessions/:id", async (c) => {
  const id = c.req.param("id");
  const status = await recapRecorder.getStatus();
  if (status.recording && status.sessionId === id) {
    return c.json({ error: "无法删除正在录制中的场次，请先停止录制" }, 400);
  }
  const ok = await deleteRecapSession(id);
  if (!ok) return c.json({ error: "场次不存在" }, 404);
  ts3Manager.broadcast("recap_updated", { deletedSessionId: id });
  return c.json({ success: true });
});

/** 完整录音流式播放 / 下载 */
recapRoutes.get("/sessions/:id/audio", async (c) => {
  const session = await getRecapSession(c.req.param("id"));
  if (!session || !session.audioFile) {
    return c.json({ error: "找不到完整录音" }, 404);
  }
  const filePath = getSessionAudioPath(session);
  const ext = path.extname(session.audioFile) || ".mp3";
  const downloadName = `${session.dayKey}_${session.title.replace(/[\\/:*?"<>|]/g, "_")}${ext}`;
  return serveAudioFile(c, filePath, session.audioMimeType, downloadName);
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
    hl.importedSfxId = item.id;
    await saveRecapSession(session);
    ts3Manager.broadcast("recap_updated", { sessionId: session.id });
    return c.json({ item, session });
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
