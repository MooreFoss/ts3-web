import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import {
  clearSessionCookie,
  isAuthEnabled,
  isAuthenticated,
  issueSessionCookie,
  verifyPassword,
} from "../auth.js";

const loginSchema = z.object({
  password: z.string(),
  remember: z.boolean().optional().default(true),
});

export const authRoutes = new Hono()
  .get("/status", async (c) => {
    return c.json({
      authenticated: await isAuthenticated(c),
      authEnabled: isAuthEnabled(),
    });
  })
  .post("/login", zValidator("json", loginSchema), async (c) => {
    const { password, remember } = c.req.valid("json");
    if (!verifyPassword(password)) {
      return c.json({ error: "密码错误" }, 401);
    }
    await issueSessionCookie(c, remember);
    return c.json({ success: true });
  })
  .post("/logout", (c) => {
    clearSessionCookie(c);
    return c.json({ success: true });
  });
