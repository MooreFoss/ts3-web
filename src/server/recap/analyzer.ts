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
  RecapWordItem,
} from "../../shared/types.js";
import { getRuntimeSettings } from "../config.js";
import { ts3Manager } from "../ts3.js";
import {
  buildCompactAudioBatches,
  clipHighlightAudio,
  decodeArchiveAudioToPcm16k,
  type CompactAudioBatch,
} from "./audio-utils.js";
import {
  getHighlightAudioPath,
  getRecapSession,
  getSessionAudioPath,
  getSessionHighlightsDir,
  listRecapSessions,
  saveDailyReport,
  saveRecapSession,
} from "./storage.js";

const runningSessions = new Set<string>();
const BATCH_CONCURRENCY = 3;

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

const EMOTION_META: Record<RecapEmotionKey, { label: string }> = {
  happy: { label: "爆笑/开心" },
  rage: { label: "红温/破防" },
  hype: { label: "激动/紧张" },
  sarcasm: { label: "阴阳/吐槽" },
  emo: { label: "无奈/emo" },
  calm: { label: "平静/正常" },
};

/** 将模型输出的自由情绪中文词归一到 6 大核心情绪维度，用于可视化占比与心电图叠加 */
export function classifyEmotion(rawEmotion: string): RecapEmotionKey {
  const s = (rawEmotion || "").toLowerCase();
  if (/(笑|开心|欢乐|乐|幽默|搞笑|喜悦|得意|偷笑|调侃|轻松)/.test(s)) return "happy";
  if (/(红温|破防|怒|气|骂|急|炸|崩溃|暴躁|发火|急眼|吼|抓狂)/.test(s)) return "rage";
  if (/(激动|兴奋|紧张|惊|慌|焦急|燃|高能|刺激|惊喜|震惊|期待|亢奋)/.test(s)) return "hype";
  if (/(阴阳|吐槽|嘲讽|嫌弃|鄙视|无语|甩锅|互怼|反讽|冷嘲|质疑)/.test(s)) return "sarcasm";
  if (/(无奈|叹气|emo|伤心|沮丧|孤独|委屈|沉默|失落|疲惫|绝望|惨|叹)/.test(s)) return "emo";
  return "calm";
}

function buildEmotionShares(counts: Map<RecapEmotionKey, number>): RecapEmotionShare[] {
  const total = Array.from(counts.values()).reduce((sum, n) => sum + n, 0);
  if (total === 0) return [];
  const keys: RecapEmotionKey[] = ["happy", "rage", "hype", "sarcasm", "emo", "calm"];
  return keys
    .map((key) => {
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

/** 调用 OpenAI 兼容 /chat/completions 接口（支持纯文本或 input_audio） */
async function callChatCompletion(options: {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: unknown[];
  timeoutMs?: number;
}): Promise<ChatCompletionResult> {
  const url = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const timeoutMs = options.timeoutMs ?? 180_000;

  let lastErr: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${options.apiKey}`,
        },
        body: JSON.stringify({
          model: options.model,
          messages: options.messages,
          temperature: 0.4,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      const text = await res.text();
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try {
          const parsed = JSON.parse(text) as { error?: { message?: string } };
          if (parsed.error?.message) msg = `${msg}: ${parsed.error.message}`;
        } catch {
          if (text) msg = `${msg}: ${text.slice(0, 200)}`;
        }
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          throw new Error(`AI 接口拒绝请求 (${msg})`);
        }
        throw new Error(`AI 接口暂时不可用 (${msg})`);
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

/** 构造单批紧凑音频的原声理解提示词（精确提供紧凑时间 <-> 原片时间 + 说话人映射） */
function buildBatchPrompt(batch: CompactAudioBatch, totalBatches: number): string {
  const segLines = batch.segments
    .map((s) => {
      const tags: string[] = [];
      if (s.isClipping) tags.push("爆麦");
      if (s.isOverlap) tags.push("多人叠麦");
      tags.push(`峰值${s.peakDb}dB`);
      return `- 音频内 [${formatClockSec(s.compactStartSec)}-${formatClockSec(s.compactEndSec)}] => 原片秒数 [${s.origStartSec}s - ${s.origEndSec}s] | 说话人: ${s.speakers.join("、")} | ${tags.join(" ")}`;
    })
    .join("\n");

  return `你是一个幽默懂梗的 TeamSpeak 开黑语音观察员。下面是一段拼接后的紧凑开黑语音（第 ${batch.batchIndex + 1}/${totalBatches} 批，时长 ${batch.durationSec} 秒），已剔除大段静音，且每一段在原完整录音中的对应秒数和说话人如下：
${segLines}

请直接认真听原声（注意捕捉笑声、破防颤音、叹气、阴阳怪气、大喊、叠麦等真实语气！），并严格输出一个纯 JSON 对象（不要任何多余解释文字），格式如下：
{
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
2. 输出尽量紧凑精炼，highlightCandidates 本批最多挑 0-3 个真正值得剪辑回放的名场面（没亮点可返回空数组）。
3. 严格合法 JSON，不要包含注释。`;
}

/** 构造整场开黑战报最终汇总 Prompt */
function buildSessionSummaryPrompt(
  session: RecapSessionDetail,
  transcriptLines: string[],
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

  return `你是一名极具网感、幽默风趣但不恶毒的「TeamSpeak 开黑战报主笔」。请根据本场开黑的完整原声情绪对话稿、声学数据和点歌记录，生成一份精彩、有梗、适合发到群里大家乐呵的《开黑战报》。

【基础信息】
- 频道: ${session.channelName} | 日期: ${session.dayKey} | 总时长: ${formatClockSec(session.durationSec)} (${session.durationSec}秒) | 有效人声: ${session.effectiveSpeechSec}秒

【声学统计】
${speakerSummary || "暂无说话人统计"}

【互动接话关系】
${interactionSummary}

【本场播放歌单】
${songSummary}

【高光剪辑候选】
${candidateText}

【原声情绪对话稿（时间戳均为原片秒数）】
${transcriptLines.join("\n").slice(0, 28000)}

请严格输出一个纯 JSON 对象（不要任何多余说明），结构如下：
{
  "headline": "12-26字有画面感的新闻头条式标题",
  "subtitle": "一句话副标题概括整场氛围转折",
  "overallMood": "2-6字整体氛围词，如：欢乐互怼 / 红温翻盘 / 深夜emo / 爆笑整活",
  "summary": "120-260字幽默生动的本场开黑综述，可巧妙融合点歌氛围与声学数据",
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
      "bestQuote": "本场最具代表性的一句真实金句",
      "roast": "1-2句风趣锐评（结合他的分贝/时长/发言内容）"
    }
  ],
  "wordCloud": [
    { "word": "高频词/热梗", "weight": 10 }
  ],
  "speakerWords": {
    "成员昵称": [{ "word": "高频词", "weight": 8 }]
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
1. selectedHighlights 精选 1-${maxHighlights} 个最值得回放的片段，startSec/endSec 必须在 [0, ${Math.floor(session.durationSec)}] 范围内且区间互相尽量不重叠。
2. wordCloud 给出 12-28 个真正有意思的词/梗，weight 取 1-10。
3. 所有内容必须基于真实听到的内容和统计数据，严禁凭空捏造不存在的对话。`;
}

/**
 * 停录后手动触发：3 路并发原生听原声 + 每批实时落盘断点续传 + 写战报 + 剪辑高光
 * - forceRestart=false（默认）：若已有同模型的已完成批次缓存，直接 0 Token 断点续跑/快速重写战报
 * - forceRestart=true：清空旧批次缓存，从头重新听原声
 */
export async function analyzeRecapSession(
  sessionId: string,
  options: { forceRestart?: boolean } = {}
): Promise<RecapSessionDetail> {
  if (runningSessions.has(sessionId)) {
    throw new Error("该场次正在分析中，请稍候");
  }

  const session = await getRecapSession(sessionId);
  if (!session) throw new Error("找不到该录制场次");

  const settings = await getRuntimeSettings();
  if (!settings.recapAiBaseUrl || !settings.recapAiApiKey) {
    throw new Error("尚未配置开黑日报 AI 接口地址或 API Key，请先在「音源设置」或 .env 中配置");
  }

  const audioPath = getSessionAudioPath(session);
  if (!session.audioFile || !fs.existsSync(audioPath)) {
    throw new Error("该场次的完整录音文件不存在，无法进行原声分析");
  }

  runningSessions.add(sessionId);

  // 串行写盘队列，防止 3 路并发更新 meta.json 相互覆盖
  let persistChain: Promise<void> = Promise.resolve();
  const persistSessionProgress = (progress: number, stage: string) => {
    session.aiStatus = "analyzing";
    session.aiProgress = progress;
    session.aiStage = stage;
    session.aiError = undefined;
    persistChain = persistChain
      .then(async () => {
        await saveRecapSession(session);
        ts3Manager.broadcast("recap_updated", {
          sessionId: session.id,
          aiStatus: session.aiStatus,
          aiProgress: progress,
          aiStage: stage,
        });
      })
      .catch(() => {});
    return persistChain;
  };

  try {
    await persistSessionProgress(8, "正在解码录音并剔除静音、组装紧凑人声切片...");
    const pcm16k = await decodeArchiveAudioToPcm16k(audioPath);
    const batches = buildCompactAudioBatches(pcm16k, session.utterances, 150);
    if (batches.length === 0) {
      throw new Error("录音时长过短，没有可供分析的音频内容");
    }

    const audioModel = settings.recapAiAudioModel || "gpt-6.3-astra";
    const summaryModel = settings.recapAiSummaryModel || audioModel;

    // 初始化或复用断点续传缓存
    const canReuseCache =
      !options.forceRestart &&
      session.aiBatchCache &&
      session.aiBatchCache.audioModel === audioModel &&
      session.aiBatchCache.totalBatches === batches.length;

    if (!canReuseCache) {
      session.aiBatchCache = {
        audioModel,
        totalBatches: batches.length,
        completed: {},
        updatedAt: Date.now(),
      };
    }
    const cache = session.aiBatchCache!;

    const pendingIndices = batches
      .map((_, idx) => idx)
      .filter((idx) => !cache.completed[String(idx)]);
    const reusedCount = batches.length - pendingIndices.length;

    let doneCount = reusedCount;
    let firstFatalError: Error | null = null;

    if (pendingIndices.length > 0) {
      const initMsg =
        reusedCount > 0
          ? `断点续传：复用 ${reusedCount} 批缓存，正在 3 路并发听音分析剩余 ${pendingIndices.length} 批...`
          : `正在并发原生听音分析 (${doneCount}/${batches.length} 批)...`;
      await persistSessionProgress(
        15 + Math.round((doneCount / batches.length) * 52),
        initMsg
      );

      let cursor = 0;
      const runWorker = async () => {
        while (cursor < pendingIndices.length && !firstFatalError) {
          const idx = pendingIndices[cursor++];
          const batch = batches[idx];
          try {
            const prompt = buildBatchPrompt(batch, batches.length);
            const b64 = batch.wavBuffer.toString("base64");

            const res = await callChatCompletion({
              baseUrl: settings.recapAiBaseUrl,
              apiKey: settings.recapAiApiKey,
              model: audioModel,
              messages: [
                {
                  role: "user",
                  content: [
                    { type: "text", text: prompt },
                    {
                      type: "input_audio",
                      input_audio: { data: b64, format: "wav" },
                    },
                  ],
                },
              ],
              timeoutMs: 240_000,
            });

            const entries: RecapCachedAudioBatch["entries"] = [];
            const keywords: RecapCachedAudioBatch["keywords"] = [];
            const highlightCandidates: RecapCachedAudioBatch["highlightCandidates"] = [];

            try {
              const parsed = parseJsonLoosely<Partial<AudioBatchParsed>>(res.content);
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
              console.warn(`[Recap] 第 ${idx + 1} 批音频 JSON 解析失败，回退纯文本记录:`, parseErr);
              entries.push({
                origStartSec: batch.segments[0]?.origStartSec || 0,
                origEndSec: batch.segments[batch.segments.length - 1]?.origEndSec || 0,
                speaker: batch.segments[0]?.speakers[0] || "频道成员",
                text: res.content.slice(0, 400),
                emotion: "平静",
              });
            }

            // 每批完成后立即落盘缓存，后续任意环节中断均可断点续传
            cache.completed[String(idx)] = {
              batchIndex: idx,
              durationSec: batch.durationSec,
              promptTokens: res.usage.promptTokens,
              completionTokens: res.usage.completionTokens,
              totalTokens: res.usage.totalTokens,
              entries,
              keywords,
              highlightCandidates,
            };
            cache.updatedAt = Date.now();
            doneCount += 1;

            const pct = 15 + Math.round((doneCount / batches.length) * 53);
            await persistSessionProgress(
              pct,
              `原声听音已完成 ${doneCount}/${batches.length} 批（已断点存档）...`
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
      await persistChain;

      const fatalErr = firstFatalError as Error | null;
      if (fatalErr) {
        throw new Error(
          `${fatalErr.message}（已完成 ${doneCount}/${batches.length} 批已自动存档，点击重试将断点续传不重复扣费）`
        );
      }
    } else {
      await persistSessionProgress(
        68,
        `已全部命中 ${batches.length} 批原声缓存（0 音频 Token），正在重新生成战报...`
      );
    }

    // 按批序聚合全部听音结果
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let totalTokens = 0;
    let effectiveAudioSec = 0;

    const allEntries: AudioBatchParsed["entries"] = [];
    const allKeywords: AudioBatchParsed["keywords"] = [];
    const allCandidates: AudioBatchParsed["highlightCandidates"] = [];

    for (let i = 0; i < batches.length; i++) {
      const c = cache.completed[String(i)];
      if (!c) continue;
      effectiveAudioSec += c.durationSec;
      totalPromptTokens += c.promptTokens;
      totalCompletionTokens += c.completionTokens;
      totalTokens += c.totalTokens;
      allEntries.push(...c.entries);
      allKeywords.push(...c.keywords);
      allCandidates.push(...c.highlightCandidates);
    }

    // 回填原声逐字稿与情绪标签到已有 utterance
    for (const u of session.utterances) {
      const matched = allEntries.find(
        (e) =>
          e.origStartSec <= u.endSec + 1.5 &&
          e.origEndSec >= u.startSec - 1.5 &&
          (e.speaker === u.speaker || session.speakerCount <= 1)
      );
      if (matched) {
        u.text = matched.text;
        u.emotion = matched.emotion;
      }
    }

    // 计算全频道情绪占比、每人情绪构成与时间轴情绪采样点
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
        offsetSec: Math.max(0, Math.min(session.durationSec, Number(e.origStartSec.toFixed(1)))),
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

    // 汇总生成整场开黑战报
    await persistSessionProgress(74, "正在撰写本场开黑战报、个人画像与情绪词云...");
    const transcriptLines = allEntries.map(
      (e) =>
        `[${e.origStartSec.toFixed(1)}s-${e.origEndSec.toFixed(1)}s] ${e.speaker} (${e.emotion}): ${e.text}`
    );

    const summaryPrompt = buildSessionSummaryPrompt(session, transcriptLines, allCandidates);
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

    // 保留用户手动自定义剪辑的高光，仅替换 AI 自动剪辑的高光音频
    await persistSessionProgress(88, "正在从完整录音精准剪辑高光名场面...");
    const highlightsDir = getSessionHighlightsDir(session.id);
    const preservedCustom = session.highlights.filter((h) => h.custom);
    for (const oldAuto of session.highlights.filter((h) => !h.custom)) {
      await fs.promises
        .unlink(getHighlightAudioPath(session.id, oldAuto.audioFile))
        .catch(() => {});
    }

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

    if (highlightSpecs.length === 0 && session.durationSec >= 5) {
      const hotspots = [...session.timeline]
        .filter((t) => t.peakDb > -35)
        .sort((a, b) => b.peakDb - a.peakDb)
        .slice(0, 2);
      for (const h of hotspots) {
        highlightSpecs.push({
          startSec: Math.max(0, h.offsetSec - 4),
          endSec: Math.min(session.durationSec, h.offsetSec + 10),
          title: `声学高能瞬间 (${formatClockSec(h.offsetSec)})`,
          reason: `本场音量峰值达到 ${h.peakDb} dB`,
          category: h.activeCount >= 2 ? "chaos" : "rage",
          speakers: h.speakers,
        });
      }
    }

    const clippedHighlights: RecapHighlight[] = [];
    for (let i = 0; i < highlightSpecs.length; i++) {
      const spec = highlightSpecs[i];
      const hid = `hl-${i + 1}-${crypto.randomBytes(3).toString("hex")}`;
      const rawStart = Math.max(0, Math.min(session.durationSec - 1, Number(spec.startSec) || 0));
      const rawEnd = Math.max(
        rawStart + 2,
        Math.min(session.durationSec, Number(spec.endSec) || rawStart + 10)
      );
      try {
        const clipped = await clipHighlightAudio(
          audioPath,
          rawStart,
          rawEnd,
          session.durationSec,
          highlightsDir,
          hid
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

    const aiReport: RecapAiReport = {
      headline: String(reportRaw.headline || `${session.dayKey} 开黑战报`).trim(),
      subtitle: String(reportRaw.subtitle || "").trim(),
      overallMood: String(reportRaw.overallMood || "欢乐开黑").trim(),
      summary: String(reportRaw.summary || "").trim(),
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
              const offsetSec = Math.max(0, Math.min(session.durationSec, Number(ev.offsetSec) || 0));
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
              catchphrases: Array.isArray(p.catchphrases) ? p.catchphrases.map(String).slice(0, 4) : [],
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
        audioBatches: batches.length,
        effectiveAudioSec: Number(effectiveAudioSec.toFixed(1)),
      },
      audioModel,
      summaryModel,
      generatedAt: Date.now(),
    };

    session.highlights = [...preservedCustom, ...clippedHighlights].sort(
      (a, b) => a.startSec - b.startSec
    );
    session.highlightCount = session.highlights.length;
    session.aiReport = aiReport;
    session.headline = aiReport.headline;
    session.overallMood = aiReport.overallMood;
    session.aiStatus = "done";
    session.aiProgress = 100;
    session.aiStage = "战报与高光剪辑已完成";
    session.aiError = undefined;

    await saveRecapSession(session);
    ts3Manager.broadcast("recap_updated", {
      sessionId: session.id,
      aiStatus: "done",
      aiProgress: 100,
    });

    console.log(
      `[Recap] AI 分析完成 ${session.id} | 批次 ${batches.length} (复用 ${reusedCount}) | 高光 ${session.highlights.length} 段 | Tokens: ${totalTokens}`
    );
    return session;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    session.aiStatus = "error";
    session.aiStage = undefined;
    session.aiError = message;
    await saveRecapSession(session);
    ts3Manager.broadcast("recap_updated", {
      sessionId: session.id,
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
        const evs = d.aiReport.events
          .map((e) => `  - [${e.timeLabel} / ${e.offsetSec}s] ${e.title}: ${e.description} (${e.mood})`)
          .join("\n");
        const ps = d.aiReport.personas
          .map((p) => `  - ${p.speaker}「${p.title}」金句:"${p.bestQuote}" 锐评:${p.roast}`)
          .join("\n");
        return `${head}\n标题: ${d.aiReport.headline}\n氛围: ${d.aiReport.overallMood}\n总结: ${d.aiReport.summary}\n事件:\n${evs}\n画像:\n${ps}`;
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
