import { TeamSpeak, type TeamSpeakClient } from "ts3-nodejs-library";
import { baseConfig } from "./config.js";
import type { ChannelInfo, ClientInfo } from "../shared/types.js";

export type EventCallback = (event: string, data: unknown) => void;

export interface IncomingTextMessage {
  invoker: string;
  invokerId: string;
  invokerUid: string;
  msg: string;
  targetmode: "private" | "channel" | "server";
}

export type TextCommandHook = (msg: IncomingTextMessage) => void | Promise<void>;

class TS3Manager {
  private ts3: TeamSpeak | null = null;
  private connecting = false;
  private listeners = new Set<EventCallback>();
  private textHooks = new Set<TextCommandHook>();
  private botClid: string | null = null;
  private botChannelId: string | null = null;

  async connect(): Promise<TeamSpeak> {
    if (this.ts3) return this.ts3;
    if (this.connecting) {
      while (this.connecting) {
        await new Promise((r) => setTimeout(r, 100));
      }
      if (this.ts3) return this.ts3;
    }

    this.connecting = true;
    try {
      this.ts3 = await TeamSpeak.connect({
        host: baseConfig.host,
        queryport: baseConfig.queryPort,
        serverport: baseConfig.serverPort,
        username: baseConfig.username,
        password: baseConfig.password,
        nickname: baseConfig.nickname,
      });

      const whoami = await this.ts3.whoami();
      this.botClid = String(whoami.clientId);
      this.botChannelId = String(whoami.clientChannelId);

      this.ts3.on("clientconnect", (ev) => {
        this.broadcast("clientconnect", {
          nickname: ev.client.nickname,
          clid: String(ev.client.clid),
        });
      });

      this.ts3.on("clientdisconnect", (ev) => {
        this.broadcast("clientdisconnect", {
          clientId: ev.client?.clid ? String(ev.client.clid) : undefined,
          nickname: ev.client?.nickname,
        });
      });

      this.ts3.on("clientmoved", (ev) => {
        this.broadcast("clientmoved", {
          clid: ev.client?.clid ? String(ev.client.clid) : undefined,
          channelId: ev.channel?.cid ? String(ev.channel.cid) : undefined,
        });
      });

      this.ts3.on("textmessage", (ev) => {
        if (String(ev.invoker.clid) === this.botClid) return;
        const modeMap: Record<number, "private" | "channel" | "server"> = {
          1: "private",
          2: "channel",
          3: "server",
        };
        const payload: IncomingTextMessage = {
          invoker: ev.invoker.nickname,
          invokerId: String(ev.invoker.clid),
          invokerUid: ev.invoker.uniqueIdentifier || "",
          msg: ev.msg,
          targetmode: modeMap[ev.targetmode] || "channel",
        };
        this.broadcast("textmessage", payload);

        // 触发聊天指令钩子（例如 !play / !skip / !come）
        for (const hook of this.textHooks) {
          Promise.resolve(hook(payload)).catch((err) => {
            console.error("[TS3] 指令处理异常:", err);
          });
        }
      });

      await this.ts3.registerEvent("server");
      await this.ts3.registerEvent("channel", "0");
      await this.ts3.registerEvent("textserver");
      await this.ts3.registerEvent("textchannel", "0");
      await this.ts3.registerEvent("textprivate");

      this.ts3.on("close", () => {
        console.log("[TS3] ServerQuery 连接已断开，下次请求时自动重连");
        this.ts3 = null;
      });

      this.ts3.on("error", (err) => {
        console.error("[TS3] ServerQuery 错误:", err.message);
      });

      return this.ts3;
    } finally {
      this.connecting = false;
    }
  }

  addListener(cb: EventCallback) {
    this.listeners.add(cb);
  }

  removeListener(cb: EventCallback) {
    this.listeners.delete(cb);
  }

  addTextHook(hook: TextCommandHook) {
    this.textHooks.add(hook);
  }

  /** 向所有 SSE 客户端广播事件（可供音乐模块复用） */
  broadcast(event: string, data: unknown) {
    for (const cb of this.listeners) {
      try {
        cb(event, data);
      } catch {
        // 忽略已断开的 SSE 监听器
      }
    }
  }

  async getClients(): Promise<ClientInfo[]> {
    const ts3 = await this.connect();
    const clients = await ts3.clientList();
    return clients
      .filter((c: TeamSpeakClient) => c.type === 0)
      .map((c: TeamSpeakClient) => ({
        clid: String(c.clid),
        nickname: c.nickname,
        clientUniqueIdentifier: c.uniqueIdentifier,
        clientDatabaseId: String(c.databaseId),
        channelId: String(c.cid),
        clientInputMuted: c.inputMuted,
        clientOutputMuted: c.outputMuted,
        clientAway: Boolean(c.away),
        clientAwayMessage: c.awayMessage,
        clientCountry: c.country || undefined,
      }));
  }

  async getClientInfo(clid: string): Promise<ClientInfo | null> {
    const ts3 = await this.connect();
    try {
      const client = await ts3.getClientById(clid);
      if (!client) return null;
      const info = (await client.getInfo()) as unknown as Record<string, unknown>;
      return {
        clid: String(client.clid),
        nickname: client.nickname,
        clientUniqueIdentifier: client.uniqueIdentifier,
        clientDatabaseId: String(client.databaseId),
        channelId: String(client.cid),
        connectionClientIp: info.connectionClientIp as string | undefined,
        clientVersion: info.clientVersion as string | undefined,
        clientPlatform: info.clientPlatform as string | undefined,
        clientIdleTime: info.clientIdleTime as number | undefined,
        clientCreated: info.clientCreated as number | undefined,
        clientLastconnected: info.clientLastconnected as number | undefined,
        clientTotalconnections: info.clientTotalconnections as number | undefined,
        clientCountry: client.country || undefined,
        clientInputMuted: client.inputMuted,
        clientOutputMuted: client.outputMuted,
        clientAway: Boolean(client.away),
        clientAwayMessage: client.awayMessage,
      };
    } catch {
      return null;
    }
  }

  async pokeClient(clid: string, msg?: string): Promise<boolean> {
    const ts3 = await this.connect();
    try {
      const client = await ts3.getClientById(clid);
      if (!client) return false;
      await client.poke(msg || baseConfig.pokeMessage);
      return true;
    } catch {
      return false;
    }
  }

  async sendMessage(clid: string, msg: string): Promise<boolean> {
    const ts3 = await this.connect();
    try {
      const client = await ts3.getClientById(clid);
      if (!client) return false;
      await client.message(msg);
      return true;
    } catch {
      return false;
    }
  }

  async sendChannelMessage(msg: string): Promise<boolean> {
    const ts3 = await this.connect();
    try {
      const targetCid = this.botChannelId || "0";
      await ts3.sendTextMessage(targetCid, 2, msg);
      return true;
    } catch {
      return false;
    }
  }

  async sendServerMessage(msg: string): Promise<boolean> {
    const ts3 = await this.connect();
    try {
      await ts3.sendTextMessage("0", 3, msg);
      return true;
    } catch {
      return false;
    }
  }

  /** 将 WebBot 自身跟随移动到目标频道（便于监听该频道内 !play 等聊天指令） */
  async moveSelfToChannel(cid: string): Promise<boolean> {
    const ts3 = await this.connect();
    if (!this.botClid) return false;
    if (this.botChannelId === cid) return true;
    try {
      await ts3.clientMove(this.botClid, cid);
      this.botChannelId = cid;
      return true;
    } catch (err) {
      console.warn(`[TS3] WebBot 跟随移动到频道 ${cid} 失败:`, err);
      return false;
    }
  }

  async getChannels(): Promise<ChannelInfo[]> {
    const ts3 = await this.connect();
    const channels = await ts3.channelList();
    return channels.map((ch) => ({
      cid: String(ch.cid),
      name: ch.name,
    }));
  }

  /** 获取某个客户端当前所在频道 ID */
  async getClientChannelId(clid: string): Promise<string | null> {
    const ts3 = await this.connect();
    try {
      const client = await ts3.getClientById(clid);
      return client ? String(client.cid) : null;
    } catch {
      return null;
    }
  }

  /** 通过 ServerQuery 代改指定昵称客户端的描述（兜底音乐 Bot 缺少 b_client_modify_own_description 权限的情况） */
  async setClientDescriptionByNickname(nickname: string, description: string): Promise<boolean> {
    const ts3 = await this.connect();
    try {
      const clients = await ts3.clientList();
      const target = clients.find((c: TeamSpeakClient) => c.type === 0 && c.nickname === nickname);
      if (!target) return false;
      await target.edit({ clientDescription: description.trim().slice(0, 200) });
      return true;
    } catch {
      return false;
    }
  }
}

export const ts3Manager = new TS3Manager();
