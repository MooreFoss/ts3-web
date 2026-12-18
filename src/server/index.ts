import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createNodeWebSocket } from "@hono/node-ws";
import { baseConfig } from "./config.js";
import { isAuthenticated } from "./auth.js";
import { getDb } from "./db.js";
import { authRoutes } from "./routes/auth.js";
import { ts3Routes } from "./routes/ts3.js";
import { musicRoutes } from "./routes/music.js";
import { musicManager } from "./music/manager.js";
import { liveStreamManager } from "./music/live-stream.js";
import { registerChatCommands } from "./music/commands.js";

const app = new Hono();
const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });

// 注册 API 路由
app.route("/api/auth", authRoutes);
app.route("/api/ts3", ts3Routes);
app.route("/api/music", musicRoutes);

app.get("/api/health", (c) => c.json({ ok: true, time: Date.now() }));

// VoiceMeeter / 浏览器麦克风实时音频推流 WebSocket 入口
app.get(
  "/ws/live",
  async (c, next) => {
    if (!(await isAuthenticated(c))) {
      return c.text("Unauthorized", 401);
    }
    return next();
  },
  upgradeWebSocket(() => {
    let sessionToken: string | null = null;
    let resumeOnStop = false;

    return {
      onMessage(evt, ws) {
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
                streamer: msg.streamer || "网页用户",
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

        // 将前端 MediaRecorder 推送的二进制音频分片转为 Buffer 写入实时流
        let buf: Buffer | null = null;
        if (Buffer.isBuffer(evt.data)) {
          buf = evt.data;
        } else if (evt.data instanceof ArrayBuffer) {
          buf = Buffer.from(evt.data);
        } else if (ArrayBuffer.isView(evt.data)) {
          buf = Buffer.from(evt.data.buffer, evt.data.byteOffset, evt.data.byteLength);
        }

        if (!buf || buf.length === 0) return;

        const isFirstChunk = liveStreamManager.pushChunk(sessionToken, buf);
        if (isFirstChunk) {
          const state = liveStreamManager.getState();
          const streamUrl = liveStreamManager.getInternalStreamUrl(sessionToken);
          musicManager
            .enterLiveMode(
              streamUrl,
              state.deviceLabel || "VoiceMeeter",
              state.streamer || "网页用户"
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
