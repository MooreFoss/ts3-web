import crypto from "node:crypto";
import type { Context, Next } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import { baseConfig } from "./config.js";
import type { StoredUser } from "./db.js";
import { findUserById } from "./users.js";

export const SESSION_COOKIE_NAME = "ts3web_session";

/** 内部音频流访问密钥（每次进程启动自动生成，仅用于内网 TS3AudioBot 拉流） */
const INTERNAL_STREAM_SECRET = crypto.randomBytes(32).toString("hex");

/** 在 Hono Context 上挂载当前已登录用户的键 */
const REQUEST_USER_KEY = "authUser";

/** 是否启用了密码鉴权 */
export function isAuthEnabled(): boolean {
  return Boolean(baseConfig.auth.password && baseConfig.auth.password.trim().length > 0);
}

/** 恒定时间比对服务器准入密码，防止时序攻击 */
export function verifyServerPassword(input: string): boolean {
  if (!isAuthEnabled()) return true;
  const expected = Buffer.from(baseConfig.auth.password);
  const actual = Buffer.from(input);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

/** 签发 30 天有效 HttpOnly 签名 Cookie（绑定具体用户与 tokenVersion） */
export async function issueSessionCookie(
  c: Context,
  user: StoredUser,
  remember = true
): Promise<void> {
  const maxAge = remember ? baseConfig.auth.cookieMaxAgeDays * 86400 : 86400;
  const isHttps =
    c.req.header("x-forwarded-proto") === "https" ||
    c.req.url.startsWith("https://");

  const payload = JSON.stringify({
    v: 2,
    uid: user.id,
    tv: user.tokenVersion,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + maxAge,
  });

  await setSignedCookie(c, SESSION_COOKIE_NAME, payload, baseConfig.auth.cookieSecret, {
    httpOnly: true,
    sameSite: "Lax",
    secure: isHttps,
    path: "/",
    maxAge,
  });
}

/** 清除登录 Cookie */
export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE_NAME, { path: "/" });
}

/** 从当前请求的签名 Cookie 解析登录用户（不拦截 mustChangePassword） */
export async function getSessionUser(c: Context): Promise<StoredUser | null> {
  const raw = await getSignedCookie(c, baseConfig.auth.cookieSecret, SESSION_COOKIE_NAME);
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as {
      v?: number;
      uid?: string;
      tv?: number;
      exp?: number;
    };
    if (!parsed.exp || parsed.exp <= Math.floor(Date.now() / 1000)) {
      return null;
    }
    if (parsed.v !== 2 || !parsed.uid) {
      return null;
    }
    const user = await findUserById(parsed.uid);
    if (!user) return null;
    if (parsed.tv !== user.tokenVersion) return null;
    return user;
  } catch {
    return null;
  }
}

/** 获取经过鉴权且已完成首登改密的当前用户 */
export async function getAuthenticatedUser(c: Context): Promise<StoredUser | null> {
  const user = await getSessionUser(c);
  if (!user) return null;
  if (user.mustChangePassword) return null;
  return user;
}

/** 校验当前请求是否已完成完整登录 */
export async function isAuthenticated(c: Context): Promise<boolean> {
  const user = await getAuthenticatedUser(c);
  return Boolean(user);
}

/** 从 Hono Context 读取已挂载的当前用户 */
export function getRequestUser(c: Context): StoredUser | null {
  return (c.get(REQUEST_USER_KEY as never) as StoredUser | undefined) ?? null;
}

/** Hono 路由鉴权中间件（同时拦截未完成首次改密的临时会话） */
export async function requireAuth(c: Context, next: Next) {
  const user = await getSessionUser(c);
  if (!user) {
    return c.json({ error: "未登录或登录已过期" }, 401);
  }
  if (user.mustChangePassword) {
    return c.json({ error: "首次登录请先设置你的个人密码", mustChangePassword: true }, 403);
  }
  c.set(REQUEST_USER_KEY as never, user as never);
  return next();
}

/**
 * 为内网 TS3AudioBot 签发短时效拉流令牌（默认 6 小时有效）
 * 仅允许拉取指定的 resourceKey，公网无法伪造
 */
export function createInternalStreamToken(resourceKey: string, ttlSeconds = 21600): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const data = `${resourceKey}:${exp}`;
  const sig = crypto
    .createHmac("sha256", INTERNAL_STREAM_SECRET)
    .update(data)
    .digest("hex")
    .slice(0, 32);
  return `${exp}.${sig}`;
}

/** 校验内网拉流令牌 */
export function verifyInternalStreamToken(resourceKey: string, token?: string | null): boolean {
  if (!token) return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const [expStr, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;

  const expected = crypto
    .createHmac("sha256", INTERNAL_STREAM_SECRET)
    .update(`${resourceKey}:${exp}`)
    .digest("hex")
    .slice(0, 32);

  if (expected.length !== sig.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
}
