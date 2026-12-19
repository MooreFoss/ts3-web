import crypto from "node:crypto";
import fs from "node:fs";
import type {
  DailyRecapReport,
  RecapAiReport,
  RecapCachedAudioBatch,
  RecapEmotionKey,
  RecapEmotionPoint,
  RecapEmotionShare,
  RecapEventItem,
  RecapHighlight,
  RecapHighlightCategory,
  RecapMicSlot,
  RecapPersona,
  RecapSessionDetail,
  RecapSpeakerStat,
  RecapStoryChapter,
  RecapUtterance,
  RecapWordItem,
} from "../../shared/types.js";
import { classifyEmotion, EMOTION_KEYS, EMOTION_META } from "../../shared/emotion.js";
import { getRuntimeSettings } from "../config.js";
import { ts3Manager } from "../ts3.js";
import {
  clipHighlightAudio,
  extractSingleCompactBatchAudio,
  getAudioBatchMaxSec,
  planTailCompactAudioBatches,
  splitCompactBatchPlan,
  type CompactAudioBatch,
  type CompactAudioBatchPlan,
} from "./audio-utils.js";
import {
  getHighlightAudioPath,
  getRecapSession,
  getSessionAudioPath,
  getSessionHighlightsDir,
  listRecapSessions,
  mutateRecapSession,
  saveDailyReport,
} from "./storage.js";
import {
  buildGlossaryPromptBlock,
  buildVerifiedWordCloud,
  countTranscriptMatches,
  formatClockInTimeZone,
  isIgnoredRecapSpeaker,
  isStopwordOrProfanity,
  isSyntheticUtteranceId,
} from "./utils.js";

const runningSessions = new Set<string>();
const sessionAbortControllers = new Map<string, AbortController>();
const BATCH_CONCURRENCY = 3;

export function isSessionAnalyzing(sessionId: string): boolean {
  return runningSessions.has(sessionId);
}

/** 取消正在进行的 AI 后续分析任务（保留已完成的断点缓存） */
export function cancelAnalyzeRecapSession(sessionId: string): boolean {
  const ctrl = sessionAbortControllers.get(sessionId);
  if (!ctrl) return false;
  ctrl.abort(new Error("用户已手动停止后续分析（已完成批次已自动存档保留）"));
  return true;
}

export class AudioBatchTruncatedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AudioBatchTruncatedError";
  }
}

export interface PrevBatchContext {
  batchIndex: number;
  batchSummary?: string;
  tailLines?: string[];
}

interface ChatCompletionUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

interface ChatCompletionResult {
  content: string;
  finishReason: string | null;
  usage: { promptTokens: number; completionTokens: number; totalTokens: number };
}

interface AudioBatchParsed {
  batchSummary?: string;
  entries: Array<{
    uttId?: string;
    origStartSec: number;
    origEndSec: number;
    speaker: string;
    text: string;
    emotion: string;
  }>;
  keywords: Array<{ word: string; weight: number; speaker?: string }>;
  highlightCandidates: Array<{
    startUttId?: string;
    endUttId?: string;
    origStartSec: number;
    origEndSec: number;
    title: string;
    reason: string;
    category: RecapHighlightCategory;
    speakers: string[];
  }>;
}

function buildEmotionShares(counts: Map<RecapEmotionKey, number>): RecapEmotionShare[] {
  const total = Array.from(counts.values()).reduce((sum, n) => sum + n, 0);
  if (total === 0) return [];
  return EMOTION_KEYS.map((key) => {
    const count = counts.get(key) || 0;
    return {
      key,
      label: EMOTION_META[key].label,
      count,
      percent: Number(((count / total) * 100).toFixed(1)),
    };
  })
    .filter((item) => item.count > 0)
    .sort((a, b) => b.count - a.count);
}

function formatClockSec(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) {
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

/** 稳健解析大模型返回的 JSON（兼容 ```json 代码块或前后杂文字） */
function parseJsonLoosely<T>(raw: string): T {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate) as T;
  } catch {
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as T;
    }
    throw new Error("模型返回结果不是合法 JSON，请重试");
  }
}

interface SseParseAccumulator {
  content: string;
  finishReason: string | null;
  usage: ChatCompletionUsage;
  done: boolean;
  malformedDataFrames: number;
}

/** 统一解析单行 SSE data 帧（标准流式与兜底文本共用，严格识别 [DONE]、finish_reason 与错误帧） */
function consumeSseLine(line: string, acc: SseParseAccumulator) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith(":")) return;
  if (!trimmed.startsWith("data:")) return;
  const raw = trimmed.slice(5).trim();
  if (!raw) return;
  if (raw === "[DONE]") {
    acc.done = true;
    return;
  }
  let chunk: {
    choices?: Array<{
      delta?: { content?: string | Array<{ text?: string }> };
      finish_reason?: string | null;
    }>;
    usage?: ChatCompletionUsage;
    error?: { message?: string };
  };
  try {
    chunk = JSON.parse(raw);
  } catch {
    acc.malformedDataFrames += 1;
    return;
  }
  if (chunk.error?.message) {
    throw new Error(`AI 流式返回错误: ${chunk.error.message}`);
  }
  const choice = chunk.choices?.[0];
  const delta = choice?.delta?.content;
  if (typeof delta === "string") {
    acc.content += delta;
  } else if (Array.isArray(delta)) {
    acc.content += delta.map((p) => p.text || "").join("");
  }
  if (choice?.finish_reason) {
    acc.finishReason = choice.finish_reason;
  }
  if (chunk.usage) {
    acc.usage = chunk.usage;
  }
}

/** 从 SSE 流中带单块空闲超时地读取完整内容、finishReason 与 usage：收到 [DONE] 立即返回，EOF 补读残余行 */
export async function readSseChatStream(
  res: Response,
  idleChunkTimeoutMs = 95_000,
  signal?: AbortSignal
): Promise<ChatCompletionResult> {
  if (!res.body) {
    throw new Error("AI 流式响应体为空");
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const acc: SseParseAccumulator = {
    content: "",
    finishReason: null,
    usage: {},
    done: false,
    malformedDataFrames: 0,
  };

  try {
    while (!acc.done) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("请求已取消");
      }
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      const readResult = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          idleTimer = setTimeout(
            () => reject(new Error(`AI 流式输出空闲超过 ${Math.round(idleChunkTimeoutMs / 1000)} 秒`)),
            idleChunkTimeoutMs
          );
        }),
      ]).finally(() => {
        if (idleTimer) clearTimeout(idleTimer);
      });

      if (readResult.done) {
        // EOF 时冲刷残余 UTF-8 解码缓冲与无末尾换行的最后一行
        buf += decoder.decode();
        if (buf.trim()) {
          consumeSseLine(buf, acc);
          buf = "";
        }
        break;
      }

      buf += decoder.decode(readResult.value, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || "";

      for (const line of lines) {
        consumeSseLine(line, acc);
        if (acc.done) break;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  }

  if (!acc.content.trim()) {
    throw new Error("AI 接口流式返回内容为空");
  }
  if (acc.malformedDataFrames > 3 && !acc.done && !acc.finishReason) {
    throw new Error(`AI 流式数据帧异常损坏 (${acc.malformedDataFrames} 帧)`);
  }

  const promptTokens = acc.usage.prompt_tokens ?? 0;
  const completionTokens = acc.usage.completion_tokens ?? 0;
  const totalTokens = acc.usage.total_tokens ?? promptTokens + completionTokens;
  return {
    content: acc.content,
    finishReason: acc.finishReason,
    usage: { promptTokens, completionTokens, totalTokens },
  };
}

/** 调用 OpenAI 兼容 /chat/completions 接口（默认 SSE 流式防长音频 ECONNRESET，支持思考强度与自动降级） */
async function callChatCompletion(options: {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: unknown[];
  timeoutMs?: number;
  stream?: boolean;
  temperature?: number;
  reasoningEffort?: "" | "low" | "medium" | "high";
  maxAttempts?: number;
  signal?: AbortSignal;
}): Promise<ChatCompletionResult> {
  const url = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const timeoutMs = options.timeoutMs ?? 240_000;
  const useStream = options.stream ?? true;
  const maxAttempts = Math.max(1, options.maxAttempts ?? 2);
  let includeStreamOptions = useStream;
  let reasoningEffort = options.reasoningEffort || "";
  let compatDowngrades = 0;

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error ? options.signal.reason : new Error("分析已取消");
    }
    try {
      const reqBody: Record<string, unknown> = {
        model: options.model,
        messages: options.messages,
        temperature: options.temperature ?? 0.4,
      };
      if (reasoningEffort) {
        reqBody.reasoning_effort = reasoningEffort;
      }
      if (useStream) {
        reqBody.stream = true;
        if (includeStreamOptions) {
          reqBody.stream_options = { include_usage: true };
        }
      }

      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const combinedSignal = options.signal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal;

      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${options.apiKey}`,
        },
        body: JSON.stringify(reqBody),
        signal: combinedSignal,
      });

      if (!res.ok) {
        const text = await res.text();
        let msg = `HTTP ${res.status}`;
        try {
          const parsed = JSON.parse(text) as { error?: { message?: string } };
          if (parsed.error?.message) msg = `${msg}: ${parsed.error.message}`;
        } catch {
          if (text) msg = `${msg}: ${text.slice(0, 200)}`;
        }
        // 兼容不支持 reasoning_effort 或 stream_options 的第三方中转：独立于网络重试预算自动剥离后重发（即使 maxAttempts=1 也能降级）
        if (res.status === 400 && compatDowngrades < 2) {
          if (reasoningEffort && /reasoning/i.test(text)) {
            reasoningEffort = "";
            compatDowngrades += 1;
            attempt -= 1;
            continue;
          }
          if (includeStreamOptions && /stream_options/i.test(text)) {
            includeStreamOptions = false;
            compatDowngrades += 1;
            attempt -= 1;
            continue;
          }
        }
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          throw new Error(`AI 接口拒绝请求 (${msg})`);
        }
        throw new Error(`AI 接口暂时不可用 (${msg})`);
      }

      const contentType = (res.headers.get("content-type") || "").toLowerCase();
      if (useStream && contentType.includes("text/event-stream")) {
        const idleMs = reasoningEffort === "high" ? 140_000 : 95_000;
        return await readSseChatStream(res, idleMs, options.signal);
      }

      const text = await res.text();
      // 某些代理虽未标 text/event-stream 但仍返回 SSE 文本行，复用统一解析逻辑
      if (useStream && /^\s*data:/m.test(text)) {
        const acc: SseParseAccumulator = {
          content: "",
          finishReason: null,
          usage: {},
          done: false,
          malformedDataFrames: 0,
        };
        for (const line of text.split(/\r?\n/)) {
          consumeSseLine(line, acc);
          if (acc.done) break;
        }
        if (acc.content.trim()) {
          const promptTokens = acc.usage.prompt_tokens ?? 0;
          const completionTokens = acc.usage.completion_tokens ?? 0;
          const totalTokens = acc.usage.total_tokens ?? promptTokens + completionTokens;
          return {
            content: acc.content,
            finishReason: acc.finishReason,
            usage: { promptTokens, completionTokens, totalTokens },
          };
        }
      }

      const data = JSON.parse(text) as {
        choices?: Array<{
          message?: { content?: string | Array<{ text?: string }> };
          finish_reason?: string | null;
        }>;
        usage?: ChatCompletionUsage;
      };
      const rawContent = data.choices?.[0]?.message?.content;
      const content =
        typeof rawContent === "string"
          ? rawContent
          : Array.isArray(rawContent)
          ? rawContent.map((p) => p.text || "").join("\n")
          : "";
      if (!content.trim()) {
        throw new Error("AI 接口返回内容为空");
      }

      const promptTokens = data.usage?.prompt_tokens ?? 0;
      const completionTokens = data.usage?.completion_tokens ?? 0;
      const totalTokens = data.usage?.total_tokens ?? promptTokens + completionTokens;
      return {
        content,
        finishReason: data.choices?.[0]?.finish_reason ?? null,
        usage: { promptTokens, completionTokens, totalTokens },
      };
    } catch (err) {
      lastErr = err;
      if (options.signal?.aborted) {
        throw options.signal.reason instanceof Error ? options.signal.reason : new Error("分析已取消");
      }
      if (attempt < maxAttempts && !(err instanceof Error && err.message.includes("拒绝请求"))) {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      throw err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

function normalizeCategory(raw: unknown): RecapHighlightCategory {
  if (raw === "funny" || raw === "rage" || raw === "quote" || raw === "chaos" || raw === "moment") {
    return raw;
  }
  return "moment";
}

function formatCompactSlotClock(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const r = (s % 60).toFixed(1).padStart(4, "0");
  return `${String(m).padStart(2, "0")}:${r}`;
}

/** 构造单批紧凑音频的原声理解提示词（精确物理开麦时间槽对齐 + 开黑词典 + 可选上一批前情提要） */
function buildBatchPrompt(
  batch: CompactAudioBatch,
  totalBatches?: number,
  prevContext?: PrevBatchContext,
  options?: { activeSpeakers?: string[]; customGlossary?: string }
): string {
  const allMicSlots: RecapMicSlot[] = [];
  for (const seg of batch.segments) {
    if (seg.micSlots && seg.micSlots.length > 0) {
      allMicSlots.push(...seg.micSlots);
    }
  }
  const hasMicSlots = allMicSlots.length > 0;

  const speakerSet = new Set<string>(options?.activeSpeakers || []);
  for (const seg of batch.segments) {
    for (const sp of seg.speakers) speakerSet.add(sp);
  }
  const glossaryText = buildGlossaryPromptBlock(
    Array.from(speakerSet),
    options?.customGlossary
  );
  const glossaryBlock = glossaryText ? `\n【本场成员与开黑词典】\n${glossaryText}\n` : "";

  const timingSection = hasMicSlots
    ? `【TS3 服务端物理捕获的逐句精确开麦时间槽（100% 物理准确，严禁猜错说话人）】\n` +
      allMicSlots
        .map((sl) => {
          const tags: string[] = [];
          if (sl.isClipping) tags.push("爆麦");
          if (sl.isOverlap) tags.push("叠麦");
          return `- [${sl.id}] 音频 ${formatCompactSlotClock(sl.compactStartSec)}-${formatCompactSlotClock(sl.compactEndSec)} => 原片 ${sl.origStartSec}s-${sl.origEndSec}s | ${sl.speaker}${tags.length ? ` (${tags.join(",")})` : ""}`;
        })
        .join("\n")
    : `【原片时间段与说话人映射】\n` +
      batch.segments
        .map((s) => {
          const tags: string[] = [];
          if (s.isClipping) tags.push("爆麦");
          if (s.isOverlap) tags.push("多人叠麦");
          tags.push(`峰值${s.peakDb}dB`);
          return `- 音频内 [${formatClockSec(s.compactStartSec)}-${formatClockSec(s.compactEndSec)}] => 原片秒数 [${s.origStartSec}s - ${s.origEndSec}s] | 说话人: ${s.speakers.join("、")} | ${tags.join(" ")}`;
        })
        .join("\n");

  const batchLabel =
    totalBatches && totalBatches > 0
      ? `第 ${batch.batchIndex + 1}/${totalBatches} 批`
      : `第 ${batch.batchIndex + 1} 批（录制中实时分段）`;

  const prevParts: string[] = [];
  if (prevContext?.batchSummary) {
    prevParts.push(`上一段小结：${prevContext.batchSummary}`);
  }
  if (prevContext?.tailLines && prevContext.tailLines.length > 0) {
    prevParts.push(`上一段末尾原话：\n${prevContext.tailLines.map((l) => `  ${l}`).join("\n")}`);
  }
  const prevBlock =
    prevParts.length > 0
      ? `\n【上一段前情提要（仅供衔接代词、伏笔与内部梗，请勿重复输出到本批 entries 中）】\n${prevParts.join("\n")}\n`
      : "";

  const slotEntryField = hasMicSlots
    ? `      "uttId": "对应上方物理开麦槽 ID，如 utt-1234（若一句跨同人相邻两槽填首槽 ID）",\n`
    : "";
  const slotHlFields = hasMicSlots
    ? `      "startUttId": "高光起始铺垫句的 uttId",\n      "endUttId": "高光包袱说完/笑声收尾那句的 uttId",\n`
    : "";

  return `你是一个精准且懂梗的 TeamSpeak 开黑语音观察员。下面是一段拼接后的紧凑开黑语音（${batchLabel}，纯人声时长 ${batch.durationSec} 秒），已剔除大段静音：
${glossaryBlock}
${timingSection}
${prevBlock}
请直接认真听原声（注意捕捉笑声、破防颤音、叹气、阴阳怪气、大喊、叠麦等真实语气！），并严格输出一个纯 JSON 对象（不要任何多余解释文字），格式如下：
{
  "batchSummary": "140-260字。请抓大放小：先用一句交代本时段在打什么/战局大势，再展开讲清 1-2 个最搞笑、最离谱或最有节目效果的核心事件与前因后果；果断忽略无聊的日常报点、单句碎碎念和琐碎操作，绝不要写成流水账报菜名",
  "entries": [
    {
${slotEntryField}      "origStartSec": 12.5,
      "origEndSec": 16.8,
      "speaker": "必须严格使用对应开麦槽的 TS3 原昵称",
      "text": "准确还原原话（结合词典纠正队友ID谐音与游戏黑话，保持口语原汁原味）",
      "emotion": "2-4字真实语气情绪标签，如：爆笑/红温破防/阴阳怪气/叹气无奈/兴奋激动/紧张/平静"
    }
  ],
  "keywords": [
    { "word": "本段有意思的专属梗词或游戏专词（2-6字，严禁填我操/卧槽/不是/哥们儿/这个/那个等口头禅或脏话）", "weight": 4, "speaker": "说话人TS3原昵称" }
  ],
  "highlightCandidates": [
    {
${slotHlFields}      "origStartSec": 12.0,
      "origEndSec": 28.0,
      "title": "6-14字有梗且好懂的高光标题",
      "reason": "1句具体说明铺垫与笑点（基于真实听到的语气或反转）",
      "category": "funny|rage|quote|chaos|moment",
      "speakers": ["说话人A"]
    }
  ]
}

铁律：
1. ${
    hasMicSlots
      ? "必须逐条对照【物理开麦时间槽】填写 uttId 与对应 speaker，忽略纯呼吸/键盘杂音槽，绝不要把几十秒的多句话合并塞进同一个大区间时间戳！"
      : "origStartSec 和 origEndSec 必须使用上面映射表里的【原片秒数】（数字，单位秒），尽量细粒度切分每句起止时间。"
  }
2. 覆盖从开头到结尾每一段有效对话（不要偷懒丢掉段尾对话）；highlightCandidates 本批挑 0-5 个真正值得剪辑回放的名场面（没亮点返回空数组），务必保证从铺垫开头到核心包袱与笑声收尾完整包住（10-55秒自然收尾），绝不在笑点出来前截断。
3. 严格合法 JSON，不要包含注释。`;
}

/** 独立可复用的单批原生音频分析函数（物理开麦槽锁定说话人与精确时间戳；严禁将截断 JSON 写入缓存） */
export async function analyzeCompactAudioBatch(options: {
  baseUrl: string;
  apiKey: string;
  model: string;
  batch: CompactAudioBatch;
  totalBatches?: number;
  prevContext?: PrevBatchContext;
  activeSpeakers?: string[];
  customGlossary?: string;
  timeoutMs?: number;
  maxAttempts?: number;
  signal?: AbortSignal;
}): Promise<RecapCachedAudioBatch> {
  const { batch } = options;
  const prompt = buildBatchPrompt(batch, options.totalBatches, options.prevContext, {
    activeSpeakers: options.activeSpeakers,
    customGlossary: options.customGlossary,
  });
  const b64 = batch.audioBuffer.toString("base64");

  const res = await callChatCompletion({
    baseUrl: options.baseUrl,
    apiKey: options.apiKey,
    model: options.model,
    temperature: 0.3,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: prompt },
          {
            type: "input_audio",
            input_audio: { data: b64, format: batch.format },
          },
        ],
      },
    ],
    timeoutMs: options.timeoutMs ?? 480_000,
    stream: true,
    maxAttempts: options.maxAttempts ?? 2,
    signal: options.signal,
  });

  if (res.finishReason === "length") {
    throw new AudioBatchTruncatedError(
      `第 ${batch.batchIndex + 1} 批音频输出达到长度上限被截断 (finish_reason=length)`
    );
  }

  let parsed: Partial<AudioBatchParsed>;
  try {
    parsed = parseJsonLoosely<Partial<AudioBatchParsed>>(res.content);
  } catch (parseErr) {
    throw new AudioBatchTruncatedError(
      `第 ${batch.batchIndex + 1} 批音频返回非完整 JSON: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AudioBatchTruncatedError(`第 ${batch.batchIndex + 1} 批音频返回结构异常`);
  }

  const slotMap = new Map<string, RecapMicSlot>();
  const orderedSlots: RecapMicSlot[] = [];
  for (const seg of batch.segments) {
    if (seg.micSlots) {
      for (const sl of seg.micSlots) {
        slotMap.set(sl.id, sl);
        orderedSlots.push(sl);
      }
    }
  }

  const entries: RecapCachedAudioBatch["entries"] = [];
  const keywords: RecapCachedAudioBatch["keywords"] = [];
  const highlightCandidates: RecapCachedAudioBatch["highlightCandidates"] = [];
  let batchSummary = "";

  if (typeof parsed.batchSummary === "string") {
    batchSummary = parsed.batchSummary.trim().slice(0, 480);
  }
  const minAllowedSec = Math.max(0, batch.windowStartSec - 5);
  const maxAllowedSec = batch.windowEndSec + 5;

  if (Array.isArray(parsed.entries)) {
    for (const e of parsed.entries) {
      if (!e || typeof e.text !== "string" || !e.text.trim()) continue;
      const uttId = typeof e.uttId === "string" && e.uttId.trim() ? e.uttId.trim() : undefined;
      const matchedSlot = uttId ? slotMap.get(uttId) : undefined;

      if (matchedSlot) {
        // 物理开麦槽锁定精确说话人与 0.01s 精确起止时间
        entries.push({
          uttId: matchedSlot.id,
          origStartSec: matchedSlot.origStartSec,
          origEndSec: matchedSlot.origEndSec,
          speaker: matchedSlot.speaker,
          text: e.text.trim(),
          emotion: String(e.emotion || "平静").trim(),
        });
      } else {
        const rawS = Number(e.origStartSec);
        const rawE = Number(e.origEndSec);
        const origStartSec = Number.isFinite(rawS)
          ? Math.max(minAllowedSec, Math.min(maxAllowedSec, rawS))
          : batch.segments[0]?.origStartSec || 0;
        const origEndSec = Number.isFinite(rawE)
          ? Math.max(origStartSec, Math.min(maxAllowedSec, rawE))
          : Math.max(origStartSec, batch.segments[0]?.origEndSec || origStartSec);
        entries.push({
          // 仅保留在本批 slotMap 校验通过的 uttId；丢弃模型跨批幻觉 ID，避免全局合并时覆盖无关说话人
          uttId: undefined,
          origStartSec: Number(origStartSec.toFixed(2)),
          origEndSec: Number(origEndSec.toFixed(2)),
          speaker: String(e.speaker || batch.segments[0]?.speakers[0] || "成员"),
          text: e.text.trim(),
          emotion: String(e.emotion || "平静").trim(),
        });
      }
    }
  }
  if (Array.isArray(parsed.keywords)) {
    for (const kw of parsed.keywords) {
      if (kw?.word && !isStopwordOrProfanity(String(kw.word))) {
        keywords.push({
          word: String(kw.word).trim(),
          weight: Math.max(1, Math.min(10, Number(kw.weight) || 2)),
          speaker: kw.speaker ? String(kw.speaker).trim() : undefined,
        });
      }
    }
  }
  if (Array.isArray(parsed.highlightCandidates)) {
    for (const hc of parsed.highlightCandidates) {
      if (!hc || typeof hc.title !== "string") continue;
      const startSlot =
        typeof hc.startUttId === "string" ? slotMap.get(hc.startUttId.trim()) : undefined;
      const endSlot =
        typeof hc.endUttId === "string" ? slotMap.get(hc.endUttId.trim()) : undefined;
      const origStartSec = startSlot
        ? startSlot.origStartSec
        : Math.max(0, Number(hc.origStartSec) || 0);
      const origEndSec = endSlot
        ? Math.max(origStartSec + 1, endSlot.origEndSec)
        : Math.max(origStartSec + 1, Number(hc.origEndSec) || origStartSec + 10);

      let speakers = Array.isArray(hc.speakers) ? hc.speakers.map(String) : [];
      if (orderedSlots.length > 0 && (startSlot || endSlot)) {
        const slotSpeakers = Array.from(
          new Set(
            orderedSlots
              .filter((s) => s.origEndSec >= origStartSec && s.origStartSec <= origEndSec)
              .map((s) => s.speaker)
          )
        );
        if (slotSpeakers.length > 0) speakers = slotSpeakers;
      }

      highlightCandidates.push({
        startUttId: startSlot?.id,
        endUttId: endSlot?.id,
        origStartSec: Number(origStartSec.toFixed(2)),
        origEndSec: Number(origEndSec.toFixed(2)),
        title: hc.title.trim(),
        reason: String(hc.reason || "").trim(),
        category: normalizeCategory(hc.category),
        speakers,
      });
    }
  }

  if (entries.length === 0 && !batchSummary && batch.durationSec >= 5) {
    throw new AudioBatchTruncatedError(
      `第 ${batch.batchIndex + 1} 批音频未返回有效对话或小结（空对象）`
    );
  }

  return {
    batchIndex: batch.batchIndex,
    durationSec: batch.durationSec,
    windowStartSec: batch.windowStartSec,
    windowEndSec: batch.windowEndSec,
    fingerprint: batch.fingerprint,
    promptTokens: res.usage.promptTokens,
    completionTokens: res.usage.completionTokens,
    totalTokens: res.usage.totalTokens,
    batchSummary: batchSummary || undefined,
    entries,
    keywords,
    highlightCandidates,
  };
}

/** 合并两半拆批分析结果（遇到超密 8 分钟截断自动对半重听时使用） */
function mergeSplitBatchResults(
  plan: CompactAudioBatchPlan,
  first: RecapCachedAudioBatch,
  second: RecapCachedAudioBatch
): RecapCachedAudioBatch {
  const summaries = [first.batchSummary, second.batchSummary].filter(Boolean);
  return {
    batchIndex: plan.batchIndex,
    durationSec: plan.durationSec,
    windowStartSec: plan.windowStartSec,
    windowEndSec: plan.windowEndSec,
    fingerprint: plan.fingerprint,
    promptTokens: first.promptTokens + second.promptTokens,
    completionTokens: first.completionTokens + second.completionTokens,
    totalTokens: first.totalTokens + second.totalTokens,
    batchSummary: summaries.length > 0 ? summaries.join("\n").slice(0, 520) : undefined,
    entries: [...first.entries, ...second.entries].sort((a, b) => a.origStartSec - b.origStartSec),
    keywords: [...first.keywords, ...second.keywords],
    highlightCandidates: [...first.highlightCandidates, ...second.highlightCandidates],
  };
}

/**
 * 为超长/稀疏录音按非空活跃时间窗智能分配对话原文预算：
 * - 静音空窗绝不占配额，剩余预算按各活跃窗口句数动态返还；
 * - 同权重对话按均匀时间步长抽样（不再偏向窗口开头），兼顾高光前后上下文！
 */
export function buildBalancedTranscriptDigest(
  entries: AudioBatchParsed["entries"],
  candidates: AudioBatchParsed["highlightCandidates"],
  durationSec: number,
  maxChars = 26000
): string {
  const formatEntry = (e: AudioBatchParsed["entries"][number]) =>
    `[${formatClockSec(e.origStartSec)}/${e.origStartSec.toFixed(1)}s] ${e.speaker} (${e.emotion}): ${e.text}`;

  const allLines = entries.map(formatEntry);
  const fullText = allLines.join("\n");
  if (fullText.length <= maxChars) return fullText;

  const bucketCount = Math.max(6, Math.min(24, Math.ceil(durationSec / 900)));
  const safeDur = Math.max(1, durationSec);
  const bucketDur = safeDur / bucketCount;

  const buckets: Array<{ index: number; items: AudioBatchParsed["entries"] }> = Array.from(
    { length: bucketCount },
    (_, index) => ({ index, items: [] })
  );
  for (const e of entries) {
    const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor(e.origStartSec / bucketDur)));
    buckets[idx].items.push(e);
  }

  const activeBuckets = buckets.filter((b) => b.items.length > 0);
  if (activeBuckets.length === 0) return "";

  // 预算仅分配给有内容的活跃窗口：50% 均分保底 + 50% 按各窗对话密度比例分配
  const totalActiveEntries = activeBuckets.reduce((sum, b) => sum + b.items.length, 0);
  const baseHalf = Math.floor(maxChars * 0.5);
  const propHalf = maxChars - baseHalf;
  const basePerActive = Math.floor(baseHalf / activeBuckets.length);

  const budgets = activeBuckets.map(
    (b) => basePerActive + Math.floor((propHalf * b.items.length) / Math.max(1, totalActiveEntries))
  );

  // 把自然长度小于配额的窗口盈余，继续滚给仍需要预算的窗口
  const rawLens = activeBuckets.map((b) =>
    b.items.reduce((sum, e) => sum + formatEntry(e).length + 1, 0)
  );
  let surplus = 0;
  const needy: number[] = [];
  for (let i = 0; i < activeBuckets.length; i++) {
    if (rawLens[i] < budgets[i]) {
      surplus += budgets[i] - rawLens[i];
      budgets[i] = rawLens[i];
    } else if (rawLens[i] > budgets[i]) {
      needy.push(i);
    }
  }
  if (surplus > 0 && needy.length > 0) {
    const extraPerNeedy = Math.floor(surplus / needy.length);
    for (const idx of needy) {
      budgets[idx] = Math.min(rawLens[idx], budgets[idx] + extraPerNeedy);
    }
  }

  const outSections: string[] = [];
  for (let i = 0; i < activeBuckets.length; i++) {
    const b = activeBuckets[i];
    const list = b.items;
    const budget = Math.max(240, budgets[i]);
    const wStart = formatClockSec(b.index * bucketDur);
    const wEnd = formatClockSec((b.index + 1) * bucketDur);

    const scored = list.map((e, origIdx) => {
      let score = 0;
      const nearCandidate = candidates.some(
        (c) => e.origStartSec >= c.origStartSec - 12 && e.origStartSec <= c.origEndSec + 12
      );
      if (nearCandidate) score += 4;
      if (classifyEmotion(e.emotion) !== "calm") score += 2;
      if (e.text.length >= 10) score += 1;
      return { e, origIdx, score, line: formatEntry(e) };
    });

    // 高分优先；同一分数层内按二进制均匀分布次序抽取，彻底避免偏向窗口开头
    const groupedByScore = new Map<number, typeof scored>();
    for (const item of scored) {
      const arr = groupedByScore.get(item.score) || [];
      arr.push(item);
      groupedByScore.set(item.score, arr);
    }
    const ordered: typeof scored = [];
    const scoresDesc = Array.from(groupedByScore.keys()).sort((a, b2) => b2 - a);
    for (const sc of scoresDesc) {
      const group = groupedByScore.get(sc)!;
      // 在同分桶内按均匀间隔重排（先取头尾、再递归二分中点），无论预算截在哪都能覆盖全窗
      const n = group.length;
      const visited = new Set<number>();
      const queue: Array<[number, number]> = [[0, n - 1]];
      if (n > 0) {
        visited.add(0);
        ordered.push(group[0]);
      }
      if (n > 1) {
        visited.add(n - 1);
        ordered.push(group[n - 1]);
      }
      while (queue.length > 0 && visited.size < n) {
        const [lo, hi] = queue.shift()!;
        if (hi - lo <= 1) continue;
        const mid = Math.floor((lo + hi) / 2);
        if (!visited.has(mid)) {
          visited.add(mid);
          ordered.push(group[mid]);
        }
        queue.push([lo, mid], [mid, hi]);
      }
    }

    const picked: typeof scored = [];
    let used = 0;
    for (const item of ordered) {
      if (used + item.line.length + 1 > budget && picked.length > 0) continue;
      picked.push(item);
      used += item.line.length + 1;
    }
    picked.sort((a, b2) => a.origIdx - b2.origIdx);

    outSections.push(
      `--- 时段 ${wStart}~${wEnd}（共 ${list.length} 句，精选 ${picked.length} 句）---\n` +
        picked.map((p) => p.line).join("\n")
    );
  }

  return outSections.join("\n");
}

/** 清理历史录音中可能混入的音乐 Bot（如切歌改名后的 🎵 歌名）并重新归一化人类成员占比 */
export function sanitizeSessionBots(session: RecapSessionDetail): {
  utterances: RecapUtterance[];
  speakerStats: RecapSpeakerStat[];
  speakers: string[];
  interactions: RecapSessionDetail["interactions"];
  timeline: RecapSessionDetail["timeline"];
  removedBotSpeakers: string[];
} {
  const statBySpeaker = new Map<string, RecapSpeakerStat>();
  for (const s of session.speakerStats) {
    statBySpeaker.set(s.speaker, s);
  }
  const songTitlePrefixes = new Set<string>();
  for (const sm of session.songMarks || []) {
    const clean = (sm.title || "").trim().toLowerCase();
    if (clean) songTitlePrefixes.add(clean);
  }

  const removedSet = new Set<string>();
  const isBot = (name: string, uid?: string) => {
    if (isIgnoredRecapSpeaker(name, { uid, allowLegacyMusicPrefix: false })) {
      removedSet.add(name);
      return true;
    }
    // 针对历史旧档中切歌改名残留的 `🎵 <歌名>`：仅当命中点歌记录或发言量极低（<=5句且<120s）时才判定为音乐 Bot，避免误伤名字带音符的真人玩家
    const trimmed = (name || "").trim();
    if (/^🎵\s+\S/u.test(trimmed)) {
      const afterNote = trimmed.replace(/^🎵\s+/u, "").trim().toLowerCase();
      const st = statBySpeaker.get(name);
      const matchesSong =
        afterNote.length >= 2 &&
        Array.from(songTitlePrefixes).some(
          (title) => title.startsWith(afterNote) || afterNote.startsWith(title)
        );
      const looksLikeLeak = !st || (st.utteranceCount <= 5 && st.speakingSec < 120);
      if (matchesSong || looksLikeLeak) {
        removedSet.add(name);
        return true;
      }
    }
    return false;
  };

  // 先剥离历史派生合成句，确保物理发言基准干净、重复分析 100% 幂等
  const utterances = session.utterances.filter(
    (u) => !isSyntheticUtteranceId(u.id) && !isBot(u.speaker, u.uid)
  );
  const rawStats = session.speakerStats.filter((s) => !isBot(s.speaker, s.uid));
  const totalSec = rawStats.reduce((sum, s) => sum + s.speakingSec, 0);
  const speakerStats: RecapSpeakerStat[] = rawStats
    .map((s) => ({
      ...s,
      speakingRatio:
        totalSec > 0 ? Number(((s.speakingSec / totalSec) * 100).toFixed(1)) : s.speakingRatio,
    }))
    .sort((a, b) => b.speakingSec - a.speakingSec);
  const speakers = speakerStats.map((s) => s.speaker);
  const interactions = session.interactions.filter(
    (i) => !isBot(i.from) && !isBot(i.to)
  );
  const timeline = session.timeline.map((pt) => {
    const cleanSp = pt.speakers.filter((sp) => !isBot(sp));
    return cleanSp.length === pt.speakers.length
      ? pt
      : { ...pt, speakers: cleanSp, activeCount: Math.min(pt.activeCount, cleanSp.length) };
  });

  return {
    utterances,
    speakerStats,
    speakers,
    interactions,
    timeline,
    removedBotSpeakers: Array.from(removedSet),
  };
}

/** 按时间分段分层整理高光候选，避免超长 6 小时录音里 160 条候选堆在一起导致后半夜被模型忽视 */
function buildStratifiedCandidateDigest(
  candidates: AudioBatchParsed["highlightCandidates"],
  durationSec: number
): string {
  if (candidates.length === 0) {
    return "无候选（可从下方对话时间轴中自行挑选最值得回听的片段）";
  }
  const sorted = [...candidates].sort((a, b) => a.origStartSec - b.origStartSec);
  if (sorted.length <= 28 || durationSec < 1800) {
    return sorted
      .map(
        (c, i) =>
          `${i + 1}. [${formatClockSec(c.origStartSec)}~${formatClockSec(c.origEndSec)} | ${c.origStartSec}s-${c.origEndSec}s] (${c.category}) ${c.title} | ${c.speakers.join("、")} | ${c.reason}`
      )
      .join("\n");
  }

  const bucketSec = durationSec > 7200 ? 3600 : 1800;
  const bucketCount = Math.max(2, Math.ceil(durationSec / bucketSec));
  const perBucketMax = Math.max(6, Math.min(12, Math.floor(64 / bucketCount)));

  const blocks: string[] = [];
  let seq = 1;
  for (let b = 0; b < bucketCount; b++) {
    const bs = b * bucketSec;
    const be = Math.min(durationSec, (b + 1) * bucketSec);
    const inBucket = sorted.filter((c) => c.origStartSec >= bs && c.origStartSec < be);
    if (inBucket.length === 0) continue;

    // 若该小时候选超过上限，按时间均匀抽样保留，确保前中后段全覆盖
    let picked = inBucket;
    if (inBucket.length > perBucketMax) {
      picked = [];
      const step = inBucket.length / perBucketMax;
      for (let k = 0; k < perBucketMax; k++) {
        picked.push(inBucket[Math.min(inBucket.length - 1, Math.floor(k * step))]);
      }
    }

    const lines = picked.map((c) => {
      const idx = seq++;
      return `  ${idx}. [${formatClockSec(c.origStartSec)}~${formatClockSec(c.origEndSec)} | ${c.origStartSec}s-${c.origEndSec}s] (${c.category}) ${c.title} | ${c.speakers.join("、")} | ${c.reason}`;
    });
    blocks.push(`--- 时段 ${formatClockSec(bs)} ~ ${formatClockSec(be)}（共 ${inBucket.length} 个候选）---\n${lines.join("\n")}`);
  }
  return blocks.join("\n");
}

/** 根据场次时长计算合理的自动高光精选目标数量 */
export function getTargetHighlightRange(durationSec: number): { min: number; max: number } {
  if (durationSec < 120) return { min: 1, max: 2 };
  if (durationSec < 900) return { min: 2, max: 4 };
  if (durationSec < 3600) return { min: 4, max: 6 };
  if (durationSec < 10800) return { min: 6, max: 9 };
  return { min: 8, max: 12 };
}

/** 将 AI 选出的高光起止秒精准对齐到真实对话句边界（铺垫前留 0.9s，笑声收尾后留 1.5s，绝不在笑点中间截断） */
export function snapHighlightBounds(
  spec: { startSec: number; endSec: number; startUttId?: string; endUttId?: string },
  utterances: ReadonlyArray<RecapUtterance>,
  totalDurationSec: number
): { startSec: number; endSec: number; speakers: string[] } {
  const uttById = new Map<string, RecapUtterance>();
  for (const u of utterances) uttById.set(u.id, u);

  let start = Math.max(0, Math.min(totalDurationSec - 1, Number(spec.startSec) || 0));
  let end = Math.max(start + 2, Math.min(totalDurationSec, Number(spec.endSec) || start + 14));

  const startU = spec.startUttId ? uttById.get(spec.startUttId) : undefined;
  const endU = spec.endUttId ? uttById.get(spec.endUttId) : undefined;
  if (startU) start = startU.startSec;
  if (endU) end = Math.max(start + 1.5, endU.endSec);

  if (!startU || !endU) {
    // 找覆盖该选区的首尾真实说话句，确保整句说完再收刀
    const overlapping = utterances.filter((u) => u.endSec >= start - 1.5 && u.startSec <= end + 1.5);
    if (overlapping.length > 0) {
      if (!startU) {
        const first = overlapping[0];
        if (start - first.startSec >= 0 && start - first.startSec <= 4.0) {
          start = first.startSec;
        }
      }
      if (!endU) {
        const last = overlapping[overlapping.length - 1];
        if (last.endSec - end >= 0 && last.endSec - end <= 5.0) {
          end = last.endSec;
        }
      }
    }
  }

  // 智能剔除高光内部的超长冷场静音（>11.5s 空档）：拆成若干密集对话岛，保留最密集精彩的一段，绝不让听众干等 20 秒死寂
  const insideUtts = utterances
    .filter((u) => u.endSec >= start - 0.5 && u.startSec <= end + 0.5)
    .sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  if (insideUtts.length >= 2) {
    const clusters: RecapUtterance[][] = [[insideUtts[0]]];
    let clusterEnd = insideUtts[0].endSec;
    for (let i = 1; i < insideUtts.length; i++) {
      const u = insideUtts[i];
      if (u.startSec - clusterEnd > 11.5) {
        clusters.push([u]);
        clusterEnd = u.endSec;
      } else {
        clusters[clusters.length - 1].push(u);
        if (u.endSec > clusterEnd) clusterEnd = u.endSec;
      }
    }
    if (clusters.length > 1) {
      const scoreCluster = (cl: RecapUtterance[]) => {
        const speechSec = cl.reduce((sum, x) => sum + Math.max(0.3, x.endSec - x.startSec), 0);
        const voicedCount = cl.filter((x) => Boolean(x.text && x.text.trim())).length;
        const hotCount = cl.filter((x) => x.isClipping || x.isOverlap).length;
        return speechSec * 2 + voicedCount * 2.2 + cl.length * 0.8 + hotCount * 1.5;
      };
      let best = clusters[0];
      let bestScore = scoreCluster(best);
      for (let i = 1; i < clusters.length; i++) {
        const sc = scoreCluster(clusters[i]);
        if (sc > bestScore) {
          bestScore = sc;
          best = clusters[i];
        }
      }
      start = best[0].startSec;
      end = Math.max(...best.map((x) => x.endSec));
    }
  }

  // 自然铺垫与余韵：前 0.9s，后 1.5s；最长 58s 避免无休止拖沓
  let finalStart = Math.max(0, Number((start - 0.9).toFixed(2)));
  let finalEnd = Math.min(totalDurationSec, Number((end + 1.5).toFixed(2)));
  if (finalEnd - finalStart < 5) {
    finalEnd = Math.min(totalDurationSec, Number((finalStart + 6).toFixed(2)));
  }
  if (finalEnd - finalStart > 58) {
    // 超出 58s 时尽量保留尾部核心包袱（从后往前截取 58s，但优先对齐到完整句开头）
    const targetStart = finalEnd - 58;
    const firstAfter = utterances.find((u) => u.startSec >= targetStart - 1 && u.startSec < finalEnd - 8);
    finalStart = Math.max(0, Number(((firstAfter ? firstAfter.startSec : targetStart) - 0.6).toFixed(2)));
    if (finalEnd - finalStart > 60) {
      finalEnd = Number((finalStart + 58).toFixed(2));
    }
  }

  const speakers = Array.from(
    new Set(
      utterances
        .filter((u) => u.endSec >= finalStart && u.startSec <= finalEnd)
        .map((u) => u.speaker)
    )
  );
  return { startSec: finalStart, endSec: finalEnd, speakers };
}

/**
 * 零丢句对话回填器：
 * 1. 优先按物理 uttId 精确绑定（同一 uttId 被 AI 拆成多句时生成有序子句保留全部内容）
 * 2. 无 uttId 的旧缓存/补充句按最大时间重叠度匹配
 * 3. 仍未匹配但有效的 AI 对话作为合成语音段保留，确保 100% 听到的原话在逐字稿中可搜可听！
 */
export function mergeEntriesIntoUtterances(
  baseUtterances: ReadonlyArray<RecapUtterance>,
  allEntries: ReadonlyArray<RecapCachedAudioBatch["entries"][number]>,
  speakerCount: number,
  removedBotSpeakers?: ReadonlySet<string>
): RecapUtterance[] {
  // 严格从物理 TS3 发言重建，剥离旧次运行遗留的派生子句(#2)/合成句(ai-utt-)，保证重复复用缓存 100% 幂等零膨胀
  const result: RecapUtterance[] = baseUtterances
    .filter((u) => !isSyntheticUtteranceId(u.id))
    .map((u) => ({
      ...u,
      text: undefined,
      emotion: undefined,
      emotionKey: undefined,
    }));
  const uttById = new Map<string, RecapUtterance>();
  for (const u of result) uttById.set(u.id, u);

  const isIgnoredEntrySpeaker = (speaker: string) =>
    Boolean(removedBotSpeakers?.has(speaker)) ||
    isIgnoredRecapSpeaker(speaker, { allowLegacyMusicPrefix: false });

  const usedEntryIndices = new Set<number>();
  const uttIdUsageCount = new Map<string, number>();
  const extras: RecapUtterance[] = [];

  // Pass 1：精确 uttId 物理绑定（支持跨批尾段 ~tail 归并回原物理槽位）
  for (let idx = 0; idx < allEntries.length; idx++) {
    const e = allEntries[idx];
    if (!e.uttId || !e.text?.trim() || isIgnoredEntrySpeaker(e.speaker)) continue;
    const baseId = e.uttId.endsWith("~tail") ? e.uttId.slice(0, -5) : e.uttId;
    const target = uttById.get(baseId);
    if (!target) continue;
    usedEntryIndices.add(idx);
    const seen = uttIdUsageCount.get(baseId) || 0;
    uttIdUsageCount.set(baseId, seen + 1);
    if (seen === 0) {
      target.text = e.text.trim();
      target.emotion = e.emotion;
      target.emotionKey = classifyEmotion(e.emotion);
    } else {
      // 同一物理长句被拆成多条时保留为有序子句，优先使用校验在槽位区间内的真实起点秒数
      const rawStart =
        Number.isFinite(e.origStartSec) &&
        e.origStartSec >= target.startSec &&
        e.origStartSec <= target.endSec
          ? e.origStartSec
          : Math.min(target.endSec, target.startSec + seen * 0.2);
      extras.push({
        ...target,
        id: `${target.id}#${seen + 1}`,
        startSec: Number(rawStart.toFixed(2)),
        text: e.text.trim(),
        emotion: e.emotion,
        emotionKey: classifyEmotion(e.emotion),
      });
    }
  }

  // Pass 2：无 uttId 或未直接命中的条目按时间重叠度回填剩余空槽（绝不让被净化 Bot 的旧缓存歌词覆盖真人发言）
  for (const u of result) {
    if (u.text) continue;
    let bestIdx = -1;
    let bestScore = -Infinity;
    for (let idx = 0; idx < allEntries.length; idx++) {
      if (usedEntryIndices.has(idx)) continue;
      const e = allEntries[idx];
      if (isIgnoredEntrySpeaker(e.speaker)) continue;
      if (e.speaker !== u.speaker && speakerCount > 1) continue;
      const overlap = Math.min(u.endSec, e.origEndSec) - Math.max(u.startSec, e.origStartSec);
      const startDist = Math.abs(u.startSec - e.origStartSec);
      if (overlap <= -1.2 && startDist > 1.2) continue;
      const score = overlap * 10 - startDist;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = idx;
      }
    }
    if (bestIdx >= 0) {
      usedEntryIndices.add(bestIdx);
      const matched = allEntries[bestIdx];
      u.text = matched.text.trim();
      u.emotion = matched.emotion;
      u.emotionKey = classifyEmotion(matched.emotion);
    }
  }

  // Pass 3：仍未对齐到物理槽的有效 AI 对话保留为合成句，杜绝漏句
  let syntheticSeq = 1;
  for (let idx = 0; idx < allEntries.length; idx++) {
    if (usedEntryIndices.has(idx)) continue;
    const e = allEntries[idx];
    const cleanText = (e.text || "").trim();
    if (cleanText.length < 2) continue;
    if (isIgnoredEntrySpeaker(e.speaker)) continue;
    const startSec = Number(Math.max(0, e.origStartSec).toFixed(2));
    const endSec = Number(Math.max(startSec + 0.5, e.origEndSec).toFixed(2));
    extras.push({
      id: `ai-utt-${syntheticSeq++}`,
      speaker: e.speaker,
      startSec,
      endSec,
      durationSec: Number((endSec - startSec).toFixed(2)),
      avgDb: -24,
      peakDb: -12,
      isClipping: false,
      isOverlap: false,
      text: cleanText,
      emotion: e.emotion,
      emotionKey: classifyEmotion(e.emotion),
    });
  }

  return [...result, ...extras].sort(
    (a, b) => a.startSec - b.startSec || a.id.localeCompare(b.id)
  );
}

/** 为成员最佳金句在原声逐字稿中反查精确起始秒数（严格限定本人发言 + 足够重合度，宁缺毋滥绝不跳错句） */
export function findBestQuoteSec(
  speaker: string,
  bestQuote: string,
  utterances: ReadonlyArray<RecapUtterance>
): number | undefined {
  const norm = (s: string) => s.replace(/[\s，。！？、；：“”"'.,!?;:（）()…—\-]/g, "").toLowerCase();
  const target = norm(bestQuote || "");
  if (target.length < 3) return undefined;

  // 严格限定在说话人本人原话中匹配，绝不跨人误跳
  const candidates = utterances.filter((u) => u.text && u.speaker === speaker);
  if (candidates.length === 0) return undefined;

  let bestSec: number | undefined;
  let bestScore = 0;

  for (const u of candidates) {
    const txt = norm(u.text || "");
    if (txt.length < 3) continue;
    if (txt.includes(target)) {
      const ratio = target.length / txt.length;
      const score = 0.78 + ratio * 0.22;
      if (score > bestScore) {
        bestScore = score;
        bestSec = u.startSec;
      }
      continue;
    }
    // 反向包含仅在原话足够长且覆盖目标金句至少 45% 时才认可（防止单字/短词误中）
    if (txt.length >= 4 && target.includes(txt) && txt.length / target.length >= 0.45) {
      const ratio = txt.length / target.length;
      const score = 0.65 + ratio * 0.25;
      if (score > bestScore) {
        bestScore = score;
        bestSec = u.startSec;
      }
      continue;
    }
    // 计算 2-gram 重合度（要求足够高置信度）
    const grams = new Set<string>();
    for (let i = 0; i < target.length - 1; i++) grams.add(target.slice(i, i + 2));
    let hit = 0;
    for (const g of grams) {
      if (txt.includes(g)) hit++;
    }
    const score = grams.size > 0 ? hit / grams.size : 0;
    if (score >= 0.55 && score > bestScore) {
      bestScore = score;
      bestSec = u.startSec;
    }
  }
  return bestSec !== undefined ? Number(bestSec.toFixed(1)) : undefined;
}

/** 构造整场开黑战报最终汇总 Prompt（全时段均衡覆盖 + 阶段故事流 + 弹性高光 + 干净词云） */
function buildSessionSummaryPrompt(
  session: RecapSessionDetail,
  batchSummaries: string[],
  balancedTranscript: string,
  candidates: AudioBatchParsed["highlightCandidates"],
  customGlossary?: string
): string {
  const speakerSummary = session.speakerStats
    .map((s) => {
      const notes: string[] = [];
      if (s.clippingCount >= 5) notes.push(`爆麦${s.clippingCount}次`);
      return `- ${s.speaker}: 发言 ${formatClockSec(s.speakingSec)} (占比 ${s.speakingRatio}%), ${s.utteranceCount}句${notes.length > 0 ? ` · ${notes.join(" / ")}` : ""}`;
    })
    .join("\n");

  const interactionSummary =
    session.interactions.length > 0
      ? session.interactions
          .slice(0, 6)
          .map((i) => `- ${i.from} → ${i.to}: 接话 ${i.replyCount} 次`)
          .join("\n")
      : "暂无明显高频接话对";

  const songSummary =
    session.songMarks.length > 0
      ? session.songMarks
          .map((s) => `- [${formatClockSec(s.offsetSec)}] 《${s.title}》- ${s.artist} (点歌人: ${s.requestedBy})`)
          .join("\n")
      : "本场未播放音乐";

  const candidateText = buildStratifiedCandidateDigest(candidates, session.durationSec);
  const hlRange = getTargetHighlightRange(session.durationSec);
  const usePhases = session.durationSec >= 900 || batchSummaries.length >= 3;
  const phaseCountGuide =
    session.durationSec >= 14400
      ? "5-7"
      : session.durationSec >= 5400
      ? "4-6"
      : "3-4";

  const summaryGuide = usePhases
    ? "100-180字整晚一句话大脉络总述（快速交代今晚玩了哪几个游戏/大致经历了哪几个大阶段，绝不和下面 chapters 重复抠细节）。"
    : "150-320字。请用熟人老友在群里复盘的轻松口吻自然写成 1-2 段舒服的话，抓大放小把最核心的 1-2 个搞笑事件讲清前因后果，提及关键笑点时直接在句中附时间标记 `[MM:SS]`。";

  const chaptersField = usePhases
    ? `  "chapters": [
    {
      "title": "6-16字自然口语阶段标题（按真实切换游戏/大话题划分，如：等更新先开把斗魂 / 说好打人机结果误闯真人局，严禁使用第一幕/第二幕等舞台剧编号）",
      "startSec": 0,
      "endSec": 2100,
      "mood": "2-5字该阶段氛围词",
      "summary": "150-280字该阶段复盘。必须抓大放小：交代这阶段在干嘛/胜负走势，再挑 1-2 个最出圈的梗或名场面把前因后果讲透，果断略过零碎报点与路过操作！文内自然附 2-4 处真实 [MM:SS] 或 [H:MM:SS] 点击直跳原声的时间戳。"
    }
  ],`
    : `  "chapters": [],`;

  const glossaryBlock = buildGlossaryPromptBlock(session.speakers, customGlossary);

  return `你就像昨晚也在 TeamSpeak 语音房里一起开黑的熟人老友，现在帮大家整理一份**好读、有大局观、真正抓住重点**的《今晚开黑日报》。

核心写作原则：
1. **抓大放小，拒绝报菜名**：不要事无巨细罗列琐碎小操作，而是把真正有意思的大脉络和核心笑点写透（交代前因、铺垫、包袱和队友反应）。
2. **全时段均衡，严禁头重脚轻**：无论这场打了 1 小时还是 6 小时，**开头、中盘、后半夜每个大阶段都必须给足合理篇幅，绝对不能把最后两三个小时压缩成两句话一笔带过！**
3. **自然真实，不说理工参数**：拒绝震惊体、拒绝舞台剧腔调、禁止念出“-18dB”“均音”这类参数；没有出圈 MVP 时 mvp 填 null，绝不硬凑。
4. **词云和口头禅去水提纯**：严禁把“我操/卧槽/不是/哥们儿/这个/那个/哈哈/说白了/其实”等口头禅或脏话放进 wordCloud 或 speakerWords，**必须只挑今晚专属热梗、游戏黑话、搞笑称呼，且必须是对话里真实原样说过的词（方便用户点击直搜原声）**！
5. **人名严谨**：JSON 中 \`speaker\` / \`speakers\` 字段必须 100% 严格使用 TS3 原昵称（不可缩写或填外号）。

${glossaryBlock ? `【本场成员与词典】\n${glossaryBlock}\n` : ""}
【基础信息】
- 频道: ${session.channelName} | 日期: ${session.dayKey} | 开录时间: ${formatClockInTimeZone(session.startedAt)} | 总时长: ${formatClockSec(session.durationSec)} (${session.durationSec}秒) | 有效人声: ${formatClockSec(session.effectiveSpeechSec)}

【发言概况】
${speakerSummary || "暂无说话人统计"}

【常接话的组合】
${interactionSummary}

【本场播放歌单】
${songSummary}

【全时段分段脉络（覆盖开头到结尾每一段，请务必通读到最后一段！）】
${batchSummaries.length > 0 ? batchSummaries.join("\n") : "无分段小结"}

【分层高光剪辑候选（已按小时均衡整理）】
${candidateText}

【全时段均匀抽样原声情绪对话稿】
${balancedTranscript}

请严格输出一个纯 JSON 对象（不要任何多余说明），结构如下：
{
  "headline": "10-24字自然贴切的标题（像朋友发群里的标题，不要强行震惊体）",
  "subtitle": "一句轻松的话点明今晚的基调或神转折",
  "overallMood": "2-6字整体氛围词，如：欢乐互损 / 红温翻盘 / 摸鱼吹水 / 深夜鏖战",
  "summary": "${summaryGuide}",
${chaptersField}
  "mvp": {
    "speaker": "确实特别出彩或最有节目效果的成员TS3原昵称（没有明显人选时填 null）",
    "title": "3-8字顺口外号",
    "reason": "一句自然真诚的理由"
  },
  "events": [
    {
      "offsetSec": 45,
      "title": "简短关键节点标题",
      "description": "1句简短说明",
      "mood": "情绪词",
      "speakers": ["成员原昵称"]
    }
  ],
  "personas": [
    {
      "speaker": "成员TS3原昵称",
      "title": "3-8字贴切标签",
      "badge": "1个贴切 Emoji",
      "mood": "本场常见状态",
      "catchphrases": ["该成员原话中确实反复说过的有特色词，剔除脏话虚词，没有就 []"],
      "bestQuote": "从上方对话稿中原样摘录他最搞笑/最经典的一句原话（尽量原字照抄以便精准定位音频），没有就留空字符串",
      "roast": "2句像朋友聊天的自然点评，有具体梗，不要硬扯分贝数值"
    }
  ],
  "wordCloud": [
    { "word": "原话里真实出现过的今晚专属热梗/游戏词（严禁我操/哥们儿/不是等废词）", "weight": 10 }
  ],
  "speakerWords": {
    "成员TS3原昵称": [{ "word": "该成员原话里真实说过的专属梗词", "weight": 8 }]
  },
  "selectedHighlights": [
    {
      "startSec": 12.0,
      "endSec": 36.0,
      "title": "6-16字自然好懂的高光标题",
      "reason": "一句话说明前因与笑点",
      "category": "funny|rage|quote|chaos|moment",
      "speakers": ["成员原昵称"]
    }
  ]
}

强约束：
1. ${
    usePhases
      ? `chapters 必须输出 ${phaseCountGuide} 个自然阶段，无缝覆盖从 0 秒到 ${Math.floor(session.durationSec)} 秒的完整整晚，尤其必须涵盖中后段与深夜结局！`
      : "短场次无需拆 chapters，直接把故事写进 summary 即可。"
  }
2. summary 和每个 chapter.summary 中嵌入的 [MM:SS] 或 [H:MM:SS] 必须来自上方真实对话时间（0 到 ${formatClockSec(session.durationSec)} 之间），严禁编造时间。
3. selectedHighlights 精选 **${hlRange.min}-${hlRange.max} 个**真正爆笑/高能的名场面，**必须按时间段均匀覆盖前半场、中盘与后半场（严禁只挑前半夜）**；每段 startSec ~ endSec 建议 12-52 秒，务必完整包含铺垫和笑点包袱，严禁跨越超过 10 秒的冷场静音把两段间隔很远的话拼成一条高光，区间互不重叠。
4. wordCloud 给出 12-24 个原话里真实出现过的专属梗词（不含口水词与脏话），weight 取 1-10。`;
}

/** 构造可供下一批使用的轻量只读前情提要（0 额外音频 Token） */
export function buildPrevBatchContext(
  prevBatch: RecapCachedAudioBatch | undefined
): PrevBatchContext | undefined {
  if (!prevBatch) return undefined;
  const tailLines = (prevBatch.entries || [])
    .slice(-3)
    .map((e) => `[${formatClockSec(e.origStartSec)}] ${e.speaker}: ${e.text.slice(0, 60)}`);
  if (!prevBatch.batchSummary && tailLines.length === 0) return undefined;
  return {
    batchIndex: prevBatch.batchIndex,
    batchSummary: prevBatch.batchSummary,
    tailLines,
  };
}

/**
 * 带自动对半拆批兜底的单批音频分析：
 * 若某批因高密度报点触发 finish_reason=length 或 JSON 截断，自动按中点拆成两半重听并无缝合并！
 */
async function analyzeBatchPlanWithAutoSplit(options: {
  audioPath: string;
  plan: CompactAudioBatchPlan;
  totalBatches: number;
  baseUrl: string;
  apiKey: string;
  model: string;
  prevContext?: PrevBatchContext;
  activeSpeakers?: string[];
  customGlossary?: string;
  signal?: AbortSignal;
  depth?: number;
}): Promise<RecapCachedAudioBatch> {
  const depth = options.depth ?? 0;
  const batch = await extractSingleCompactBatchAudio(options.audioPath, options.plan);
  try {
    return await analyzeCompactAudioBatch({
      baseUrl: options.baseUrl,
      apiKey: options.apiKey,
      model: options.model,
      batch,
      totalBatches: options.totalBatches,
      prevContext: options.prevContext,
      activeSpeakers: options.activeSpeakers,
      customGlossary: options.customGlossary,
      timeoutMs: 480_000,
      signal: options.signal,
    });
  } catch (err) {
    if (err instanceof AudioBatchTruncatedError && depth < 1) {
      const halves = splitCompactBatchPlan(options.plan);
      if (halves) {
        console.warn(
          `[Recap] 第 ${options.plan.batchIndex + 1} 批触发截断/异常 (${err.message})，自动对半拆为两段重听...`
        );
        const first = await analyzeBatchPlanWithAutoSplit({
          ...options,
          plan: halves[0],
          depth: depth + 1,
        });
        const second = await analyzeBatchPlanWithAutoSplit({
          ...options,
          plan: halves[1],
          prevContext: buildPrevBatchContext(first),
          depth: depth + 1,
        });
        return mergeSplitBatchResults(options.plan, first, second);
      }
    }
    throw err;
  }
}

/** 校验某条缓存批次是否与当前计划严格匹配（优先比对 fingerprint 与窗口起止，兼容旧缓存） */
function isCachedBatchMatchingPlan(
  hit: RecapCachedAudioBatch | undefined,
  plan: CompactAudioBatchPlan
): hit is RecapCachedAudioBatch {
  if (!hit) return false;
  if (hit.fingerprint && plan.fingerprint) {
    return hit.fingerprint === plan.fingerprint;
  }
  if (typeof hit.windowStartSec === "number" && typeof hit.windowEndSec === "number") {
    return (
      Math.abs(hit.windowStartSec - plan.windowStartSec) <= 1.0 &&
      Math.abs(hit.windowEndSec - plan.windowEndSec) <= 1.0 &&
      Math.abs(hit.durationSec - plan.durationSec) <= 1.5
    );
  }
  return Math.abs(hit.durationSec - plan.durationSec) <= 1.5;
}

/**
 * 同步占位并异步启动 AI 分析（供 HTTP 路由调用，彻底消除并发双击竞态）：
 * 若场次已在运行则返回 started: false。
 */
export function tryStartAnalyzeRecapSession(
  sessionId: string,
  options: {
    forceRestart?: boolean;
    inFlightLiveBatches?: Map<number, Promise<RecapCachedAudioBatch | null>>;
    lockedAudioModel?: string;
  } = {}
): { started: boolean; promise?: Promise<RecapSessionDetail> } {
  if (runningSessions.has(sessionId)) {
    return { started: false };
  }
  const promise = analyzeRecapSession(sessionId, options);
  return { started: true, promise };
}

/**
 * AI 多模态分析主入口：
 * - 无条件先接管并落盘所有随录「在途 Promise」，即使其他批次出错也绝不丢失已扣费成果
 * - 保留随录不可变 committedPlans，仅规划未提交尾部，用 fingerprint 精确校验缓存
 * - 遇到 JSON 截断自动对半拆批重听；支持用户随时安全取消并保留全部已完成断点
 */
export async function analyzeRecapSession(
  sessionId: string,
  options: {
    forceRestart?: boolean;
    inFlightLiveBatches?: Map<number, Promise<RecapCachedAudioBatch | null>>;
    lockedAudioModel?: string;
  } = {}
): Promise<RecapSessionDetail> {
  if (runningSessions.has(sessionId)) {
    throw new Error("该场次正在分析中，请稍候");
  }

  runningSessions.add(sessionId);
  const abortController = new AbortController();
  sessionAbortControllers.set(sessionId, abortController);
  const { signal } = abortController;

  let highestProgress = 0;
  const reportProgress = async (
    progress: number,
    stage: string,
    extraMutate?: (cur: RecapSessionDetail) => void
  ) => {
    const safeProgress = Math.max(highestProgress, progress);
    highestProgress = safeProgress;
    await mutateRecapSession(sessionId, (cur) => {
      cur.aiStatus = "analyzing";
      cur.aiProgress = safeProgress;
      cur.aiStage = stage;
      cur.aiError = undefined;
      extraMutate?.(cur);
    });
    ts3Manager.broadcast("recap_updated", {
      sessionId,
      aiStatus: "analyzing",
      aiProgress: safeProgress,
      aiStage: stage,
    });
  };

  try {
    const rawSnapshot = await getRecapSession(sessionId);
    if (!rawSnapshot) throw new Error("找不到该录制场次");
    const sanitized = sanitizeSessionBots(rawSnapshot);
    const snapshot: RecapSessionDetail =
      sanitized.removedBotSpeakers.length > 0
        ? {
            ...rawSnapshot,
            utterances: sanitized.utterances,
            speakerStats: sanitized.speakerStats,
            speakers: sanitized.speakers,
            speakerCount: sanitized.speakers.length,
            utteranceCount: sanitized.utterances.length,
            interactions: sanitized.interactions,
            timeline: sanitized.timeline,
          }
        : rawSnapshot;
    if (sanitized.removedBotSpeakers.length > 0) {
      console.log(
        `[Recap] 分析前已自动净化混入的音乐 Bot: ${sanitized.removedBotSpeakers.join("、")}`
      );
    }
    highestProgress = Math.min(12, snapshot.aiProgress || 0);

    const settings = await getRuntimeSettings();
    if (!settings.recapAiBaseUrl || !settings.recapAiApiKey) {
      throw new Error("尚未配置开黑日报 AI 接口地址或 API Key，请先在「音源设置」或 .env 中配置");
    }

    const audioPath = getSessionAudioPath(snapshot);
    const hasAudioFile = Boolean(snapshot.audioFile && fs.existsSync(audioPath));

    const existingCache = snapshot.aiBatchCache;
    // 若本次是由随录自动收尾或存在未完成的同场次缓存，保持原听音模型避免中途改设置导致全量重听
    const audioModel =
      options.lockedAudioModel ||
      (!options.forceRestart && existingCache?.audioModel) ||
      settings.recapAiAudioModel ||
      "gpt-6.3-astra";
    const summaryModel = settings.recapAiSummaryModel || settings.recapAiAudioModel || audioModel;

    // 1. 优先检查是否已 100% 命中原声批次缓存（兼容历史 150s 完整缓存与新 480s 完整缓存）
    const fullCacheHit =
      !options.forceRestart &&
      Boolean(existingCache) &&
      existingCache!.audioModel === audioModel &&
      existingCache!.totalBatches > 0 &&
      Object.keys(existingCache!.completed || {}).length >= existingCache!.totalBatches;

    let finalCache: NonNullable<RecapSessionDetail["aiBatchCache"]>;
    let reusedCount = 0;
    let newlyBilledTokens = 0;

    if (fullCacheHit) {
      finalCache = structuredClone(existingCache!);
      reusedCount = finalCache.totalBatches;
      await reportProgress(68, "正在复用已有语音理解结果，重新整理今晚回顾...");
    } else {
      if (!hasAudioFile) {
        throw new Error("该场次的完整录音文件不存在，无法进行原声分析");
      }

      const batchMaxSec =
        (!options.forceRestart && existingCache?.maxBatchSec) || getAudioBatchMaxSec();
      await reportProgress(10, "正在整理待听语音段落...");

      const committedPlans =
        !options.forceRestart && Array.isArray(existingCache?.committedPlans)
          ? (existingCache!.committedPlans as CompactAudioBatchPlan[])
          : [];
      const batchPlans = planTailCompactAudioBatches(
        snapshot.durationSec,
        snapshot.utterances,
        committedPlans,
        batchMaxSec
      );
      if (batchPlans.length === 0) {
        throw new Error("录音时长过短，没有可供分析的音频内容");
      }

      const reusedCompleted: Record<string, RecapCachedAudioBatch> = {};
      if (
        !options.forceRestart &&
        existingCache &&
        existingCache.audioModel === audioModel &&
        (existingCache.maxBatchSec ?? 150) === batchMaxSec
      ) {
        for (let i = 0; i < batchPlans.length; i++) {
          const hit = existingCache.completed?.[String(i)];
          if (isCachedBatchMatchingPlan(hit, batchPlans[i])) {
            reusedCompleted[String(i)] = structuredClone(hit);
          }
        }
      }

      finalCache = {
        audioModel,
        maxBatchSec: batchMaxSec,
        totalBatches: batchPlans.length,
        committedPlans: batchPlans,
        completed: reusedCompleted,
        failedBatches: {},
        updatedAt: Date.now(),
      };

      await reportProgress(12, "正在准备语音理解队列...", (cur) => {
        cur.aiBatchCache = structuredClone(finalCache);
      });

      const persistSingleCompletedBatch = async (
        idx: number,
        completedBatch: RecapCachedAudioBatch,
        doneCountNow: number
      ) => {
        finalCache.completed[String(idx)] = completedBatch;
        if (finalCache.failedBatches) delete finalCache.failedBatches[String(idx)];
        finalCache.updatedAt = Date.now();
        const pct = 15 + Math.round((doneCountNow / batchPlans.length) * 53);
        await reportProgress(
          pct,
          `已听完 ${doneCountNow}/${batchPlans.length} 段语音...`,
          (cur) => {
            if (
              !cur.aiBatchCache ||
              cur.aiBatchCache.totalBatches !== batchPlans.length ||
              cur.aiBatchCache.maxBatchSec !== batchMaxSec
            ) {
              cur.aiBatchCache = {
                audioModel,
                maxBatchSec: batchMaxSec,
                totalBatches: batchPlans.length,
                committedPlans: batchPlans,
                completed: {},
                failedBatches: {},
                updatedAt: Date.now(),
              };
            }
            cur.aiBatchCache.completed[String(idx)] = completedBatch;
            if (cur.aiBatchCache.failedBatches) {
              delete cur.aiBatchCache.failedBatches[String(idx)];
            }
            cur.aiBatchCache.updatedAt = Date.now();
          }
        );
      };

      // 第一步：无条件接管并落盘所有随录「在途 Promise」，即使其他批次出错也绝不丢弃任何成功结果！
      const inFlightMap = !options.forceRestart ? options.inFlightLiveBatches : undefined;
      const activeInFlightIndices = new Set<number>();
      const inFlightWatchers: Array<Promise<void>> = [];

      let doneCount = Object.keys(finalCache.completed).length;
      reusedCount = doneCount;

      if (inFlightMap && inFlightMap.size > 0) {
        for (const [idx, p] of inFlightMap.entries()) {
          if (idx < 0 || idx >= batchPlans.length) continue;
          if (finalCache.completed[String(idx)]) continue;
          activeInFlightIndices.add(idx);
          const plan = batchPlans[idx];
          inFlightWatchers.push(
            p
              .then(async (liveRes) => {
                if (liveRes && isCachedBatchMatchingPlan(liveRes, plan)) {
                  doneCount += 1;
                  reusedCount += 1;
                  await persistSingleCompletedBatch(idx, liveRes, doneCount);
                }
              })
              .catch(() => {
                // 在途失败不影响主流程，下面会归入待补跑队列
              })
          );
        }
      }

      // 先等在途任务统一落定（若同时还有非在途尾批，先等在途既共用并发预算，又能给尾批提供前情提要）
      if (inFlightWatchers.length > 0) {
        await reportProgress(
          15 + Math.round((doneCount / batchPlans.length) * 52),
          `正在等待录制中已发出的 ${inFlightWatchers.length} 段语音分析完成...`
        );
        await Promise.allSettled(inFlightWatchers);
      }

      const pendingIndices = batchPlans
        .map((_, idx) => idx)
        .filter((idx) => !finalCache.completed[String(idx)]);

      let firstFatalError: unknown = null;

      if (pendingIndices.length > 0) {
        const initMsg =
          reusedCount > 0
            ? `已复用 ${reusedCount} 段进度，正在补听剩余 ${pendingIndices.length} 段语音...`
            : `正在听取并理解原声 (${doneCount}/${batchPlans.length} 段)...`;
        await reportProgress(15 + Math.round((doneCount / batchPlans.length) * 52), initMsg);

        let cursor = 0;
        const runWorker = async () => {
          while (cursor < pendingIndices.length && !firstFatalError && !signal.aborted) {
            const idx = pendingIndices[cursor++];
            const plan = batchPlans[idx];
            try {
              const prevCtx = buildPrevBatchContext(finalCache.completed[String(idx - 1)]);
              const completedBatch = await analyzeBatchPlanWithAutoSplit({
                audioPath,
                plan,
                totalBatches: batchPlans.length,
                baseUrl: settings.recapAiBaseUrl,
                apiKey: settings.recapAiApiKey,
                model: audioModel,
                prevContext: prevCtx,
                activeSpeakers: snapshot.speakers,
                customGlossary: settings.recapCustomGlossary,
                signal,
              });
              newlyBilledTokens += completedBatch.totalTokens;
              doneCount += 1;
              await persistSingleCompletedBatch(idx, completedBatch, doneCount);
            } catch (err) {
              const e = err instanceof Error ? err : new Error(String(err));
              if (!finalCache.failedBatches) finalCache.failedBatches = {};
              finalCache.failedBatches[String(idx)] = e.message;
              await mutateRecapSession(sessionId, (cur) => {
                if (cur.aiBatchCache) {
                  cur.aiBatchCache.failedBatches = {
                    ...(cur.aiBatchCache.failedBatches || {}),
                    [String(idx)]: e.message,
                  };
                  cur.aiBatchCache.updatedAt = Date.now();
                }
              }).catch(() => {});
              firstFatalError = e;
            }
          }
        };

        const workers = Array.from(
          { length: Math.min(BATCH_CONCURRENCY, pendingIndices.length) },
          () => runWorker()
        );
        await Promise.all(workers);

        if (signal.aborted) {
          throw signal.reason instanceof Error
            ? signal.reason
            : new Error("用户已手动停止后续分析（已完成批次已自动存档保留）");
        }

        const fatalErr = firstFatalError as Error | null;
        if (fatalErr) {
          throw new Error(
            `${fatalErr.message}（已完成 ${doneCount}/${batchPlans.length} 批已自动存档，点击断点续传不重复扣费）`
          );
        }
      }
    }

    if (signal.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("用户已手动停止后续分析（已完成批次已自动存档保留）");
    }

    // 2. 按批序聚合全部听音结果
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let totalTokens = 0;
    let effectiveAudioSec = 0;

    const batchSummaries: string[] = [];
    const allEntries: AudioBatchParsed["entries"] = [];
    const allKeywords: AudioBatchParsed["keywords"] = [];
    const allCandidates: AudioBatchParsed["highlightCandidates"] = [];

    for (let i = 0; i < finalCache.totalBatches; i++) {
      const c = finalCache.completed[String(i)];
      if (!c) continue;
      effectiveAudioSec += c.durationSec;
      totalPromptTokens += c.promptTokens;
      totalCompletionTokens += c.completionTokens;
      totalTokens += c.totalTokens;
      if (c.batchSummary) {
        const sSec =
          typeof c.windowStartSec === "number"
            ? c.windowStartSec
            : c.entries[0]?.origStartSec ?? 0;
        const eSec =
          typeof c.windowEndSec === "number"
            ? c.windowEndSec
            : c.entries[c.entries.length - 1]?.origEndSec ?? sSec;
        batchSummaries.push(
          `- 第 ${i + 1} 段 [${formatClockSec(sSec)}~${formatClockSec(eSec)}]: ${c.batchSummary}`
        );
      }
      const removedBotSet = new Set(sanitized.removedBotSpeakers);
      const isDroppedBot = (sp?: string) =>
        Boolean(sp && (removedBotSet.has(sp) || isIgnoredRecapSpeaker(sp, { allowLegacyMusicPrefix: false })));

      allEntries.push(...c.entries.filter((e) => !isDroppedBot(e.speaker)));
      allKeywords.push(...c.keywords.filter((kw) => !isDroppedBot(kw.speaker)));
      allCandidates.push(
        ...c.highlightCandidates
          .map((hc) => ({
            ...hc,
            speakers: Array.isArray(hc.speakers)
              ? hc.speakers.filter((sp) => !isDroppedBot(sp))
              : [],
          }))
          .filter((hc) => hc.speakers.length > 0 || !Array.isArray(hc.speakers))
      );
    }

    // 3. 先执行零丢句逐字稿对齐，再基于同一份最终对话计算 6 维情绪（确保成员页情绪条与原声检索条数 100% 一致！）
    const removedBotSet = new Set(sanitized.removedBotSpeakers);
    const mergedUtterances = mergeEntriesIntoUtterances(
      snapshot.utterances,
      allEntries,
      snapshot.speakerCount,
      removedBotSet
    );
    const voicedUtterances = mergedUtterances.filter((u) => Boolean(u.text));

    const globalEmotionCounts = new Map<RecapEmotionKey, number>();
    const speakerEmotionMap = new Map<string, Map<RecapEmotionKey, number>>();
    const emotionTimeline: RecapEmotionPoint[] = [];

    for (const u of voicedUtterances) {
      const key = u.emotionKey || classifyEmotion(u.emotion || "");
      globalEmotionCounts.set(key, (globalEmotionCounts.get(key) || 0) + 1);
      let spMap = speakerEmotionMap.get(u.speaker);
      if (!spMap) {
        spMap = new Map();
        speakerEmotionMap.set(u.speaker, spMap);
      }
      spMap.set(key, (spMap.get(key) || 0) + 1);

      emotionTimeline.push({
        offsetSec: Math.max(0, Math.min(snapshot.durationSec, Number(u.startSec.toFixed(1)))),
        emotionKey: key,
        emotionLabel: u.emotion || EMOTION_META[key].label,
        speaker: u.speaker,
        text: (u.text || "").slice(0, 60),
      });
    }

    const emotionBreakdown = buildEmotionShares(globalEmotionCounts);
    const speakerEmotions: Record<string, RecapEmotionShare[]> = {};
    for (const [sp, map] of speakerEmotionMap) {
      speakerEmotions[sp] = buildEmotionShares(map);
    }

    // 4. 按全时段活跃窗口动态预算生成整场宏观阶段战报（开启汇总思考强度显著提升 6 小时大局观）
    await reportProgress(75, "正在梳理整晚大阶段脉络与成员点评...");
    const balancedTranscript = buildBalancedTranscriptDigest(
      allEntries,
      allCandidates,
      snapshot.durationSec,
      36000
    );

    const summaryPrompt = buildSessionSummaryPrompt(
      snapshot,
      batchSummaries,
      balancedTranscript,
      allCandidates,
      settings.recapCustomGlossary
    );
    const summaryRes = await callChatCompletion({
      baseUrl: settings.recapAiBaseUrl,
      apiKey: settings.recapAiApiKey,
      model: summaryModel,
      messages: [{ role: "user", content: summaryPrompt }],
      reasoningEffort: settings.recapSummaryReasoningEffort,
      timeoutMs: 240_000,
      signal,
    });

    totalPromptTokens += summaryRes.usage.promptTokens;
    totalCompletionTokens += summaryRes.usage.completionTokens;
    totalTokens += summaryRes.usage.totalTokens;
    newlyBilledTokens += summaryRes.usage.totalTokens;

    interface SummaryParsed {
      headline?: string;
      subtitle?: string;
      overallMood?: string;
      summary?: string;
      chapters?: RecapStoryChapter[];
      mvp?: { speaker: string; title: string; reason: string };
      events?: RecapEventItem[];
      personas?: RecapPersona[];
      wordCloud?: RecapWordItem[];
      speakerWords?: Record<string, RecapWordItem[]>;
      selectedHighlights?: Array<{
        startSec: number;
        endSec: number;
        startUttId?: string;
        endUttId?: string;
        title: string;
        reason: string;
        category: RecapHighlightCategory;
        speakers: string[];
      }>;
    }

    const reportRaw = parseJsonLoosely<SummaryParsed>(summaryRes.content);

    // 过滤口水词/脏话，并用真实逐字稿校验命中数（保证点击任意热词 100% 搜出结果）
    const rawGlobalWords: Array<{ word: string; weight: number; speaker?: string }> = [
      ...(Array.isArray(reportRaw.wordCloud) ? reportRaw.wordCloud : []),
      ...allKeywords,
    ];
    const wordCloud: RecapWordItem[] = buildVerifiedWordCloud(rawGlobalWords, voicedUtterances, {
      maxItems: 24,
      minHits: 1,
    });

    const speakerWords: Record<string, RecapWordItem[]> = {};
    for (const sp of snapshot.speakers) {
      const fromSummary =
        reportRaw.speakerWords && Array.isArray(reportRaw.speakerWords[sp])
          ? reportRaw.speakerWords[sp]
          : [];
      const fromBatches = allKeywords.filter((k) => k.speaker === sp);
      const verifiedSp = buildVerifiedWordCloud([...fromSummary, ...fromBatches], voicedUtterances, {
        speaker: sp,
        maxItems: 14,
        minHits: 1,
      });
      if (verifiedSp.length > 0) {
        speakerWords[sp] = verifiedSp;
      }
    }

    // 5. 按语义对话边界精准剪辑弹性高光（支持 8-12 条覆盖全夜，绝不 40s 一刀切腰斩笑声）
    await reportProgress(86, "正在按对话边界精准剪辑精选高光...");
    const highlightsDir = getSessionHighlightsDir(snapshot.id);
    const hlRange = getTargetHighlightRange(snapshot.durationSec);
    const highlightSpecs =
      Array.isArray(reportRaw.selectedHighlights) && reportRaw.selectedHighlights.length > 0
        ? reportRaw.selectedHighlights.slice(0, hlRange.max)
        : allCandidates.slice(0, Math.min(hlRange.max, 6)).map((c) => ({
            startSec: c.origStartSec,
            endSec: c.origEndSec,
            startUttId: c.startUttId,
            endUttId: c.endUttId,
            title: c.title,
            reason: c.reason,
            category: c.category,
            speakers: c.speakers,
          }));

    if (highlightSpecs.length === 0 && snapshot.durationSec >= 5) {
      const hotspots = [...snapshot.timeline]
        .filter((t) => t.peakDb > -35)
        .sort((a, b) => b.peakDb - a.peakDb)
        .slice(0, 2);
      for (const h of hotspots) {
        highlightSpecs.push({
          startSec: Math.max(0, h.offsetSec - 4),
          endSec: Math.min(snapshot.durationSec, h.offsetSec + 12),
          title: `高能瞬间 (${formatClockSec(h.offsetSec)})`,
          reason: `本场气氛最热烈的一段原声`,
          category: h.activeCount >= 2 ? "chaos" : "rage",
          speakers: h.speakers,
        });
      }
    }

    const clippedHighlights: RecapHighlight[] = [];
    if (hasAudioFile) {
      for (let i = 0; i < highlightSpecs.length; i++) {
        const spec = highlightSpecs[i];
        const hid = `hl-${i + 1}-${crypto.randomBytes(3).toString("hex")}`;
        const snapped = snapHighlightBounds(spec, mergedUtterances, snapshot.durationSec);
        try {
          const clipped = await clipHighlightAudio(
            audioPath,
            snapped.startSec,
            snapped.endSec,
            snapshot.durationSec,
            highlightsDir,
            hid,
            { padSec: 0, maxDurationSec: 60, preserveSelection: true }
          );
          const cleanSpeakers =
            snapped.speakers.length > 0
              ? snapped.speakers
              : Array.isArray(spec.speakers)
              ? spec.speakers.map(String).filter((sp) => !isIgnoredRecapSpeaker(sp))
              : [];
          clippedHighlights.push({
            id: hid,
            title: String(spec.title || `精彩瞬间 #${i + 1}`).trim(),
            reason: String(spec.reason || "").trim(),
            category: normalizeCategory(spec.category),
            speakers: cleanSpeakers,
            startSec: clipped.startSec,
            endSec: clipped.endSec,
            durationSec: clipped.durationSec,
            audioFile: clipped.audioFile,
            mimeType: clipped.mimeType,
            size: clipped.size,
          });
        } catch (clipErr) {
          console.warn(`[Recap] 剪辑高光 ${hid} 失败:`, clipErr);
        }
      }
    }

    // 阶段时间严格由程序校准，补齐墙钟时间段并自动挂载归属该阶段的高光 ID
    const rawChapters: RecapStoryChapter[] = Array.isArray(reportRaw.chapters)
      ? reportRaw.chapters
          .filter((ch) => ch && typeof ch.title === "string" && ch.title.trim())
          .map((ch) => {
            const startSec = Math.max(0, Math.min(snapshot.durationSec, Number(ch.startSec) || 0));
            const endSec = Math.max(
              startSec,
              Math.min(snapshot.durationSec, Number(ch.endSec) || startSec)
            );
            const cleanTitle = ch.title
              .trim()
              .replace(/^第[一二三四五六七八九十0-9]+[幕章回节段][:：\s·\-]*/u, "")
              .trim();
            return {
              title: cleanTitle || ch.title.trim(),
              startSec: Number(startSec.toFixed(1)),
              endSec: Number(endSec.toFixed(1)),
              timeRange: `${formatClockSec(startSec)} - ${formatClockSec(endSec)}`,
              wallTimeRange: `${formatClockInTimeZone(snapshot.startedAt + startSec * 1000)} - ${formatClockInTimeZone(snapshot.startedAt + endSec * 1000)}`,
              mood: String(ch.mood || "").trim(),
              summary: String(ch.summary || "").trim(),
              highlightNote:
                typeof ch.highlightNote === "string" && ch.highlightNote.trim()
                  ? ch.highlightNote.trim()
                  : undefined,
            };
          })
          .sort((a, b) => a.startSec - b.startSec)
          .slice(0, 8)
      : [];

    // 修正相邻阶段重叠，确保无缝覆盖整场，并自动归属每段高光
    const chapters: RecapStoryChapter[] = rawChapters.map((ch, idx) => {
      const nextStart = rawChapters[idx + 1]?.startSec;
      const startSec = idx === 0 && ch.startSec <= 60 ? 0 : ch.startSec;
      let endSec = ch.endSec;
      if (typeof nextStart === "number" && nextStart >= startSec) {
        if (endSec > nextStart || nextStart - endSec <= 180) {
          endSec = nextStart;
        }
      } else if (idx === rawChapters.length - 1 && endSec < snapshot.durationSec - 20) {
        endSec = Number(snapshot.durationSec.toFixed(1));
      }
      return {
        ...ch,
        startSec,
        endSec,
        timeRange: `${formatClockSec(startSec)} - ${formatClockSec(endSec)}`,
        wallTimeRange: `${formatClockInTimeZone(snapshot.startedAt + startSec * 1000)} - ${formatClockInTimeZone(snapshot.startedAt + endSec * 1000)}`,
        highlightIds: [],
      };
    });

    if (chapters.length > 0 && clippedHighlights.length > 0) {
      for (const hl of clippedHighlights) {
        const mid = (hl.startSec + hl.endSec) / 2;
        let owner = chapters.find((ch) => mid >= ch.startSec && mid <= ch.endSec);
        if (!owner) {
          owner = chapters.reduce((best, ch) => {
            const dBest = Math.min(Math.abs(mid - best.startSec), Math.abs(mid - best.endSec));
            const dCur = Math.min(Math.abs(mid - ch.startSec), Math.abs(mid - ch.endSec));
            return dCur < dBest ? ch : best;
          }, chapters[0]);
        }
        owner.highlightIds = [...(owner.highlightIds || []), hl.id];
      }
    }

    const cleanedPersonas: RecapPersona[] = Array.isArray(reportRaw.personas)
      ? reportRaw.personas
          .filter((p) => p && typeof p.speaker === "string" && !isIgnoredRecapSpeaker(p.speaker))
          .map((p) => {
            const sp = p.speaker.trim();
            const bestQuote = String(p.bestQuote || "").trim();
            const rawCatch = Array.isArray(p.catchphrases) ? p.catchphrases.map(String) : [];
            const verifiedCatch = rawCatch
              .map((c) => c.trim())
              .filter(
                (c) =>
                  c.length >= 2 &&
                  !isStopwordOrProfanity(c) &&
                  (voicedUtterances.length === 0 || countTranscriptMatches(c, voicedUtterances, sp) >= 1)
              )
              .slice(0, 4);
            const finalCatch =
              verifiedCatch.length > 0
                ? verifiedCatch
                : (speakerWords[sp] || []).slice(0, 3).map((w) => w.word);
            return {
              speaker: sp,
              title: String(p.title || "神秘队友").trim(),
              badge: String(p.badge || "🎮").trim(),
              mood: String(p.mood || "稳定").trim(),
              catchphrases: finalCatch,
              bestQuote,
              bestQuoteSec: bestQuote ? findBestQuoteSec(sp, bestQuote, voicedUtterances) : undefined,
              roast: String(p.roast || "").trim(),
            };
          })
      : [];

    const aiReport: RecapAiReport = {
      headline: String(reportRaw.headline || `${snapshot.dayKey} 开黑战报`).trim(),
      subtitle: String(reportRaw.subtitle || "").trim(),
      overallMood: String(reportRaw.overallMood || "欢乐开黑").trim(),
      summary: String(reportRaw.summary || "").trim(),
      chapters: chapters.length > 0 ? chapters : undefined,
      mvp:
        reportRaw.mvp && reportRaw.mvp.speaker && !isIgnoredRecapSpeaker(reportRaw.mvp.speaker)
          ? {
              speaker: String(reportRaw.mvp.speaker),
              title: String(reportRaw.mvp.title || "全场焦点"),
              reason: String(reportRaw.mvp.reason || ""),
            }
          : undefined,
      events: Array.isArray(reportRaw.events)
        ? reportRaw.events
            .filter((ev) => ev && typeof ev.title === "string")
            .map((ev) => {
              const offsetSec = Math.max(
                0,
                Math.min(snapshot.durationSec, Number(ev.offsetSec) || 0)
              );
              return {
                offsetSec: Number(offsetSec.toFixed(1)),
                timeLabel: formatClockSec(offsetSec),
                title: ev.title.trim(),
                description: String(ev.description || "").trim(),
                mood: String(ev.mood || "").trim(),
                speakers: Array.isArray(ev.speakers)
                  ? ev.speakers.map(String).filter((sp) => !isIgnoredRecapSpeaker(sp))
                  : [],
              };
            })
            .sort((a, b) => a.offsetSec - b.offsetSec)
        : [],
      personas: cleanedPersonas,
      wordCloud,
      speakerWords,
      emotionBreakdown,
      speakerEmotions,
      emotionTimeline: emotionTimeline.sort((a, b) => a.offsetSec - b.offsetSec),
      tokenUsage: {
        promptTokens: totalPromptTokens,
        completionTokens: totalCompletionTokens,
        totalTokens,
        audioBatches: finalCache.totalBatches,
        effectiveAudioSec: Number(effectiveAudioSec.toFixed(1)),
        reusedBatches: reusedCount,
        newTokens: newlyBilledTokens,
      },
      audioModel,
      summaryModel,
      generatedAt: Date.now(),
    };

    // 6. 串行合并进最新 meta.json（同步写入净化后的成员统计与零丢句逐字稿，同时保留分析期间用户手动剪辑的高光、星标、重命名！）
    let obsoleteAutoFiles: string[] = [];
    const updated = await mutateRecapSession(sessionId, (cur) => {
      if (sanitized.removedBotSpeakers.length > 0) {
        cur.speakerStats = sanitized.speakerStats;
        cur.speakers = sanitized.speakers;
        cur.speakerCount = sanitized.speakers.length;
        cur.interactions = sanitized.interactions;
        cur.timeline = sanitized.timeline;
      }
      cur.utterances = mergedUtterances;
      cur.utteranceCount = mergedUtterances.length;

      const latestCustom = cur.highlights.filter((h) => h.custom);
      if (clippedHighlights.length > 0) {
        obsoleteAutoFiles = cur.highlights
          .filter((h) => !h.custom)
          .map((h) => h.audioFile);
        cur.highlights = [...latestCustom, ...clippedHighlights].sort(
          (a, b) => a.startSec - b.startSec
        );
      } else {
        cur.highlights = [...cur.highlights];
      }
      cur.highlightCount = cur.highlights.length;
      cur.aiReport = aiReport;
      cur.aiBatchCache = finalCache;
      cur.headline = aiReport.headline;
      cur.overallMood = aiReport.overallMood;
      cur.aiStatus = "done";
      cur.aiProgress = 100;
      cur.aiStage = "战报与高光剪辑已完成";
      cur.aiError = undefined;
    });

    // 保存成功后再清理已被替换的旧自动高光文件
    for (const oldFile of obsoleteAutoFiles) {
      await fs.promises.unlink(getHighlightAudioPath(sessionId, oldFile)).catch(() => {});
    }

    ts3Manager.broadcast("recap_updated", {
      sessionId,
      aiStatus: "done",
      aiProgress: 100,
    });

    console.log(
      `[Recap] AI 分析完成 ${sessionId} | 批次 ${finalCache.totalBatches} (复用 ${reusedCount}) | 高光 ${updated?.session.highlights.length ?? 0} 段 | Tokens: ${totalTokens}`
    );
    return updated!.session;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await mutateRecapSession(sessionId, (cur) => {
      cur.aiStatus = "error";
      cur.aiStage = undefined;
      cur.aiError = message;
    }).catch(() => {});
    ts3Manager.broadcast("recap_updated", {
      sessionId,
      aiStatus: "error",
      aiError: message,
    });
    throw err;
  } finally {
    runningSessions.delete(sessionId);
    sessionAbortControllers.delete(sessionId);
  }
}

/** 合并同一开黑日 (YYYY-MM-DD) 下的所有场次，生成一份「当日开黑总战报」 */
export async function generateDailySummary(dayKey: string): Promise<DailyRecapReport> {
  const settings = await getRuntimeSettings();
  if (!settings.recapAiBaseUrl || !settings.recapAiApiKey) {
    throw new Error("尚未配置开黑日报 AI 接口地址或 API Key");
  }

  const all = await listRecapSessions();
  const dayItems = all.filter((s) => s.dayKey === dayKey).sort((a, b) => a.startedAt - b.startedAt);
  if (dayItems.length === 0) {
    throw new Error(`日期 ${dayKey} 下没有任何录制场次`);
  }

  const details: RecapSessionDetail[] = [];
  for (const item of dayItems) {
    const d = await getRecapSession(item.id);
    if (d) details.push(d);
  }

  const speakerAgg = new Map<
    string,
    {
      speaker: string;
      speakingSec: number;
      utteranceCount: number;
      weightedDb: number;
      peakDb: number;
      clippingCount: number;
      overlapCount: number;
    }
  >();

  let totalDurationSec = 0;
  let totalEffectiveSpeechSec = 0;
  const songs: DailyRecapReport["songs"] = [];

  for (const d of details) {
    totalDurationSec += d.durationSec;
    totalEffectiveSpeechSec += d.effectiveSpeechSec;
    for (const s of d.songMarks) {
      songs.push({ title: s.title, artist: s.artist, requestedBy: s.requestedBy, playedAt: s.playedAt });
    }
    for (const sp of d.speakerStats) {
      const cur = speakerAgg.get(sp.speaker) || {
        speaker: sp.speaker,
        speakingSec: 0,
        utteranceCount: 0,
        weightedDb: 0,
        peakDb: -90,
        clippingCount: 0,
        overlapCount: 0,
      };
      cur.speakingSec += sp.speakingSec;
      cur.utteranceCount += sp.utteranceCount;
      cur.weightedDb += sp.avgDb * sp.speakingSec;
      if (sp.peakDb > cur.peakDb) cur.peakDb = sp.peakDb;
      cur.clippingCount += sp.clippingCount;
      cur.overlapCount += sp.overlapCount;
      speakerAgg.set(sp.speaker, cur);
    }
  }

  const totalSpSec = Array.from(speakerAgg.values()).reduce((sum, s) => sum + s.speakingSec, 0);
  const mergedStats: RecapSpeakerStat[] = Array.from(speakerAgg.values())
    .map((s) => ({
      speaker: s.speaker,
      speakingSec: Number(s.speakingSec.toFixed(1)),
      speakingRatio: totalSpSec > 0 ? Number(((s.speakingSec / totalSpSec) * 100).toFixed(1)) : 0,
      utteranceCount: s.utteranceCount,
      avgDb: s.speakingSec > 0 ? Number((s.weightedDb / s.speakingSec).toFixed(1)) : -90,
      peakDb: Number(s.peakDb.toFixed(1)),
      clippingCount: s.clippingCount,
      overlapCount: s.overlapCount,
    }))
    .sort((a, b) => b.speakingSec - a.speakingSec);

  const sessionDigest = details
    .map((d, idx) => {
      const head = `### 第 ${idx + 1} 场 [${d.id}] ${d.title}（${formatClockSec(d.durationSec)}）`;
      if (d.aiReport) {
        const chs = (d.aiReport.chapters || [])
          .map((c) => `  - [${c.timeRange}] ${c.title} (${c.mood}): ${c.summary}`)
          .join("\n");
        const evs = d.aiReport.events
          .map((e) => `  - [${e.timeLabel} / ${e.offsetSec}s] ${e.title}: ${e.description} (${e.mood})`)
          .join("\n");
        const ps = d.aiReport.personas
          .map((p) => `  - ${p.speaker}「${p.title}」金句:"${p.bestQuote}" 锐评:${p.roast}`)
          .join("\n");
        return `${head}\n标题: ${d.aiReport.headline}\n氛围: ${d.aiReport.overallMood}\n总结: ${d.aiReport.summary}${chs ? `\n分幕剧情:\n${chs}` : ""}\n事件:\n${evs}\n画像:\n${ps}`;
      }
      const spText = d.speakerStats
        .map((s) => `${s.speaker}(${s.speakingSec}s,峰值${s.peakDb}dB,爆麦${s.clippingCount})`)
        .join("、");
      return `${head}\n（该场尚未单独跑原声分析，仅声学统计：${spText || "无发言"}）`;
    })
    .join("\n\n");

  const prompt = `你是 TeamSpeak 开黑日报总编。请将 ${dayKey}（开黑日，共 ${details.length} 场，总时长 ${formatClockSec(totalDurationSec)}）的多场记录合并撰写一份完整的《每日开黑总战报》。

【全天成员声学汇总】
${mergedStats.map((s) => `- ${s.speaker}: ${s.speakingSec}s (${s.speakingRatio}%), 峰值${s.peakDb}dB, 爆麦${s.clippingCount}次`).join("\n")}

【全天点歌记录】
${songs.length > 0 ? songs.map((s) => `- 《${s.title}》- ${s.artist} (${s.requestedBy})`).join("\n") : "无"}

【各场详情】
${sessionDigest}

请严格输出纯 JSON 对象：
{
  "headline": "今日开黑总头条（12-26字）",
  "subtitle": "一句话副标题",
  "overallMood": "2-6字今日总氛围",
  "summary": "150-300字全天开黑总述",
  "mvp": { "speaker": "成员", "title": "今日MVP称号", "reason": "颁奖词" },
  "events": [
    { "sessionId": "对应场次id", "sessionTitle": "场次名", "offsetSec": 0, "timeLabel": "00:00", "title": "事件标题", "description": "经过", "mood": "情绪" }
  ],
  "personas": [
    { "speaker": "成员", "title": "今日称号", "badge": "🔥", "mood": "情绪", "catchphrases": ["口头禅"], "bestQuote": "金句", "roast": "今日锐评" }
  ],
  "wordCloud": [{ "word": "词", "weight": 8 }]
}`;

  const model = settings.recapAiSummaryModel || settings.recapAiAudioModel || "gpt-6.3-astra";
  const res = await callChatCompletion({
    baseUrl: settings.recapAiBaseUrl,
    apiKey: settings.recapAiApiKey,
    model,
    messages: [{ role: "user", content: prompt }],
    timeoutMs: 180_000,
  });

  const parsed = parseJsonLoosely<Partial<DailyRecapReport>>(res.content);
  const report: DailyRecapReport = {
    dayKey,
    sessionIds: details.map((d) => d.id),
    sessionCount: details.length,
    totalDurationSec: Number(totalDurationSec.toFixed(1)),
    totalEffectiveSpeechSec: Number(totalEffectiveSpeechSec.toFixed(1)),
    speakers: mergedStats.map((s) => s.speaker),
    speakerStats: mergedStats,
    headline: String(parsed.headline || `${dayKey} 开黑总战报`).trim(),
    subtitle: String(parsed.subtitle || "").trim(),
    overallMood: String(parsed.overallMood || "欢乐开黑").trim(),
    summary: String(parsed.summary || "").trim(),
    mvp: parsed.mvp?.speaker ? parsed.mvp : undefined,
    events: Array.isArray(parsed.events) ? parsed.events : [],
    personas: Array.isArray(parsed.personas) ? parsed.personas : [],
    wordCloud: Array.isArray(parsed.wordCloud) ? parsed.wordCloud.slice(0, 32) : [],
    songs,
    tokenUsage: res.usage,
    modelUsed: model,
    generatedAt: Date.now(),
  };

  await saveDailyReport(report);
  ts3Manager.broadcast("recap_updated", { dayKey });
  return report;
}

/** 测试当前开黑日报 AI 接口配置是否可用（轻量文本探测） */
export async function testRecapAiConnection(): Promise<{
  ok: boolean;
  model: string;
  reply: string;
  latencyMs: number;
}> {
  const settings = await getRuntimeSettings();
  if (!settings.recapAiBaseUrl || !settings.recapAiApiKey) {
    throw new Error("请先填写 AI 接口地址与 API Key");
  }
  const model = settings.recapAiAudioModel || "gpt-6.3-astra";
  const t0 = Date.now();
  const res = await callChatCompletion({
    baseUrl: settings.recapAiBaseUrl,
    apiKey: settings.recapAiApiKey,
    model,
    messages: [{ role: "user", content: "请仅回复：连接正常" }],
    timeoutMs: 30_000,
  });
  return {
    ok: true,
    model,
    reply: res.content.trim().slice(0, 60),
    latencyMs: Date.now() - t0,
  };
}
