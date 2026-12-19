import type { RecapEmotionKey } from "./types.js";

export interface EmotionMeta {
  key: RecapEmotionKey;
  label: string;
  emoji: string;
  colorHex: string;
  barClass: string;
  chipClass: string;
}

export const EMOTION_KEYS: readonly RecapEmotionKey[] = [
  "happy",
  "rage",
  "hype",
  "sarcasm",
  "emo",
  "calm",
];

export const EMOTION_META: Record<RecapEmotionKey, EmotionMeta> = {
  happy: {
    key: "happy",
    label: "爆笑/开心",
    emoji: "😂",
    colorHex: "#fbbf24",
    barClass: "bg-amber-400",
    chipClass: "bg-amber-500/18 text-amber-200 border-amber-400/30",
  },
  rage: {
    key: "rage",
    label: "红温/破防",
    emoji: "🔥",
    colorHex: "#fb7185",
    barClass: "bg-rose-500",
    chipClass: "bg-rose-500/18 text-rose-200 border-rose-400/30",
  },
  hype: {
    key: "hype",
    label: "激动/紧张",
    emoji: "⚡",
    colorHex: "#c084fc",
    barClass: "bg-purple-400",
    chipClass: "bg-purple-500/18 text-purple-200 border-purple-400/30",
  },
  sarcasm: {
    key: "sarcasm",
    label: "阴阳/吐槽",
    emoji: "😏",
    colorHex: "#f97316",
    barClass: "bg-orange-400",
    chipClass: "bg-orange-500/18 text-orange-200 border-orange-400/30",
  },
  emo: {
    key: "emo",
    label: "无奈/emo",
    emoji: "🌧️",
    colorHex: "#60a5fa",
    barClass: "bg-blue-400",
    chipClass: "bg-blue-500/18 text-blue-200 border-blue-400/30",
  },
  calm: {
    key: "calm",
    label: "平静/正常",
    emoji: "😌",
    colorHex: "#34d399",
    barClass: "bg-emerald-400",
    chipClass: "bg-emerald-500/18 text-emerald-200 border-emerald-400/30",
  },
};

/**
 * 前后端唯一共享情绪分类器：
 * 优先匹配完整复合词组（避免「阴阳怪气」「叹气无奈」因含「气」字被误判为红温）
 */
export function classifyEmotion(rawEmotion: string): RecapEmotionKey {
  const s = (rawEmotion || "").trim().toLowerCase();
  if (!s) return "calm";

  // 1. 优先匹配容易与单字冲突的完整词组
  if (/(阴阳怪气|冷嘲热讽|阴阳|吐槽|嘲讽|反讽|嫌弃|鄙视|无语|甩锅|互怼|质疑|挖苦|调侃)/.test(s)) {
    return "sarcasm";
  }
  if (/(叹气|无奈|emo|伤心|沮丧|孤独|委屈|沉默|失落|疲惫|绝望|惨|哀叹|泄气|丧)/.test(s)) {
    return "emo";
  }
  if (/(爆笑|大笑|狂笑|偷笑|笑死|开心|欢乐|搞笑|幽默|喜悦|得意|轻松|愉悦|乐)/.test(s)) {
    return "happy";
  }
  if (/(红温|破防|愤怒|暴怒|生气|发火|暴躁|急眼|崩溃|抓狂|狂吼|怒吼|大骂|骂|怒|炸毛)/.test(s)) {
    return "rage";
  }
  if (/(激动|兴奋|紧张|惊呼|震惊|惊喜|慌张|焦急|高能|刺激|期待|亢奋|急促|燃)/.test(s)) {
    return "hype";
  }
  // 2. 兜底单字匹配（不再包含宽泛的「气」）
  if (/(笑|喜)/.test(s)) return "happy";
  if (/(吼|急)/.test(s)) return "rage";
  if (/(惊|慌)/.test(s)) return "hype";
  if (/(叹)/.test(s)) return "emo";
  return "calm";
}
