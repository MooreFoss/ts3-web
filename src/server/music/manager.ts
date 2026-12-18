import { baseConfig, getRuntimeSettings, updateStoredSettings } from "../config.js";
import { createInternalStreamToken } from "../auth.js";
import { ts3Manager } from "../ts3.js";
import { audioEngine } from "./engine.js";
import { getLibraryItem } from "./library.js";
import { recordHistory } from "./history.js";
import { liveStreamManager } from "./live-stream.js";
import {
  buildNormalizedStreamUrl,
  getNormalizedStreamSource,
  registerTrackCover,
  resolvePlayableUrl,
} from "./resolvers/index.js";
import type { MusicState, PlayMode, Track } from "../../shared/types.js";

interface ResumeSnapshot {
  track: Track;
  position: number;
  wasPlaying: boolean;
}

/**
 * 全局音乐状态机：
 * - 管理播放队列、循环模式、切歌与进度同步
 * - 支持音效板插播后自动断点续播原歌曲
 * - 支持 VoiceMeeter 推流与队列互斥衔接
 * - 支持召唤换频道 + WebBot 自动跟随 + 无人自动暂停 + 切歌动态改昵称/描述
 */
class MusicManager {
  private botConnected = false;
  private botError: string | undefined;
  private botChannelId: string | undefined;
  private botNickname = baseConfig.audioBot.defaultNickname;

  private status: MusicState["status"] = "idle";
  private currentTrack: Track | null = null;
  private position = 0;
  private duration = 0;
  private volume = baseConfig.audioBot.defaultVolume;
  private playMode: PlayMode = "order";
  private queue: Track[] = [];
  private history: Track[] = [];

  private trackStartedAt = 0;
  private currentNormalized = false;
  private currentSeekOffset = 0;
  private loudnessNormalization = true;
  private sfxState: MusicState["sfx"] = { active: false };
  private sfxResumeSnapshot: ResumeSnapshot | null = null;
  private sfxFallbackTimer: NodeJS.Timeout | null = null;
  private liveResumeSnapshot: ResumeSnapshot | null = null;

  private emptyChannelSince: number | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private idleCheckTimer: NodeJS.Timeout | null = null;
  private advancing = false;

  /** 启动后台状态轮询与无人自动暂停监测 */
  start(): void {
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        this.pollEngine().catch(() => {});
      }, 1500);
    }
    if (!this.idleCheckTimer) {
      this.idleCheckTimer = setInterval(() => {
        this.checkEmptyChannel().catch(() => {});
      }, 10000);
    }
    // 启动后立即同步一次状态与持久化设置
    getRuntimeSettings()
      .then((s) => {
        this.loudnessNormalization = s.loudnessNormalization;
      })
      .catch(() => {});
    this.pollEngine().catch(() => {});
  }

  getState(): MusicState {
    return {
      botConnected: this.botConnected,
      botError: this.botError,
      botChannelId: this.botChannelId,
      botNickname: this.botNickname,
      status: this.status,
      currentTrack: this.currentTrack,
      position: this.position,
      duration: this.duration,
      volume: this.volume,
      playMode: this.playMode,
      queue: this.queue,
      liveStream: liveStreamManager.getState(),
      sfx: this.sfxState,
      loudnessNormalization: this.loudnessNormalization,
      updatedAt: Date.now(),
    };
  }

  broadcastState(): void {
    ts3Manager.broadcast("music_state", this.getState());
  }

  /** 添加歌曲到队列（可选立即插播） */
  async enqueue(track: Track, playNow = false): Promise<MusicState> {
    if (this.status === "live") {
      // 实时推流期间允许先把歌排进队列，但不打断推流
      if (playNow) {
        this.queue.unshift(track);
      } else {
        this.queue.push(track);
      }
      this.broadcastState();
      return this.getState();
    }

    if (playNow) {
      await this.playTrackNow(track, 0);
    } else if (!this.currentTrack && this.status === "idle" && !this.sfxState.active) {
      await this.playTrackNow(track, 0);
    } else {
      this.queue.push(track);
      this.broadcastState();
    }
    return this.getState();
  }

  /** 同步设置里的响度均衡开关（下一首或拖动进度时立即生效） */
  async setLoudnessNormalization(enabled: boolean): Promise<MusicState> {
    this.loudnessNormalization = enabled;
    await updateStoredSettings({ loudnessNormalization: enabled });
    this.broadcastState();
    return this.getState();
  }

  /** 外部更新 settings 后同步内存标志 */
  syncLoudnessSetting(enabled: boolean): void {
    this.loudnessNormalization = enabled;
    this.broadcastState();
  }

  /** 立即播放指定曲目（支持可选断点 seekSec 与是否写入持久播放历史） */
  async playTrackNow(track: Track, seekSec = 0, shouldRecordHistory = true): Promise<void> {
    this.clearSfxTimer();
    this.sfxState = { active: false };
    this.sfxResumeSnapshot = null;

    const { url: playableUrl, normalized } = await resolvePlayableUrl(track, { seekSec });
    await audioEngine.play(playableUrl);

    this.currentNormalized = normalized;
    this.currentSeekOffset = normalized ? Math.max(0, Math.floor(seekSec)) : 0;

    if (!normalized && seekSec > 1) {
      // 非均衡直链模式：等待 TS3AudioBot 缓冲就绪后跳转回断点位置
      setTimeout(() => {
        audioEngine.seek(seekSec).catch(() => {});
      }, 650);
    }

    if (this.currentTrack && this.currentTrack.id !== track.id) {
      this.history.push(this.currentTrack);
      if (this.history.length > 50) this.history.shift();
    }

    this.currentTrack = track;
    this.status = "playing";
    this.position = seekSec;
    this.duration = track.duration || 0;
    this.trackStartedAt = Date.now();
    this.botConnected = true;
    this.botError = undefined;
    this.emptyChannelSince = null;

    if (shouldRecordHistory) {
      recordHistory(track).catch((err) => {
        console.warn("[Music] 写入播放历史失败:", err);
      });
    }

    this.updateBotPresence(track).catch(() => {});
    this.broadcastState();
  }

  /** 播放音效板条目：记录当前歌曲进度 -> 插播音效 -> 音效播完自动续播原歌 */
  async playSfx(itemId: string): Promise<MusicState> {
    if (this.status === "live") {
      throw new Error("当前正在进行 VoiceMeeter 实时推流，请先停止推流再播放音效");
    }

    const item = await getLibraryItem(itemId);
    if (!item) {
      throw new Error("音效文件不存在");
    }

    // 仅在首次进入音效插播时记录原曲断点（连点多个音效保留最初那首歌的断点）
    if (!this.sfxResumeSnapshot && this.currentTrack && (this.status === "playing" || this.status === "paused")) {
      this.sfxResumeSnapshot = {
        track: this.currentTrack,
        position: Math.max(0, Math.floor(this.position)),
        wasPlaying: this.status === "playing",
      };
    }

    this.clearSfxTimer();
    const internalBase = baseConfig.server.internalBaseUrl.replace(/\/+$/, "");
    const token = createInternalStreamToken(`file:${item.id}`);
    const url = `${internalBase}/api/music/files/${encodeURIComponent(item.id)}?token=${encodeURIComponent(token)}`;

    await audioEngine.play(url);
    this.sfxState = {
      active: true,
      itemId: item.id,
      title: item.title,
    };
    this.trackStartedAt = Date.now();
    this.broadcastState();

    // 兜底定时器：即使轮询错过短音效（如 1 秒音效）也能准时恢复原曲
    const fallbackMs = Math.max(1800, Math.round(((item.duration || 2) + 1.2) * 1000));
    this.sfxFallbackTimer = setTimeout(() => {
      this.finishSfxAndResume().catch((err) => {
        console.error("[Music] 音效结束后恢复原曲失败:", err);
      });
    }, fallbackMs);

    return this.getState();
  }

  private clearSfxTimer(): void {
    if (this.sfxFallbackTimer) {
      clearTimeout(this.sfxFallbackTimer);
      this.sfxFallbackTimer = null;
    }
  }

  private async finishSfxAndResume(): Promise<void> {
    if (!this.sfxState.active) return;
    this.clearSfxTimer();
    const snapshot = this.sfxResumeSnapshot;
    this.sfxState = { active: false };
    this.sfxResumeSnapshot = null;

    if (snapshot) {
      try {
        await this.playTrackNow(snapshot.track, snapshot.position, false);
        if (!snapshot.wasPlaying) {
          setTimeout(() => {
            this.pause().catch(() => {});
          }, 800);
        }
        return;
      } catch (err) {
        console.warn("[Music] 恢复原曲失败:", err);
      }
    }

    if (!this.currentTrack) {
      this.status = "idle";
      this.position = 0;
      this.duration = 0;
    }
    this.broadcastState();
  }

  async pause(): Promise<MusicState> {
    if (this.status === "live") {
      throw new Error("实时推流模式请使用静音或停止推流按钮");
    }
    await audioEngine.pause();
    if (this.currentTrack) {
      this.status = "paused";
    }
    this.broadcastState();
    return this.getState();
  }

  async resume(): Promise<MusicState> {
    if (this.status === "live") return this.getState();
    if (this.status === "paused" && this.currentTrack) {
      await audioEngine.resume();
      this.status = "playing";
      this.trackStartedAt = Date.now();
      this.emptyChannelSince = null;
      this.broadcastState();
      return this.getState();
    }
    if (!this.currentTrack && this.queue.length > 0) {
      await this.playNext(true);
    }
    return this.getState();
  }

  async stop(): Promise<MusicState> {
    this.clearSfxTimer();
    this.sfxState = { active: false };
    this.sfxResumeSnapshot = null;
    this.liveResumeSnapshot = null;

    if (this.status === "live") {
      liveStreamManager.stopSession();
    }
    await audioEngine.stop();
    this.currentTrack = null;
    this.status = "idle";
    this.position = 0;
    this.duration = 0;
    this.currentNormalized = false;
    this.currentSeekOffset = 0;
    this.emptyChannelSince = null;

    this.resetBotPresence().catch(() => {});
    this.broadcastState();
    return this.getState();
  }

  async skip(): Promise<MusicState> {
    if (this.status === "live") {
      throw new Error("实时推流中无法切歌，请先停止推流");
    }
    await this.playNext(true);
    return this.getState();
  }

  async seek(seconds: number): Promise<MusicState> {
    if (this.status === "live" || !this.currentTrack) return this.getState();
    const target = Math.max(0, Math.floor(seconds));

    if (this.currentNormalized) {
      // 响度均衡流为实时 FFmpeg Ogg 流，通过带 -ss 的内网流地址实现精准无卡顿 Seek
      const cached = getNormalizedStreamSource(this.currentTrack.id);
      if (cached) {
        await audioEngine.play(buildNormalizedStreamUrl(this.currentTrack.id, target));
        this.currentSeekOffset = target;
        this.position = target;
        this.trackStartedAt = Date.now();
        this.status = "playing";
        this.broadcastState();
        return this.getState();
      }
      await this.playTrackNow(this.currentTrack, target, false);
      return this.getState();
    }

    await audioEngine.seek(target);
    this.position = target;
    this.broadcastState();
    return this.getState();
  }

  async setVolume(volume: number): Promise<MusicState> {
    const clamped = Math.max(0, Math.min(100, Math.round(volume)));
    await audioEngine.setVolume(clamped);
    this.volume = clamped;
    this.broadcastState();
    return this.getState();
  }

  setPlayMode(mode: PlayMode): MusicState {
    this.playMode = mode;
    this.broadcastState();
    return this.getState();
  }

  removeFromQueue(trackId: string): MusicState {
    this.queue = this.queue.filter((t) => t.id !== trackId);
    this.broadcastState();
    return this.getState();
  }

  moveInQueue(trackId: string, action: "top" | "up" | "down"): MusicState {
    const idx = this.queue.findIndex((t) => t.id === trackId);
    if (idx === -1) return this.getState();
    const [item] = this.queue.splice(idx, 1);
    if (action === "top") {
      this.queue.unshift(item);
    } else if (action === "up") {
      this.queue.splice(Math.max(0, idx - 1), 0, item);
    } else {
      this.queue.splice(Math.min(this.queue.length, idx + 1), 0, item);
    }
    this.broadcastState();
    return this.getState();
  }

  clearQueue(): MusicState {
    this.queue = [];
    this.broadcastState();
    return this.getState();
  }

  /** 召唤音乐 Bot 到指定频道，同时自动让 WebBot 跟随移动过去（便于监听该频道 !play 指令） */
  async moveToChannel(channelId: string): Promise<MusicState> {
    await audioEngine.moveToChannel(channelId);
    this.botChannelId = String(channelId);
    this.emptyChannelSince = null;
    // WebBot 后台跟随，不阻断主流程
    ts3Manager.moveSelfToChannel(String(channelId)).catch(() => {});
    this.broadcastState();
    return this.getState();
  }

  /** VoiceMeeter 推流开始：保存当前队列断点并接管 Bot 音频通道 */
  async enterLiveMode(streamUrl: string, deviceLabel: string, streamer: string): Promise<void> {
    this.clearSfxTimer();
    this.sfxState = { active: false };
    this.sfxResumeSnapshot = null;

    if (this.currentTrack && (this.status === "playing" || this.status === "paused")) {
      this.liveResumeSnapshot = {
        track: this.currentTrack,
        position: Math.max(0, Math.floor(this.position)),
        wasPlaying: this.status === "playing",
      };
    }

    await audioEngine.play(streamUrl);
    this.status = "live";
    this.trackStartedAt = Date.now();
    this.botConnected = true;
    this.botError = undefined;

    await audioEngine.setBotName(`🎙️ ${deviceLabel}`);
    this.syncBotNickname(`🎙️ ${deviceLabel}`);
    const desc = `🎙️ 实时推流中 | 设备: ${deviceLabel} | 推流人: ${streamer}`;
    const descOk = await audioEngine.setBotDescription(desc);
    if (!descOk) {
      ts3Manager.setClientDescriptionByNickname(this.botNickname, desc).catch(() => {});
    }
    audioEngine.clearBotAvatar().catch(() => {});
    this.broadcastState();
  }

  /** VoiceMeeter 推流结束：停止实时流，按需恢复之前的点歌队列 */
  async exitLiveMode(resumeQueue = false): Promise<void> {
    const snap = this.liveResumeSnapshot;
    this.liveResumeSnapshot = null;

    if (this.status !== "live") {
      this.broadcastState();
      return;
    }

    await audioEngine.stop().catch(() => {});
    this.status = "idle";

    if (resumeQueue && snap) {
      try {
        await this.playTrackNow(snap.track, snap.position, false);
        return;
      } catch {
        // 恢复失败则回退到空闲状态
      }
    } else if (snap) {
      // 保留原曲信息处于暂停状态，用户可点播放按钮一键继续
      this.currentTrack = snap.track;
      this.position = snap.position;
      this.duration = snap.track.duration;
      this.status = "paused";
      this.broadcastState();
      return;
    }

    this.currentTrack = null;
    this.position = 0;
    this.duration = 0;
    this.resetBotPresence().catch(() => {});
    this.broadcastState();
  }

  /** 按循环模式切下一首 */
  private async playNext(manualSkip: boolean): Promise<void> {
    if (this.advancing) return;
    this.advancing = true;
    try {
      const prev = this.currentTrack;

      if (!manualSkip && this.playMode === "repeat-one" && prev) {
        await this.playTrackNow(prev, 0);
        return;
      }

      if (this.playMode === "repeat-all" && prev) {
        this.queue.push(prev);
      }

      if (this.queue.length === 0) {
        await audioEngine.stop().catch(() => {});
        this.currentTrack = null;
        this.status = "idle";
        this.position = 0;
        this.duration = 0;
        this.resetBotPresence().catch(() => {});
        this.broadcastState();
        return;
      }

      let nextIndex = 0;
      if (this.playMode === "shuffle" && this.queue.length > 1) {
        nextIndex = Math.floor(Math.random() * this.queue.length);
      }
      const [nextTrack] = this.queue.splice(nextIndex, 1);

      try {
        await this.playTrackNow(nextTrack, 0);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[Music] 播放「${nextTrack.title}」失败:`, msg);
        ts3Manager.broadcast("music_notice", {
          level: "error",
          message: `跳过无法播放的曲目「${nextTrack.title}」: ${msg}`,
        });
        this.currentTrack = null;
        this.status = "idle";
        this.broadcastState();
        // 自动尝试队列中的下一首
        if (this.queue.length > 0) {
          this.advancing = false;
          await this.playNext(true);
        }
      }
    } finally {
      this.advancing = false;
    }
  }

  private syncBotNickname(name: string): void {
    let trimmed = "";
    for (const ch of name.trim()) {
      if (Buffer.byteLength(trimmed + ch, "utf8") > 30) break;
      trimmed += ch;
    }
    if (trimmed.trim()) this.botNickname = trimmed.trim();
  }

  private async updateBotPresence(track: Track): Promise<void> {
    const sourceLabel: Record<Track["source"], string> = {
      netease: "网易云音乐",
      qqmusic: "QQ音乐",
      bilibili: "哔哩哔哩",
      url: "网络直链",
      local: "本地曲库",
    };
    const nextNick = `🎵 ${track.title}`;
    await audioEngine.setBotName(nextNick);
    this.syncBotNickname(nextNick);

    const desc = `🎵 正在播放: ${track.title} - ${track.artist} | 来源: ${sourceLabel[track.source]} | 点歌: ${track.requestedBy}`;
    const descOk = await audioEngine.setBotDescription(desc);
    if (!descOk) {
      await ts3Manager.setClientDescriptionByNickname(this.botNickname, desc).catch(() => {});
    }

    const coverProxyUrl = registerTrackCover(track);
    if (coverProxyUrl) {
      await audioEngine.setBotAvatar(coverProxyUrl);
    } else {
      await audioEngine.clearBotAvatar();
    }
  }

  private async resetBotPresence(): Promise<void> {
    const settings = await getRuntimeSettings();
    await audioEngine.setBotName(settings.defaultNickname);
    this.syncBotNickname(settings.defaultNickname);

    const desc = "空闲中 · 在频道输入 !play <歌名/链接> 点歌，!help 查看全部指令";
    const descOk = await audioEngine.setBotDescription(desc);
    if (!descOk) {
      await ts3Manager.setClientDescriptionByNickname(this.botNickname, desc).catch(() => {});
    }
    await audioEngine.clearBotAvatar();
  }

  /** 定时与 TS3AudioBot 同步状态、进度及自然切歌检测 */
  private async pollEngine(): Promise<void> {
    const prevConnected = this.botConnected;
    const prevChannel = this.botChannelId;
    const prevPos = Math.floor(this.position);

    const botInfo = await audioEngine.getBotInfo();
    this.botConnected = botInfo.connected;
    this.botError = botInfo.error;
    if (botInfo.channelId) this.botChannelId = botInfo.channelId;
    if (botInfo.nickname) this.botNickname = botInfo.nickname;

    if (!botInfo.connected) {
      if (prevConnected !== this.botConnected) {
        this.broadcastState();
      }
      return;
    }

    const song = await audioEngine.getSongStatus();
    if (!song) return;

    const elapsedMs = Date.now() - this.trackStartedAt;

    // 音效插播自然结束检测
    if (this.sfxState.active) {
      if (elapsedMs > 1200 && !song.playing && !song.paused) {
        await this.finishSfxAndResume();
      }
      return;
    }

    if (this.status === "live") {
      if (prevConnected !== this.botConnected || prevChannel !== this.botChannelId) {
        this.broadcastState();
      }
      return;
    }

    if (this.status === "playing") {
      if (song.playing) {
        this.position = this.currentSeekOffset + song.position;
        if (!this.currentNormalized && song.duration > 0) this.duration = song.duration;
      } else if (song.paused && elapsedMs > 3000) {
        this.status = "paused";
        this.broadcastState();
        return;
      } else if (!song.playing && !song.paused && elapsedMs > 3500) {
        // 当前歌曲自然播完，自动切下一首
        await this.playNext(false);
        return;
      }
    }

    // 仅在状态/频道有变化或进度步进 >= 2 秒时广播，节省带宽
    if (
      prevConnected !== this.botConnected ||
      prevChannel !== this.botChannelId ||
      Math.abs(Math.floor(this.position) - prevPos) >= 2
    ) {
      this.broadcastState();
    }
  }

  /** 监测音乐 Bot 所在频道是否已无真人，超过阈值自动暂停 */
  private async checkEmptyChannel(): Promise<void> {
    if (this.status !== "playing" || !this.botChannelId) {
      this.emptyChannelSince = null;
      return;
    }

    const { autoPauseIdleSeconds } = await getRuntimeSettings();
    if (!autoPauseIdleSeconds || autoPauseIdleSeconds <= 0) {
      this.emptyChannelSince = null;
      return;
    }

    try {
      const clients = await ts3Manager.getClients();
      // 排除音乐 Bot 自身（按昵称匹配）
      const listeners = clients.filter(
        (c) => c.channelId === this.botChannelId && c.nickname !== this.botNickname
      );

      if (listeners.length === 0) {
        if (!this.emptyChannelSince) {
          this.emptyChannelSince = Date.now();
        } else if (Date.now() - this.emptyChannelSince >= autoPauseIdleSeconds * 1000) {
          await this.pause();
          this.emptyChannelSince = null;
          ts3Manager.broadcast("music_notice", {
            level: "info",
            message: `频道已连续 ${autoPauseIdleSeconds} 秒无人，音乐已自动暂停`,
          });
        }
      } else {
        this.emptyChannelSince = null;
      }
    } catch {
      // 忽略临时 ServerQuery 查询失败
    }
  }
}

export const musicManager = new MusicManager();
