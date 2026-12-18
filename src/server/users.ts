import crypto from "node:crypto";
import { generateIdentity } from "@honeybbq/teamspeak/client";
import { UIDAlgorithm } from "@honeybbq/teamspeak";
import { getDb, type StoredUser } from "./db.js";
import type { UserPublic } from "../shared/types.js";

const WEB_PREFIX = "[web]";
const TS3_MAX_NICK_BYTES = 30;

/**
 * 格式化网页用户进入 TS3 服务器的昵称：
 * 强制携带 [web] 前缀，并严格按 TS3 上限截断至 30 UTF-8 字节以内
 */
export function formatWebNickname(username: string): string {
  const clean = username.trim().replace(/[\r\n\t]+/g, " ");
  const withoutDup = clean.toLowerCase().startsWith(WEB_PREFIX)
    ? clean.slice(WEB_PREFIX.length).trim()
    : clean;
  const full = `${WEB_PREFIX}${withoutDup || "user"}`;
  if (Buffer.byteLength(full, "utf8") <= TS3_MAX_NICK_BYTES) {
    return full;
  }
  let result = WEB_PREFIX;
  for (const ch of withoutDup) {
    if (Buffer.byteLength(result + ch, "utf8") > TS3_MAX_NICK_BYTES) break;
    result += ch;
  }
  return result;
}

/** 使用 Node.js 原生 scrypt 生成加盐密码哈希 */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

/** 恒定时间校验个人密码哈希 */
export function verifyPasswordHash(password: string, stored: string): boolean {
  if (!stored || !stored.includes(":")) return false;
  const [salt, expectedHex] = stored.split(":");
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

/** 脱敏转换为前端可见用户信息 */
export function toPublicUser(user: StoredUser): UserPublic {
  return {
    id: user.id,
    username: user.username,
    ts3Nickname: formatWebNickname(user.username),
    ts3Uid: user.ts3Uid,
    mustChangePassword: user.mustChangePassword,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
  };
}

/** 按用户名（忽略大小写）查找用户 */
export async function findUserByUsername(username: string): Promise<StoredUser | undefined> {
  const db = await getDb();
  const key = username.trim().toLowerCase();
  return db.data.users.find((u) => u.usernameLower === key);
}

/** 按用户 ID 查找用户 */
export async function findUserById(id: string): Promise<StoredUser | undefined> {
  const db = await getDb();
  return db.data.users.find((u) => u.id === id);
}

/** 创建新用户并自动生成持久化 TS3 Identity */
export async function createUser(
  username: string,
  options: { mustChangePassword: boolean; initialPassword?: string }
): Promise<StoredUser> {
  const db = await getDb();
  const cleanName = username.trim();
  const key = cleanName.toLowerCase();
  const existing = db.data.users.find((u) => u.usernameLower === key);
  if (existing) {
    throw new Error("该用户名已存在");
  }

  // 生成安全等级 8 的 TS3 Identity（耗时约 2ms），确保跨设备 UID 保持一致
  const identity = await generateIdentity(8);
  const now = Date.now();
  const user: StoredUser = {
    id: crypto.randomUUID(),
    username: cleanName,
    usernameLower: key,
    passwordHash: options.initialPassword ? hashPassword(options.initialPassword) : "",
    mustChangePassword: options.mustChangePassword,
    tokenVersion: 1,
    ts3Identity: identity.export(),
    ts3Uid: String(identity.uid(UIDAlgorithm.SHA1)),
    createdAt: now,
    lastLoginAt: now,
  };

  db.data.users.push(user);
  await db.write();
  return user;
}

/** 更新用户最后登录时间 */
export async function touchUserLogin(userId: string): Promise<StoredUser | undefined> {
  const db = await getDb();
  const user = db.data.users.find((u) => u.id === userId);
  if (!user) return undefined;
  user.lastLoginAt = Date.now();
  await db.write();
  return user;
}

/** 更新用户个人密码并清除首次强制改密标记 */
export async function updateUserPassword(
  userId: string,
  newPassword: string,
  invalidateOtherDevices = false
): Promise<StoredUser> {
  const db = await getDb();
  const user = db.data.users.find((u) => u.id === userId);
  if (!user) {
    throw new Error("用户不存在");
  }
  user.passwordHash = hashPassword(newPassword);
  user.mustChangePassword = false;
  if (invalidateOtherDevices) {
    user.tokenVersion += 1;
  }
  await db.write();
  return user;
}
