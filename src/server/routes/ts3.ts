import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { requireAuth } from "../auth.js";
import { ts3Manager, type EventCallback } from "../ts3.js";
import { musicManager } from "../music/manager.js";

const pokeSchema = z.object({
  clid: z.string().min(1),
  message: z.string().optional(),
});

const messageSchema = z.object({
  clid: z.string().optional(),
  message: z.string().min(1),
  server: z.boolean().optional().default(false),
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

ts3Routes.post("/poke", zValidator("json", pokeSchema), async (c) => {
  const { clid, message } = c.req.valid("json");
  const ok = await ts3Manager.pokeClient(clid, message);
  if (!ok) return c.json({ error: "戳一戳失败" }, 500);
  return c.json({ success: true });
});

ts3Routes.post("/message", zValidator("json", messageSchema), async (c) => {
  const { clid, message, server } = c.req.valid("json");
  let ok = false;
  if (server) {
    ok = await ts3Manager.sendServerMessage(message);
  } else if (clid) {
    ok = await ts3Manager.sendMessage(clid, message);
  } else {
    return c.json({ error: "缺少接收者 clid" }, 400);
  }
  if (!ok) return c.json({ error: "发送消息失败" }, 500);
  return c.json({ success: true });
});

/** SSE 实时推送：包含 TS3 在线/聊天事件 + 音乐状态与曲库同步 */
ts3Routes.get("/events", (c) => {
  c.header("Cache-Control", "no-cache, no-transform");
  c.header("X-Accel-Buffering", "no");

  return streamSSE(c, async (stream) => {
    // 尝试保持 ServerQuery 连接
    ts3Manager.connect().catch(() => {});

    // 首次建连立即推送一次当前音乐状态，实现多端打开即同步
    await stream.writeSSE({
      event: "music_state",
      data: JSON.stringify(musicManager.getState()),
    });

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
