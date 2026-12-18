import crypto from "node:crypto";
import type { Context, Next } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import { baseConfig } from "./config.js";

export const SESSION_COOKIE_NAME = "ts3web_session";

/** 内部音频流访问密钥（每次进程启动自动生成，仅用于内网 TS3AudioBot 拉流） */
const INTERNAL_STREAM_SECRET = crypto.randomBytes(32).toString("hex");

/** 是否启用了密码鉴权 */
export function isAuthEnabled(): boolean {
  return Boolean(baseConfig.auth.password && baseConfig.auth.password.trim().length > 0);
}

/** 恒定时间比对密码，防止时序攻击 */
export function verifyPassword(input: string): boolean {
  if (!isAuthEnabled()) return true;
  const expected = Buffer.from(baseConfig.auth.password);
  const actual = Buffer.from(input);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

/** 签发 30 天有效 HttpOnly 签名 Cookie */
export async function issueSessionCookie(c: Context, remember = true): Promise<void> {
  const maxAge = remember ? baseConfig.auth.cookieMaxAgeDays * 86400 : 86400;
  const isHttps =
    c.req.header("x-forwarded-proto") === "https" ||
    c.req.url.startsWith("https://");

  const payload = JSON.stringify({
    v: 1,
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

/** 校验当前请求是否已登录 */
export async function isAuthenticated(c: Context): Promise<boolean> {
  if (!isAuthEnabled()) return true;
  const raw = await getSignedCookie(c, baseConfig.auth.cookieSecret, SESSION_COOKIE_NAME);
  if (!raw || typeof raw !== "string") return false;
  try {
    const parsed = JSON.parse(raw) as { exp?: number };
    return Boolean(parsed.exp && parsed.exp > Math.floor(Date.now() / 1000));
  } catch {
    return false;
  }
}

/** Hono 路由鉴权中间件 */
export async function requireAuth(c: Context, next: Next) {
  if (await isAuthenticated(c)) {
    return next();
  }
  return c.json({ error: "未登录或登录已过期" }, 401);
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
