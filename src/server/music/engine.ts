import { getRuntimeSettings } from "../config.js";

export interface EngineSongStatus {
  playing: boolean;
  paused: boolean;
  position: number;
  duration: number;
  title?: string;
  link?: string;
}

export interface EngineBotInfo {
  connected: boolean;
  channelId?: string;
  nickname?: string;
  error?: string;
}

/** 音频推流引擎抽象接口（默认对接 TS3AudioBot，未来可无缝替换其他引擎） */
export interface AudioEngine {
  getBotInfo(): Promise<EngineBotInfo>;
  getSongStatus(): Promise<EngineSongStatus | null>;
  play(url: string): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
  seek(seconds: number): Promise<void>;
  setVolume(volume: number): Promise<void>;
  moveToChannel(channelId: string): Promise<void>;
  setBotName(name: string): Promise<void>;
  setBotDescription(description: string): Promise<boolean>;
  setBotAvatar(imageUrl: string): Promise<void>;
  clearBotAvatar(): Promise<void>;
}

interface AudioBotErrorResponse {
  ErrorCode?: number;
  ErrorName?: string;
  ErrorMessage?: string;
}

/**
 * TS3AudioBot (develop) HTTP Web API 客户端
 * API 格式：GET /api/bot/use/<botId>/(/<cmd>/<arg1>/...
 * 鉴权：HTTP Basic Auth（!api token 返回的 <uid>:<token>）
 */
export class TS3AudioBotEngine implements AudioEngine {
  private lastNameChangeAt = 0;
  private lastNickname = "";
  private pendingNickname: string | null = null;
  private pendingNameTimer: ReturnType<typeof setTimeout> | null = null;

  private async request<T = unknown>(segments: string[], timeoutMs = 8000): Promise<T | null> {
    const settings = await getRuntimeSettings();
    const botId = encodeURIComponent(settings.audioBotId || "0");
    const encodedCmd = segments.map((s) => encodeURIComponent(s)).join("/");
    const url = `${settings.audioBotBaseUrl}/api/bot/use/${botId}/(/${encodedCmd}`;

    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (settings.audioBotToken) {
      headers.Authorization = `Basic ${Buffer.from(settings.audioBotToken).toString("base64")}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: "GET",
        headers,
        signal: controller.signal,
      });

      const text = await res.text();
      if (!res.ok) {
        let msg = `TS3AudioBot HTTP ${res.status}`;
        try {
          const parsed = JSON.parse(text) as AudioBotErrorResponse;
          if (parsed.ErrorMessage) msg = `TS3AudioBot: ${parsed.ErrorMessage}`;
        } catch {
          if (text) msg = `TS3AudioBot HTTP ${res.status}: ${text.slice(0, 160)}`;
        }
        throw new Error(msg);
      }

      if (!text || !text.trim()) return null;
      try {
        const json = JSON.parse(text) as T & AudioBotErrorResponse;
        if (json && typeof json === "object" && json.ErrorCode && json.ErrorCode !== 0) {
          throw new Error(`TS3AudioBot (${json.ErrorCode}): ${json.ErrorMessage || json.ErrorName}`);
        }
        return json;
      } catch (e) {
        if (e instanceof SyntaxError) return text as unknown as T;
        throw e;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async getBotInfo(): Promise<EngineBotInfo> {
    try {
      const data = await this.request<Record<string, unknown>>(["bot", "info"], 4000);
      if (!data || typeof data !== "object") {
        return { connected: true };
      }
      const status = data.Status;
      const connected = status === undefined || status === 2 || String(status).toLowerCase() === "connected";
      const channelId =
        data.ChannelId !== undefined
          ? String(data.ChannelId)
          : data.Channel !== undefined
          ? String(data.Channel)
          : undefined;
      const error = connected
        ? undefined
        : status === 1
        ? "TS3AudioBot 正在连接 TS3 服务器（若服务器设有进入密码，请填写 bot.toml 中的 server_password）"
        : "TS3AudioBot 实例当前未连接 TS3 服务器";
      // 注意：bot/info 的 Name 是配置模板名（如 "default"），而非 TS3 昵称，故不覆盖 nickname
      return { connected, channelId, error };
    } catch (err) {
      return {
        connected: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getSongStatus(): Promise<EngineSongStatus | null> {
    try {
      const data = await this.request<Record<string, unknown>>(["song"], 4000);
      if (!data || typeof data !== "object") {
        return { playing: false, paused: false, position: 0, duration: 0 };
      }
      const position = Number(data.Position ?? data.position ?? 0) || 0;
      const duration = Number(data.Length ?? data.Duration ?? data.length ?? 0) || 0;
      const paused = Boolean(data.Paused ?? data.paused ?? false);
      const title = typeof data.Title === "string" ? data.Title : undefined;
      const link = typeof data.Link === "string" ? data.Link : undefined;
      // 当没有歌曲资源链接且时长为 0 时视为已空闲
      const hasMedia = Boolean(title || link || duration > 0 || position > 0);
      return {
        playing: hasMedia && !paused,
        paused: hasMedia && paused,
        position,
        duration,
        title,
        link,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // TS3AudioBot 0.12 在播放结束/空闲时对 /song 返回 HTTP 422 ("There is nothing on right now")
      if (msg.includes("nothing on") || msg.includes("422")) {
        return { playing: false, paused: false, position: 0, duration: 0 };
      }
      return null;
    }
  }

  async play(url: string): Promise<void> {
    await this.request(["play", url], 15000);
  }

  async pause(): Promise<void> {
    await this.request(["pause"]);
  }

  async resume(): Promise<void> {
    await this.request(["play"]);
  }

  async stop(): Promise<void> {
    await this.request(["stop"]);
  }

  async seek(seconds: number): Promise<void> {
    const safeSec = Math.max(0, Math.floor(seconds));
    await this.request(["seek", String(safeSec)]);
  }

  async setVolume(volume: number): Promise<void> {
    const clamped = Math.max(0, Math.min(100, Math.round(volume)));
    await this.request(["volume", String(clamped)]);
  }

  async moveToChannel(channelId: string): Promise<void> {
    await this.request(["bot", "move", String(channelId)]);
  }

  /**
   * 按 UTF-8 字节数安全截断至 TS3 限制的 30 字节以内（中文每字 3 字节）。
   * 内置 3 秒尾随节流（trailing throttle）：3 秒内连续改名不会直接丢弃，而是在冷却结束后自动应用最后一次目标昵称。
   */
  async setBotName(name: string): Promise<void> {
    const clean = name.trim();
    let trimmed = "";
    for (const ch of clean) {
      if (Buffer.byteLength(trimmed + ch, "utf8") > 30) break;
      trimmed += ch;
    }
    trimmed = trimmed.trim();
    if (!trimmed) return;

    // 记录最新目标昵称，取消旧的延迟任务
    this.pendingNickname = trimmed;
    if (this.pendingNameTimer) {
      clearTimeout(this.pendingNameTimer);
      this.pendingNameTimer = null;
    }

    if (trimmed === this.lastNickname) {
      this.pendingNickname = null;
      return;
    }

    const elapsed = Date.now() - this.lastNameChangeAt;
    if (elapsed < 3000) {
      const waitMs = Math.max(100, 3000 - elapsed + 50);
      this.pendingNameTimer = setTimeout(() => {
        this.pendingNameTimer = null;
        const target = this.pendingNickname;
        if (target && target !== this.lastNickname) {
          this.applyBotNameNow(target).catch(() => {});
        }
      }, waitMs);
      this.pendingNameTimer.unref?.();
      return;
    }

    await this.applyBotNameNow(trimmed);
  }

  private async applyBotNameNow(trimmed: string): Promise<void> {
    try {
      await this.request(["bot", "name", trimmed]);
      this.lastNickname = trimmed;
      this.lastNameChangeAt = Date.now();
      if (this.pendingNickname === trimmed) {
        this.pendingNickname = null;
      }
    } catch (err) {
      console.warn("[AudioBot] 更新昵称失败（可能触发 TS3 防洪或昵称冲突）:", err);
    }
  }

  async setBotDescription(description: string): Promise<boolean> {
    const safeDesc = description.trim().slice(0, 200);
    try {
      await this.request(["bot", "description", "set", safeDesc]);
      return true;
    } catch {
      return false;
    }
  }

  async setBotAvatar(imageUrl: string): Promise<void> {
    try {
      await this.request(["bot", "avatar", "set", imageUrl], 12000);
    } catch (err) {
      console.warn("[AudioBot] 设置头像失败:", err);
    }
  }

  async clearBotAvatar(): Promise<void> {
    try {
      await this.request(["bot", "avatar", "clear"], 8000);
    } catch {
      // 忽略原本就无头像时的报错
    }
  }
}

export const audioEngine: AudioEngine = new TS3AudioBotEngine();
