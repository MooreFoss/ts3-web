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
  planCompactAudioBatches,
  type CompactAudioBatch,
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
const BATCH_CONCURRENCY = 3;

export function isSessionAnalyzing(sessionId: string): boolean {
  return runningSessions.has(sessionId);
}

interface ChatCompletionUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

interface ChatCompletionResult {
  content: string;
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

/** 从 SSE 流中带单块空闲超时地读取完整内容与 usage，彻底避免代理 60-75s 非流式断连 */
async function readSseChatStream(
  res: Response,
  idleChunkTimeoutMs = 95_000
): Promise<ChatCompletionResult> {
  if (!res.body) {
    throw new Error("AI 流式响应体为空");
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let content = "";
  let usage: ChatCompletionUsage = {};

  try {
    while (true) {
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

      if (readResult.done) break;
      buf += decoder.decode(readResult.value, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const raw = trimmed.slice(5).trim();
        if (!raw || raw === "[DONE]") continue;
        try {
          const chunk = JSON.parse(raw) as {
            choices?: Array<{ delta?: { content?: string | Array<{ text?: string }> } }>;
            usage?: ChatCompletionUsage;
            error?: { message?: string };
          };
          if (chunk.error?.message) {
            throw new Error(`AI 流式返回错误: ${chunk.error.message}`);
          }
          const delta = chunk.choices?.[0]?.delta?.content;
          if (typeof delta === "string") {
            content += delta;
          } else if (Array.isArray(delta)) {
            content += delta.map((p) => p.text || "").join("");
          }
          if (chunk.usage) {
            usage = chunk.usage;
          }
        } catch (err) {
          if (err instanceof Error && err.message.startsWith("AI 流式返回错误")) {
            throw err;
          }
          // 忽略偶发非 JSON 注释或心跳帧
        }
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  }

  if (!content.trim()) {
    throw new Error("AI 接口流式返回内容为空");
  }

  const promptTokens = usage.prompt_tokens ?? 0;
  const completionTokens = usage.completion_tokens ?? 0;
  const totalTokens = usage.total_tokens ?? promptTokens + completionTokens;
  return {
    content,
    usage: { promptTokens, completionTokens, totalTokens },
  };
}

/** 调用 OpenAI 兼容 /chat/completions 接口（默认 SSE 流式防长音频 ECONNRESET，自动兼容非流式返回） */
async function callChatCompletion(options: {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: unknown[];
  timeoutMs?: number;
  stream?: boolean;
}): Promise<ChatCompletionResult> {
  const url = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const timeoutMs = options.timeoutMs ?? 240_000;
  const useStream = options.stream ?? true;
  let includeStreamOptions = useStream;

  let lastErr: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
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

      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${options.apiKey}`,
        },
        body: JSON.stringify(reqBody),
        signal: AbortSignal.timeout(timeoutMs),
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
          attempt === 1 &&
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
        return await readSseChatStream(res, 95_000);
      }

      const text = await res.text();
      // 某些代理虽未标 text/event-stream 但仍返回 SSE 文本行，做兜底解析
      if (useStream && /^\s*data:/m.test(text)) {
        let content = "";
        let usage: ChatCompletionUsage = {};
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const raw = trimmed.slice(5).trim();
          if (!raw || raw === "[DONE]") continue;
          try {
            const chunk = JSON.parse(raw) as {
              choices?: Array<{ delta?: { content?: string } }>;
              usage?: ChatCompletionUsage;
            };
            if (typeof chunk.choices?.[0]?.delta?.content === "string") {
              content += chunk.choices[0].delta.content;
            }
            if (chunk.usage) usage = chunk.usage;
          } catch {
            // ignore
          }
        }
        if (content.trim()) {
          const promptTokens = usage.prompt_tokens ?? 0;
          const completionTokens = usage.completion_tokens ?? 0;
          const totalTokens = usage.total_tokens ?? promptTokens + completionTokens;
          return { content, usage: { promptTokens, completionTokens, totalTokens } };
        }
      }

      const data = JSON.parse(text) as {
        choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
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
        usage: { promptTokens, completionTokens, totalTokens },
      };
    } catch (err) {
      lastErr = err;
      if (attempt < 2 && !(err instanceof Error && err.message.includes("拒绝请求"))) {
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

/** 构造单批紧凑音频的原声理解提示词（精确提供紧凑时间 <-> 原片时间 + 说话人映射 + 要求返回本时段小结） */
function buildBatchPrompt(batch: CompactAudioBatch, totalBatches?: number): string {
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

  return `你是一个幽默懂梗的 TeamSpeak 开黑语音观察员。下面是一段拼接后的紧凑开黑语音（${batchLabel}，纯人声时长 ${batch.durationSec} 秒），已剔除大段静音，且每一段在原完整录音中的对应秒数和说话人如下：
${segLines}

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

/** 独立可复用的单批原生音频分析函数（供录制中随录随处理与停录后尾批补齐共同调用） */
export async function analyzeCompactAudioBatch(options: {
  baseUrl: string;
  apiKey: string;
  model: string;
  batch: CompactAudioBatch;
  totalBatches?: number;
  timeoutMs?: number;
}): Promise<RecapCachedAudioBatch> {
  const { batch } = options;
  const prompt = buildBatchPrompt(batch, options.totalBatches);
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
  });

  const entries: RecapCachedAudioBatch["entries"] = [];
  const keywords: RecapCachedAudioBatch["keywords"] = [];
  const highlightCandidates: RecapCachedAudioBatch["highlightCandidates"] = [];
  let batchSummary = "";

  try {
    const parsed = parseJsonLoosely<Partial<AudioBatchParsed>>(res.content);
    if (typeof parsed.batchSummary === "string") {
      batchSummary = parsed.batchSummary.trim().slice(0, 200);
    }
    if (Array.isArray(parsed.entries)) {
      for (const e of parsed.entries) {
        if (!e || typeof e.text !== "string" || !e.text.trim()) continue;
        entries.push({
          origStartSec: Number(e.origStartSec) || batch.segments[0]?.origStartSec || 0,
          origEndSec: Number(e.origEndSec) || batch.segments[0]?.origEndSec || 0,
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
  } catch (parseErr) {
    console.warn(`[Recap] 第 ${batch.batchIndex + 1} 批音频 JSON 解析失败，回退纯文本记录:`, parseErr);
    entries.push({
      origStartSec: batch.segments[0]?.origStartSec || 0,
      origEndSec: batch.segments[batch.segments.length - 1]?.origEndSec || 0,
      speaker: batch.segments[0]?.speakers[0] || "频道成员",
      text: res.content.slice(0, 400),
      emotion: "平静",
    });
  }

  return {
    batchIndex: batch.batchIndex,
    durationSec: batch.durationSec,
    promptTokens: res.usage.promptTokens,
    completionTokens: res.usage.completionTokens,
    totalTokens: res.usage.totalTokens,
    batchSummary: batchSummary || undefined,
    entries,
    keywords,
    highlightCandidates,
  };
}

/**
 * 为超长 2~3 小时录音按全场时间均匀分配对话原文预算，彻底消除 `.slice(0, 28000)` 导致后半场遗漏的问题：
 * - 短场次（总字数 ≤ maxChars）：100% 原样保留全部对话；
 * - 长场次：把整场按时间均分为 12 个窗口，每个窗口均分字符配额，优先保留高光附近与非平静情绪原句。
 */
function buildBalancedTranscriptDigest(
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

  // 随录音总时长自适应划分时间窗口（每 15 分钟一窗，6~24 窗），无论 1 小时还是通宵 10 小时均全时段覆盖
  const bucketCount = Math.max(6, Math.min(24, Math.ceil(durationSec / 900)));
  const safeDur = Math.max(1, durationSec);
  const bucketDur = safeDur / bucketCount;
  const perBucketBudget = Math.floor(maxChars / bucketCount);

  const buckets: Array<AudioBatchParsed["entries"]> = Array.from({ length: bucketCount }, () => []);
  for (const e of entries) {
    const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor(e.origStartSec / bucketDur)));
    buckets[idx].push(e);
  }

  const outSections: string[] = [];
  for (let b = 0; b < bucketCount; b++) {
    const list = buckets[b];
    if (list.length === 0) continue;
    const wStart = formatClockSec(b * bucketDur);
    const wEnd = formatClockSec((b + 1) * bucketDur);

    // 给每条对话打兴趣权重：靠近高光候选 (+4) + 非平静情绪 (+2) + 较长有效句 (+1)
    const scored = list.map((e, origIdx) => {
      let score = 0;
      const nearCandidate = candidates.some(
        (c) => e.origStartSec >= c.origStartSec - 10 && e.origStartSec <= c.origEndSec + 10
      );
      if (nearCandidate) score += 4;
      if (classifyEmotion(e.emotion) !== "calm") score += 2;
      if (e.text.length >= 10) score += 1;
      return { e, origIdx, score, line: formatEntry(e) };
    });

    // 按分数挑出预算内的高价值对话，再按原时间顺序排回
    const picked: typeof scored = [];
    let used = 0;
    const byPriority = [...scored].sort((a, b2) => b2.score - a.score || a.origIdx - b2.origIdx);
    for (const item of byPriority) {
      if (used + item.line.length + 1 > perBucketBudget && picked.length > 0) continue;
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
    .map(
      (s) =>
        `- ${s.speaker}: 发言 ${s.speakingSec}s (${s.speakingRatio}%), ${s.utteranceCount}句, 平均${s.avgDb}dB, 峰值${s.peakDb}dB, 爆麦${s.clippingCount}次, 叠麦热度${s.overlapCount}`
    )
    .join("\n");

  const interactionSummary =
    session.interactions.length > 0
      ? session.interactions
          .slice(0, 6)
          .map((i) => `- ${i.from} → ${i.to}: 接话 ${i.replyCount} 次（平均间隔 ${i.avgGapMs}ms）`)
          .join("\n")
      : "暂无明显接话对";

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
              `${i + 1}. [${c.origStartSec}s - ${c.origEndSec}s] (${c.category}) ${c.title} | ${c.speakers.join("、")} | ${c.reason}`
          )
          .join("\n")
      : "无候选（可从下方对话时间轴中自行挑选最有趣的 1-3 段）";

  const maxHighlights = session.durationSec < 90 ? 2 : 5;
  const summaryLengthHint = session.durationSec >= 1800 ? "240-420字" : "120-260字";
  const chapterCountHint = session.durationSec >= 1200 ? "3-5幕" : "1-3幕";

  return `你是一名极具网感、幽默风趣但不恶毒的「TeamSpeak 开黑战报主笔」。请根据本场开黑的全时段剧情小结、均匀覆盖全场的原声情绪对话稿、声学数据和点歌记录，生成一份剧情连贯、精彩有梗、适合发到群里大家乐呵的《开黑战报》。

【基础信息】
- 频道: ${session.channelName} | 日期: ${session.dayKey} | 总时长: ${formatClockSec(session.durationSec)} (${session.durationSec}秒) | 有效人声: ${session.effectiveSpeechSec}秒

【声学统计】
${speakerSummary || "暂无说话人统计"}

【互动接话关系】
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
  "headline": "12-26字有画面感的新闻头条式标题",
  "subtitle": "一句话副标题概括整场氛围转折（从开局到收尾）",
  "overallMood": "2-6字整体氛围词，如：欢乐互怼 / 红温翻盘 / 深夜emo / 爆笑整活",
  "summary": "${summaryLengthHint}幽默生动的本场开黑综述，需完整串联从开局到收尾的起承转合、人物弧光与前后伏笔回调，可融合点歌与声学数据",
  "chapters": [
    {
      "title": "8-18字章节标题，如：第一幕：自信五排立下大Flag",
      "startSec": 0,
      "endSec": 600,
      "timeRange": "00:00 - 10:00",
      "mood": "2-4字本幕氛围",
      "summary": "45-100字讲清本幕发生了什么、如何承接上一幕或为后文埋下伏笔",
      "highlightNote": "一句话点出本幕最出圈的名场面或金句（可选）"
    }
  ],
  "mvp": {
    "speaker": "本场最具节目效果的成员昵称",
    "title": "4-8字 MVP 封号",
    "reason": "一句话颁奖词"
  },
  "events": [
    {
      "offsetSec": 45,
      "timeLabel": "00:45",
      "title": "大事件短标题",
      "description": "1-2句经过描写",
      "mood": "情绪词",
      "speakers": ["成员A"]
    }
  ],
  "personas": [
    {
      "speaker": "成员昵称（必须覆盖所有参与发言的成员）",
      "title": "4-8字专属趣味称号，如：本场分贝之王 / 甩锅艺术家 / 幽灵队友",
      "badge": "1个代表性的 Emoji",
      "mood": "本场主要情绪",
      "catchphrases": ["口头禅1", "口头禅2"],
      "bestQuote": "本场最具代表性的一句真实原话金句",
      "roast": "1-2句风趣锐评（结合他的分贝/时长/发言内容）"
    }
  ],
  "wordCloud": [
    { "word": "高频词/原话热梗（尽量取自原话词汇便于点击检索）", "weight": 10 }
  ],
  "speakerWords": {
    "成员昵称": [{ "word": "原话高频词", "weight": 8 }]
  },
  "selectedHighlights": [
    {
      "startSec": 12.0,
      "endSec": 24.0,
      "title": "6-16字高光音频标题",
      "reason": "一句话推荐理由",
      "category": "funny|rage|quote|chaos|moment",
      "speakers": ["成员A"]
    }
  ]
}

约束：
1. chapters 按时间顺序拆出 ${chapterCountHint}，覆盖 [0, ${Math.floor(session.durationSec)}] 全程，突出前后剧情衔接与反转。
2. selectedHighlights 精选 1-${maxHighlights} 个最值得回放的片段，startSec/endSec 必须在 [0, ${Math.floor(session.durationSec)}] 范围内且区间互相尽量不重叠。
3. wordCloud 给出 12-26 个有意思的词/梗（尽量用对话里真实出现过的词，方便点击直接跳转原声），weight 取 1-10。
4. 所有内容必须基于真实听到的内容和统计数据，严禁凭空捏造不存在的对话。`;
}

/**
 * AI 多模态分析主入口：
 * - 优先无缝复用「随录随处理」已完成的 8 分钟批次缓存与正在途中的后台听音 Promise
 * - 剩余未处理尾批使用 3 路并发 + 32kbps MP3 + SSE 流式听音，每批实时断点存档
 * - 若已有完整原声缓存且 !forceRestart：直接跳过解码，0 音频 Token 秒进战报重写
 */
export async function analyzeRecapSession(
  sessionId: string,
  options: {
    forceRestart?: boolean;
    inFlightLiveBatches?: Map<number, Promise<RecapCachedAudioBatch | null>>;
  } = {}
): Promise<RecapSessionDetail> {
  if (runningSessions.has(sessionId)) {
    throw new Error("该场次正在分析中，请稍候");
  }

  runningSessions.add(sessionId);

  const reportProgress = async (
    progress: number,
    stage: string,
    extraMutate?: (cur: RecapSessionDetail) => void
  ) => {
    await mutateRecapSession(sessionId, (cur) => {
      cur.aiStatus = "analyzing";
      cur.aiProgress = progress;
      cur.aiStage = stage;
      cur.aiError = undefined;
      extraMutate?.(cur);
    });
    ts3Manager.broadcast("recap_updated", {
      sessionId,
      aiStatus: "analyzing",
      aiProgress: progress,
      aiStage: stage,
    });
  };

  try {
    const snapshot = await getRecapSession(sessionId);
    if (!snapshot) throw new Error("找不到该录制场次");

    const settings = await getRuntimeSettings();
    if (!settings.recapAiBaseUrl || !settings.recapAiApiKey) {
      throw new Error("尚未配置开黑日报 AI 接口地址或 API Key，请先在「音源设置」或 .env 中配置");
    }

    const audioPath = getSessionAudioPath(snapshot);
    const hasAudioFile = Boolean(snapshot.audioFile && fs.existsSync(audioPath));

    const audioModel = settings.recapAiAudioModel || "gpt-6.3-astra";
    const summaryModel = settings.recapAiSummaryModel || audioModel;

    // 1. 优先检查是否已 100% 命中原声批次缓存（兼容历史 150s 完整缓存与新 480s 完整缓存）
    const existingCache = snapshot.aiBatchCache;
    const fullCacheHit =
      !options.forceRestart &&
      Boolean(existingCache) &&
      existingCache!.audioModel === audioModel &&
      existingCache!.totalBatches > 0 &&
      Object.keys(existingCache!.completed || {}).length >= existingCache!.totalBatches;

    let finalCache: NonNullable<RecapSessionDetail["aiBatchCache"]>;
    let reusedCount = 0;

    if (fullCacheHit) {
      finalCache = structuredClone(existingCache!);
      reusedCount = finalCache.totalBatches;
      await reportProgress(
        68,
        `已 100% 命中 ${finalCache.totalBatches} 批原声缓存（跳过解码、0 音频 Token），正在重写战报...`
      );
    } else {
      if (!hasAudioFile) {
        throw new Error("该场次的完整录音文件不存在，无法进行原声分析");
      }

      const batchMaxSec = getAudioBatchMaxSec();
      await reportProgress(8, `正在规划 ${Math.round(batchMaxSec / 60)} 分钟紧凑人声批次（32k MP3 流式听音）...`);
      const batchPlans = planCompactAudioBatches(
        snapshot.durationSec,
        snapshot.utterances,
        batchMaxSec
      );
      if (batchPlans.length === 0) {
        throw new Error("录音时长过短，没有可供分析的音频内容");
      }

      // 复用同模型、同批次上限的断点缓存或「随录随处理」实时缓存（totalBatches === 0）
      const reusedCompleted: Record<string, RecapCachedAudioBatch> = {};
      if (
        !options.forceRestart &&
        existingCache &&
        existingCache.audioModel === audioModel &&
        (existingCache.maxBatchSec ?? 150) === batchMaxSec &&
        (existingCache.totalBatches === 0 || existingCache.totalBatches === batchPlans.length)
      ) {
        for (let i = 0; i < batchPlans.length; i++) {
          const hit = existingCache.completed?.[String(i)];
          if (hit && Math.abs(hit.durationSec - batchPlans[i].durationSec) <= 4.0) {
            reusedCompleted[String(i)] = structuredClone(hit);
          }
        }
      }

      finalCache = {
        audioModel,
        maxBatchSec: batchMaxSec,
        totalBatches: batchPlans.length,
        completed: reusedCompleted,
        updatedAt: Date.now(),
      };

      // 立刻落盘初始化后的缓存结构（若为 forceRestart 清空旧缓存）
      await reportProgress(12, "正在准备流式听音队列...", (cur) => {
        cur.aiBatchCache = structuredClone(finalCache);
      });

      const pendingIndices = batchPlans
        .map((_, idx) => idx)
        .filter((idx) => !finalCache.completed[String(idx)]);
      reusedCount = batchPlans.length - pendingIndices.length;

      let doneCount = reusedCount;
      let firstFatalError: unknown = null;

      if (pendingIndices.length > 0) {
        const inFlightMap = options.inFlightLiveBatches;
        const initMsg =
          reusedCount > 0
            ? `已复用 ${reusedCount} 批随录/断点缓存，正在流式听音补齐剩余 ${pendingIndices.length} 批...`
            : `正在并发流式听音分析 (${doneCount}/${batchPlans.length} 批)...`;
        await reportProgress(15 + Math.round((doneCount / batchPlans.length) * 52), initMsg);

        let cursor = 0;
        const runWorker = async () => {
          while (cursor < pendingIndices.length && !firstFatalError) {
            const idx = pendingIndices[cursor++];
            const plan = batchPlans[idx];
            try {
              let completedBatch: RecapCachedAudioBatch | null = null;

              // 若该批次在录制结束前已由后台 worker 发起听音，直接等待并无缝复用结果，避免重复扣费
              const livePromise = !options.forceRestart ? inFlightMap?.get(idx) : undefined;
              if (livePromise) {
                try {
                  const liveRes = await livePromise;
                  if (liveRes && Math.abs(liveRes.durationSec - plan.durationSec) <= 4.0) {
                    completedBatch = liveRes;
                  }
                } catch {
                  // 在途任务失败则无缝回退下面从存档音频补跑
                }
              }

              if (!completedBatch) {
                const batch = await extractSingleCompactBatchAudio(audioPath, plan);
                completedBatch = await analyzeCompactAudioBatch({
                  baseUrl: settings.recapAiBaseUrl,
                  apiKey: settings.recapAiApiKey,
                  model: audioModel,
                  batch,
                  totalBatches: batchPlans.length,
                  timeoutMs: 480_000,
                });
              }

              finalCache.completed[String(idx)] = completedBatch;
              finalCache.updatedAt = Date.now();
              doneCount += 1;

              const pct = 15 + Math.round((doneCount / batchPlans.length) * 53);
              // 仅局部写入单批缓存与进度，绝不覆盖用户在此期间的星标/手剪/重命名
              await reportProgress(
                pct,
                `原声听音已完成 ${doneCount}/${batchPlans.length} 批（已断点存档）...`,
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
                      completed: {},
                      updatedAt: Date.now(),
                    };
                  }
                  cur.aiBatchCache.completed[String(idx)] = completedBatch;
                  cur.aiBatchCache.updatedAt = Date.now();
                }
              );
            } catch (err) {
              firstFatalError = err instanceof Error ? err : new Error(String(err));
            }
          }
        };

        const workers = Array.from(
          { length: Math.min(BATCH_CONCURRENCY, pendingIndices.length) },
          () => runWorker()
        );
        await Promise.all(workers);

        const fatalErr = firstFatalError as Error | null;
        if (fatalErr) {
          throw new Error(
            `${fatalErr.message}（已完成 ${doneCount}/${batchPlans.length} 批已自动存档，点击断点续传不重复扣费）`
          );
        }
      }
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
        const sSec = c.entries[0]?.origStartSec ?? 0;
        const eSec = c.entries[c.entries.length - 1]?.origEndSec ?? sSec;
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

    // 4. 按全时段均匀预算生成整场开黑战报（不遗漏后半场）
    await reportProgress(75, "正在汇总全时段剧情，撰写开黑战报与个人画像...");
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
    });

    totalPromptTokens += summaryRes.usage.promptTokens;
    totalCompletionTokens += summaryRes.usage.completionTokens;
    totalTokens += summaryRes.usage.totalTokens;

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
    await reportProgress(88, "正在从完整录音精准剪辑高光名场面...");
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

    const chapters: RecapStoryChapter[] = Array.isArray(reportRaw.chapters)
      ? reportRaw.chapters
          .filter((ch) => ch && typeof ch.title === "string" && ch.title.trim())
          .map((ch) => {
            const startSec = Math.max(0, Math.min(snapshot.durationSec, Number(ch.startSec) || 0));
            const endSec = Math.max(
              startSec,
              Math.min(snapshot.durationSec, Number(ch.endSec) || startSec)
            );
            return {
              title: ch.title.trim(),
              startSec,
              endSec,
              timeRange:
                typeof ch.timeRange === "string" && ch.timeRange.trim()
                  ? ch.timeRange.trim()
                  : `${formatClockSec(startSec)} - ${formatClockSec(endSec)}`,
              mood: String(ch.mood || "").trim(),
              summary: String(ch.summary || "").trim(),
              highlightNote:
                typeof ch.highlightNote === "string" && ch.highlightNote.trim()
                  ? ch.highlightNote.trim()
                  : undefined,
            };
          })
          .sort((a, b) => a.startSec - b.startSec)
          .slice(0, 6)
      : [];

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
                offsetSec,
                timeLabel: ev.timeLabel || formatClockSec(offsetSec),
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
