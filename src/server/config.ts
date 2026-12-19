import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { getDb } from "./db.js";
import type { MusicSettingsPublic, StoredSettings } from "../shared/types.js";

const ConfigSchema = z.object({
  host: z.string().default("127.0.0.1"),
  queryPort: z.coerce.number().default(10011),
  serverPort: z.coerce.number().default(9987),
  /** TS3 语音服务器进入密码（可选，供网页客户端直连 UDP 语音协议） */
  serverPassword: z.string().default(""),
  username: z.string().default("serveradmin"),
  password: z.string().default(""),
  nickname: z.string().default("WebBot"),
  pokeMessage: z.string().default(""),
  server: z
    .object({
      port: z.coerce.number().default(3100),
      internalBaseUrl: z.string().default("http://127.0.0.1:3100"),
    })
    .default({ port: 3100, internalBaseUrl: "http://127.0.0.1:3100" }),
  auth: z
    .object({
      password: z.string().default(""),
      cookieSecret: z.string().default("ts3-web-default-secret-please-change"),
      cookieMaxAgeDays: z.coerce.number().default(30),
    })
    .default({
      password: "",
      cookieSecret: "ts3-web-default-secret-please-change",
      cookieMaxAgeDays: 30,
    }),
  audioBot: z
    .object({
      baseUrl: z.string().default("http://127.0.0.1:58913"),
      botId: z.string().default("0"),
      token: z.string().default(""),
      defaultNickname: z.string().default("🎵 音乐电台"),
      defaultVolume: z.coerce.number().min(0).max(100).default(50),
    })
    .default({
      baseUrl: "http://127.0.0.1:58913",
      botId: "0",
      token: "",
      defaultNickname: "🎵 音乐电台",
      defaultVolume: 50,
    }),
  music: z
    .object({
      ncmApiUrl: z.string().default("http://127.0.0.1:3000"),
      qqMusicApiUrl: z.string().default("http://127.0.0.1:3300"),
      ytDlpPath: z.string().default("yt-dlp"),
      ffmpegPath: z.string().default("ffmpeg"),
      maxUploadSizeMb: z.coerce.number().default(100),
      autoPauseIdleSeconds: z.coerce.number().default(60),
    })
    .default({
      ncmApiUrl: "http://127.0.0.1:3000",
      qqMusicApiUrl: "http://127.0.0.1:3300",
      ytDlpPath: "yt-dlp",
      ffmpegPath: "ffmpeg",
      maxUploadSizeMb: 100,
      autoPauseIdleSeconds: 60,
    }),
  recap: z
    .object({
      aiBaseUrl: z.string().default(""),
      aiApiKey: z.string().default(""),
      aiAudioModel: z.string().default("gpt-6.3-astra"),
      aiSummaryModel: z.string().default(""),
      summaryReasoningEffort: z.enum(["", "low", "medium", "high"]).default("high"),
      customGlossary: z.string().default(""),
      botNickname: z.string().default("🎙 AI记录员"),
      retentionDays: z.coerce.number().min(1).max(365).default(30),
      autoStopIdleMinutes: z.coerce.number().min(1).max(180).default(10),
      dayBoundaryHour: z.coerce.number().min(0).max(12).default(5),
    })
    .default({
      aiBaseUrl: "",
      aiApiKey: "",
      aiAudioModel: "gpt-6.3-astra",
      aiSummaryModel: "",
      summaryReasoningEffort: "high",
      customGlossary: "",
      botNickname: "🎙 AI记录员",
      retentionDays: 30,
      autoStopIdleMinutes: 10,
      dayBoundaryHour: 5,
    }),
});

export type AppConfig = z.infer<typeof ConfigSchema>;

function loadBaseConfig(): AppConfig {
  const configPath = path.resolve(process.cwd(), "config.json");
  const fallbackPath = path.resolve(process.cwd(), "config.example.json");
  const targetPath = fs.existsSync(configPath)
    ? configPath
    : fs.existsSync(fallbackPath)
    ? fallbackPath
    : null;

  let raw: Record<string, unknown> = {};
  if (targetPath) {
    try {
      raw = JSON.parse(fs.readFileSync(targetPath, "utf-8"));
    } catch (err) {
      console.warn(`[Config] 解析 ${path.basename(targetPath)} 失败，使用默认配置:`, err);
    }
  }

  const parsed = ConfigSchema.parse(raw);

  // 允许通过环境变量覆盖关键部署配置（Docker 友好）
  if (process.env.TS3_HOST) parsed.host = process.env.TS3_HOST;
  if (process.env.TS3_QUERY_PORT) parsed.queryPort = Number(process.env.TS3_QUERY_PORT);
  if (process.env.TS3_SERVER_PORT) parsed.serverPort = Number(process.env.TS3_SERVER_PORT);
  if (process.env.TS3_SERVER_PASSWORD !== undefined) parsed.serverPassword = process.env.TS3_SERVER_PASSWORD;
  if (process.env.TS3_USERNAME) parsed.username = process.env.TS3_USERNAME;
  if (process.env.TS3_PASSWORD) parsed.password = process.env.TS3_PASSWORD;
  if (process.env.TS3_NICKNAME) parsed.nickname = process.env.TS3_NICKNAME;

  if (process.env.PORT) parsed.server.port = Number(process.env.PORT);
  if (process.env.INTERNAL_BASE_URL) parsed.server.internalBaseUrl = process.env.INTERNAL_BASE_URL;

  if (process.env.AUTH_PASSWORD !== undefined) parsed.auth.password = process.env.AUTH_PASSWORD;
  if (process.env.AUTH_SECRET) parsed.auth.cookieSecret = process.env.AUTH_SECRET;

  if (process.env.AUDIOBOT_BASE_URL) parsed.audioBot.baseUrl = process.env.AUDIOBOT_BASE_URL;
  if (process.env.AUDIOBOT_BOT_ID) parsed.audioBot.botId = process.env.AUDIOBOT_BOT_ID;
  if (process.env.AUDIOBOT_TOKEN) parsed.audioBot.token = process.env.AUDIOBOT_TOKEN;
  if (process.env.AUDIOBOT_DEFAULT_NICKNAME) {
    parsed.audioBot.defaultNickname = process.env.AUDIOBOT_DEFAULT_NICKNAME;
  }

  if (process.env.NCM_API_URL) parsed.music.ncmApiUrl = process.env.NCM_API_URL;
  if (process.env.QQMUSIC_API_URL) parsed.music.qqMusicApiUrl = process.env.QQMUSIC_API_URL;
  if (process.env.YTDLP_PATH) parsed.music.ytDlpPath = process.env.YTDLP_PATH;
  if (process.env.FFMPEG_PATH) parsed.music.ffmpegPath = process.env.FFMPEG_PATH;

  if (process.env.RECAP_AI_BASE_URL !== undefined) parsed.recap.aiBaseUrl = process.env.RECAP_AI_BASE_URL;
  if (process.env.RECAP_AI_API_KEY !== undefined) parsed.recap.aiApiKey = process.env.RECAP_AI_API_KEY;
  if (process.env.RECAP_AI_AUDIO_MODEL) parsed.recap.aiAudioModel = process.env.RECAP_AI_AUDIO_MODEL;
  if (process.env.RECAP_AI_SUMMARY_MODEL !== undefined) parsed.recap.aiSummaryModel = process.env.RECAP_AI_SUMMARY_MODEL;
  if (
    process.env.RECAP_SUMMARY_REASONING_EFFORT === "" ||
    process.env.RECAP_SUMMARY_REASONING_EFFORT === "low" ||
    process.env.RECAP_SUMMARY_REASONING_EFFORT === "medium" ||
    process.env.RECAP_SUMMARY_REASONING_EFFORT === "high"
  ) {
    parsed.recap.summaryReasoningEffort = process.env.RECAP_SUMMARY_REASONING_EFFORT;
  }
  if (process.env.RECAP_CUSTOM_GLOSSARY !== undefined) {
    parsed.recap.customGlossary = process.env.RECAP_CUSTOM_GLOSSARY;
  }
  if (process.env.RECAP_BOT_NICKNAME) parsed.recap.botNickname = process.env.RECAP_BOT_NICKNAME;
  if (process.env.RECAP_RETENTION_DAYS) parsed.recap.retentionDays = Number(process.env.RECAP_RETENTION_DAYS);
  if (process.env.RECAP_IDLE_STOP_MINUTES) parsed.recap.autoStopIdleMinutes = Number(process.env.RECAP_IDLE_STOP_MINUTES);
  if (process.env.RECAP_DAY_BOUNDARY_HOUR !== undefined) {
    parsed.recap.dayBoundaryHour = Number(process.env.RECAP_DAY_BOUNDARY_HOUR);
  }

  return parsed;
}

export const baseConfig: AppConfig = loadBaseConfig();

/** 脱敏显示 Cookie 尾部提示 */
function maskSecret(val?: string): string {
  if (!val || !val.trim()) return "";
  const clean = val.trim();
  if (clean.length <= 8) return "****";
  return `已配置 (长度 ${clean.length}，尾号 ...${clean.slice(-4)})`;
}

/** 获取合并了 lowdb 热更新设置后的有效运行时配置 */
export async function getRuntimeSettings() {
  const db = await getDb();
  const s = db.data.settings || {};
  return {
    ncmApiUrl: (s.ncmApiUrl || baseConfig.music.ncmApiUrl).replace(/\/+$/, ""),
    ncmCookie: s.ncmCookie || "",
    qqMusicApiUrl: (s.qqMusicApiUrl || baseConfig.music.qqMusicApiUrl).replace(/\/+$/, ""),
    qqMusicCookie: s.qqMusicCookie || "",
    bilibiliCookie: s.bilibiliCookie || "",
    defaultVolume: s.defaultVolume ?? baseConfig.audioBot.defaultVolume,
    defaultNickname: s.defaultNickname || baseConfig.audioBot.defaultNickname,
    autoPauseIdleSeconds: s.autoPauseIdleSeconds ?? baseConfig.music.autoPauseIdleSeconds,
    loudnessNormalization: s.loudnessNormalization ?? true,
    targetLoudnessLufs: s.targetLoudnessLufs ?? -16,
    audioBotBaseUrl: (s.audioBotBaseUrl || baseConfig.audioBot.baseUrl).replace(/\/+$/, ""),
    audioBotToken: s.audioBotToken || baseConfig.audioBot.token,
    audioBotId: s.audioBotId || baseConfig.audioBot.botId,
    recapAiBaseUrl: (s.recapAiBaseUrl || baseConfig.recap.aiBaseUrl).replace(/\/+$/, ""),
    recapAiApiKey: s.recapAiApiKey || baseConfig.recap.aiApiKey,
    recapAiAudioModel: s.recapAiAudioModel || baseConfig.recap.aiAudioModel || "gpt-6.3-astra",
    recapAiSummaryModel:
      s.recapAiSummaryModel ||
      baseConfig.recap.aiSummaryModel ||
      s.recapAiAudioModel ||
      baseConfig.recap.aiAudioModel ||
      "gpt-6.3-astra",
    recapSummaryReasoningEffort:
      (s.recapSummaryReasoningEffort !== undefined
        ? s.recapSummaryReasoningEffort
        : baseConfig.recap.summaryReasoningEffort) as "" | "low" | "medium" | "high",
    recapCustomGlossary:
      s.recapCustomGlossary !== undefined
        ? s.recapCustomGlossary
        : baseConfig.recap.customGlossary,
    recapBotNickname: s.recapBotNickname || baseConfig.recap.botNickname || "🎙 AI记录员",
    recapRetentionDays: s.recapRetentionDays ?? baseConfig.recap.retentionDays,
  };
}

/** 返回给前端展示的安全脱敏配置 */
export async function getPublicSettings(): Promise<MusicSettingsPublic> {
  const r = await getRuntimeSettings();
  return {
    ncmApiUrl: r.ncmApiUrl,
    ncmCookieSet: Boolean(r.ncmCookie),
    ncmCookieHint: maskSecret(r.ncmCookie),
    qqMusicApiUrl: r.qqMusicApiUrl,
    qqMusicCookieSet: Boolean(r.qqMusicCookie),
    qqMusicCookieHint: maskSecret(r.qqMusicCookie),
    bilibiliCookieSet: Boolean(r.bilibiliCookie),
    bilibiliCookieHint: maskSecret(r.bilibiliCookie),
    defaultVolume: r.defaultVolume,
    defaultNickname: r.defaultNickname,
    autoPauseIdleSeconds: r.autoPauseIdleSeconds,
    loudnessNormalization: r.loudnessNormalization,
    targetLoudnessLufs: r.targetLoudnessLufs,
    audioBotBaseUrl: r.audioBotBaseUrl,
    audioBotTokenSet: Boolean(r.audioBotToken),
    audioBotId: r.audioBotId,
    recapAiBaseUrl: r.recapAiBaseUrl,
    recapAiApiKeySet: Boolean(r.recapAiApiKey),
    recapAiApiKeyHint: maskSecret(r.recapAiApiKey),
    recapAiAudioModel: r.recapAiAudioModel,
    recapAiSummaryModel: r.recapAiSummaryModel,
    recapSummaryReasoningEffort: r.recapSummaryReasoningEffort,
    recapCustomGlossary: r.recapCustomGlossary,
    recapBotNickname: r.recapBotNickname,
    recapRetentionDays: r.recapRetentionDays,
  };
}

/** 更新动态设置并持久化到 lowdb */
export async function updateStoredSettings(patch: Partial<StoredSettings>): Promise<MusicSettingsPublic> {
  const db = await getDb();
  db.data.settings = {
    ...db.data.settings,
    ...patch,
  };
  await db.write();
  return getPublicSettings();
}
