import crypto from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Readable } from "node:stream";
import { baseConfig } from "../config.js";
import type { LiveStreamState } from "../../shared/types.js";

export interface ActiveLiveSession {
  token: string;
  streamer: string;
  deviceLabel: string;
  startedAt: number;
  muted: boolean;
  initChunk: Buffer | null;
  pendingChunks: Buffer[];
  ffmpeg: ChildProcessWithoutNullStreams | null;
  playbackTriggered: boolean;
  closed: boolean;
  onStop?: () => void;
}

/**
 * VoiceMeeter / 浏览器麦克风实时音频流管理器
 * 链路：浏览器 MediaRecorder (WebM/Opus 100ms 分片) -> WSS -> 缓存首帧头 -> FFmpeg -> Ogg/Opus HTTP 实时流 -> TS3AudioBot
 */
class LiveStreamManager {
  private session: ActiveLiveSession | null = null;

  getState(): LiveStreamState {
    if (!this.session || this.session.closed) {
      return { active: false, muted: false };
    }
    return {
      active: true,
      streamer: this.session.streamer,
      deviceLabel: this.session.deviceLabel,
      startedAt: this.session.startedAt,
      muted: this.session.muted,
    };
  }

  /** 开启新的推流会话（若有旧会话先清理） */
  createSession(options: {
    streamer: string;
    deviceLabel: string;
    onStop?: () => void;
  }): ActiveLiveSession {
    if (this.session) {
      this.stopSession(this.session.token);
    }

    const session: ActiveLiveSession = {
      token: crypto.randomBytes(24).toString("hex"),
      streamer: options.streamer || "网页用户",
      deviceLabel: options.deviceLabel || "默认麦克风 / VoiceMeeter",
      startedAt: Date.now(),
      muted: false,
      initChunk: null,
      pendingChunks: [],
      ffmpeg: null,
      playbackTriggered: false,
      closed: false,
      onStop: options.onStop,
    };
    this.session = session;
    return session;
  }

  /** 接收来自 WebSocket 的音频二进制分片；返回 true 表示收到首帧，可以通知 TS3AudioBot 拉流 */
  pushChunk(token: string, chunk: Buffer): boolean {
    const s = this.session;
    if (!s || s.token !== token || s.closed || chunk.length === 0) return false;

    if (!s.initChunk) {
      // 第一帧永远包含 WebM 容器与 Opus 轨头信息，保存下来保证 FFmpeg 启动时完整解码
      s.initChunk = chunk;
    }

    if (s.ffmpeg && !s.ffmpeg.killed && s.ffmpeg.stdin.writable) {
      s.ffmpeg.stdin.write(chunk);
    } else {
      // TS3AudioBot 尚未发起 HTTP 拉流前暂存最近少量分片（防止内存无限增长）
      s.pendingChunks.push(chunk);
      if (s.pendingChunks.length > 25) {
        // 永远保留第 0 个 initChunk，丢弃中间过旧的分片以保持低延迟
        s.pendingChunks = [s.initChunk, ...s.pendingChunks.slice(-8)];
      }
    }

    if (!s.playbackTriggered) {
      s.playbackTriggered = true;
      return true;
    }
    return false;
  }

  setMuted(token: string, muted: boolean): boolean {
    const s = this.session;
    if (!s || s.token !== token || s.closed) return false;
    s.muted = muted;
    return true;
  }

  /** 供内网 GET /api/music/live/:token 路由调用：启动 FFmpeg 并返回连续 Ogg/Opus 可读流 */
  attachHttpConsumer(token: string): { stream: Readable; cleanup: () => void } | null {
    const s = this.session;
    if (!s || s.token !== token || s.closed) return null;

    // 若已有旧 ffmpeg 消费者，先终止再重建（支持 TS3AudioBot 短暂重连）
    if (s.ffmpeg && !s.ffmpeg.killed) {
      s.ffmpeg.kill("SIGKILL");
      s.ffmpeg = null;
    }

    const ffmpeg = spawn(
      baseConfig.music.ffmpegPath,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-fflags",
        "nobuffer",
        "-flags",
        "low_delay",
        "-analyzeduration",
        "200000",
        "-probesize",
        "32768",
        "-i",
        "pipe:0",
        "-vn",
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
        "-flush_packets",
        "1",
        "-f",
        "ogg",
        "pipe:1",
      ],
      { stdio: ["pipe", "pipe", "pipe"] }
    );

    s.ffmpeg = ffmpeg;

    ffmpeg.stderr.on("data", (d: Buffer) => {
      const msg = d.toString().trim();
      if (msg) console.warn("[LiveStream FFmpeg]", msg);
    });

    ffmpeg.stdin.on("error", () => {
      // 忽略管道关闭时的 EPIPE
    });

    // 先喂入容器头与缓存的最近分片
    if (s.pendingChunks.length > 0) {
      for (const c of s.pendingChunks) {
        if (ffmpeg.stdin.writable) ffmpeg.stdin.write(c);
      }
      s.pendingChunks = [];
    } else if (s.initChunk && ffmpeg.stdin.writable) {
      ffmpeg.stdin.write(s.initChunk);
    }

    const cleanup = () => {
      if (s.ffmpeg === ffmpeg) {
        s.ffmpeg = null;
      }
      if (!ffmpeg.killed) {
        try {
          ffmpeg.stdin.end();
        } catch {
          // ignore
        }
        ffmpeg.kill("SIGTERM");
      }
    };

    return { stream: ffmpeg.stdout, cleanup };
  }

  /** 获取给 TS3AudioBot 拉流的内网完整 URL */
  getInternalStreamUrl(token: string): string {
    const internalBase = baseConfig.server.internalBaseUrl.replace(/\/+$/, "");
    return `${internalBase}/api/music/live/${encodeURIComponent(token)}`;
  }

  /** 停止当前实时推流并释放 FFmpeg 进程 */
  stopSession(token?: string): boolean {
    const s = this.session;
    if (!s) return false;
    if (token && s.token !== token) return false;

    s.closed = true;
    this.session = null;

    if (s.ffmpeg && !s.ffmpeg.killed) {
      try {
        s.ffmpeg.stdin.end();
      } catch {
        // ignore
      }
      s.ffmpeg.kill("SIGTERM");
      s.ffmpeg = null;
    }

    s.pendingChunks = [];
    s.onStop?.();
    return true;
  }
}

export const liveStreamManager = new LiveStreamManager();
