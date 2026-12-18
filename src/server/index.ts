import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createNodeWebSocket } from "@hono/node-ws";
import { baseConfig } from "./config.js";
import { getAuthenticatedUser } from "./auth.js";
import { getDb, type StoredUser } from "./db.js";
import { authRoutes } from "./routes/auth.js";
import { ts3Routes } from "./routes/ts3.js";
import { musicRoutes } from "./routes/music.js";
import { musicManager } from "./music/manager.js";
import { liveStreamManager } from "./music/live-stream.js";
import { registerChatCommands } from "./music/commands.js";
import { voiceSessionManager } from "./ts3-voice.js";

const app = new Hono();
const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });

// 注册 API 路由
app.route("/api/auth", authRoutes);
app.route("/api/ts3", ts3Routes);
app.route("/api/music", musicRoutes);

app.get("/api/health", (c) => c.json({ ok: true, time: Date.now() }));

/** 辅助：从 WebSocket 握手请求解析当前登录用户并挂载到 context */
async function extractBinary(data: unknown): Promise<Uint8Array | null> {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return new Uint8Array(await data.arrayBuffer());
  }
  return null;
}

// 网页独立身份 TS3 双向低延迟语音 & 聊天 WebSocket 入口（零转码透传 Opus）
app.get(
  "/ws/voice",
  async (c, next) => {
    const user = await getAuthenticatedUser(c);
    if (!user) {
      return c.text("Unauthorized", 401);
    }
    c.set("wsUser" as never, user as never);
    return next();
  },
  upgradeWebSocket((c) => {
    const user = c.get("wsUser" as never) as StoredUser;

    return {
      async onMessage(evt, ws) {
        if (typeof evt.data === "string") {
          try {
            const msg = JSON.parse(evt.data) as {
              type?: string;
              channelId?: string;
              channelPassword?: string;
              inputMuted?: boolean;
              outputMuted?: boolean;
            };

            if (msg.type === "join") {
              await voiceSessionManager.join(user, ws, {
                channelId: msg.channelId,
                channelPassword: msg.channelPassword,
                inputMuted: msg.inputMuted,
                outputMuted: msg.outputMuted,
              });
            } else if (msg.type === "move" && msg.channelId) {
              await voiceSessionManager.moveChannel(
                user.id,
                ws,
                msg.channelId,
                msg.channelPassword
              );
            } else if (msg.type === "mute") {
              await voiceSessionManager.setMuteState(user.id, ws, {
                inputMuted: msg.inputMuted,
                outputMuted: msg.outputMuted,
              });
            } else if (msg.type === "leave") {
              await voiceSessionManager.leave(user.id, ws, "主动退出频道");
            }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            try {
              ws.send(JSON.stringify({ type: "error", message }));
            } catch {
              // ignore
            }
          }
          return;
        }

        const bin = await extractBinary(evt.data);
        if (bin) {
          voiceSessionManager.handleUplinkBinary(user.id, ws, bin);
        }
      },
      onClose(_evt, ws) {
        voiceSessionManager.leave(user.id, ws, "页面断开连接").catch(() => {});
      },
      onError(_evt, ws) {
        voiceSessionManager.leave(user.id, ws, "连接异常断开").catch(() => {});
      },
    };
  })
);

// VoiceMeeter / 浏览器麦克风兼容模式实时音频推流 WebSocket 入口（经由音乐 Bot 播放）
app.get(
  "/ws/live",
  async (c, next) => {
    const user = await getAuthenticatedUser(c);
    if (!user) {
      return c.text("Unauthorized", 401);
    }
    c.set("wsUser" as never, user as never);
    return next();
  },
  upgradeWebSocket((c) => {
    const user = c.get("wsUser" as never) as StoredUser;
    let sessionToken: string | null = null;
    let resumeOnStop = false;

    return {
      async onMessage(evt, ws) {
        if (typeof evt.data === "string") {
          try {
            const msg = JSON.parse(evt.data) as {
              type?: string;
              deviceLabel?: string;
              streamer?: string;
              muted?: boolean;
              resumeQueue?: boolean;
            };

            if (msg.type === "start") {
              const session = liveStreamManager.createSession({
                streamer: msg.streamer || user.username || "网页用户",
                deviceLabel: msg.deviceLabel || "VoiceMeeter / 麦克风",
                onStop: () => {
                  musicManager.exitLiveMode(resumeOnStop).catch(() => {});
                },
              });
              sessionToken = session.token;
              ws.send(JSON.stringify({ type: "ready", token: session.token }));
              musicManager.broadcastState();
            } else if (msg.type === "mute" && sessionToken) {
              liveStreamManager.setMuted(sessionToken, Boolean(msg.muted));
              musicManager.broadcastState();
            } else if (msg.type === "stop" && sessionToken) {
              resumeOnStop = Boolean(msg.resumeQueue);
              const tok = sessionToken;
              sessionToken = null;
              liveStreamManager.stopSession(tok);
              ws.send(JSON.stringify({ type: "stopped" }));
            }
          } catch {
            ws.send(JSON.stringify({ type: "error", message: "无效的控制指令" }));
          }
          return;
        }

        if (!sessionToken) return;

        const raw = await extractBinary(evt.data);
        if (!raw || raw.byteLength === 0) return;
        const buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);

        const isFirstChunk = liveStreamManager.pushChunk(sessionToken, buf);
        if (isFirstChunk) {
          const state = liveStreamManager.getState();
          const streamUrl = liveStreamManager.getInternalStreamUrl(sessionToken);
          musicManager
            .enterLiveMode(
              streamUrl,
              state.deviceLabel || "VoiceMeeter",
              state.streamer || user.username || "网页用户"
            )
            .then(() => {
              ws.send(JSON.stringify({ type: "streaming" }));
            })
            .catch((err) => {
              const message = err instanceof Error ? err.message : String(err);
              ws.send(JSON.stringify({ type: "error", message: `TS3AudioBot 拉流失败: ${message}` }));
              if (sessionToken) {
                const tok = sessionToken;
                sessionToken = null;
                liveStreamManager.stopSession(tok);
              }
            });
        }
      },
      onClose() {
        if (sessionToken) {
          const tok = sessionToken;
          sessionToken = null;
          liveStreamManager.stopSession(tok);
        }
      },
      onError() {
        if (sessionToken) {
          const tok = sessionToken;
          sessionToken = null;
          liveStreamManager.stopSession(tok);
        }
      },
    };
  })
);

// 生产环境托管 Vite 构建产物（dist/client）
const clientDistDir = path.resolve(process.cwd(), "dist/client");
if (fs.existsSync(clientDistDir)) {
  app.use("/*", serveStatic({ root: "./dist/client" }));
  app.get("*", (c) => {
    const indexPath = path.join(clientDistDir, "index.html");
    return c.html(fs.readFileSync(indexPath, "utf-8"));
  });
}

async function bootstrap() {
  await getDb();
  registerChatCommands();
  musicManager.start();

  const port = baseConfig.server.port;
  const server = serve(
    {
      fetch: app.fetch,
      port,
      hostname: "0.0.0.0",
    },
    (info) => {
      console.log(`[ts3-web] 服务已启动: http://0.0.0.0:${info.port}`);
    }
  );

  injectWebSocket(server);
}

bootstrap().catch((err) => {
  console.error("[ts3-web] 启动失败:", err);
  process.exit(1);
});
