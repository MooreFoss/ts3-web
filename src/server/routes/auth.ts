import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import {
  clearSessionCookie,
  getSessionUser,
  isAuthEnabled,
  issueSessionCookie,
  verifyServerPassword,
} from "../auth.js";
import {
  createUser,
  findUserByUsername,
  toPublicUser,
  touchUserLogin,
  updateUserPassword,
  verifyPasswordHash,
} from "../users.js";

const loginSchema = z.object({
  username: z.string().trim().min(1, "请输入用户名").max(20, "用户名最多 20 个字符"),
  password: z.string().default(""),
  remember: z.boolean().optional().default(true),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().optional(),
  newPassword: z.string().min(4, "新密码至少 4 位").max(64, "密码过长"),
  logoutOtherDevices: z.boolean().optional().default(false),
});

export const authRoutes = new Hono()
  .get("/status", async (c) => {
    const user = await getSessionUser(c);
    return c.json({
      authenticated: Boolean(user && !user.mustChangePassword),
      authEnabled: isAuthEnabled(),
      mustChangePassword: Boolean(user?.mustChangePassword),
      user: user ? toPublicUser(user) : null,
    });
  })
  .post("/login", zValidator("json", loginSchema), async (c) => {
    const { username, password, remember } = c.req.valid("json");
    if (/[\r\n\t]/.test(username)) {
      return c.json({ error: "用户名不能包含换行或控制字符" }, 400);
    }

    const existing = await findUserByUsername(username);

    // 情况 1：老用户且已设置个人密码 -> 严格校验个人密码（防止他人用服务器密码顶号）
    if (existing && !existing.mustChangePassword) {
      if (!verifyPasswordHash(password, existing.passwordHash)) {
        return c.json({ error: "用户名或密码错误" }, 401);
      }
      const updated = (await touchUserLogin(existing.id)) || existing;
      await issueSessionCookie(c, updated, remember);
      return c.json({
        success: true,
        mustChangePassword: false,
        user: toPublicUser(updated),
      });
    }

    // 情况 2：首次注册或之前注册后未完成改密 -> 校验服务器密码
    if (!verifyServerPassword(password)) {
      return c.json({ error: "用户名或密码错误" }, 401);
    }

    if (existing) {
      const updated = (await touchUserLogin(existing.id)) || existing;
      await issueSessionCookie(c, updated, remember);
      return c.json({
        success: true,
        mustChangePassword: updated.mustChangePassword,
        user: toPublicUser(updated),
      });
    }

    // 新用户自动注册并生成持久化 TS3 Identity
    const mustChange = isAuthEnabled();
    const created = await createUser(username, {
      mustChangePassword: mustChange,
      initialPassword: mustChange ? undefined : password || "nopass",
    });
    await issueSessionCookie(c, created, remember);
    return c.json({
      success: true,
      mustChangePassword: created.mustChangePassword,
      user: toPublicUser(created),
    });
  })
  .post("/change-password", zValidator("json", changePasswordSchema), async (c) => {
    const user = await getSessionUser(c);
    if (!user) {
      return c.json({ error: "请先登录" }, 401);
    }

    const { currentPassword, newPassword, logoutOtherDevices } = c.req.valid("json");

    // 非首次改密时必须校验当前个人密码
    if (!user.mustChangePassword) {
      if (!currentPassword || !verifyPasswordHash(currentPassword, user.passwordHash)) {
        return c.json({ error: "当前密码错误" }, 400);
      }
    }

    const updated = await updateUserPassword(user.id, newPassword, logoutOtherDevices);
    await issueSessionCookie(c, updated, true);
    return c.json({
      success: true,
      user: toPublicUser(updated),
    });
  })
  .post("/logout", (c) => {
    clearSessionCookie(c);
    return c.json({ success: true });
  });
