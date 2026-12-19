import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { getRequestUser, requireAuth } from "../auth.js";
import { ts3Manager, type EventCallback } from "../ts3.js";
import { voiceSessionManager } from "../ts3-voice.js";
import { formatWebNickname } from "../users.js";
import { musicManager } from "../music/manager.js";
import { recapRecorder } from "../recap/recorder.js";

const pokeSchema = z.object({
  clid: z.string().min(1),
  message: z.string().optional(),
});

const messageSchema = z.object({
  clid: z.string().optional(),
  message: z.string().min(1),
  server: z.boolean().optional().default(false),
  mode: z.enum(["private", "channel", "server"]).optional(),
});

export const ts3Routes = new Hono();

ts3Routes.use("*", requireAuth);

ts3Routes.get("/clients", async (c) => {
  try {
    const clients = await ts3Manager.getClients();
    const botNick = musicManager.getState().botNickname;
    const enriched = clients.map((cl) => ({
      ...cl,
      isMusicBot: Boolean(botNick && cl.nickname === botNick),
    }));
    return c.json({ clients: enriched });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

ts3Routes.get("/clients/:clid", async (c) => {
  const clid = c.req.param("clid");
  try {
    const client = await ts3Manager.getClientInfo(clid);
    if (!client) return c.json({ error: "未找到该用户" }, 404);
    return c.json({ client });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

ts3Routes.get("/channels", async (c) => {
  try {
    const channels = await ts3Manager.getChannels();
    return c.json({ channels });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

/** 戳一戳：若已加入网页 TS3 连接则直接以 [web]用户名 身份戳，否则经由 WebBot 代戳并附带用户名 */
ts3Routes.post("/poke", zValidator("json", pokeSchema), async (c) => {
  const { clid, message } = c.req.valid("json");
  const user = getRequestUser(c);

  if (user && voiceSessionManager.hasActiveSession(user.id)) {
    try {
      await voiceSessionManager.pokeAsUser(user.id, clid, message);
      return c.json({
        success: true,
        identity: "user",
        sender: formatWebNickname(user.username),
      });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? `戳一戳失败: ${err.message}` : "戳一戳失败" },
        500
      );
    }
  }

  const taggedMsg = user
    ? message
      ? `[${user.username}] ${message}`
      : `来自 ${user.username} 的戳一戳`
    : message;

  const ok = await ts3Manager.pokeClient(clid, taggedMsg);
  if (!ok) return c.json({ error: "戳一戳失败" }, 500);
  return c.json({ success: true, identity: "bot" });
});

/** 发送文字消息：支持私聊 / 频道 / 服务器全局；已加入 TS3 时以本人 [web]用户名 身份直发 */
ts3Routes.post("/message", zValidator("json", messageSchema), async (c) => {
  const { clid, message, server, mode } = c.req.valid("json");
  const user = getRequestUser(c);
  const resolvedMode: "private" | "channel" | "server" =
    mode ?? (server ? "server" : "private");

  if (resolvedMode === "private" && !clid) {
    return c.json({ error: "缺少接收者 clid" }, 400);
  }

  if (user && voiceSessionManager.hasActiveSession(user.id)) {
    try {
      await voiceSessionManager.sendMessageAsUser(user.id, {
        mode: resolvedMode,
        clid,
        message,
      });
      return c.json({
        success: true,
        identity: "user",
        sender: formatWebNickname(user.username),
      });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? `发送消息失败: ${err.message}` : "发送消息失败" },
        500
      );
    }
  }

  // 未加入个人 TS3 连接时走 ServerQuery 代发，并附带真实用户名便于辨认
  const tagged = user ? `[${user.username}] ${message}` : message;
  let ok = false;
  if (resolvedMode === "server") {
    ok = await ts3Manager.sendServerMessage(tagged);
  } else if (resolvedMode === "channel") {
    ok = await ts3Manager.sendChannelMessage(tagged);
  } else if (clid) {
    ok = await ts3Manager.sendMessage(clid, tagged);
  }

  if (!ok) return c.json({ error: "发送消息失败" }, 500);
  return c.json({ success: true, identity: "bot" });
});

/** SSE 实时推送：包含 TS3 在线/聊天事件 + 音乐状态与曲库同步 */
ts3Routes.get("/events", (c) => {
  c.header("Cache-Control", "no-cache, no-transform");
  c.header("X-Accel-Buffering", "no");

  return streamSSE(c, async (stream) => {
    // 尝试保持 ServerQuery 连接
    ts3Manager.connect().catch(() => {});

    // 首次建连 / 断线重连立即同步当前音乐与开黑录制状态，防多端状态失真
    await stream.writeSSE({
      event: "music_state",
      data: JSON.stringify(musicManager.getState()),
    });
    try {
      const recapStatus = await recapRecorder.getStatus();
      await stream.writeSSE({
        event: "recap_status",
        data: JSON.stringify(recapStatus),
      });
    } catch {
      // ignore
    }

    const listener: EventCallback = (event, data) => {
      stream
        .writeSSE({
          event,
          data: JSON.stringify(data),
        })
        .catch(() => {});
    };

    ts3Manager.addListener(listener);

    const heartbeat = setInterval(() => {
      stream
        .writeSSE({
          event: "heartbeat",
          data: JSON.stringify({ time: Date.now() }),
        })
        .catch(() => {});
    }, 15000);

    await new Promise<void>((resolve) => {
      stream.onAbort(() => {
        clearInterval(heartbeat);
        ts3Manager.removeListener(listener);
        resolve();
      });
    });
  });
});
