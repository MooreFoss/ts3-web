import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseFile } from "music-metadata";
import { getDb, UPLOADS_DIR } from "../db.js";
import { baseConfig } from "../config.js";
import { ts3Manager } from "../ts3.js";
import type { LibraryCategory, LibraryItem, Track } from "../../shared/types.js";

const ALLOWED_EXTENSIONS = new Set([
  ".mp3",
  ".flac",
  ".wav",
  ".ogg",
  ".m4a",
  ".opus",
  ".aac",
  ".webm",
]);

const MIME_BY_EXT: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".opus": "audio/opus",
  ".aac": "audio/aac",
  ".webm": "audio/webm",
};

/** 列出全部本地曲库与音效 */
export async function listLibrary(): Promise<LibraryItem[]> {
  const db = await getDb();
  return [...db.data.library].sort((a, b) => b.createdAt - a.createdAt);
}

/** 按 ID 获取本地曲库条目 */
export async function getLibraryItem(id: string): Promise<LibraryItem | null> {
  const db = await getDb();
  return db.data.library.find((item) => item.id === id) || null;
}

/** 安全解析本地文件路径（防止路径穿越） */
export function getLibraryFilePath(item: LibraryItem): string {
  const safeName = path.basename(item.filename);
  return path.join(UPLOADS_DIR, safeName);
}

/** 将上传的音频 File 持久化落盘并用 music-metadata 自动解析标签与时长 */
export async function saveUploadedAudio(
  file: File,
  options: { category?: LibraryCategory; title?: string; artist?: string }
): Promise<LibraryItem> {
  const maxBytes = baseConfig.music.maxUploadSizeMb * 1024 * 1024;
  if (file.size <= 0) {
    throw new Error("上传文件为空");
  }
  if (file.size > maxBytes) {
    throw new Error(`文件过大，上限为 ${baseConfig.music.maxUploadSizeMb} MB`);
  }

  const originalName = file.name || "audio.mp3";
  const ext = path.extname(originalName).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw new Error(`不支持的音频格式（支持: ${Array.from(ALLOWED_EXTENSIONS).join(", ")}）`);
  }

  const db = await getDb();
  const id = crypto.randomUUID();
  const storedName = `${id}${ext}`;
  const fullPath = path.join(UPLOADS_DIR, storedName);

  const buf = Buffer.from(await file.arrayBuffer());
  await fs.promises.writeFile(fullPath, buf);

  // 使用 music-metadata 提取真实歌名、歌手与时长
  let parsedTitle = options.title?.trim() || "";
  let parsedArtist = options.artist?.trim() || "";
  let duration = 0;

  try {
    const meta = await parseFile(fullPath);
    if (!parsedTitle && meta.common.title) parsedTitle = meta.common.title.trim();
    if (!parsedArtist && meta.common.artist) parsedArtist = meta.common.artist.trim();
    if (meta.format.duration) duration = Math.round(meta.format.duration);
  } catch {
    // 某些特殊编码文件读取标签失败时回退文件名
  }

  if (!parsedTitle) {
    parsedTitle = path.basename(originalName, ext).trim() || "未命名音频";
  }
  if (!parsedArtist) {
    parsedArtist = options.category === "sfx" ? "音效板" : "本地上传";
  }

  const item: LibraryItem = {
    id,
    title: parsedTitle,
    artist: parsedArtist,
    category: options.category === "sfx" ? "sfx" : "music",
    filename: storedName,
    originalName,
    mimeType: file.type || MIME_BY_EXT[ext] || "application/octet-stream",
    size: file.size,
    duration,
    createdAt: Date.now(),
  };

  db.data.library.push(item);
  await db.write();
  ts3Manager.broadcast("music_library", await listLibrary());
  return item;
}

/** 更新本地音频的标题、歌手或分类（音乐 / 音效板） */
export async function updateLibraryItem(
  id: string,
  patch: { title?: string; artist?: string; category?: LibraryCategory }
): Promise<LibraryItem | null> {
  const db = await getDb();
  const item = db.data.library.find((i) => i.id === id);
  if (!item) return null;

  if (patch.title !== undefined && patch.title.trim()) item.title = patch.title.trim();
  if (patch.artist !== undefined) item.artist = patch.artist.trim() || "本地上传";
  if (patch.category === "music" || patch.category === "sfx") item.category = patch.category;

  await db.write();
  ts3Manager.broadcast("music_library", await listLibrary());
  return item;
}

/** 删除本地曲库条目及磁盘文件 */
export async function deleteLibraryItem(id: string): Promise<boolean> {
  const db = await getDb();
  const idx = db.data.library.findIndex((i) => i.id === id);
  if (idx === -1) return false;

  const [removed] = db.data.library.splice(idx, 1);
  await db.write();

  const filePath = getLibraryFilePath(removed);
  await fs.promises.unlink(filePath).catch(() => {});

  ts3Manager.broadcast("music_library", await listLibrary());
  return true;
}

/** 按关键词查找音效（供 TS 聊天框 !sfx <名称> 使用） */
export async function findSfxByQuery(query: string): Promise<LibraryItem | null> {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const list = await listLibrary();
  const sfxOnly = list.filter((i) => i.category === "sfx");
  return (
    sfxOnly.find((i) => i.title.toLowerCase() === q) ||
    sfxOnly.find((i) => i.title.toLowerCase().includes(q)) ||
    list.find((i) => i.title.toLowerCase().includes(q)) ||
    null
  );
}

/** 将本地曲库条目转为入队 Track */
export function libraryItemToTrack(item: LibraryItem, requestedBy: string): Track {
  return {
    id: crypto.randomUUID(),
    title: item.title,
    artist: item.artist,
    duration: item.duration,
    source: "local",
    sourceId: item.id,
    requestedBy,
    addedAt: Date.now(),
  };
}

/** 将服务端已生成的本地音频文件（如开黑高光剪辑）直接导入音效板曲库 */
export async function importServerFileToLibrary(
  sourceFilePath: string,
  options: { title: string; artist?: string; category?: LibraryCategory }
): Promise<LibraryItem> {
  if (!fs.existsSync(sourceFilePath)) {
    throw new Error("源音频文件不存在");
  }
  const ext = path.extname(sourceFilePath).toLowerCase() || ".mp3";
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw new Error(`不支持导入的音频格式: ${ext}`);
  }

  const db = await getDb();
  const id = crypto.randomUUID();
  const storedName = `${id}${ext}`;
  const fullPath = path.join(UPLOADS_DIR, storedName);
  await fs.promises.copyFile(sourceFilePath, fullPath);

  const stat = await fs.promises.stat(fullPath);
  let duration = 0;
  try {
    const meta = await parseFile(fullPath);
    if (meta.format.duration) duration = Math.round(meta.format.duration);
  } catch {
    // 忽略元数据解析异常
  }

  const item: LibraryItem = {
    id,
    title: options.title.trim() || "开黑高光",
    artist: options.artist?.trim() || "开黑名场面",
    category: options.category === "music" ? "music" : "sfx",
    filename: storedName,
    originalName: `${options.title.trim() || "highlight"}${ext}`,
    mimeType: MIME_BY_EXT[ext] || "audio/mpeg",
    size: stat.size,
    duration,
    createdAt: Date.now(),
  };

  db.data.library.push(item);
  await db.write();
  ts3Manager.broadcast("music_library", await listLibrary());
  return item;
}
