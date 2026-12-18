import type { WSContext } from "hono/ws";
import {
  Client,
  MAX_VOICE_FRAME_SIZE,
  parseIdentity,
  subscribeAllChannels,
} from "@honeybbq/teamspeak/client";
import {
  asChannelID,
  asClientID,
  Codec,
  moveClient,
  pokeClient,
  sendChannelMessage,
  sendPrivateMessage,
  sendServerMessage,
  TextMessageTarget,
  updateClient,
} from "@honeybbq/teamspeak";
import { baseConfig } from "./config.js";
import type { StoredUser } from "./db.js";
import { formatWebNickname } from "./users.js";

/** 二进制上行帧类型：浏览器 -> 服务端 */
const FRAME_UPLINK_OPUS = 0x01;
const FRAME_UPLINK_END = 0x02;
/** 二进制下行帧类型：服务端 -> 浏览器 */
const FRAME_DOWNLINK_OPUS = 0x11;

interface PacedVoiceFrame {
  data: Uint8Array;
  codec: Codec;
  isEnd: boolean;
}

/**
 * 20ms 稳态上行语音发包节拍器：
 * 公网 HTTPS/TCP + Nginx 反代会将 20ms WebSocket 语音帧聚合成突发（0ms 连发 + 40~60ms 空窗），
 * 直接透传到 TS3 UDP 会让接收端抖动缓冲频繁欠载产生毛刺。
 * 节拍器先吸收 1 帧轻微抖动，再以精准 20ms 节拍匀速发往 TS3，大幅改善听感平滑度。
 */
class VoiceUplinkPacer {
  private queue: PacedVoiceFrame[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private nextEmitAt = 0;
  private active = false;
  private closed = false;

  private readonly frameMs = 20;
  private readonly prebufferFrames = 2; // 40ms 轻量抗 TCP 抖动吸收
  private readonly maxQueueFrames = 8; // 上限 160ms，超限时丢最旧帧防止延迟累积

  constructor(private readonly onEmit: (frame: PacedVoiceFrame) => void) {}

  push(data: Uint8Array, codec: Codec, isEnd = false) {
    if (this.closed) return;

    if (!isEnd) {
      while (this.queue.length >= this.maxQueueFrames) {
        this.queue.shift();
      }
    }

    this.queue.push({ data, codec, isEnd });

    // 新一轮发言先攒足 prebufferFrames（或已收到结束帧）再匀速启动
    if (!this.active) {
      if (this.queue.length >= this.prebufferFrames || isEnd) {
        this.active = true;
        this.nextEmitAt = performance.now();
        this.schedule(0);
      }
      return;
    }

    if (!this.timer) {
      const now = performance.now();
      const delay = Math.max(0, this.nextEmitAt - now);
      this.schedule(delay);
    }
  }

  private schedule(delayMs: number) {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => this.tick(), Math.max(0, delayMs));
    this.timer.unref?.();
  }

  private tick() {
    this.timer = null;
    if (this.closed) return;

    const frame = this.queue.shift();
    if (!frame) {
      this.active = false;
      return;
    }

    try {
      this.onEmit(frame);
    } catch {
      // 忽略单帧发送异常
    }

    if (frame.isEnd) {
      // 句子结束，重置节拍状态等待下一句
      this.active = false;
      if (this.queue.length >= this.prebufferFrames) {
        this.active = true;
        this.nextEmitAt = performance.now() + this.frameMs;
        this.schedule(this.frameMs);
      }
      return;
    }

    const now = performance.now();
    this.nextEmitAt += this.frameMs;
    // 若事件循环偶发卡顿超过 40ms，重锚时间避免连续突发射出
    if (now - this.nextEmitAt > 40) {
      this.nextEmitAt = now;
    }

    if (this.queue.length > 0) {
      this.schedule(Math.max(0, this.nextEmitAt - now));
    } else {
      // 队列暂时耗尽：保持短时活跃等待下一帧（若长时间无新帧由下一帧重新起拍）
      this.active = false;
    }
  }

  clear() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.queue.length = 0;
    this.active = false;
  }

  close() {
    this.closed = true;
    this.clear();
  }
}

export interface ActiveVoiceSession {
  userId: string;
  username: string;
  nickname: string;
  uid: string;
  ws: WSContext;
  client: Client;
  pacer: VoiceUplinkPacer;
  inputMuted: boolean;
  outputMuted: boolean;
  channelId: string;
  clid: string;
  closed: boolean;
}

export interface JoinVoiceOptions {
  channelId?: string;
  channelPassword?: string;
  inputMuted?: boolean;
  outputMuted?: boolean;
}

function safeSendJson(ws: WSContext, payload: Record<string, unknown>) {
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // WebSocket 可能已关闭
  }
}

class VoiceSessionManager {
  private sessions = new Map<string, ActiveVoiceSession>();

  /** 检查该用户当前是否在线于独立 TS3 语音连接 */
  hasActiveSession(userId: string): boolean {
    const s = this.sessions.get(userId);
    return Boolean(s && !s.closed);
  }

  /** 获取该用户的活跃会话 */
  getSession(userId: string): ActiveVoiceSession | undefined {
    const s = this.sessions.get(userId);
    return s && !s.closed ? s : undefined;
  }

  /**
   * 为网页用户建立独立的 TS3 语音/聊天客户端连接（强制携带 [web] 前缀）
   * 若同账号已在另一台设备连入，自动平滑接管并通知旧设备断开，防止频道重影与回声
   */
  async join(
    user: StoredUser,
    ws: WSContext,
    options: JoinVoiceOptions = {}
  ): Promise<ActiveVoiceSession> {
    const existing = this.sessions.get(user.id);
    if (existing && !existing.closed) {
      safeSendJson(existing.ws, {
        type: "taken_over",
        message: "你的账号已在其他设备加入语音频道，本设备已断开语音连接",
      });
      await this.leave(user.id, existing.ws, "已在其他设备接管");
    }

    const identity = parseIdentity(user.ts3Identity);
    const nickname = formatWebNickname(user.username);
    const address = `${baseConfig.host}:${baseConfig.serverPort}`;

    const client = new Client(identity, address, nickname, {
      serverPassword: baseConfig.serverPassword || undefined,
    });

    await client.connect({ signal: AbortSignal.timeout(15_000) });
    await client.view.whenReady();

    // 若指定了目标频道且与默认频道不同，则切过去
    if (options.channelId && options.channelId !== String(client.channelID)) {
      try {
        await moveClient(
          client,
          client.clientID,
          asChannelID(BigInt(options.channelId)),
          options.channelPassword ? { password: options.channelPassword } : undefined
        );
      } catch (err) {
        console.warn(`[Voice] 用户 ${nickname} 切换到初始频道 ${options.channelId} 失败:`, err);
      }
    }

    const inputMuted = Boolean(options.inputMuted);
    const outputMuted = Boolean(options.outputMuted);

    await updateClient(client, {
      hasInputHardware: true,
      hasOutputHardware: true,
      isInputMuted: inputMuted,
      isOutputMuted: outputMuted,
    }).catch(() => {});

    // 尝试订阅全频道以接收完整在线与移动事件（权限不足时忽略）
    await subscribeAllChannels(client).catch(() => {});

    const session: ActiveVoiceSession = {
      userId: user.id,
      username: user.username,
      nickname,
      uid: String(client.uid),
      ws,
      client,
      pacer: null as unknown as VoiceUplinkPacer,
      inputMuted,
      outputMuted,
      channelId: String(client.channelID),
      clid: String(client.clientID),
      closed: false,
    };

    session.pacer = new VoiceUplinkPacer((frame) => {
      if (session.closed) return;
      if (frame.isEnd) {
        session.client.sendVoice(new Uint8Array(0), frame.codec);
        return;
      }
      if (session.inputMuted) return;
      session.client.sendVoice(frame.data, frame.codec);
    });

    this.sessions.set(user.id, session);
    this.bindClientEvents(session);

    safeSendJson(ws, {
      type: "connected",
      state: {
        connected: true,
        connecting: false,
        clid: session.clid,
        channelId: session.channelId,
        nickname: session.nickname,
        uid: session.uid,
        inputMuted: session.inputMuted,
        outputMuted: session.outputMuted,
      },
    });

    return session;
  }

  /** 绑定 TS3 语音下行、频道变动、私聊/频道消息与戳一戳事件 */
  private bindClientEvents(session: ActiveVoiceSession) {
    const { client, ws } = session;

    // 1. 零转码透传频道内其他成员的原始 Opus 语音帧至浏览器
    client.on("voiceData", (v) => {
      if (session.closed || session.outputMuted) return;
      if (v.clientID === client.clientID) return;

      const payload = v.data;
      const packet = new Uint8Array(7 + payload.byteLength);
      packet[0] = FRAME_DOWNLINK_OPUS;
      packet[1] = (v.clientID >> 8) & 0xff;
      packet[2] = v.clientID & 0xff;
      packet[3] = (v.seq >> 8) & 0xff;
      packet[4] = v.seq & 0xff;
      packet[5] = v.codec & 0xff;
      packet[6] = (v.whisper ? 1 : 0) | (payload.byteLength === 0 ? 2 : 0);
      if (payload.byteLength > 0) {
        packet.set(payload, 7);
      }

      try {
        ws.send(packet);
      } catch {
        // 忽略发送异常，交由 onClose 回收
      }
    });

    // 2. 自身被移动或主动切频道同步
    client.on("clientMoved", (ev) => {
      if (session.closed) return;
      if (ev.clientID === client.clientID) {
        session.channelId = String(ev.targetChannelID);
        safeSendJson(ws, {
          type: "channel_changed",
          channelId: session.channelId,
          invoker: ev.invokerName || undefined,
        });
      }
    });

    // 3. 个人身份收到的文字消息（特别是私聊消息仅发给本人！）
    client.on("textMessage", (ev) => {
      if (session.closed) return;
      const isSelf = ev.invokerID === client.clientID;
      const modeMap: Record<number, "private" | "channel" | "server"> = {
        [TextMessageTarget.Client]: "private",
        [TextMessageTarget.Channel]: "channel",
        [TextMessageTarget.Server]: "server",
      };
      const targetmode = modeMap[ev.targetMode] || "channel";

      // 自己刚发出的消息由前端立即回显，跳过回环（私聊除外，以防多端/自身调试）
      if (isSelf) return;

      safeSendJson(ws, {
        type: "text_message",
        invoker: ev.invokerName,
        invokerId: String(ev.invokerID),
        invokerUid: String(ev.invokerUID),
        msg: ev.message,
        targetmode,
      });
    });

    // 4. 个人身份被别人戳了
    client.on("poked", (ev) => {
      if (session.closed) return;
      safeSendJson(ws, {
        type: "poke",
        invoker: ev.invokerName,
        invokerId: String(ev.invokerID),
        message: ev.message,
      });
    });

    // 5. 被踢出频道/服务器
    client.on("kicked", (ev) => {
      if (session.closed) return;
      safeSendJson(ws, {
        type: "kicked",
        invoker: ev.invokerName,
        reason: ev.reasonMessage || "被移出频道或服务器",
      });
    });

    // 6. 被动断线清理
    client.on("disconnected", (ev) => {
      if (session.closed) return;
      session.closed = true;
      session.pacer.close();
      if (this.sessions.get(session.userId) === session) {
        this.sessions.delete(session.userId);
      }
      safeSendJson(ws, {
        type: "disconnected",
        reason: ev.error?.message || "与 TS3 服务器断开连接",
      });
    });
  }

  /** 处理浏览器推送来的二进制 Opus 语音帧（经 20ms 节拍器稳态发往 TS3 UDP） */
  handleUplinkBinary(userId: string, ws: WSContext, raw: Uint8Array) {
    const session = this.sessions.get(userId);
    if (!session || session.closed || session.ws !== ws) return;
    if (raw.byteLength < 2) return;

    const frameType = raw[0];
    const codecByte = raw[1];
    const codec: Codec =
      codecByte === Codec.OpusMusic ? Codec.OpusMusic : Codec.OpusVoice;

    if (frameType === FRAME_UPLINK_END) {
      session.pacer.push(new Uint8Array(0), codec, true);
      return;
    }

    if (frameType === FRAME_UPLINK_OPUS) {
      if (session.inputMuted) return;
      if (raw.byteLength - 2 <= 0 || raw.byteLength - 2 > MAX_VOICE_FRAME_SIZE) {
        return;
      }
      // 拷贝独立缓冲区入队，避免底层 WS 复写
      const payload = new Uint8Array(raw.subarray(2));
      session.pacer.push(payload, codec, false);
    }
  }

  /** 切换当前网页用户所在频道 */
  async moveChannel(
    userId: string,
    ws: WSContext,
    channelId: string,
    channelPassword?: string
  ): Promise<void> {
    const session = this.sessions.get(userId);
    if (!session || session.closed || session.ws !== ws) {
      throw new Error("尚未加入 TS3 语音频道");
    }
    await moveClient(
      session.client,
      session.client.clientID,
      asChannelID(BigInt(channelId)),
      channelPassword ? { password: channelPassword } : undefined
    );
    session.channelId = channelId;
    safeSendJson(ws, {
      type: "channel_changed",
      channelId,
    });
  }

  /** 更新麦克风/听筒静音状态并同步至 TS3 服务器（其他客户端立即看到静音图标） */
  async setMuteState(
    userId: string,
    ws: WSContext,
    patch: { inputMuted?: boolean; outputMuted?: boolean }
  ): Promise<void> {
    const session = this.sessions.get(userId);
    if (!session || session.closed || session.ws !== ws) return;

    const nextInput = patch.inputMuted ?? session.inputMuted;
    const nextOutput = patch.outputMuted ?? session.outputMuted;
    const inputChanged = nextInput !== session.inputMuted;
    const outputChanged = nextOutput !== session.outputMuted;

    session.inputMuted = nextInput;
    session.outputMuted = nextOutput;

    if (inputChanged && nextInput) {
      // 闭麦时清空积压并立即发一帧空包熄灭说话绿灯
      session.pacer.clear();
      try {
        session.client.sendVoice(new Uint8Array(0), Codec.OpusVoice);
      } catch {
        // ignore
      }
    }

    if (inputChanged || outputChanged) {
      await updateClient(session.client, {
        isInputMuted: nextInput,
        isOutputMuted: nextOutput,
      }).catch(() => {});
    }
  }

  /** 主动退出 TS3 语音连接 */
  async leave(userId: string, ws?: WSContext, reason = "已退出网页语音"): Promise<void> {
    const session = this.sessions.get(userId);
    if (!session) return;
    if (ws && session.ws !== ws) return;

    if (!session.closed) {
      session.closed = true;
      session.pacer.close();
      this.sessions.delete(userId);
      await session.client.disconnect({ reasonMessage: reason }).catch(() => {});
      safeSendJson(session.ws, {
        type: "disconnected",
        reason,
      });
    }
  }

  /** 以当前用户自身的 TS3 身份戳目标客户端 */
  async pokeAsUser(userId: string, targetClid: string, message?: string): Promise<boolean> {
    const session = this.getSession(userId);
    if (!session) return false;
    await pokeClient(
      session.client,
      asClientID(Number(targetClid)),
      message ?? baseConfig.pokeMessage
    );
    return true;
  }

  /** 以当前用户自身的 TS3 身份发送频道 / 服务器 / 私聊文字消息 */
  async sendMessageAsUser(
    userId: string,
    options: { mode: "private" | "channel" | "server"; clid?: string; message: string }
  ): Promise<boolean> {
    const session = this.getSession(userId);
    if (!session) return false;

    if (options.mode === "server") {
      await sendServerMessage(session.client, options.message);
      return true;
    }
    if (options.mode === "channel") {
      await sendChannelMessage(session.client, options.message);
      return true;
    }
    if (options.mode === "private" && options.clid) {
      await sendPrivateMessage(session.client, asClientID(Number(options.clid)), options.message);
      return true;
    }
    return false;
  }
}

export const voiceSessionManager = new VoiceSessionManager();
