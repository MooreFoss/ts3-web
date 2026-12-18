import fs from "node:fs";
import path from "node:path";
import { JSONFilePreset } from "lowdb/node";
import type { Low } from "lowdb";
import type { HistoryItem, LibraryItem, StoredSettings } from "../shared/types.js";

export interface DbSchema {
  library: LibraryItem[];
  history: HistoryItem[];
  settings: StoredSettings;
}

const DEFAULT_DATA: DbSchema = {
  library: [],
  history: [],
  settings: {},
};

const DATA_DIR = path.resolve(process.cwd(), "data");
export const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
const DB_FILE = path.join(DATA_DIR, "db.json");

let dbInstance: Low<DbSchema> | null = null;

/** 初始化并获取 lowdb 单例（自动创建目录并兼容旧版 db.json 缺省字段） */
export async function getDb(): Promise<Low<DbSchema>> {
  if (dbInstance) return dbInstance;
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  dbInstance = await JSONFilePreset<DbSchema>(DB_FILE, structuredClone(DEFAULT_DATA));
  if (!Array.isArray(dbInstance.data.library)) dbInstance.data.library = [];
  if (!Array.isArray(dbInstance.data.history)) dbInstance.data.history = [];
  if (!dbInstance.data.settings) dbInstance.data.settings = {};
  return dbInstance;
}
