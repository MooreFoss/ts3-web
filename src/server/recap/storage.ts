import fs from "node:fs";
import path from "node:path";
import type {
  DailyRecapReport,
  RecapSessionDetail,
  RecapSessionListItem,
} from "../../shared/types.js";
import { baseConfig, getRuntimeSettings } from "../config.js";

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
async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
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

/** 根据“开黑日”分界小时（默认凌晨 5 点）计算归属日期 YYYY-MM-DD */
export function computeGamingDayKey(timestampMs: number): string {
  const boundaryHour = baseConfig.recap.dayBoundaryHour;
  const shifted = new Date(timestampMs - boundaryHour * 3600 * 1000);
  const y = shifted.getFullYear();
  const m = String(shifted.getMonth() + 1).padStart(2, "0");
  const d = String(shifted.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function getSessionDir(sessionId: string): string {
  const safeId = path.basename(sessionId);
  return path.join(RECAP_SESSIONS_DIR, safeId);
}

export function getSessionMetaPath(sessionId: string): string {
  return path.join(getSessionDir(sessionId), "meta.json");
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
