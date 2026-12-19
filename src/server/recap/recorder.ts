import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { OpusDecoder, type OpusDecodedAudio } from "opus-decoder";
import {
  Client,
  generateIdentity,
  type Identity,
  parseIdentity,
  subscribeAllChannels,
} from "@honeybbq/teamspeak/client";
import {
  asChannelID,
  asClientID,
  Codec,
  moveClient,
  sendChannelMessage,
  updateClient,
} from "@honeybbq/teamspeak";
import type {
  RecapCachedAudioBatch,
  RecapInteractionPair,
  RecapLiveStatus,
  RecapSessionDetail,
  RecapSongMark,
  RecapSpeakerStat,
  RecapTimelinePoint,
  RecapUtterance,
} from "../../shared/types.js";
import { baseConfig, getRuntimeSettings } from "../config.js";
import { ts3Manager } from "../ts3.js";
import { musicManager } from "../music/manager.js";
import { listHistory } from "../music/history.js";
import {
  encodeCompactBatchSlice,
  encodePcmToArchiveAudio,
  getAudioBatchMaxSec,
  planTailCompactAudioBatches,
  readCompactBatchPcmFromFile,
  RECORDER_SAMPLE_RATE,
  type CompactAudioBatchPlan,
} from "./audio-utils.js";
import {
  analyzeCompactAudioBatch,
  analyzeRecapSession,
  buildPrevBatchContext,
} from "./analyzer.js";
import {
  computeGamingDayKey,
  getSessionDir,
  getSessionLiveCachePath,
  getSessionLiveCheckpointPath,
  RECAP_BOT_IDENTITY_FILE,
  saveRecapSession,
  writeJsonAtomic,
  type LiveRecordingCheckpoint,
} from "./storage.js";
import {
  formatClockInTimeZone,
  isIgnoredRecapSpeaker,
  isLikelyValidOpusFrame,
} from "./utils.js";

/** 20ms @ 16kHz = 320 samples */
const TICK_MS = 20;
const SAMPLES_PER_TICK = (RECORDER_SAMPLE_RATE * TICK_MS) / 1000; // 320
const BYTES_PER_TICK = SAMPLES_PER_TICK * 2; // 640
const TIMELINE_BUCKET_SEC = 5;
const UTTERANCE_SILENCE_MS = 900;
const UTTERANCE_MAX_SEC = 25;
const UTTERANCE_MIN_SEC = 0.45;
const CLIPPING_THRESHOLD_DB = -1.8;
const SPEECH_ACTIVE_THRESHOLD_DB = -52;

interface SpeakerDecoderEntry {
  codec: number;
  channels: number;
  decoder: OpusDecoder<16000>;
  ready: boolean;
  freed: boolean;
  pendingFrames: Uint8Array[];
}

interface ActiveUtteranceState {
  id: string;
  speaker: string;
  uid?: string;
  startTick: number;
  lastActiveTick: number;
  energySum: number;
  sampleCount: number;
  peakAbs: number;
  isClipping: boolean;
  isOverlap: boolean;
}

interface SpeakerAccumulator {
  speaker: string;
  uid?: string;
  activeTicks: number;
  utteranceCount: number;
  energySum: number;
  sampleCount: number;
  peakAbs: number;
  clippingCount: number;
  overlapTicks: number;
}

interface TimelineBucket {
  bucketIndex: number;
  energySum: number;
  sampleCount: number;
  peakAbs: number;
  maxActiveCount: number;
  speakers: Set<string>;
}

interface ActiveRecording {
  sessionId: string;
  dayKey: string;
  channelId: string;
  channelName: string;
  botNickname: string;
  startedBy: string;
  startedAt: number;
  sessionDir: string;
  pcmPath: string;
  pcmStream: fs.WriteStream;
  client: Client;
  decoders: Map<number, SpeakerDecoderEntry>;
  /** 每个 clientID 待混音的 16kHz Int16 样本队列 */
  sampleQueues: Map<number, number[]>;
  /** 每个 clientID 对应的可读昵称与 UID 缓存 */
  clientMeta: Map<number, { nickname: string; uid?: string }>;
  /** 已知音乐 Bot / 旁听记录员 UID 集合（即使切歌动态改名也能 100% 过滤） */
  ignoredUids: Set<string>;
  /** 按昵称聚合的声学统计 */
  speakers: Map<string, SpeakerAccumulator>;
  /** 每个说话人当前未封口的说话段 */
  activeUtterances: Map<string, ActiveUtteranceState>;
  /** 已封口的全部说话段 */
  utterances: RecapUtterance[];
  /** 单调递增说话段序号，杜绝丢弃短杂音后 ID 重复 */
  nextUtteranceSeq: number;
  /** 最近一次封口的说话人与时间，用于统计接话 CP 关系 */
  lastFinishedUtterance: { speaker: string; endMs: number } | null;
  interactions: Map<string, { from: string; to: string; replyCount: number; totalGapMs: number }>;
  /** 5 秒粒度分贝心电图桶 */
  timelineBuckets: Map<number, TimelineBucket>;
  totalTicks: number;
  currentDb: number;
  peakDb: number;
  activeSpeakersNow: string[];
  /** 空频道检测时间戳 */
  emptySinceMs: number | null;
  mixStartPerfMs: number;
  mixTimer: ReturnType<typeof setInterval> | null;
  idleTimer: ReturnType<typeof setInterval> | null;
  liveAiTimer: ReturnType<typeof setInterval> | null;
  checkpointTimer: ReturnType<typeof setInterval> | null;
  pcmWriteFailed: string | null;
  /** 随录随处理：每累积满单批纯人声（默认 8 分钟）即后台流式听音，停录自动收尾 */
  liveAiEnabled: boolean;
  liveAiPaused: boolean;
  liveAiBaseUrl: string;
  liveAiApiKey: string;
  liveAiModel: string;
  liveAiCustomGlossary: string;
  liveBatchTargetSec: number;
  /** 已随录提交的不可变批次计划（停录后只规划未提交尾部，彻底杜绝错批） */
  liveCommittedPlans: CompactAudioBatchPlan[];
  liveCompletedBatches: Map<number, RecapCachedAudioBatch>;
  liveInFlightBatches: Map<number, Promise<RecapCachedAudioBatch | null>>;
  liveFailedBatches: Map<number, string>;
  liveDispatchedIndices: Set<number>;
  /** 仅包裹纯 PCM 文件读取阶段，不让 FFmpeg 压缩阻塞 stop() */
  livePcmReadPromises: Set<Promise<unknown>>;
  liveQueuedSpeechSec: number;
  liveAiLastError: string | null;
  statusBroadcastAt: number;
  closed: boolean;
}

function formatLiveClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function linearToDb(amp: number): number {
  if (amp <= 1e-6) return -90;
  const db = 20 * Math.log10(amp);
  return Math.max(-90, Math.min(0, Number(db.toFixed(1))));
}

/** 软限幅，防止多人大喊叠麦时 Int16 溢出爆破 */
function softClipInt16(sum: number): number {
  const limit = 28000;
  if (sum > limit) {
    const excess = (sum - limit) / 16000;
    return Math.min(32767, Math.round(limit + 4767 * Math.tanh(excess)));
  }
  if (sum < -limit) {
    const excess = (-sum - limit) / 16000;
    return Math.max(-32768, -Math.round(limit + 4767 * Math.tanh(excess)));
  }
  return Math.round(sum);
}

/** 加载或生成持久化的旁听记录 Bot TS3 Identity */
async function loadOrCreateBotIdentity(): Promise<Identity> {
  if (fs.existsSync(RECAP_BOT_IDENTITY_FILE)) {
    try {
      const exported = (await fs.promises.readFile(RECAP_BOT_IDENTITY_FILE, "utf-8")).trim();
      if (exported) return parseIdentity(exported);
    } catch {
      // 文件异常时重新生成
    }
  }
  const identity = await generateIdentity(8);
  await fs.promises.mkdir(path.dirname(RECAP_BOT_IDENTITY_FILE), { recursive: true });
  await fs.promises.writeFile(RECAP_BOT_IDENTITY_FILE, identity.export(), "utf-8");
  return identity;
}

/** 按 TS3 30 字节 UTF-8 上限安全截断昵称 */
function clampTs3Nickname(name: string): string {
  const clean = name.trim() || "AI记录员";
  let out = "";
  for (const ch of clean) {
    if (Buffer.byteLength(out + ch, "utf8") > 30) break;
    out += ch;
  }
  return out || "AI记录员";
}

/** 将 opus-decoder 直接解出的 16kHz Float32 多声道帧转为单声道 Int16 样本数组 */
function decodedFloat32ToMonoInt16(decoded: OpusDecodedAudio<16000>): number[] {
  const { channelData, samplesDecoded } = decoded;
  if (!samplesDecoded || channelData.length === 0) return [];
  const ch0 = channelData[0];
  const ch1 = channelData.length >= 2 ? channelData[1] : null;
  const count = Math.min(samplesDecoded, ch0.length, ch1 ? ch1.length : samplesDecoded);
  const out: number[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const f = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
    const clamped = f > 1 ? 1 : f < -1 ? -1 : f;
    out[i] = Math.round(clamped * 32767);
  }
  return out;
}

class RecapRecorderManager {
  private active: ActiveRecording | null = null;
  private starting = false;
  private stopping = false;
  private lastError: string | null = null;

  /** 获取当前录制器状态（含 AI 配置是否就绪） */
  async getStatus(): Promise<RecapLiveStatus> {
    const settings = await getRuntimeSettings();
    const aiConfigured = Boolean(settings.recapAiBaseUrl && settings.recapAiApiKey);

    if (!this.active) {
      return {
        recording: false,
        starting: this.starting,
        stopping: this.stopping,
        sessionId: null,
        channelId: null,
        channelName: null,
        botNickname: settings.recapBotNickname,
        startedAt: null,
        startedBy: null,
        elapsedSec: 0,
        activeSpeakers: [],
        utteranceCount: 0,
        currentDb: -90,
        peakDb: -90,
        aiConfigured,
        aiAudioModel: settings.recapAiAudioModel,
        aiSummaryModel: settings.recapAiSummaryModel,
        liveAiEnabled: aiConfigured,
        liveAiPaused: false,
        liveProcessedBatches: 0,
        liveInFlightBatches: 0,
        liveFailedBatches: 0,
        liveQueuedSpeechSec: 0,
        liveBatchTargetSec: getAudioBatchMaxSec(),
        liveDraftSummaries: [],
        liveAiLastError: null,
        error: this.lastError,
      };
    }

    const elapsedSec = Math.floor((Date.now() - this.active.startedAt) / 1000);
    const liveDraftSummaries = Array.from(this.active.liveCompletedBatches.values())
      .filter((b) => Boolean(b.batchSummary))
      .sort((a, b) => a.batchIndex - b.batchIndex)
      .map((b) => ({
        batchIndex: b.batchIndex,
        timeRange: `${formatLiveClock(b.windowStartSec ?? 0)} - ${formatLiveClock(
          b.windowEndSec ?? b.windowStartSec ?? 0
        )}`,
        summary: b.batchSummary || "",
      }));

    return {
      recording: true,
      starting: false,
      stopping: this.stopping,
      sessionId: this.active.sessionId,
      channelId: this.active.channelId,
      channelName: this.active.channelName,
      botNickname: this.active.botNickname,
      startedAt: this.active.startedAt,
      startedBy: this.active.startedBy,
      elapsedSec,
      activeSpeakers: [...this.active.activeSpeakersNow],
      utteranceCount: this.active.utterances.length + this.active.activeUtterances.size,
      currentDb: this.active.currentDb,
      peakDb: this.active.peakDb,
      aiConfigured,
      aiAudioModel: settings.recapAiAudioModel,
      aiSummaryModel: settings.recapAiSummaryModel,
      liveAiEnabled: this.active.liveAiEnabled,
      liveAiPaused: this.active.liveAiPaused,
      liveProcessedBatches: this.active.liveCompletedBatches.size,
      liveInFlightBatches: this.active.liveInFlightBatches.size,
      liveFailedBatches: this.active.liveFailedBatches.size,
      liveQueuedSpeechSec: Number(this.active.liveQueuedSpeechSec.toFixed(1)),
      liveBatchTargetSec: this.active.liveBatchTargetSec,
      liveDraftSummaries,
      liveAiLastError: this.active.liveAiLastError,
      error: this.active.pcmWriteFailed,
    };
  }

  private async broadcastStatus() {
    const status = await this.getStatus();
    ts3Manager.broadcast("recap_status", status);
  }

  /** 判断某个客户端是否为需要忽略的音乐 Bot 或自己（仅凭确切 Bot 身份记入 ignoredUids，绝不因普通用户带 Emoji 误杀） */
  private isIgnoredBot(
    nickname: string,
    clid: number,
    selfClid: number,
    uid?: string,
    ignoredUids?: Set<string>
  ): boolean {
    if (clid === selfClid) return true;
    const ignored = isIgnoredRecapSpeaker(nickname, {
      uid,
      ignoredUids,
      musicBotNickname: musicManager.getState().botNickname,
      knownMusicBotNicknames: musicManager.getKnownBotNicknames(),
      defaultMusicNickname: baseConfig.audioBot.defaultNickname,
      recapBotNickname: this.active?.botNickname,
      allowLegacyMusicPrefix: false,
    });
    if (ignored && uid && ignoredUids) {
      ignoredUids.add(uid);
    }
    return ignored;
  }

  /** 手动开启一场旁听录制 */
  async start(options: {
    channelId?: string;
    channelPassword?: string;
    startedBy: string;
    liveAi?: boolean;
  }): Promise<RecapLiveStatus> {
    if (this.active) {
      throw new Error("当前已有正在进行的录制，请先停止当前场次");
    }
    if (this.starting || this.stopping) {
      throw new Error("录制器正在切换状态，请稍候");
    }

    this.starting = true;
    this.lastError = null;
    await this.broadcastStatus();

    let client: Client | null = null;
    let pcmStream: fs.WriteStream | null = null;

    try {
      const settings = await getRuntimeSettings();
      const botNickname = clampTs3Nickname(settings.recapBotNickname || "🎙 AI记录员");
      const identity = await loadOrCreateBotIdentity();
      const address = `${baseConfig.host}:${baseConfig.serverPort}`;

      client = new Client(identity, address, botNickname, {
        serverPassword: baseConfig.serverPassword || undefined,
      });

      await client.connect({ signal: AbortSignal.timeout(15_000) });
      await client.view.whenReady();

      if (options.channelId && options.channelId !== String(client.channelID)) {
        await moveClient(
          client,
          client.clientID,
          asChannelID(BigInt(options.channelId)),
          options.channelPassword ? { password: options.channelPassword } : undefined
        );
      }

      // 只收不发：麦克风静音，耳机保持开启以接收语音帧
      await updateClient(client, {
        hasInputHardware: false,
        hasOutputHardware: true,
        isInputMuted: true,
        isOutputMuted: false,
      }).catch(() => {});

      await subscribeAllChannels(client).catch(() => {});

      const actualChannelId = String(client.channelID);
      const ch = client.view.channel(asChannelID(BigInt(actualChannelId)));
      const channelName = ch?.name || `频道 #${actualChannelId}`;

      const aiConfigured = Boolean(settings.recapAiBaseUrl && settings.recapAiApiKey);
      const liveAiEnabled = aiConfigured && options.liveAi !== false;
      const liveBatchTargetSec = getAudioBatchMaxSec();

      // 进频道做一次简短透明提示（隐私友好，明确是否开启实时 AI 听音）
      await sendChannelMessage(
        client,
        liveAiEnabled
          ? "🎙 本场开黑记录已开启（本地录音 + 实时 AI 听音，生成网页开黑日报）"
          : "🎙 本场开黑记录已开启（仅本地录音，稍后可手动生成网页开黑日报）"
      ).catch(() => {});

      const startedAt = Date.now();
      const sessionId = `recap-${startedAt}-${crypto.randomBytes(3).toString("hex")}`;
      const dayKey = computeGamingDayKey(startedAt);
      const sessionDir = getSessionDir(sessionId);
      await fs.promises.mkdir(sessionDir, { recursive: true });

      const pcmPath = path.join(sessionDir, "recording.pcm");
      pcmStream = fs.createWriteStream(pcmPath);

      const rec: ActiveRecording = {
        sessionId,
        dayKey,
        channelId: actualChannelId,
        channelName,
        botNickname,
        startedBy: options.startedBy,
        startedAt,
        sessionDir,
        pcmPath,
        pcmStream,
        client,
        decoders: new Map(),
        sampleQueues: new Map(),
        clientMeta: new Map(),
        ignoredUids: new Set(),
        speakers: new Map(),
        activeUtterances: new Map(),
        utterances: [],
        nextUtteranceSeq: 1,
        lastFinishedUtterance: null,
        interactions: new Map(),
        timelineBuckets: new Map(),
        totalTicks: 0,
        currentDb: -90,
        peakDb: -90,
        activeSpeakersNow: [],
        emptySinceMs: null,
        mixStartPerfMs: performance.now(),
        mixTimer: null,
        idleTimer: null,
        liveAiTimer: null,
        checkpointTimer: null,
        pcmWriteFailed: null,
        liveAiEnabled,
        liveAiPaused: false,
        liveAiBaseUrl: settings.recapAiBaseUrl || "",
        liveAiApiKey: settings.recapAiApiKey || "",
        liveAiModel: settings.recapAiAudioModel || "gpt-6.3-astra",
        liveAiCustomGlossary: settings.recapCustomGlossary || "",
        liveBatchTargetSec,
        liveCommittedPlans: [],
        liveCompletedBatches: new Map(),
        liveInFlightBatches: new Map(),
        liveFailedBatches: new Map(),
        liveDispatchedIndices: new Set(),
        livePcmReadPromises: new Set(),
        liveQueuedSpeechSec: 0,
        liveAiLastError: null,
        statusBroadcastAt: 0,
        closed: false,
      };

      pcmStream.on("error", (streamErr) => {
        const msg = streamErr instanceof Error ? streamErr.message : String(streamErr);
        rec.pcmWriteFailed = `录音写盘异常: ${msg}`;
        console.error(`[Recap] PCM 写入失败 (${sessionId}):`, streamErr);
        this.broadcastStatus().catch(() => {});
      });

      // 预扫描频道成员，提前登记音乐 Bot 的 UID（防止其切歌改名后绕过昵称过滤）
      try {
        const existingMembers = client.view.clientsIn(asChannelID(BigInt(actualChannelId)));
        for (const m of existingMembers) {
          const mUid = m.uid ? String(m.uid) : undefined;
          if (this.isIgnoredBot(m.nickname, m.id, client.clientID, mUid, rec.ignoredUids)) {
            if (mUid) rec.ignoredUids.add(mUid);
          }
        }
      } catch {
        // ignore
      }

      this.active = rec;
      this.bindRecorderEvents(rec);
      this.startMixingLoop(rec);
      this.startIdleWatchdog(rec);
      this.startCheckpointLoop(rec);
      if (rec.liveAiEnabled) {
        this.startLiveBatchScheduler(rec);
      }

      console.log(
        `[Recap] 已开启录制 ${sessionId} | 频道: ${channelName} (${actualChannelId}) | 随录随处理: ${liveAiEnabled ? `开 (每 ${liveBatchTargetSec}s 批)` : "关"} | 发起人: ${options.startedBy}`
      );
      return await this.getStatus();
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      if (pcmStream) {
        try {
          pcmStream.end();
        } catch {
          // ignore
        }
      }
      if (client) {
        await client.disconnect().catch(() => {});
      }
      throw err;
    } finally {
      this.starting = false;
      await this.broadcastStatus();
    }
  }

  /** 绑定 TS3 语音帧接收与断线事件 */
  private bindRecorderEvents(rec: ActiveRecording) {
    const { client } = rec;

    client.on("voiceData", (v) => {
      if (rec.closed) return;
      if (v.clientID === client.clientID) return;

      // 查找说话人昵称并过滤音乐 Bot
      let meta = rec.clientMeta.get(v.clientID);
      const viewEntry = client.view.client(asClientID(v.clientID));
      if (viewEntry?.nickname) {
        meta = { nickname: viewEntry.nickname, uid: viewEntry.uid ? String(viewEntry.uid) : undefined };
        rec.clientMeta.set(v.clientID, meta);
      } else if (!meta) {
        meta = { nickname: `成员#${v.clientID}` };
        rec.clientMeta.set(v.clientID, meta);
      }

      if (this.isIgnoredBot(meta.nickname, v.clientID, client.clientID, meta.uid, rec.ignoredUids)) {
        return;
      }

      // 空帧或非标准 Opus 停麦/控制短帧直接跳过，彻底消除 libopus -4 OPUS_INVALID_PACKET 刷屏
      if (!v.data || !isLikelyValidOpusFrame(v.data)) return;

      // 仅解码 Opus Voice (4) 与 Opus Music (5)
      if (v.codec !== Codec.OpusVoice && v.codec !== Codec.OpusMusic) return;

      const channels = v.codec === Codec.OpusMusic ? 2 : 1;
      const frame = new Uint8Array(v.data.buffer, v.data.byteOffset, v.data.byteLength).slice();

      const enqueueDecoded = (clientId: number, decoded: OpusDecodedAudio<16000>) => {
        if (rec.closed || decoded.samplesDecoded <= 0) return;
        const samples16k = decodedFloat32ToMonoInt16(decoded);
        if (samples16k.length === 0) return;
        let q = rec.sampleQueues.get(clientId);
        if (!q) {
          q = [];
          rec.sampleQueues.set(clientId, q);
        }
        // 队列上限 400ms (6400 samples) 防止网络突发堆积造成时间错位
        if (q.length > SAMPLES_PER_TICK * 20) {
          q.splice(0, q.length - SAMPLES_PER_TICK * 8);
        }
        for (let i = 0; i < samples16k.length; i++) {
          q.push(samples16k[i]);
        }
      };

      let decEntry = rec.decoders.get(v.clientID);
      if (!decEntry || decEntry.codec !== v.codec) {
        if (decEntry) {
          decEntry.freed = true;
          decEntry.pendingFrames.length = 0;
          if (decEntry.ready) {
            try {
              decEntry.decoder.free();
            } catch {
              // ignore
            }
          }
        }
        try {
          const decoder = new OpusDecoder({ sampleRate: 16000, channels });
          const created: SpeakerDecoderEntry = {
            codec: v.codec,
            channels,
            decoder,
            ready: false,
            freed: false,
            pendingFrames: [frame],
          };
          rec.decoders.set(v.clientID, created);
          decoder.ready
            .then(() => {
              if (rec.closed || created.freed) {
                try {
                  decoder.free();
                } catch {
                  // ignore
                }
                return;
              }
              created.ready = true;
              const buffered = created.pendingFrames.splice(0);
              for (const pkt of buffered) {
                try {
                  enqueueDecoded(v.clientID, decoder.decodeFrame(pkt));
                } catch {
                  // 忽略单个损坏/异常 Opus 包
                }
              }
            })
            .catch((initErr) => {
              console.warn(`[Recap] 初始化 Opus 解码器失败 (clid=${v.clientID}):`, initErr);
              created.freed = true;
              if (rec.decoders.get(v.clientID) === created) {
                rec.decoders.delete(v.clientID);
              }
            });
        } catch (createErr) {
          console.warn(`[Recap] 创建 Opus 解码器异常 (clid=${v.clientID}):`, createErr);
        }
        return;
      }

      if (!decEntry.ready) {
        // 仅缓冲初始化毫秒级窗口内的最多 10 帧
        if (decEntry.pendingFrames.length < 10) {
          decEntry.pendingFrames.push(frame);
        }
        return;
      }

      try {
        const decoded = decEntry.decoder.decodeFrame(frame);
        enqueueDecoded(v.clientID, decoded);
      } catch {
        // 丢弃损坏的单帧 Opus 包，绝不中断录制
      }
    });

    client.on("clientMoved", (ev) => {
      if (rec.closed) return;
      if (ev.clientID === client.clientID) {
        rec.channelId = String(ev.targetChannelID);
        const ch = client.view.channel(ev.targetChannelID);
        if (ch?.name) rec.channelName = ch.name;
        this.broadcastStatus().catch(() => {});
      }
    });

    client.on("kicked", () => {
      if (rec.closed) return;
      console.warn("[Recap] 记录员被移出服务器，自动封装保存已有录音");
      this.stop("记录员被踢出，已自动保存录制内容").catch(() => {});
    });

    client.on("disconnected", () => {
      if (rec.closed) return;
      console.warn("[Recap] 记录员与 TS3 断开连接，自动封装保存已有录音");
      this.stop("连接意外断开，已自动保存录制内容").catch(() => {});
    });
  }

  /** 启动 20ms 实时混音、声学特征提取与落盘节拍器（按墙钟追帧消除定时器漂移） */
  private startMixingLoop(rec: ActiveRecording) {
    rec.mixStartPerfMs = performance.now();
    rec.mixTimer = setInterval(() => {
      if (rec.closed) return;
      const elapsedMs = performance.now() - rec.mixStartPerfMs;
      const targetTicks = Math.floor(elapsedMs / TICK_MS);
      if (targetTicks <= rec.totalTicks) return;
      // 单次最多追补 6 帧 (120ms)，既保证严格 1:1 对齐墙钟又防极端 GC 卡顿雪崩
      const steps = Math.min(6, targetTicks - rec.totalTicks);
      for (let i = 0; i < steps; i++) {
        if (rec.closed) break;
        this.processMixTick(rec);
      }
    }, 10);
    rec.mixTimer.unref?.();
  }

  private processMixTick(rec: ActiveRecording) {
    const tick = rec.totalTicks;
    rec.totalTicks += 1;
    const nowSec = (tick * TICK_MS) / 1000;
    const bucketIdx = Math.floor(nowSec / TIMELINE_BUCKET_SEC);

    const mixFloat = new Float32Array(SAMPLES_PER_TICK);
    const activeNow: string[] = [];

    // 1. 从各发言成员队列抽取本 20ms 样本并计算个人声学特征
    for (const [clid, queue] of rec.sampleQueues) {
      if (queue.length === 0) continue;
      const meta = rec.clientMeta.get(clid) || { nickname: `成员#${clid}` };
      const take = Math.min(SAMPLES_PER_TICK, queue.length);
      let energy = 0;
      let peak = 0;

      for (let i = 0; i < take; i++) {
        const s = queue[i];
        mixFloat[i] += s;
        const norm = s / 32768;
        energy += norm * norm;
        const abs = Math.abs(norm);
        if (abs > peak) peak = abs;
      }
      queue.splice(0, take);

      const rmsDb = linearToDb(Math.sqrt(energy / SAMPLES_PER_TICK));
      const peakDb = linearToDb(peak);

      if (rmsDb >= SPEECH_ACTIVE_THRESHOLD_DB) {
        activeNow.push(meta.nickname);
        this.recordSpeakerTick(rec, meta.nickname, meta.uid, tick, energy, peak, peakDb);
      }
    }

    // 2. 叠麦标记（同一 20ms 窗 ≥2 人同时有效说话）
    const isOverlapNow = activeNow.length >= 2;
    if (isOverlapNow) {
      for (const sp of activeNow) {
        const acc = rec.speakers.get(sp);
        if (acc) acc.overlapTicks += 1;
        const utt = rec.activeUtterances.get(sp);
        if (utt) utt.isOverlap = true;
      }
    }

    // 3. 封口已静音超时或达到最大时长的句子
    const silenceTicks = Math.round(UTTERANCE_SILENCE_MS / TICK_MS);
    const maxUttTicks = Math.round((UTTERANCE_MAX_SEC * 1000) / TICK_MS);
    for (const [sp, utt] of rec.activeUtterances) {
      const silentFor = tick - utt.lastActiveTick;
      const totalFor = tick - utt.startTick;
      if (silentFor >= silenceTicks || totalFor >= maxUttTicks) {
        this.finalizeUtterance(rec, sp, utt);
      }
    }

    // 4. 混音软限幅写入 16kHz PCM 文件流，并更新全局分贝与心电图桶
    const outBuf = Buffer.allocUnsafe(BYTES_PER_TICK);
    let mixEnergy = 0;
    let mixPeak = 0;
    for (let i = 0; i < SAMPLES_PER_TICK; i++) {
      const clamped = softClipInt16(mixFloat[i]);
      outBuf.writeInt16LE(clamped, i * 2);
      const norm = clamped / 32768;
      mixEnergy += norm * norm;
      const abs = Math.abs(norm);
      if (abs > mixPeak) mixPeak = abs;
    }

    if (!rec.pcmStream.destroyed) {
      rec.pcmStream.write(outBuf);
    }

    const tickDb = linearToDb(Math.sqrt(mixEnergy / SAMPLES_PER_TICK));
    const tickPeakDb = linearToDb(mixPeak);
    rec.currentDb = tickDb;
    if (tickPeakDb > rec.peakDb) rec.peakDb = tickPeakDb;
    rec.activeSpeakersNow = activeNow;

    let bucket = rec.timelineBuckets.get(bucketIdx);
    if (!bucket) {
      bucket = {
        bucketIndex: bucketIdx,
        energySum: 0,
        sampleCount: 0,
        peakAbs: 0,
        maxActiveCount: 0,
        speakers: new Set(),
      };
      rec.timelineBuckets.set(bucketIdx, bucket);
    }
    bucket.energySum += mixEnergy;
    bucket.sampleCount += SAMPLES_PER_TICK;
    if (mixPeak > bucket.peakAbs) bucket.peakAbs = mixPeak;
    if (activeNow.length > bucket.maxActiveCount) bucket.maxActiveCount = activeNow.length;
    for (const sp of activeNow) bucket.speakers.add(sp);

    // 5. 节流广播实时录制状态（每秒最多 1 次）
    const nowMs = Date.now();
    if (nowMs - rec.statusBroadcastAt >= 1000) {
      rec.statusBroadcastAt = nowMs;
      this.broadcastStatus().catch(() => {});
    }
  }

  private recordSpeakerTick(
    rec: ActiveRecording,
    speaker: string,
    uid: string | undefined,
    tick: number,
    energy: number,
    peak: number,
    peakDb: number
  ) {
    let acc = rec.speakers.get(speaker);
    if (!acc) {
      acc = {
        speaker,
        uid,
        activeTicks: 0,
        utteranceCount: 0,
        energySum: 0,
        sampleCount: 0,
        peakAbs: 0,
        clippingCount: 0,
        overlapTicks: 0,
      };
      rec.speakers.set(speaker, acc);
    }
    acc.activeTicks += 1;
    acc.energySum += energy;
    acc.sampleCount += SAMPLES_PER_TICK;
    if (peak > acc.peakAbs) acc.peakAbs = peak;

    let utt = rec.activeUtterances.get(speaker);
    if (!utt) {
      // 检测接话互动：若上一句刚结束于 2.5 秒内且不是同一人
      const startMs = tick * TICK_MS;
      if (rec.lastFinishedUtterance && rec.lastFinishedUtterance.speaker !== speaker) {
        const gapMs = startMs - rec.lastFinishedUtterance.endMs;
        if (gapMs >= -500 && gapMs <= 2500) {
          const from = rec.lastFinishedUtterance.speaker;
          const to = speaker;
          const key = `${from}→${to}`;
          const prev = rec.interactions.get(key) || { from, to, replyCount: 0, totalGapMs: 0 };
          prev.replyCount += 1;
          prev.totalGapMs += Math.max(0, gapMs);
          rec.interactions.set(key, prev);
        }
      }

      utt = {
        id: `utt-${rec.nextUtteranceSeq++}`,
        speaker,
        uid,
        startTick: tick,
        lastActiveTick: tick,
        energySum: 0,
        sampleCount: 0,
        peakAbs: 0,
        isClipping: false,
        isOverlap: false,
      };
      rec.activeUtterances.set(speaker, utt);
    }

    utt.lastActiveTick = tick;
    utt.energySum += energy;
    utt.sampleCount += SAMPLES_PER_TICK;
    if (peak > utt.peakAbs) utt.peakAbs = peak;
    if (peakDb >= CLIPPING_THRESHOLD_DB) {
      if (!utt.isClipping) acc.clippingCount += 1;
      utt.isClipping = true;
    }
  }

  private finalizeUtterance(rec: ActiveRecording, speaker: string, utt: ActiveUtteranceState) {
    rec.activeUtterances.delete(speaker);
    const startSec = Number(((utt.startTick * TICK_MS) / 1000).toFixed(2));
    const endSec = Number((((utt.lastActiveTick + 1) * TICK_MS) / 1000).toFixed(2));
    const durationSec = Number((endSec - startSec).toFixed(2));
    if (durationSec < UTTERANCE_MIN_SEC) return;

    const avgDb = linearToDb(Math.sqrt(utt.energySum / Math.max(1, utt.sampleCount)));
    const peakDb = linearToDb(utt.peakAbs);
    const acc = rec.speakers.get(speaker);
    if (acc) acc.utteranceCount += 1;

    rec.utterances.push({
      id: utt.id,
      speaker: utt.speaker,
      uid: utt.uid,
      startSec,
      endSec,
      durationSec,
      avgDb,
      peakDb,
      isClipping: utt.isClipping,
      isOverlap: utt.isOverlap,
    });

    rec.lastFinishedUtterance = {
      speaker: utt.speaker,
      endMs: endSec * 1000,
    };
  }

  /** 录制中动态暂停/恢复新的后台听音批次派发（不影响录音与已发出的在途/已完成批次） */
  async setLiveAiPaused(paused: boolean): Promise<RecapLiveStatus> {
    if (!this.active) {
      throw new Error("当前没有正在进行的录制");
    }
    if (!this.active.liveAiEnabled) {
      throw new Error("本场录制未开启边录边分析模式");
    }
    this.active.liveAiPaused = paused;
    await this.broadcastStatus();
    return this.getStatus();
  }

  /** 将随录已提交计划与已完成批次原子写入 live-batches.json，防止服务重启丢掉已付费成果 */
  private async persistLiveCacheSnapshot(rec: ActiveRecording): Promise<void> {
    const completedObj: Record<string, RecapCachedAudioBatch> = {};
    for (const [idx, b] of rec.liveCompletedBatches.entries()) {
      completedObj[String(idx)] = b;
    }
    const failedObj: Record<string, string> = {};
    for (const [idx, msg] of rec.liveFailedBatches.entries()) {
      failedObj[String(idx)] = msg;
    }
    await writeJsonAtomic(getSessionLiveCachePath(rec.sessionId), {
      audioModel: rec.liveAiModel,
      maxBatchSec: rec.liveBatchTargetSec,
      totalBatches: 0,
      committedPlans: rec.liveCommittedPlans,
      completed: completedObj,
      failedBatches: Object.keys(failedObj).length > 0 ? failedObj : undefined,
      updatedAt: Date.now(),
    });
  }

  /** 构造当前录制快照用于崩溃自动恢复 */
  private buildCurrentAcousticSnapshot(rec: ActiveRecording) {
    const durationSec = Math.max(1, Number(((rec.totalTicks * TICK_MS) / 1000).toFixed(1)));
    const totalSpeechTicks = Array.from(rec.speakers.values()).reduce(
      (sum, s) => sum + s.activeTicks,
      0
    );
    const speakerStats: RecapSpeakerStat[] = Array.from(rec.speakers.values())
      .map((s) => {
        const speakingSec = Number(((s.activeTicks * TICK_MS) / 1000).toFixed(1));
        return {
          speaker: s.speaker,
          uid: s.uid,
          speakingSec,
          speakingRatio:
            totalSpeechTicks > 0 ? Number(((s.activeTicks / totalSpeechTicks) * 100).toFixed(1)) : 0,
          utteranceCount: s.utteranceCount,
          avgDb: linearToDb(Math.sqrt(s.energySum / Math.max(1, s.sampleCount))),
          peakDb: linearToDb(s.peakAbs),
          clippingCount: s.clippingCount,
          overlapCount: Math.round((s.overlapTicks * TICK_MS) / 200),
        };
      })
      .filter((s) => s.speakingSec >= 0.3)
      .sort((a, b) => b.speakingSec - a.speakingSec);

    const maxBucket = Math.floor(durationSec / TIMELINE_BUCKET_SEC);
    const timeline: RecapTimelinePoint[] = [];
    for (let i = 0; i <= maxBucket; i++) {
      const b = rec.timelineBuckets.get(i);
      const offsetSec = i * TIMELINE_BUCKET_SEC;
      timeline.push({
        offsetSec,
        timestamp: rec.startedAt + offsetSec * 1000,
        avgDb: b ? linearToDb(Math.sqrt(b.energySum / Math.max(1, b.sampleCount))) : -90,
        peakDb: b ? linearToDb(b.peakAbs) : -90,
        activeCount: b ? b.maxActiveCount : 0,
        speakers: b ? Array.from(b.speakers) : [],
        isHotspot: false,
      });
    }

    const interactions: RecapInteractionPair[] = Array.from(rec.interactions.values())
      .map((p) => ({
        from: p.from,
        to: p.to,
        replyCount: p.replyCount,
        avgGapMs: Math.round(p.totalGapMs / Math.max(1, p.replyCount)),
      }))
      .sort((a, b) => b.replyCount - a.replyCount)
      .slice(0, 12);

    return { durationSec, speakerStats, timeline, interactions };
  }

  /** 每 45 秒原子保存一次录制元数据检查点，配合 live-batches.json 实现异常崩溃 0 浪费恢复 */
  private startCheckpointLoop(rec: ActiveRecording) {
    const saveCp = async () => {
      if (rec.closed) return;
      try {
        const snap = this.buildCurrentAcousticSnapshot(rec);
        const cp: LiveRecordingCheckpoint = {
          sessionId: rec.sessionId,
          dayKey: rec.dayKey,
          channelId: rec.channelId,
          channelName: rec.channelName,
          startedBy: rec.startedBy,
          startedAt: rec.startedAt,
          updatedAt: Date.now(),
          durationSec: snap.durationSec,
          speakerStats: snap.speakerStats,
          interactions: snap.interactions,
          timeline: snap.timeline,
          utterances: [...rec.utterances],
        };
        await writeJsonAtomic(getSessionLiveCheckpointPath(rec.sessionId), cp);
      } catch (err) {
        console.warn(`[Recap] 写入录制检查点失败 (${rec.sessionId}):`, err);
      }
    };
    saveCp().catch(() => {});
    rec.checkpointTimer = setInterval(() => {
      saveCp().catch(() => {});
    }, 45_000);
    rec.checkpointTimer.unref?.();
  }

  /**
   * 随录随处理调度器：每 8 秒检查是否存在严格安全封口的新批次：
   * - 同时把仍在说话与跨越当前地平线的已封口说话段都纳入安全边界，杜绝前序批次漂移；
   * - 已派发批次锁死在 liveCommittedPlans 中永不变更，停录后只规划未提交尾部；
   * - 读取 PCM 严格检查完整落盘（绝不静默截短），与 MP3 编码解耦不阻塞停录；
   * - 派发时自动注入上一批只读「前情提要」，每批完成立即原子落盘 live-batches.json。
   */
  private startLiveBatchScheduler(rec: ActiveRecording) {
    const LIVE_AI_CONCURRENCY = 2;
    let scanning = false;

    const scan = async () => {
      if (rec.closed || !rec.liveAiEnabled || scanning || rec.pcmWriteFailed) return;
      scanning = true;
      try {
        const currentSec = (rec.totalTicks * TICK_MS) / 1000;
        let minFrontierSec = currentSec;
        for (const utt of rec.activeUtterances.values()) {
          const s = (utt.startTick * TICK_MS) / 1000;
          if (s < minFrontierSec) minFrontierSec = s;
        }
        // 关键修复：若存在已封口但 endSec 跨越 currentSec - 2.0 的长发言，用其 startSec 同样收紧安全边界
        const provisionalHorizon = Math.max(0, minFrontierSec - 2.0);
        let sealedBeforeSec = provisionalHorizon;
        for (const u of rec.utterances) {
          if (u.endSec > provisionalHorizon && u.startSec - 2.0 < sealedBeforeSec) {
            sealedBeforeSec = Math.max(0, u.startSec - 2.0);
          }
        }

        const safeUtterances = rec.utterances.filter((u) => u.endSec <= sealedBeforeSec);
        const allPlans = planTailCompactAudioBatches(
          sealedBeforeSec,
          safeUtterances,
          rec.liveCommittedPlans,
          rec.liveBatchTargetSec
        );

        // 与实际规划保持一致的「下一批紧凑音频蓄力进度」
        const uncommittedPlans = allPlans.slice(rec.liveCommittedPlans.length);
        const nextPreviewPlan = uncommittedPlans[uncommittedPlans.length - 1] || null;
        rec.liveQueuedSpeechSec = Math.min(
          rec.liveBatchTargetSec,
          nextPreviewPlan ? nextPreviewPlan.durationSec : 0
        );

        if (rec.liveAiPaused) return;

        // 仅当未提交队列已产生 ≥2 批（即第一批已被后续新发言严格封口），或单批已 ≥85% 容量且频道已安静 ≥20 秒时派发
        const readyPlans =
          uncommittedPlans.length > 1
            ? uncommittedPlans.slice(0, uncommittedPlans.length - 1)
            : uncommittedPlans.length === 1 &&
              uncommittedPlans[0].durationSec >= rec.liveBatchTargetSec * 0.85 &&
              currentSec - uncommittedPlans[0].windowEndSec >= 20
            ? uncommittedPlans
            : [];

        for (const plan of readyPlans) {
          if (rec.closed || rec.liveAiPaused) break;
          if (rec.liveDispatchedIndices.has(plan.batchIndex)) continue;
          if (rec.liveInFlightBatches.size >= LIVE_AI_CONCURRENCY) break;

          // 先纯文件读取并严格确认 PCM 已落盘完整；不够则延后下一轮，不标派发
          const readPromise = readCompactBatchPcmFromFile(rec.pcmPath, plan);
          rec.livePcmReadPromises.add(readPromise);
          const pcmSlice = await readPromise.finally(() => {
            rec.livePcmReadPromises.delete(readPromise);
          });
          if (!pcmSlice || pcmSlice.durationSec < 0.3) {
            break;
          }

          // PCM 读满入内存后再正式锁定不可变批次计划并登记派发
          rec.liveCommittedPlans.push(plan);
          rec.liveDispatchedIndices.add(plan.batchIndex);
          this.persistLiveCacheSnapshot(rec).catch(() => {});

          const prevCtx = buildPrevBatchContext(rec.liveCompletedBatches.get(plan.batchIndex - 1));
          const taskPromise: Promise<RecapCachedAudioBatch | null> = (async () => {
            try {
              const batch = await encodeCompactBatchSlice(pcmSlice);
              console.log(
                `[Recap] 随录随处理已派发第 ${plan.batchIndex + 1} 批 | ${batch.durationSec}s (${batch.format.toUpperCase()} ${(batch.audioBuffer.length / 1024).toFixed(0)}KB)${prevCtx ? " [含前情提要]" : ""}`
              );
              const activeSpeakerNames = Array.from(rec.speakers.keys());
              const completed = await analyzeCompactAudioBatch({
                baseUrl: rec.liveAiBaseUrl,
                apiKey: rec.liveAiApiKey,
                model: rec.liveAiModel,
                batch,
                prevContext: prevCtx,
                activeSpeakers: activeSpeakerNames,
                customGlossary: rec.liveAiCustomGlossary,
                timeoutMs: 480_000,
                maxAttempts: 1,
              });
              rec.liveCompletedBatches.set(plan.batchIndex, completed);
              rec.liveFailedBatches.delete(plan.batchIndex);
              if (rec.liveFailedBatches.size === 0) {
                rec.liveAiLastError = null;
              }
              await this.persistLiveCacheSnapshot(rec).catch(() => {});
              console.log(
                `[Recap] 随录随处理完成第 ${plan.batchIndex + 1} 批 | ${completed.entries.length} 句 | Tokens: ${completed.totalTokens}`
              );
              return completed;
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              rec.liveFailedBatches.set(plan.batchIndex, msg);
              rec.liveAiLastError = `第 ${plan.batchIndex + 1} 批: ${msg}`;
              await this.persistLiveCacheSnapshot(rec).catch(() => {});
              console.warn(
                `[Recap] 随录随处理第 ${plan.batchIndex + 1} 批失败（停录后自动补跑）:`,
                msg
              );
              return null;
            } finally {
              rec.liveInFlightBatches.delete(plan.batchIndex);
              if (!rec.closed) {
                this.broadcastStatus().catch(() => {});
              }
            }
          })();

          rec.liveInFlightBatches.set(plan.batchIndex, taskPromise);
          this.broadcastStatus().catch(() => {});
        }
      } finally {
        scanning = false;
      }
    };

    rec.liveAiTimer = setInterval(() => {
      scan().catch(() => {});
    }, 8_000);
    rec.liveAiTimer.unref?.();
  }

  /** 空频道自动停录守护（默认连续 10 分钟频道无真人则自动停录） */
  private startIdleWatchdog(rec: ActiveRecording) {
    const idleLimitMs = Math.max(1, baseConfig.recap.autoStopIdleMinutes) * 60 * 1000;
    rec.idleTimer = setInterval(() => {
      if (rec.closed) return;
      try {
        const members = rec.client.view.clientsIn(asChannelID(BigInt(rec.channelId)));
        const realHumans = members.filter(
          (m) =>
            !this.isIgnoredBot(
              m.nickname,
              m.id,
              rec.client.clientID,
              m.uid ? String(m.uid) : undefined,
              rec.ignoredUids
            )
        );
        if (realHumans.length === 0) {
          if (rec.emptySinceMs === null) {
            rec.emptySinceMs = Date.now();
          } else if (Date.now() - rec.emptySinceMs >= idleLimitMs) {
            console.log(
              `[Recap] 频道 ${rec.channelName} 已空置 ${baseConfig.recap.autoStopIdleMinutes} 分钟，自动停录`
            );
            this.stop("频道空置超时，已自动停录并保存").catch(() => {});
          }
        } else {
          rec.emptySinceMs = null;
        }
      } catch {
        // 忽略视图读取偶发异常
      }
    }, 30_000);
    rec.idleTimer.unref?.();
  }

  /** 停止当前录制、封装完整录音并生成免费零成本声学战报 */
  async stop(reason?: string): Promise<RecapSessionDetail> {
    const rec = this.active;
    if (!rec) {
      throw new Error("当前没有正在进行的录制");
    }
    if (this.stopping) {
      throw new Error("正在封装录音中，请稍候");
    }

    this.stopping = true;
    rec.closed = true;
    await this.broadcastStatus();

    try {
      if (rec.mixTimer) clearInterval(rec.mixTimer);
      if (rec.idleTimer) clearInterval(rec.idleTimer);
      if (rec.liveAiTimer) clearInterval(rec.liveAiTimer);
      if (rec.checkpointTimer) clearInterval(rec.checkpointTimer);
      rec.mixTimer = null;
      rec.idleTimer = null;
      rec.liveAiTimer = null;
      rec.checkpointTimer = null;

      // 封口所有未完结句子
      for (const [sp, utt] of [...rec.activeUtterances.entries()]) {
        this.finalizeUtterance(rec, sp, utt);
      }

      // 释放所有 WASM Opus 解码器
      for (const entry of rec.decoders.values()) {
        entry.freed = true;
        entry.pendingFrames.length = 0;
        if (entry.ready) {
          try {
            entry.decoder.free();
          } catch {
            // ignore
          }
        }
      }
      rec.decoders.clear();
      rec.sampleQueues.clear();

      // 退出 TS3 语音频道（诚实提示正在保存，避免归档前提前宣布已保存）
      await sendChannelMessage(
        rec.client,
        "⏹ 本场开黑记录已结束，正在封装完整录音至网页「开黑日报」..."
      ).catch(() => {});
      await rec.client.disconnect().catch(() => {});

      // 关闭并等待 PCM 文件流刷盘完成，同时等待任何正在进行的随录纯文件读取结束（毫秒级，不等待 FFmpeg）
      await new Promise<void>((resolve) => {
        if (rec.pcmStream.closed || rec.pcmStream.destroyed) {
          resolve();
          return;
        }
        rec.pcmStream.end(() => resolve());
      });
      if (rec.livePcmReadPromises.size > 0) {
        await Promise.allSettled(Array.from(rec.livePcmReadPromises));
      }

      const endedAt = Date.now();
      const durationSec = Math.max(1, Number(((rec.totalTicks * TICK_MS) / 1000).toFixed(1)));

      // 若 1 帧都没录到，补 1 秒静音防封装报错
      const pcmStat = await fs.promises.stat(rec.pcmPath).catch(() => null);
      if (!pcmStat || pcmStat.size < BYTES_PER_TICK) {
        await fs.promises.writeFile(rec.pcmPath, Buffer.alloc(RECORDER_SAMPLE_RATE * 2));
      }

      // 封装为最终存档音频（MP3 或无 ffmpeg 时的 WAV）；保留临时 PCM 直到 meta.json 原子落盘成功后再清理！
      const archived = await encodePcmToArchiveAudio(rec.pcmPath, rec.sessionDir, "full");

      // 计算说话人声学统计
      const totalSpeechTicks = Array.from(rec.speakers.values()).reduce(
        (sum, s) => sum + s.activeTicks,
        0
      );
      const speakerStats: RecapSpeakerStat[] = Array.from(rec.speakers.values())
        .map((s) => {
          const speakingSec = Number(((s.activeTicks * TICK_MS) / 1000).toFixed(1));
          return {
            speaker: s.speaker,
            uid: s.uid,
            speakingSec,
            speakingRatio:
              totalSpeechTicks > 0
                ? Number(((s.activeTicks / totalSpeechTicks) * 100).toFixed(1))
                : 0,
            utteranceCount: s.utteranceCount,
            avgDb: linearToDb(Math.sqrt(s.energySum / Math.max(1, s.sampleCount))),
            peakDb: linearToDb(s.peakAbs),
            clippingCount: s.clippingCount,
            overlapCount: Math.round((s.overlapTicks * TICK_MS) / 200), // 每 200ms 计 1 次叠麦热度
          };
        })
        .filter((s) => s.speakingSec >= 0.3)
        .sort((a, b) => b.speakingSec - a.speakingSec);

      // 计算有效总人声时长（合并重叠区间避免重复计算）
      const sortedUtt = [...rec.utterances].sort((a, b) => a.startSec - b.startSec);
      let effectiveSpeechSec = 0;
      let prevEnd = -1;
      for (const u of sortedUtt) {
        const s = Math.max(u.startSec, prevEnd);
        if (u.endSec > s) {
          effectiveSpeechSec += u.endSec - s;
          prevEnd = u.endSec;
        }
      }
      effectiveSpeechSec = Number(effectiveSpeechSec.toFixed(1));

      // 构建分贝心电图时间线（并标注声学红温热点）
      const maxBucket = Math.floor(durationSec / TIMELINE_BUCKET_SEC);
      const rawTimeline: RecapTimelinePoint[] = [];
      for (let i = 0; i <= maxBucket; i++) {
        const b = rec.timelineBuckets.get(i);
        const offsetSec = i * TIMELINE_BUCKET_SEC;
        const avgDb = b
          ? linearToDb(Math.sqrt(b.energySum / Math.max(1, b.sampleCount)))
          : -90;
        const peakDb = b ? linearToDb(b.peakAbs) : -90;
        rawTimeline.push({
          offsetSec,
          timestamp: rec.startedAt + offsetSec * 1000,
          avgDb,
          peakDb,
          activeCount: b ? b.maxActiveCount : 0,
          speakers: b ? Array.from(b.speakers) : [],
          isHotspot: false,
        });
      }

      const activePeaks = rawTimeline.filter((p) => p.peakDb > -50).map((p) => p.peakDb);
      const medianPeak =
        activePeaks.length > 0
          ? [...activePeaks].sort((a, b) => a - b)[Math.floor(activePeaks.length * 0.65)]
          : -25;
      for (const p of rawTimeline) {
        if (p.peakDb >= -4 || (p.activeCount >= 2 && p.peakDb >= medianPeak + 3) || p.peakDb >= medianPeak + 9) {
          p.isHotspot = true;
        }
      }

      // 互动接话关系排行
      const interactions: RecapInteractionPair[] = Array.from(rec.interactions.values())
        .map((p) => ({
          from: p.from,
          to: p.to,
          replyCount: p.replyCount,
          avgGapMs: Math.round(p.totalGapMs / Math.max(1, p.replyCount)),
        }))
        .sort((a, b) => b.replyCount - a.replyCount)
        .slice(0, 12);

      // 联动音乐播放历史：抓取录制期间播放的曲目
      const history = await listHistory();
      const songMarks: RecapSongMark[] = history
        .filter((h) => h.playedAt >= rec.startedAt - 60_000 && h.playedAt <= endedAt)
        .map((h) => ({
          offsetSec: Math.max(0, Math.round((h.playedAt - rec.startedAt) / 1000)),
          title: h.title,
          artist: h.artist,
          requestedBy: h.requestedBy,
          playedAt: h.playedAt,
        }))
        .sort((a, b) => a.offsetSec - b.offsetSec);

      const startClock = formatClockInTimeZone(rec.startedAt);

      const liveCompletedObj: Record<string, RecapCachedAudioBatch> = {};
      for (const [idx, batchRes] of rec.liveCompletedBatches.entries()) {
        liveCompletedObj[String(idx)] = batchRes;
      }
      const liveFailedObj: Record<string, string> = {};
      for (const [idx, errMsg] of rec.liveFailedBatches.entries()) {
        liveFailedObj[String(idx)] = errMsg;
      }
      const hasLiveCache =
        Object.keys(liveCompletedObj).length > 0 || rec.liveCommittedPlans.length > 0;
      const inFlightSnapshot = new Map(rec.liveInFlightBatches);
      // 若用户录制中手动暂停了 AI 分析，停录不自动扣费（但保留已完成的随录缓存供随时手动继续）
      const shouldAutoFinalizeAi =
        rec.liveAiEnabled &&
        !rec.liveAiPaused &&
        (hasLiveCache || inFlightSnapshot.size > 0 || effectiveSpeechSec >= 20);

      const detail: RecapSessionDetail = {
        id: rec.sessionId,
        dayKey: rec.dayKey,
        title: `${rec.channelName} · ${startClock} 开黑记录`,
        channelId: rec.channelId,
        channelName: rec.channelName,
        startedBy: rec.startedBy,
        startedAt: rec.startedAt,
        endedAt,
        durationSec,
        effectiveSpeechSec,
        speakerCount: speakerStats.length,
        speakers: speakerStats.map((s) => s.speaker),
        utteranceCount: sortedUtt.length,
        highlightCount: 0,
        audioFile: archived.filename,
        audioMimeType: archived.mimeType,
        audioSize: archived.size,
        audioAvailable: true,
        starred: false,
        aiStatus: shouldAutoFinalizeAi ? "analyzing" : "idle",
        aiProgress: shouldAutoFinalizeAi ? 8 : 0,
        aiStage: shouldAutoFinalizeAi
          ? hasLiveCache || inFlightSnapshot.size > 0
            ? `已继承录制中完成的 ${Object.keys(liveCompletedObj).length} 段语音理解，正在收尾生成回顾...`
            : "正在听取录音并整理今晚回顾..."
          : rec.liveAiEnabled && !rec.liveAiPaused && effectiveSpeechSec < 20
          ? "有效人声较短，已保存完整录音（可随时手动生成 AI 回顾）"
          : undefined,
        aiBatchCache: hasLiveCache
          ? {
              audioModel: rec.liveAiModel,
              maxBatchSec: rec.liveBatchTargetSec,
              totalBatches: 0,
              committedPlans: rec.liveCommittedPlans,
              completed: liveCompletedObj,
              failedBatches: Object.keys(liveFailedObj).length > 0 ? liveFailedObj : undefined,
              updatedAt: Date.now(),
            }
          : undefined,
        speakerStats,
        timeline: rawTimeline,
        interactions,
        utterances: sortedUtt,
        songMarks,
        highlights: [],
      };

      // 先落盘 meta.json 与 index.json，确认安全后再清理临时 PCM 与检查点（消除孤立音频窗口）
      await saveRecapSession(detail);
      await fs.promises.unlink(rec.pcmPath).catch(() => {});
      await fs.promises.unlink(getSessionLiveCheckpointPath(rec.sessionId)).catch(() => {});
      await fs.promises.unlink(getSessionLiveCachePath(rec.sessionId)).catch(() => {});

      console.log(
        `[Recap] 录制完成 ${detail.id} | 总时长 ${durationSec}s | 有效人声 ${effectiveSpeechSec}s | 随录已完成 ${Object.keys(liveCompletedObj).length} 批 / 在途 ${inFlightSnapshot.size} 批 | 成员 ${speakerStats.length} 人 | 文件 ${archived.filename} (${Math.round(archived.size / 1024)}KB)${reason ? ` | ${reason}` : ""}`
      );
      ts3Manager.broadcast("recap_updated", { sessionId: detail.id });

      if (shouldAutoFinalizeAi) {
        // 后台异步收尾尾批 + 生成战报与高光，锁定原听音模型防止设置变更导致重听
        analyzeRecapSession(detail.id, {
          inFlightLiveBatches: inFlightSnapshot,
          lockedAudioModel: rec.liveAiModel,
        }).catch((err) => {
          console.error(`[Recap] 停录自动收尾 AI 分析失败 (${detail.id}):`, err);
        });
      } else if (inFlightSnapshot.size > 0) {
        // 即使暂停了自动收尾，也要把已经发出的在途 Promise 结果收回存档，绝不浪费已付费 Token！
        Promise.allSettled(
          Array.from(inFlightSnapshot.entries()).map(([idx, p]) =>
            p.then(async (res) => {
              if (!res) return;
              const { mutateRecapSession } = await import("./storage.js");
              await mutateRecapSession(detail.id, (cur) => {
                if (!cur.aiBatchCache) {
                  cur.aiBatchCache = {
                    audioModel: rec.liveAiModel,
                    maxBatchSec: rec.liveBatchTargetSec,
                    totalBatches: 0,
                    committedPlans: rec.liveCommittedPlans,
                    completed: {},
                    updatedAt: Date.now(),
                  };
                }
                cur.aiBatchCache.completed[String(idx)] = res;
                cur.aiBatchCache.updatedAt = Date.now();
              });
            })
          )
        ).catch(() => {});
      }

      return detail;
    } finally {
      this.active = null;
      this.stopping = false;
      await this.broadcastStatus();
    }
  }
}

export const recapRecorder = new RecapRecorderManager();
