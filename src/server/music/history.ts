import crypto from "node:crypto";
import { getDb } from "../db.js";
import { ts3Manager } from "../ts3.js";
import type { HistoryItem, Track } from "../../shared/types.js";

const MAX_HISTORY_ITEMS = 100;

/** 获取持久化播放历史（最新在前） */
export async function listHistory(): Promise<HistoryItem[]> {
  const db = await getDb();
  return [...db.data.history].sort((a, b) => b.playedAt - a.playedAt);
}

/** 记录一条开播曲目到持久历史（同源同 ID 自动去重并置顶，最多保留 100 条） */
export async function recordHistory(track: Track): Promise<HistoryItem[]> {
  const db = await getDb();
  const deduped = db.data.history.filter(
    (h) => !(h.source === track.source && h.sourceId === track.sourceId)
  );

  const item: HistoryItem = {
    id: crypto.randomUUID(),
    title: track.title,
    artist: track.artist,
    cover: track.cover,
    duration: track.duration,
    source: track.source,
    sourceId: track.sourceId,
    sourceUrl: track.sourceUrl,
    requestedBy: track.requestedBy,
    playedAt: Date.now(),
  };

  db.data.history = [item, ...deduped].slice(0, MAX_HISTORY_ITEMS);
  await db.write();
  ts3Manager.broadcast("music_history", db.data.history);
  return db.data.history;
}

/** 删除单条历史记录 */
export async function removeHistoryItem(id: string): Promise<HistoryItem[]> {
  const db = await getDb();
  db.data.history = db.data.history.filter((h) => h.id !== id);
  await db.write();
  ts3Manager.broadcast("music_history", db.data.history);
  return db.data.history;
}

/** 清空全部播放历史 */
export async function clearHistory(): Promise<HistoryItem[]> {
  const db = await getDb();
  db.data.history = [];
  await db.write();
  ts3Manager.broadcast("music_history", db.data.history);
  return db.data.history;
}
