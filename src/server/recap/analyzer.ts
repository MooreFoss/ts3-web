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
  RecapPersona,
  RecapSessionDetail,
  RecapSpeakerStat,
  RecapStoryChapter,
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
    origStartSec: number;
    origEndSec: number;
    speaker: string;
    text: string;
    emotion: string;
  }>;
  keywords: Array<{ word: string; weight: number; speaker?: string }>;
  highlightCandidates: Array<{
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

/** 调用 OpenAI 兼容 /chat/completions 接口（默认 SSE 流式防长音频 ECONNRESET，支持外部取消信号） */
async function callChatCompletion(options: {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: unknown[];
  timeoutMs?: number;
  stream?: boolean;
  maxAttempts?: number;
  signal?: AbortSignal;
}): Promise<ChatCompletionResult> {
  const url = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const timeoutMs = options.timeoutMs ?? 240_000;
  const useStream = options.stream ?? true;
  const maxAttempts = Math.max(1, options.maxAttempts ?? 2);
  let includeStreamOptions = useStream;

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error ? options.signal.reason : new Error("分析已取消");
    }
    try {
      const reqBody: Record<string, unknown> = {
        model: options.model,
        messages: options.messages,
        temperature: 0.4,
      };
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
        // 兼容个别不支持 stream_options 的第三方中转，降级重试一次
        if (
          res.status === 400 &&
          includeStreamOptions &&
          attempt < maxAttempts &&
          /stream_options/i.test(text)
        ) {
          includeStreamOptions = false;
          continue;
        }
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          throw new Error(`AI 接口拒绝请求 (${msg})`);
        }
        throw new Error(`AI 接口暂时不可用 (${msg})`);
      }

      const contentType = (res.headers.get("content-type") || "").toLowerCase();
      if (useStream && contentType.includes("text/event-stream")) {
        return await readSseChatStream(res, 95_000, options.signal);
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

/** 构造单批紧凑音频的原声理解提示词（含原片时间映射 + 可选的上一批只读前情提要实现跨批无缝衔接） */
function buildBatchPrompt(
  batch: CompactAudioBatch,
  totalBatches?: number,
  prevContext?: PrevBatchContext
): string {
  const segLines = batch.segments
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

  return `你是一个幽默懂梗的 TeamSpeak 开黑语音观察员。下面是一段拼接后的紧凑开黑语音（${batchLabel}，纯人声时长 ${batch.durationSec} 秒），已剔除大段静音，且每一段在原完整录音中的对应秒数和说话人如下：
${segLines}
${prevBlock}
请直接认真听原声（注意捕捉笑声、破防颤音、叹气、阴阳怪气、大喊、叠麦等真实语气！），并严格输出一个纯 JSON 对象（不要任何多余解释文字），格式如下：
{
  "batchSummary": "60-120字概括本时间段发生了什么（含关键转折、立下的Flag/伏笔、梗与氛围变化，供整场长录音串联剧情使用）",
  "entries": [
    {
      "origStartSec": 12.5,
      "origEndSec": 16.8,
      "speaker": "说话人昵称",
      "text": "简洁准确的对话内容（保持原汁原味口语和梗）",
      "emotion": "2-4字真实语气情绪标签，如：爆笑/红温破防/阴阳怪气/叹气无奈/兴奋激动/紧张/平静"
    }
  ],
  "keywords": [
    { "word": "有意思的高频词或游戏黑话（2-6字，剔除嗯啊那个然后等虚词）", "weight": 3, "speaker": "说话人昵称" }
  ],
  "highlightCandidates": [
    {
      "origStartSec": 12.0,
      "origEndSec": 22.0,
      "title": "6-14字有梗的高光标题",
      "reason": "1句简短说明为什么精彩（基于真实听到的语气或笑点）",
      "category": "funny|rage|quote|chaos|moment",
      "speakers": ["说话人A"]
    }
  ]
}

要求：
1. origStartSec 和 origEndSec 必须使用上面映射表里的【原片秒数】（数字，单位秒），以便后端精准剪辑原录音。
2. 输出尽量紧凑精炼但要覆盖从开头到结尾的每一段核心对话，highlightCandidates 本批最多挑 0-4 个真正值得剪辑回放的名场面（没亮点可返回空数组）。
3. 严格合法 JSON，不要包含注释。`;
}

/** 独立可复用的单批原生音频分析函数（严禁将截断/损坏 JSON 写入缓存；支持前情提要与外部取消信号） */
export async function analyzeCompactAudioBatch(options: {
  baseUrl: string;
  apiKey: string;
  model: string;
  batch: CompactAudioBatch;
  totalBatches?: number;
  prevContext?: PrevBatchContext;
  timeoutMs?: number;
  maxAttempts?: number;
  signal?: AbortSignal;
}): Promise<RecapCachedAudioBatch> {
  const { batch } = options;
  const prompt = buildBatchPrompt(batch, options.totalBatches, options.prevContext);
  const b64 = batch.audioBuffer.toString("base64");

  const res = await callChatCompletion({
    baseUrl: options.baseUrl,
    apiKey: options.apiKey,
    model: options.model,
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

  const entries: RecapCachedAudioBatch["entries"] = [];
  const keywords: RecapCachedAudioBatch["keywords"] = [];
  const highlightCandidates: RecapCachedAudioBatch["highlightCandidates"] = [];
  let batchSummary = "";

  if (typeof parsed.batchSummary === "string") {
    batchSummary = parsed.batchSummary.trim().slice(0, 220);
  }
  const minAllowedSec = Math.max(0, batch.windowStartSec - 5);
  const maxAllowedSec = batch.windowEndSec + 5;

  if (Array.isArray(parsed.entries)) {
    for (const e of parsed.entries) {
      if (!e || typeof e.text !== "string" || !e.text.trim()) continue;
      const rawS = Number(e.origStartSec);
      const rawE = Number(e.origEndSec);
      const origStartSec = Number.isFinite(rawS)
        ? Math.max(minAllowedSec, Math.min(maxAllowedSec, rawS))
        : batch.segments[0]?.origStartSec || 0;
      const origEndSec = Number.isFinite(rawE)
        ? Math.max(origStartSec, Math.min(maxAllowedSec, rawE))
        : Math.max(origStartSec, batch.segments[0]?.origEndSec || origStartSec);
      entries.push({
        origStartSec: Number(origStartSec.toFixed(2)),
        origEndSec: Number(origEndSec.toFixed(2)),
        speaker: String(e.speaker || batch.segments[0]?.speakers[0] || "成员"),
        text: e.text.trim(),
        emotion: String(e.emotion || "平静").trim(),
      });
    }
  }
  if (Array.isArray(parsed.keywords)) {
    for (const kw of parsed.keywords) {
      if (kw?.word) {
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
      highlightCandidates.push({
        origStartSec: Math.max(0, Number(hc.origStartSec) || 0),
        origEndSec: Math.max(0, Number(hc.origEndSec) || 0),
        title: hc.title.trim(),
        reason: String(hc.reason || "").trim(),
        category: normalizeCategory(hc.category),
        speakers: Array.isArray(hc.speakers) ? hc.speakers.map(String) : [],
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
    batchSummary: summaries.length > 0 ? summaries.join(" ").slice(0, 240) : undefined,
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

/** 构造整场开黑战报最终汇总 Prompt */
function buildSessionSummaryPrompt(
  session: RecapSessionDetail,
  batchSummaries: string[],
  balancedTranscript: string,
  candidates: AudioBatchParsed["highlightCandidates"]
): string {
  const speakerSummary = session.speakerStats
    .map((s) => {
      const notes: string[] = [];
      if (s.clippingCount >= 2) notes.push(`爆麦${s.clippingCount}次`);
      if (s.overlapCount >= 12) notes.push("经常抢话叠麦");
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

  const candidateText =
    candidates.length > 0
      ? candidates
          .map(
            (c, i) =>
              `${i + 1}. [${formatClockSec(c.origStartSec)} / ${c.origStartSec}s - ${c.origEndSec}s] (${c.category}) ${c.title} | ${c.speakers.join("、")} | ${c.reason}`
          )
          .join("\n")
      : "无候选（可从下方对话时间轴中自行挑选最值得回听的 1-3 段）";

  const maxHighlights = session.durationSec < 90 ? 2 : 5;
  const isLongSession = session.durationSec >= 1200 || batchSummaries.length >= 3;
  const summaryGuide = isLongSession
    ? "260-520字。请用熟人老友在群里复盘的轻松口吻串起整晚从开头到结尾的经过：仅在真正换了游戏、换了大话题或气氛明显反转时自然分段（每段前可加一行 `### 简短口语小标题`，如 `### 开局先立 Flag`，绝不要用“第一幕/第二幕”舞台剧编号）；提及具体名场面或反转时，直接在句中自然附上对应时间标记 `[MM:SS]` 或 `[H:MM:SS]`（例如 `刚说完别被阴，中路草丛就蹦出五个人 [00:19]`）方便群友点击直跳原声。"
    : "120-260字。请用熟人老友在群里复盘的轻松口吻自然写成 1-2 段舒服的话（不用硬拆小标题）；提及具体笑点或转折时，直接在句中自然附上对应时间标记 `[MM:SS]`（例如 `[00:19]`）方便群友点击直跳原声。";

  return `你就像昨晚也在 TeamSpeak 语音房里一起开黑的熟人老友，现在随手帮大家写一份轻松、真实、好读的《今晚回顾》。
写作原则：
- **自然真实，拒绝 AI 腔**：热闹爆笑/红温反转时自然写活；平淡摸鱼吹水局就如实写得轻松有趣，绝不强行凹震惊体、不强行制造戏剧冲突、不硬玩尬梗。
- **不说理工参数**：正文和点评里禁止念出“-18dB”“均音”这类参数，只有真的爆麦喊破音或话特别多/特别安静时才用人话顺嘴调侃。
- **宁缺毋滥**：没有特别出圈的 MVP 可以不颁；没说出金句或口头禅的成员直接留空，绝不硬凑。

【基础信息】
- 频道: ${session.channelName} | 日期: ${session.dayKey} | 总时长: ${formatClockSec(session.durationSec)} (${session.durationSec}秒) | 有效人声: ${formatClockSec(session.effectiveSpeechSec)}

【发言概况】
${speakerSummary || "暂无说话人统计"}

【常接话的组合】
${interactionSummary}

【本场播放歌单】
${songSummary}

【全时段剧情脉络（覆盖开头到结尾每一批）】
${batchSummaries.length > 0 ? batchSummaries.join("\n") : "无分段小结"}

【高光剪辑候选】
${candidateText}

【全时段均匀抽样原声情绪对话稿】
${balancedTranscript}

请严格输出一个纯 JSON 对象（不要任何多余说明），结构如下：
{
  "headline": "10-24字自然贴切的标题（像朋友发群里的标题，不要强行震惊体）",
  "subtitle": "一句轻松的话点明今晚的基调或转折",
  "overallMood": "2-6字整体氛围词，如：欢乐互怼 / 红温翻盘 / 摸鱼吹水 / 深夜听歌",
  "summary": "${summaryGuide}",
  "mvp": {
    "speaker": "确实特别出彩或最有节目效果的成员昵称（平淡局没有明显人选时整个 mvp 字段填 null）",
    "title": "3-8字顺口外号",
    "reason": "一句自然真诚的理由"
  },
  "events": [
    {
      "offsetSec": 45,
      "title": "简短事件锚点标题（挑 2-6 个真正值得回听/剪辑的关键瞬间，没那么多就不硬凑）",
      "description": "1句简短说明",
      "mood": "情绪词",
      "speakers": ["成员A"]
    }
  ],
  "personas": [
    {
      "speaker": "成员昵称",
      "title": "3-8字贴切标签（只给发过不少言的成员起，只说一两句的留简短真实描述如：路过打招呼）",
      "badge": "1个贴切 Emoji",
      "mood": "本场常见状态",
      "catchphrases": ["确实反复说过的词，没有就返回空数组 []"],
      "bestQuote": "确实值得记住的一句原话，没有就返回空字符串 \"\"",
      "roast": "1-2句像朋友聊天的自然点评，不要硬扯分贝数值"
    }
  ],
  "wordCloud": [
    { "word": "对话里真实出现的高频词或热梗（便于点击直跳原声）", "weight": 10 }
  ],
  "speakerWords": {
    "成员昵称": [{ "word": "原话高频词", "weight": 8 }]
  },
  "selectedHighlights": [
    {
      "startSec": 12.0,
      "endSec": 24.0,
      "title": "6-16字自然好懂的高光标题",
      "reason": "一句话说明为啥值得回听",
      "category": "funny|rage|quote|chaos|moment",
      "speakers": ["成员A"]
    }
  ]
}

约束：
1. summary 中嵌入的 [MM:SS] 或 [H:MM:SS] 时间戳必须来自上方真实对话时间（在 0 到 ${formatClockSec(session.durationSec)} 之间），严禁编造时间或不存在的对话。
2. selectedHighlights 精选 1-${maxHighlights} 个最值得回听的片段，startSec/endSec 必须在 [0, ${Math.floor(session.durationSec)}] 范围内且区间互相尽量不重叠。
3. wordCloud 给出 8-24 个对话里真实出现过的词或梗（少就少给，不硬凑），weight 取 1-10。`;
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
      cur.aiProgress = Math.max(cur.aiProgress || 0, safeProgress);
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
    const snapshot = await getRecapSession(sessionId);
    if (!snapshot) throw new Error("找不到该录制场次");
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
      allEntries.push(...c.entries);
      allKeywords.push(...c.keywords);
      allCandidates.push(...c.highlightCandidates);
    }

    // 3. 计算 6 维情绪占比、每人情绪构成与时间轴情绪点
    const globalEmotionCounts = new Map<RecapEmotionKey, number>();
    const speakerEmotionMap = new Map<string, Map<RecapEmotionKey, number>>();
    const emotionTimeline: RecapEmotionPoint[] = [];

    for (const e of allEntries) {
      const key = classifyEmotion(e.emotion);
      globalEmotionCounts.set(key, (globalEmotionCounts.get(key) || 0) + 1);
      let spMap = speakerEmotionMap.get(e.speaker);
      if (!spMap) {
        spMap = new Map();
        speakerEmotionMap.set(e.speaker, spMap);
      }
      spMap.set(key, (spMap.get(key) || 0) + 1);

      emotionTimeline.push({
        offsetSec: Math.max(0, Math.min(snapshot.durationSec, Number(e.origStartSec.toFixed(1)))),
        emotionKey: key,
        emotionLabel: e.emotion || EMOTION_META[key].label,
        speaker: e.speaker,
        text: e.text.slice(0, 60),
      });
    }

    const emotionBreakdown = buildEmotionShares(globalEmotionCounts);
    const speakerEmotions: Record<string, RecapEmotionShare[]> = {};
    for (const [sp, map] of speakerEmotionMap) {
      speakerEmotions[sp] = buildEmotionShares(map);
    }

    // 4. 按全时段活跃窗口动态预算生成整场开黑战报
    await reportProgress(75, "正在整理今晚回顾与成员点评...");
    const balancedTranscript = buildBalancedTranscriptDigest(
      allEntries,
      allCandidates,
      snapshot.durationSec,
      26000
    );

    const summaryPrompt = buildSessionSummaryPrompt(
      snapshot,
      batchSummaries,
      balancedTranscript,
      allCandidates
    );
    const summaryRes = await callChatCompletion({
      baseUrl: settings.recapAiBaseUrl,
      apiKey: settings.recapAiApiKey,
      model: summaryModel,
      messages: [{ role: "user", content: summaryPrompt }],
      timeoutMs: 180_000,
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
        title: string;
        reason: string;
        category: RecapHighlightCategory;
        speakers: string[];
      }>;
    }

    const reportRaw = parseJsonLoosely<SummaryParsed>(summaryRes.content);

    const wordCloud: RecapWordItem[] =
      Array.isArray(reportRaw.wordCloud) && reportRaw.wordCloud.length > 0
        ? reportRaw.wordCloud
            .filter((w) => w && typeof w.word === "string" && w.word.trim())
            .map((w) => ({
              word: w.word.trim(),
              weight: Math.max(1, Math.min(10, Number(w.weight) || 3)),
            }))
            .slice(0, 32)
        : allKeywords.slice(0, 24).map((k) => ({ word: k.word, weight: k.weight }));

    const speakerWords: Record<string, RecapWordItem[]> = {};
    if (reportRaw.speakerWords && typeof reportRaw.speakerWords === "object") {
      for (const [sp, list] of Object.entries(reportRaw.speakerWords)) {
        if (!Array.isArray(list)) continue;
        speakerWords[sp] = list
          .filter((w) => w && typeof w.word === "string" && w.word.trim())
          .map((w) => ({
            word: w.word.trim(),
            weight: Math.max(1, Math.min(10, Number(w.weight) || 3)),
            speaker: sp,
          }))
          .slice(0, 16);
      }
    }

    // 5. 先剪辑新的 AI 高光文件，成功保存后再清理旧自动高光文件（防止剪辑中途失败把旧高光删没）
    await reportProgress(88, "正在剪辑精选高光片段...");
    const highlightsDir = getSessionHighlightsDir(snapshot.id);
    const highlightSpecs =
      Array.isArray(reportRaw.selectedHighlights) && reportRaw.selectedHighlights.length > 0
        ? reportRaw.selectedHighlights.slice(0, 6)
        : allCandidates.slice(0, 4).map((c) => ({
            startSec: c.origStartSec,
            endSec: c.origEndSec,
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
          endSec: Math.min(snapshot.durationSec, h.offsetSec + 10),
          title: `声学高能瞬间 (${formatClockSec(h.offsetSec)})`,
          reason: `本场音量峰值达到 ${h.peakDb} dB`,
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
        const rawStart = Math.max(0, Math.min(snapshot.durationSec - 1, Number(spec.startSec) || 0));
        const rawEnd = Math.max(
          rawStart + 2,
          Math.min(snapshot.durationSec, Number(spec.endSec) || rawStart + 10)
        );
        try {
          const clipped = await clipHighlightAudio(
            audioPath,
            rawStart,
            rawEnd,
            snapshot.durationSec,
            highlightsDir,
            hid,
            { padSec: 2, maxDurationSec: 40, preserveSelection: false }
          );
          clippedHighlights.push({
            id: hid,
            title: String(spec.title || `精彩瞬间 #${i + 1}`).trim(),
            reason: String(spec.reason || "").trim(),
            category: normalizeCategory(spec.category),
            speakers: Array.isArray(spec.speakers) ? spec.speakers.map(String) : [],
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

    // 章节时间严格由程序根据数值起止秒格式化，剥离重复“第X幕：”前缀，并保证有序不倒挂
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
              .replace(/^第[一二三四五六七八九十0-9]+[幕章回][:：\s·\-]*/u, "")
              .trim();
            return {
              title: cleanTitle || ch.title.trim(),
              startSec: Number(startSec.toFixed(1)),
              endSec: Number(endSec.toFixed(1)),
              timeRange: `${formatClockSec(startSec)} - ${formatClockSec(endSec)}`,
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

    // 修正相邻章节重叠并确保每幕有效区间一致
    const chapters: RecapStoryChapter[] = rawChapters.map((ch, idx) => {
      const nextStart = rawChapters[idx + 1]?.startSec;
      let endSec = ch.endSec;
      if (typeof nextStart === "number" && endSec > nextStart && nextStart >= ch.startSec) {
        endSec = nextStart;
      } else if (idx === rawChapters.length - 1 && endSec < snapshot.durationSec - 30) {
        endSec = Number(snapshot.durationSec.toFixed(1));
      }
      return {
        ...ch,
        endSec,
        timeRange: `${formatClockSec(ch.startSec)} - ${formatClockSec(endSec)}`,
      };
    });

    const aiReport: RecapAiReport = {
      headline: String(reportRaw.headline || `${snapshot.dayKey} 开黑战报`).trim(),
      subtitle: String(reportRaw.subtitle || "").trim(),
      overallMood: String(reportRaw.overallMood || "欢乐开黑").trim(),
      summary: String(reportRaw.summary || "").trim(),
      chapters: chapters.length > 0 ? chapters : undefined,
      mvp:
        reportRaw.mvp && reportRaw.mvp.speaker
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
                speakers: Array.isArray(ev.speakers) ? ev.speakers.map(String) : [],
              };
            })
            .sort((a, b) => a.offsetSec - b.offsetSec)
        : [],
      personas: Array.isArray(reportRaw.personas)
        ? reportRaw.personas
            .filter((p) => p && typeof p.speaker === "string")
            .map((p) => ({
              speaker: p.speaker.trim(),
              title: String(p.title || "神秘队友").trim(),
              badge: String(p.badge || "🎮").trim(),
              mood: String(p.mood || "稳定").trim(),
              catchphrases: Array.isArray(p.catchphrases)
                ? p.catchphrases.map(String).slice(0, 4)
                : [],
              bestQuote: String(p.bestQuote || "").trim(),
              roast: String(p.roast || "").trim(),
            }))
        : [],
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

    // 6. 串行合并进最新 meta.json（保留分析期间用户手动剪辑的高光、星标、重命名！）
    let obsoleteAutoFiles: string[] = [];
    const updated = await mutateRecapSession(sessionId, (cur) => {
      // 最大时间重叠度匹配逐字稿，彻底杜绝连续报点串句
      const usedEntryIndices = new Set<number>();
      for (const u of cur.utterances) {
        let bestIdx = -1;
        let bestScore = -Infinity;
        for (let idx = 0; idx < allEntries.length; idx++) {
          if (usedEntryIndices.has(idx)) continue;
          const e = allEntries[idx];
          if (e.speaker !== u.speaker && cur.speakerCount > 1) continue;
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
          u.text = matched.text;
          u.emotion = matched.emotion;
          u.emotionKey = classifyEmotion(matched.emotion);
        }
      }

      const latestCustom = cur.highlights.filter((h) => h.custom);
      if (clippedHighlights.length > 0) {
        obsoleteAutoFiles = cur.highlights
          .filter((h) => !h.custom)
          .map((h) => h.audioFile);
        cur.highlights = [...latestCustom, ...clippedHighlights].sort(
          (a, b) => a.startSec - b.startSec
        );
      } else {
        // 若本次未生成新自动高光（如完整录音已过期），保留原有高光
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
