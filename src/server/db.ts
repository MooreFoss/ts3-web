import fs from "node:fs";
import path from "node:path";
import { JSONFilePreset } from "lowdb/node";
import type { Low } from "lowdb";
import type { HistoryItem, LibraryItem, StoredSettings } from "../shared/types.js";

/** 持久化在 lowdb 中的网页用户账号与专属 TS3 身份 */
export interface StoredUser {
  id: string;
  username: string;
  usernameLower: string;
  /** scrypt 密码哈希 "salt:derivedHex"，待首登改密时为空字符串 */
  passwordHash: string;
  /** 使用服务器密码首次注册后强制要求修改个人密码 */
  mustChangePassword: boolean;
  /** 递增后可令其他设备的旧 Cookie 立即失效 */
  tokenVersion: number;
  /** 服务端保存的 TS3 客户端私钥 Identity（Identity.export()） */
  ts3Identity: string;
  /** TS3 SHA-1 唯一标识符 UID */
  ts3Uid: string;
  createdAt: number;
  lastLoginAt: number;
}

export interface DbSchema {
  library: LibraryItem[];
  history: HistoryItem[];
  settings: StoredSettings;
  users: StoredUser[];
}

const DEFAULT_DATA: DbSchema = {
  library: [],
  history: [],
  settings: {},
  users: [],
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
  if (!Array.isArray(dbInstance.data.users)) dbInstance.data.users = [];
  return dbInstance;
}
