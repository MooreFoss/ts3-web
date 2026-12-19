import type { RecapUtterance, RecapWordItem } from "../../shared/types.js";

/** 获取开黑日报使用的本地时区（避免 Docker 容器默认 UTC 导致标题与开黑日错位 8 小时） */
export function getRecapTimeZone(): string {
  const envTz = (process.env.RECAP_TIMEZONE || process.env.TZ || "").trim();
  return envTz || "Asia/Shanghai";
}

/** 按指定时区格式化 YYYY-MM-DD */
export function formatDateKeyInTimeZone(timestampMs: number, timeZone = getRecapTimeZone()): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date(timestampMs));
    const y = parts.find((p) => p.type === "year")?.value || "1970";
    const m = parts.find((p) => p.type === "month")?.value || "01";
    const d = parts.find((p) => p.type === "day")?.value || "01";
    return `${y}-${m}-${d}`;
  } catch {
    const dt = new Date(timestampMs);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  }
}

/** 按指定时区格式化 HH:mm（24 小时制） */
export function formatClockInTimeZone(timestampMs: number, timeZone = getRecapTimeZone()): string {
  try {
    const parts = new Intl.DateTimeFormat("zh-CN", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(new Date(timestampMs));
    const h = (parts.find((p) => p.type === "hour")?.value || "00").padStart(2, "0");
    const m = (parts.find((p) => p.type === "minute")?.value || "00").padStart(2, "0");
    return `${h === "24" ? "00" : h}:${m}`;
  } catch {
    const dt = new Date(timestampMs);
    return `${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}`;
  }
}

/** 判断某条发言 ID 是否属于分析阶段派生的子句/合成句（非物理 TS3 开麦记录） */
export function isSyntheticUtteranceId(id: string): boolean {
  if (!id) return false;
  return /#\d+$/.test(id) || id.startsWith("ai-utt-");
}

/**
 * 统一判断是否为需要过滤的音乐 Bot / 旁听记录员：
 * - 按已确认 Bot UID 拦截（最稳健，即使 Bot 改名也能 100% 识别）
 * - 按已知音乐 Bot 昵称集合（含默认名与切歌动态改名记录）及显式 Bot 关键词拦截
 * - 实时录制中严禁仅凭音符 Emoji 误杀真人玩家；仅历史旧档净化在满足低发言量/歌名特征时才启用 `allowLegacyMusicPrefix`
 */
export function isIgnoredRecapSpeaker(
  nickname: string,
  options?: {
    uid?: string;
    ignoredUids?: ReadonlySet<string>;
    musicBotNickname?: string;
    knownMusicBotNicknames?: ReadonlyArray<string>;
    defaultMusicNickname?: string;
    recapBotNickname?: string;
    /** 仅限历史脏数据净化：匹配 `🎵 <歌名>` 格式的旧音乐 Bot 残留 */
    allowLegacyMusicPrefix?: boolean;
  }
): boolean {
  if (options?.uid && options.ignoredUids?.has(options.uid)) {
    return true;
  }
  const trimmed = (nickname || "").trim();
  if (!trimmed) return false;

  const lower = trimmed.toLowerCase();
  const musicNick = (options?.musicBotNickname || "").trim().toLowerCase();
  const defaultMusicNick = (options?.defaultMusicNickname || "").trim().toLowerCase();
  const recapNick = (options?.recapBotNickname || "").trim().toLowerCase();

  if (musicNick && lower === musicNick) return true;
  if (defaultMusicNick && lower === defaultMusicNick) return true;
  if (recapNick && lower === recapNick) return true;
  if (options?.knownMusicBotNicknames) {
    for (const k of options.knownMusicBotNicknames) {
      if (k && lower === k.trim().toLowerCase()) return true;
    }
  }
  if (
    lower.includes("ts3audiobot") ||
    lower.includes("音乐电台") ||
    lower.includes("音乐bot") ||
    lower.includes("ai记录员")
  ) {
    return true;
  }
  // 仅在显式开启历史旧档净化时，才将 `🎵 <歌名>`（带空格，与 TS3AudioBot 改名格式一致）视为旧音乐 Bot
  if (options?.allowLegacyMusicPrefix && /^🎵\s+\S/u.test(trimmed)) {
    return true;
  }
  return false;
}

/**
 * RFC 6716 Opus 帧基础合法性预检：
 * 过滤 TS3 停麦/控制短帧（如 1 字节 DTX/空包或非法 TOC 帧计数），避免 WASM 解码器反复打印 `OPUS_INVALID_PACKET` 噪声。
 */
export function isLikelyValidOpusFrame(frame: Uint8Array): boolean {
  const len = frame.byteLength;
  if (len < 2 || len > 4000) return false;
  const code = frame[0] & 0x03;
  if (code === 0) {
    // 单帧：至少 1 字节 TOC + 1 字节负载
    return len >= 2;
  }
  if (code === 1) {
    // 2 个等长帧：(len - 1) 必须为非零偶数
    return len >= 3 && (len - 1) % 2 === 0;
  }
  if (code === 2) {
    // 2 个不等长帧：至少 TOC + 1 字节帧长 + 两帧负载
    return len >= 3;
  }
  // code === 3：任意帧数，必须有 frameCount 字节且帧数在 1..48 之间
  if (len < 3) return false;
  const frameCountByte = frame[1];
  const frameCount = frameCountByte & 0x3f;
  if (frameCount < 1 || frameCount > 48) return false;
  return true;
}

/** 常见无信息量口头禅、脏话与虚词黑名单（严禁霸占热梗词云与分享长图） */
export const RECAP_WORDCLOUD_STOPWORDS = new Set([
  "我操",
  "卧槽",
  "我靠",
  "我去",
  "我日",
  "我擦",
  "草",
  "操",
  "妈的",
  "他妈",
  "他妈的",
  "你妈",
  "牛逼",
  "牛B",
  "傻逼",
  "逼玩意",
  "逼玩意儿",
  "畜生",
  "哥们",
  "哥们儿",
  "兄弟",
  "兄弟们",
  "大伙",
  "大家",
  "不是",
  "就是",
  "但是",
  "可是",
  "然后",
  "因为",
  "所以",
  "如果",
  "其实",
  "确实",
  "真的",
  "真是",
  "感觉",
  "觉得",
  "应该",
  "可能",
  "好像",
  "大概",
  "一般",
  "正常",
  "肯定",
  "必须",
  "完全",
  "直接",
  "突然",
  "已经",
  "现在",
  "刚才",
  "刚刚",
  "一下",
  "一会儿",
  "一点",
  "一个",
  "这个",
  "那个",
  "这种",
  "那种",
  "这些",
  "那些",
  "这里",
  "那里",
  "这儿",
  "那儿",
  "什么",
  "怎么",
  "为什么",
  "为啥",
  "干嘛",
  "啥意思",
  "意思",
  "东西",
  "玩意",
  "玩意儿",
  "问题",
  "情况",
  "地方",
  "时候",
  "时间",
  "知道",
  "不知道",
  "没有",
  "没用",
  "没事",
  "可以",
  "不行",
  "不好",
  "不要",
  "别急",
  "算了",
  "好了",
  "完了",
  "来了",
  "走了",
  "死了",
  "打不过",
  "打不了",
  "我说",
  "我说白了",
  "说白了",
  "说实话",
  "我跟你说",
  "你知道吗",
  "哈哈",
  "哈哈哈",
  "哈哈哈哈",
  "哈哈哈哈哈",
  "嘿嘿",
  "哎呀",
  "哎哟",
  "诶哟",
  "哦哦",
  "嗯嗯",
  "啊啊",
  "好的",
  "行吧",
  "好吧",
  "对对",
  "是啊",
  "是的",
  "对呀",
  "我",
  "你",
  "他",
  "她",
  "它",
  "咱们",
  "我们",
  "你们",
  "他们",
  "自己",
  "别人",
  "人家",
]);

/** 判断词条是否属于无信息量口水词或粗口 */
export function isStopwordOrProfanity(rawWord: string): boolean {
  const w = rawWord.trim();
  if (!w || w.length < 2) return true;
  if (RECAP_WORDCLOUD_STOPWORDS.has(w)) return true;
  if (RECAP_WORDCLOUD_STOPWORDS.has(w.toLowerCase())) return true;
  if (/^[哈呵嘿嘻啊哦嗯唉诶噢哎卧操草妈逼]+$/u.test(w)) return true;
  if (/^(我操|卧槽|他妈|妈的|我靠|傻逼|操你)/u.test(w)) return true;
  if (/^[\d\s.,!?;:，。！？；：、\-_]+$/.test(w)) return true;
  return false;
}

/** 统计关键词在真实原声逐字稿中的命中句数（支持按说话人限定） */
export function countTranscriptMatches(
  word: string,
  utterances: ReadonlyArray<Pick<RecapUtterance, "speaker" | "text">>,
  speaker?: string
): number {
  const needle = word.trim().toLowerCase();
  if (!needle) return 0;
  let hits = 0;
  for (const u of utterances) {
    if (!u.text) continue;
    if (speaker && u.speaker !== speaker) continue;
    if (u.text.toLowerCase().includes(needle)) {
      hits += 1;
    }
  }
  return hits;
}

/**
 * 过滤口水词/脏话，并用真实逐字稿校验命中数，保证点击词云任意词条 100% 能搜出原声对话。
 */
export function buildVerifiedWordCloud(
  candidates: ReadonlyArray<{ word: string; weight: number; speaker?: string }>,
  utterances: ReadonlyArray<Pick<RecapUtterance, "speaker" | "text">>,
  options?: {
    speaker?: string;
    maxItems?: number;
    minHits?: number;
  }
): RecapWordItem[] {
  const maxItems = options?.maxItems ?? 24;
  const minHits = options?.minHits ?? 1;
  const hasTranscriptText = utterances.some((u) => Boolean(u.text));
  const merged = new Map<string, { word: string; weight: number; hits: number; speaker?: string }>();

  for (const item of candidates) {
    const word = String(item?.word || "").trim();
    if (!word || isStopwordOrProfanity(word)) continue;
    const key = word.toLowerCase();
    const hits = hasTranscriptText
      ? countTranscriptMatches(word, utterances, options?.speaker)
      : 1;
    if (hasTranscriptText && hits < minHits) continue;

    const prev = merged.get(key);
    const w = Math.max(1, Math.min(10, Number(item.weight) || 3));
    if (!prev) {
      merged.set(key, { word, weight: w, hits, speaker: options?.speaker || item.speaker });
    } else {
      prev.weight = Math.max(prev.weight, w);
      prev.hits = Math.max(prev.hits, hits);
    }
  }

  const list = Array.from(merged.values());
  if (list.length === 0) return [];

  // 结合 AI 热度权重与真实命中次数综合排序并归一到 1..10
  list.sort((a, b) => b.hits * 1.4 + b.weight * 1.2 - (a.hits * 1.4 + a.weight * 1.2));
  const top = list.slice(0, maxItems);
  const maxScore = Math.max(1, ...top.map((t) => t.hits * 1.4 + t.weight * 1.2));

  return top.map((t) => ({
    word: t.word,
    weight: Math.max(2, Math.min(10, Math.round(((t.hits * 1.4 + t.weight * 1.2) / maxScore) * 10))),
    speaker: options?.speaker,
    matchCount: hasTranscriptText ? t.hits : undefined,
  }));
}

/**
 * 格式化用户配置的通用「开黑词典 / 队友称呼映射」与本场成员名单，供 AI 听音和总结参考。
 */
export function buildGlossaryPromptBlock(
  activeSpeakers: ReadonlyArray<string>,
  customGlossary?: string
): string {
  const lines: string[] = [];
  if (activeSpeakers.length > 0) {
    lines.push(`本场 TS3 成员精确昵称（输出 speaker 字段时必须严格使用以下原名）：${activeSpeakers.join("、")}`);
  }
  const cleanGlossary = (customGlossary || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .slice(0, 40);
  if (cleanGlossary.length > 0) {
    lines.push("自定义称呼与常见词典（用于纠正谐音误识与游戏术语）：");
    for (const l of cleanGlossary) {
      lines.push(`- ${l}`);
    }
  }
  return lines.join("\n");
}
