import { useState, type FormEvent } from "react";
import { KeyRound, Loader2, Lock, LogOut, Music2, ShieldCheck, User } from "lucide-react";
import type { UserPublic } from "@shared/types";

interface LoginGateProps {
  authEnabled?: boolean;
  mustChangePassword: boolean;
  pendingUser: UserPublic | null;
  onLogin: (username: string, password: string, remember: boolean) => Promise<void>;
  onSetPassword: (newPassword: string) => Promise<void>;
  onLogout: () => Promise<void>;
}

const LAST_USER_KEY = "ts3web_last_username";

export default function LoginGate({
  authEnabled = true,
  mustChangePassword,
  pendingUser,
  onLogin,
  onSetPassword,
  onLogout,
}: LoginGateProps) {
  const [username, setUsername] = useState(() => {
    try {
      return localStorage.getItem(LAST_USER_KEY) || "";
    } catch {
      return "";
    }
  });
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(true);

  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleLoginSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = username.trim();
    if (!trimmed || (authEnabled && !password)) return;
    setSubmitting(true);
    setError(null);
    try {
      await onLogin(trimmed, authEnabled ? password : "", remember);
      try {
        localStorage.setItem(LAST_USER_KEY, trimmed);
      } catch {
        // ignore
      }
      setPassword("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "登录失败");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSetPasswordSubmit(e: FormEvent) {
    e.preventDefault();
    if (newPassword.length < 4) {
      setError("新密码至少需要 4 个字符");
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("两次输入的密码不一致");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onSetPassword(newPassword);
      setNewPassword("");
      setConfirmPassword("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "设置密码失败");
    } finally {
      setSubmitting(false);
    }
  }

  // 首次注册后的强制修改个人密码界面
  if (mustChangePassword && pendingUser) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-slate-950 via-blue-950 to-slate-950 flex items-center justify-center p-4 text-white">
        <div className="w-full max-w-sm bg-white/5 backdrop-blur-xl rounded-3xl border border-white/10 p-8 shadow-2xl">
          <div className="flex flex-col items-center text-center mb-6">
            <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-emerald-500/30 to-blue-500/30 border border-white/15 flex items-center justify-center mb-3">
              <ShieldCheck className="w-7 h-7 text-emerald-300" />
            </div>
            <h1 className="text-xl font-bold tracking-tight">设置你的专属密码</h1>
            <p className="text-xs text-slate-400 mt-1.5 leading-relaxed">
              欢迎 <span className="text-white font-medium">{pendingUser.username}</span>！请设置个人登录密码，之后可在任意设备使用此密码登录。
            </p>
            <div className="mt-2.5 px-2.5 py-1 rounded-lg bg-blue-500/15 border border-blue-500/25 text-[11px] text-blue-200">
              TS 语音频道昵称：{pendingUser.ts3Nickname}
            </div>
          </div>

          <form onSubmit={handleSetPasswordSubmit} className="space-y-3.5">
            <div className="relative">
              <KeyRound className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="输入新密码（至少 4 位）"
                autoFocus
                className="w-full bg-white/5 border border-white/10 rounded-xl pl-10 pr-4 py-2.5 text-sm text-white placeholder-slate-500 outline-none focus:border-emerald-500/60 transition-colors"
              />
            </div>

            <div className="relative">
              <Lock className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="再次确认新密码"
                className="w-full bg-white/5 border border-white/10 rounded-xl pl-10 pr-4 py-2.5 text-sm text-white placeholder-slate-500 outline-none focus:border-emerald-500/60 transition-colors"
              />
            </div>

            {error && (
              <div className="text-xs text-red-300 bg-red-500/10 border border-red-500/20 rounded-xl px-3 py-2">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting || newPassword.length < 4 || !confirmPassword}
              className="w-full py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-600 disabled:opacity-40 disabled:cursor-not-allowed text-white text-sm font-medium transition-colors flex items-center justify-center gap-2"
            >
              {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
              保存密码并进入
            </button>

            <button
              type="button"
              onClick={onLogout}
              className="w-full py-2 rounded-xl text-xs text-slate-400 hover:text-white hover:bg-white/5 transition-colors flex items-center justify-center gap-1.5"
            >
              <LogOut className="w-3.5 h-3.5" />
              切换其他账号
            </button>
          </form>
        </div>
      </div>
    );
  }

  const trimmedName = username.trim();
  const previewNick = trimmedName
    ? trimmedName.toLowerCase().startsWith("[web]")
      ? trimmedName
      : `[web]${trimmedName}`
    : "";

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-950 via-blue-950 to-slate-950 flex items-center justify-center p-4 text-white">
      <div className="w-full max-w-sm bg-white/5 backdrop-blur-xl rounded-3xl border border-white/10 p-8 shadow-2xl">
        <div className="flex flex-col items-center text-center mb-6">
          <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-blue-500/30 to-purple-500/30 border border-white/15 flex items-center justify-center mb-3">
            <Music2 className="w-7 h-7 text-blue-300" />
          </div>
          <h1 className="text-xl font-bold tracking-tight">TeamSpeak 3 音乐与语音台</h1>
          <p className="text-xs text-slate-400 mt-1">
            {authEnabled ? "请输入用户名与密码以继续" : "输入你的昵称即可进入控制台（免密模式）"}
          </p>
        </div>

        <form onSubmit={handleLoginSubmit} className="space-y-3.5">
          <div>
            <div className="relative">
              <User className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="输入用户名"
                maxLength={20}
                autoFocus
                className="w-full bg-white/5 border border-white/10 rounded-xl pl-10 pr-4 py-2.5 text-sm text-white placeholder-slate-500 outline-none focus:border-blue-500/60 transition-colors"
              />
            </div>
            {previewNick && (
              <p className="text-[11px] text-slate-400 mt-1.5 pl-1">
                加入 TS 语音频道时将显示为 <span className="text-blue-300">{previewNick}</span>
              </p>
            )}
          </div>

          {authEnabled && (
            <div className="relative">
              <Lock className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="输入密码"
                className="w-full bg-white/5 border border-white/10 rounded-xl pl-10 pr-4 py-2.5 text-sm text-white placeholder-slate-500 outline-none focus:border-blue-500/60 transition-colors"
              />
            </div>
          )}

          <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
              className="rounded border-white/20 bg-white/10 accent-blue-500"
            />
            记住登录状态（30 天免密）
          </label>

          {error && (
            <div className="text-xs text-red-300 bg-red-500/10 border border-red-500/20 rounded-xl px-3 py-2">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting || !trimmedName || (authEnabled && !password)}
            className="w-full py-2.5 rounded-xl bg-blue-500 hover:bg-blue-600 disabled:opacity-40 disabled:cursor-not-allowed text-white text-sm font-medium transition-colors flex items-center justify-center gap-2"
          >
            {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
            进入控制台
          </button>
        </form>
      </div>
    </div>
  );
}
