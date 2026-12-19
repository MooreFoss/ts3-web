import fs from "node:fs";
import path from "node:path";
import type {
  DailyRecapReport,
  RecapAiBatchCache,
  RecapInteractionPair,
  RecapSessionDetail,
  RecapSessionListItem,
  RecapSpeakerStat,
  RecapTimelinePoint,
  RecapUtterance,
} from "../../shared/types.js";
import { baseConfig, getRuntimeSettings } from "../config.js";
import { encodePcmToArchiveAudio, RECORDER_BYTES_PER_SEC } from "./audio-utils.js";
import { formatDateKeyInTimeZone } from "./utils.js";

const DATA_DIR = path.resolve(process.cwd(), "data");
export const RECAP_DIR = path.join(DATA_DIR, "recap");
export const RECAP_SESSIONS_DIR = path.join(RECAP_DIR, "sessions");
const RECAP_INDEX_FILE = path.join(RECAP_DIR, "index.json");
export const RECAP_BOT_IDENTITY_FILE = path.join(RECAP_DIR, "bot-identity.txt");

interface RecapIndexSchema {
  sessions: RecapSessionListItem[];
  dailyReports: Record<string, DailyRecapReport>;
}

const EMPTY_INDEX: RecapIndexSchema = {
  sessions: [],
  dailyReports: {},
};

let indexCache: RecapIndexSchema | null = null;
let writeQueue: Promise<void> = Promise.resolve();
/** 按 sessionId 串行化的读写互斥链，防止 AI 进度写盘与用户星标/重命名/手剪高光相互覆盖 */
const sessionLocks = new Map<string, Promise<unknown>>();

/** 原子写 JSON 文件，防止并发或异常退出造成半写入损坏 */
export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.promises.writeFile(tmpPath, JSON.stringify(data, null, 2), "utf-8");
  await fs.promises.rename(tmpPath, filePath);
}

/** 串行化索引写操作，避免并发覆盖 */
function enqueueIndexWrite(fn: () => Promise<void>): Promise<void> {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.catch(() => {});
  return next;
}

/** 根据“开黑日”分界小时（默认凌晨 5 点，按本地时区而非容器 UTC）计算归属日期 YYYY-MM-DD */
export function computeGamingDayKey(timestampMs: number): string {
  const boundaryHour = baseConfig.recap.dayBoundaryHour;
  return formatDateKeyInTimeZone(timestampMs - boundaryHour * 3600 * 1000);
}

/** 快速定位场次完整录音文件（免去每次 HTTP Range 拖拽都重读解析数 MB 的 meta.json） */
export async function resolveFastSessionAudio(sessionId: string): Promise<{
  filePath: string;
  mimeType: string;
  downloadName: string;
} | null> {
  const idx = await loadIndex();
  const item = idx.sessions.find((s) => s.id === sessionId);
  const dir = getSessionDir(sessionId);
  const candidates: Array<{ file: string; mime: string }> = [
    { file: "full.mp3", mime: "audio/mpeg" },
    { file: "full.wav", mime: "audio/wav" },
    { file: "full.ogg", mime: "audio/ogg" },
  ];
  for (const cand of candidates) {
    const p = path.join(dir, cand.file);
    if (fs.existsSync(p)) {
      const safeTitle = (item?.title || sessionId).replace(/[\\/:*?"<>|]/g, "_");
      const dayKey = item?.dayKey || "recap";
      return {
        filePath: p,
        mimeType: cand.mime,
        downloadName: `${dayKey}_${safeTitle}${path.extname(cand.file)}`,
      };
    }
  }
  const detail = await getRecapSession(sessionId);
  if (!detail || !detail.audioFile) return null;
  const fp = getSessionAudioPath(detail);
  if (!fs.existsSync(fp)) return null;
  return {
    filePath: fp,
    mimeType: detail.audioMimeType || "audio/mpeg",
    downloadName: `${detail.dayKey}_${detail.title.replace(/[\\/:*?"<>|]/g, "_")}${path.extname(detail.audioFile) || ".mp3"}`,
  };
}

export function getSessionDir(sessionId: string): string {
  const safeId = path.basename(sessionId);
  return path.join(RECAP_SESSIONS_DIR, safeId);
}

export function getSessionMetaPath(sessionId: string): string {
  return path.join(getSessionDir(sessionId), "meta.json");
}

export function getSessionLiveCheckpointPath(sessionId: string): string {
  return path.join(getSessionDir(sessionId), "recording-checkpoint.json");
}

export function getSessionLiveCachePath(sessionId: string): string {
  return path.join(getSessionDir(sessionId), "live-batches.json");
}

export interface LiveRecordingCheckpoint {
  sessionId: string;
  dayKey: string;
  channelId: string;
  channelName: string;
  startedBy: string;
  startedAt: number;
  updatedAt: number;
  durationSec: number;
  speakerStats: RecapSpeakerStat[];
  interactions: RecapInteractionPair[];
  timeline: RecapTimelinePoint[];
  utterances: RecapUtterance[];
}

export function getSessionHighlightsDir(sessionId: string): string {
  return path.join(getSessionDir(sessionId), "highlights");
}

export function getSessionAudioPath(session: Pick<RecapSessionDetail, "id" | "audioFile">): string {
  return path.join(getSessionDir(session.id), path.basename(session.audioFile));
}

export function getHighlightAudioPath(sessionId: string, audioFile: string): string {
  return path.join(getSessionHighlightsDir(sessionId), path.basename(audioFile));
}

async function loadIndex(): Promise<RecapIndexSchema> {
  if (indexCache) return indexCache;
  fs.mkdirSync(RECAP_SESSIONS_DIR, { recursive: true });
  if (fs.existsSync(RECAP_INDEX_FILE)) {
    try {
      const raw = JSON.parse(await fs.promises.readFile(RECAP_INDEX_FILE, "utf-8")) as Partial<RecapIndexSchema>;
      indexCache = {
        sessions: Array.isArray(raw.sessions) ? raw.sessions : [],
        dailyReports: raw.dailyReports && typeof raw.dailyReports === "object" ? raw.dailyReports : {},
      };
      // 启动恢复：若上次进程退出时遗留 analyzing 状态，同步修正 index.json 与对应 meta.json（避免重启后 409 卡死）
      let dirty = false;
      for (const s of indexCache.sessions) {
        if (s.aiStatus === "analyzing") {
          const msg = "服务重启导致上次分析中断，已保留断点缓存，可点击继续分析";
          s.aiStatus = "error";
          s.aiStage = undefined;
          s.aiError = msg;
          dirty = true;
          const metaPath = getSessionMetaPath(s.id);
          if (fs.existsSync(metaPath)) {
            try {
              const meta = JSON.parse(await fs.promises.readFile(metaPath, "utf-8")) as RecapSessionDetail;
              if (meta.aiStatus === "analyzing") {
                meta.aiStatus = "error";
                meta.aiStage = undefined;
                meta.aiError = msg;
                await writeJsonAtomic(metaPath, meta);
              }
            } catch {
              // 忽略单个文件损坏
            }
          }
        }
      }
      if (dirty) {
        await writeJsonAtomic(RECAP_INDEX_FILE, indexCache);
      }
      return indexCache;
    } catch (err) {
      console.warn("[Recap] 读取索引失败，将重建索引:", err);
    }
  }
  indexCache = structuredClone(EMPTY_INDEX);
  await writeJsonAtomic(RECAP_INDEX_FILE, indexCache);
  return indexCache;
}

export function toSessionListItem(detail: RecapSessionDetail): RecapSessionListItem {
  return {
    id: detail.id,
    dayKey: detail.dayKey,
    title: detail.title,
    channelId: detail.channelId,
    channelName: detail.channelName,
    startedBy: detail.startedBy,
    startedAt: detail.startedAt,
    endedAt: detail.endedAt,
    durationSec: detail.durationSec,
    effectiveSpeechSec: detail.effectiveSpeechSec,
    speakerCount: detail.speakerCount,
    speakers: detail.speakers,
    utteranceCount: detail.utteranceCount,
    highlightCount: detail.highlights.length,
    audioSize: detail.audioSize,
    audioAvailable: detail.audioAvailable,
    starred: detail.starred,
    aiStatus: detail.aiStatus,
    aiProgress: detail.aiProgress,
    aiStage: detail.aiStage,
    aiError: detail.aiError,
    headline: detail.aiReport?.headline || detail.headline,
    overallMood: detail.aiReport?.overallMood || detail.overallMood,
  };
}

export async function listRecapSessions(): Promise<RecapSessionListItem[]> {
  const idx = await loadIndex();
  return [...idx.sessions].sort((a, b) => b.startedAt - a.startedAt);
}

export async function listDailyReports(): Promise<DailyRecapReport[]> {
  const idx = await loadIndex();
  return Object.values(idx.dailyReports).sort((a, b) => b.dayKey.localeCompare(a.dayKey));
}

export async function getDailyReport(dayKey: string): Promise<DailyRecapReport | null> {
  const idx = await loadIndex();
  return idx.dailyReports[dayKey] || null;
}

export async function saveDailyReport(report: DailyRecapReport): Promise<void> {
  await enqueueIndexWrite(async () => {
    const idx = await loadIndex();
    idx.dailyReports[report.dayKey] = report;
    await writeJsonAtomic(RECAP_INDEX_FILE, idx);
  });
}

export async function getRecapSession(sessionId: string): Promise<RecapSessionDetail | null> {
  const metaPath = getSessionMetaPath(sessionId);
  if (!fs.existsSync(metaPath)) return null;
  try {
    const detail = JSON.parse(await fs.promises.readFile(metaPath, "utf-8")) as RecapSessionDetail;
    const audioPath = detail.audioFile ? getSessionAudioPath(detail) : "";
    detail.audioAvailable = Boolean(audioPath && fs.existsSync(audioPath));
    return detail;
  } catch (err) {
    console.warn(`[Recap] 读取场次 ${sessionId} 失败:`, err);
    return null;
  }
}

export async function saveRecapSession(detail: RecapSessionDetail): Promise<RecapSessionDetail> {
  const metaPath = getSessionMetaPath(detail.id);
  await writeJsonAtomic(metaPath, detail);
  const summary = toSessionListItem(detail);

  await enqueueIndexWrite(async () => {
    const idx = await loadIndex();
    const pos = idx.sessions.findIndex((s) => s.id === detail.id);
    if (pos >= 0) {
      idx.sessions[pos] = summary;
    } else {
      idx.sessions.unshift(summary);
    }
    idx.sessions.sort((a, b) => b.startedAt - a.startedAt);
    await writeJsonAtomic(RECAP_INDEX_FILE, idx);
  });

  return detail;
}

/**
 * 按场次串行读取最新 meta.json → 执行局部变更 → 原子写回：
 * 彻底杜绝 AI 分析进度写盘覆盖用户并发执行的星标、重命名、手剪高光与导入音效板操作。
 */
export async function mutateRecapSession<T = RecapSessionDetail>(
  sessionId: string,
  mutator: (current: RecapSessionDetail) => T | Promise<T>
): Promise<{ session: RecapSessionDetail; result: T } | null> {
  const prev = sessionLocks.get(sessionId) || Promise.resolve();
  let resolveOut!: (val: { session: RecapSessionDetail; result: T } | null) => void;
  let rejectOut!: (err: unknown) => void;
  const outPromise = new Promise<{ session: RecapSessionDetail; result: T } | null>((res, rej) => {
    resolveOut = res;
    rejectOut = rej;
  });

  const next = prev
    .catch(() => {})
    .then(async () => {
      try {
        const current = await getRecapSession(sessionId);
        if (!current) {
          resolveOut(null);
          return;
        }
        const result = await mutator(current);
        await saveRecapSession(current);
        resolveOut({ session: current, result });
      } catch (err) {
        rejectOut(err);
      }
    });

  sessionLocks.set(sessionId, next);
  next.finally(() => {
    if (sessionLocks.get(sessionId) === next) {
      sessionLocks.delete(sessionId);
    }
  });

  return outPromise;
}

export async function deleteRecapSession(sessionId: string): Promise<boolean> {
  let existed = false;
  await enqueueIndexWrite(async () => {
    const idx = await loadIndex();
    const pos = idx.sessions.findIndex((s) => s.id === sessionId);
    if (pos >= 0) {
      idx.sessions.splice(pos, 1);
      existed = true;
      await writeJsonAtomic(RECAP_INDEX_FILE, idx);
    }
  });

  const dir = getSessionDir(sessionId);
  if (fs.existsSync(dir)) {
    existed = true;
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  return existed;
}

/** 定期清理超过保留天数且未星标锁定的完整录音文件（保留战报文本与高光） */
export async function cleanupExpiredRecapAudio(): Promise<number> {
  const settings = await getRuntimeSettings();
  const retentionDays = Math.max(1, settings.recapRetentionDays || 30);
  const cutoffMs = Date.now() - retentionDays * 24 * 3600 * 1000;
  const sessions = await listRecapSessions();
  let cleaned = 0;

  for (const item of sessions) {
    if (item.starred || !item.audioAvailable || item.endedAt > cutoffMs) continue;
    const detail = await getRecapSession(item.id);
    if (!detail || detail.starred) continue;
    const audioPath = detail.audioFile ? getSessionAudioPath(detail) : "";
    if (audioPath && fs.existsSync(audioPath)) {
      await fs.promises.unlink(audioPath).catch(() => {});
      detail.audioAvailable = false;
      detail.audioSize = 0;
      await saveRecapSession(detail);
      cleaned += 1;
    }
  }

  if (cleaned > 0) {
    console.log(`[Recap] 已自动清理 ${cleaned} 个超过 ${retentionDays} 天的未星标完整录音`);
  }
  return cleaned;
}

/**
 * 启动崩溃恢复：扫描未正常停录的场次目录（存在 recording-checkpoint.json + recording.pcm 且尚无 meta.json），
 * 自动按 PCM 实际长度封装存档并 100% 继承 live-batches.json 中已完成付费听音的随录批次，彻底避免重启丢数据！
 */
export async function recoverInterruptedRecordings(): Promise<number> {
  if (!fs.existsSync(RECAP_SESSIONS_DIR)) return 0;
  const entries = await fs.promises.readdir(RECAP_SESSIONS_DIR, { withFileTypes: true }).catch(() => []);
  let recovered = 0;

  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const sessionId = ent.name;
    const dir = path.join(RECAP_SESSIONS_DIR, sessionId);
    const metaPath = path.join(dir, "meta.json");
    const cpPath = path.join(dir, "recording-checkpoint.json");
    const pcmPath = path.join(dir, "recording.pcm");
    const liveCachePath = path.join(dir, "live-batches.json");

    if (fs.existsSync(metaPath) || !fs.existsSync(cpPath)) continue;

    try {
      const cp = JSON.parse(await fs.promises.readFile(cpPath, "utf-8")) as LiveRecordingCheckpoint;
      const pcmStat = fs.existsSync(pcmPath) ? await fs.promises.stat(pcmPath).catch(() => null) : null;
      if (!pcmStat || pcmStat.size < 1600) {
        await fs.promises.unlink(cpPath).catch(() => {});
        await fs.promises.unlink(pcmPath).catch(() => {});
        await fs.promises.unlink(liveCachePath).catch(() => {});
        continue;
      }

      const pcmDurationSec = Math.max(1, Number((pcmStat.size / RECORDER_BYTES_PER_SEC).toFixed(1)));
      const archived = await encodePcmToArchiveAudio(pcmPath, dir, "full");

      let liveCache: RecapAiBatchCache | undefined;
      if (fs.existsSync(liveCachePath)) {
        try {
          liveCache = JSON.parse(await fs.promises.readFile(liveCachePath, "utf-8")) as RecapAiBatchCache;
        } catch {
          // 忽略损坏的随录缓存
        }
      }

      // 裁掉超出实际 PCM 时长的说话段与时间线点
      const utterances = (cp.utterances || [])
        .filter((u) => u.startSec < pcmDurationSec)
        .map((u) => ({
          ...u,
          endSec: Math.min(pcmDurationSec, u.endSec),
          durationSec: Number(Math.max(0.1, Math.min(pcmDurationSec, u.endSec) - u.startSec).toFixed(2)),
        }));
      let effectiveSpeechSec = 0;
      let prevEnd = -1;
      for (const u of [...utterances].sort((a, b) => a.startSec - b.startSec)) {
        const s = Math.max(u.startSec, prevEnd);
        if (u.endSec > s) {
          effectiveSpeechSec += u.endSec - s;
          prevEnd = u.endSec;
        }
      }
      effectiveSpeechSec = Number(effectiveSpeechSec.toFixed(1));

      const startClock = new Date(cp.startedAt).toLocaleTimeString("zh-CN", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
      const cachedCount = liveCache ? Object.keys(liveCache.completed || {}).length : 0;

      const detail: RecapSessionDetail = {
        id: cp.sessionId || sessionId,
        dayKey: cp.dayKey || computeGamingDayKey(cp.startedAt || Date.now()),
        title: `${cp.channelName || "语音房"} · ${startClock}（中断自动恢复）`,
        channelId: cp.channelId || "",
        channelName: cp.channelName || "语音房",
        startedBy: cp.startedBy || "系统恢复",
        startedAt: cp.startedAt || Date.now(),
        endedAt: cp.updatedAt || Date.now(),
        durationSec: pcmDurationSec,
        effectiveSpeechSec,
        speakerCount: (cp.speakerStats || []).length,
        speakers: (cp.speakerStats || []).map((s) => s.speaker),
        utteranceCount: utterances.length,
        highlightCount: 0,
        audioFile: archived.filename,
        audioMimeType: archived.mimeType,
        audioSize: archived.size,
        audioAvailable: true,
        starred: false,
        aiStatus: "idle",
        aiProgress: 0,
        aiStage:
          cachedCount > 0
            ? `录制意外中断已自动抢救保存（已保留 ${cachedCount} 批随录缓存），可点击继续生成战报`
            : "录制意外中断已自动抢救保存，可随时点击生成 AI 战报",
        aiBatchCache: liveCache,
        speakerStats: cp.speakerStats || [],
        timeline: (cp.timeline || []).filter((t) => t.offsetSec <= pcmDurationSec),
        interactions: cp.interactions || [],
        utterances,
        songMarks: [],
        highlights: [],
      };

      // 先落盘 meta.json + index.json，成功后再清理临时 PCM 与检查点
      await saveRecapSession(detail);
      await fs.promises.unlink(pcmPath).catch(() => {});
      await fs.promises.unlink(cpPath).catch(() => {});
      await fs.promises.unlink(liveCachePath).catch(() => {});
      recovered += 1;
      console.log(
        `[Recap] 已自动恢复中断录制场次 ${detail.id} | ${pcmDurationSec}s | 保留随录缓存 ${cachedCount} 批`
      );
    } catch (err) {
      console.warn(`[Recap] 恢复中断录制场次 ${sessionId} 失败:`, err);
    }
  }

  return recovered;
}
