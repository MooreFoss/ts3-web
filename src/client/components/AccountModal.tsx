import { useState, type FormEvent } from "react";
import { Check, Copy, KeyRound, Loader2, Lock, Shield, User, X } from "lucide-react";
import { toast } from "sonner";
import type { UserPublic } from "@shared/types";

interface AccountModalProps {
  user: UserPublic;
  onClose: () => void;
  onChangePassword: (payload: {
    currentPassword?: string;
    newPassword: string;
    logoutOtherDevices?: boolean;
  }) => Promise<void>;
}

export default function AccountModal({
  user,
  onClose,
  onChangePassword,
}: AccountModalProps) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [logoutOtherDevices, setLogoutOtherDevices] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);

  async function handleCopyUid() {
    try {
      await navigator.clipboard.writeText(user.ts3Uid);
      setCopied(true);
      toast.success("已复制 TS3 UID");
      setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error("复制失败");
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!currentPassword) {
      toast.error("请输入当前密码");
      return;
    }
    if (newPassword.length < 4) {
      toast.error("新密码至少 4 位");
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.error("两次输入的新密码不一致");
      return;
    }
    setSaving(true);
    try {
      await onChangePassword({
        currentPassword,
        newPassword,
        logoutOtherDevices,
      });
      toast.success(
        logoutOtherDevices ? "密码已修改，其他设备已下线" : "密码已修改"
      );
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "修改密码失败");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-[100] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md bg-slate-900/95 border border-white/15 rounded-2xl shadow-2xl overflow-hidden text-white"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-blue-500/20 border border-blue-500/30 flex items-center justify-center">
              <User className="w-4 h-4 text-blue-300" />
            </div>
            <div>
              <h2 className="text-sm font-semibold">账号与 TS3 身份</h2>
              <p className="text-[11px] text-slate-400">多设备登录共享同一 TS3 身份标识</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="w-7 h-7 rounded-lg flex items-center justify-center text-slate-400 hover:text-white hover:bg-white/10 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-5">
          {/* 身份卡片 */}
          <div className="rounded-xl bg-white/5 border border-white/10 p-3.5 space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-400">登录用户名</span>
              <span className="font-medium text-white">{user.username}</span>
            </div>
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-400">TS3 频道昵称</span>
              <span className="font-medium text-blue-300">{user.ts3Nickname}</span>
            </div>
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-slate-400 shrink-0">专属 TS3 UID</span>
              <div className="flex items-center gap-1.5 min-w-0">
                <code className="text-[11px] text-slate-300 bg-black/30 px-2 py-0.5 rounded truncate">
                  {user.ts3Uid}
                </code>
                <button
                  type="button"
                  onClick={handleCopyUid}
                  title="复制 UID"
                  className="p-1 rounded-md bg-white/5 hover:bg-white/10 text-slate-300 transition-colors shrink-0"
                >
                  {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                </button>
              </div>
            </div>
          </div>

          {/* 修改个人密码 */}
          <form onSubmit={handleSubmit} className="space-y-3">
            <div className="flex items-center gap-1.5 text-xs font-medium text-slate-200">
              <Shield className="w-3.5 h-3.5 text-emerald-400" />
              修改个人密码
            </div>

            <div className="relative">
              <Lock className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                placeholder="输入当前密码"
                className="w-full bg-white/5 border border-white/10 rounded-xl pl-9 pr-3 py-2 text-xs text-white placeholder-slate-500 outline-none focus:border-blue-500/50"
              />
            </div>

            <div className="relative">
              <KeyRound className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="输入新密码（至少 4 位）"
                className="w-full bg-white/5 border border-white/10 rounded-xl pl-9 pr-3 py-2 text-xs text-white placeholder-slate-500 outline-none focus:border-blue-500/50"
              />
            </div>

            <div className="relative">
              <Lock className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="再次确认新密码"
                className="w-full bg-white/5 border border-white/10 rounded-xl pl-9 pr-3 py-2 text-xs text-white placeholder-slate-500 outline-none focus:border-blue-500/50"
              />
            </div>

            <label className="flex items-center gap-2 text-xs text-slate-400 cursor-pointer select-none pt-0.5">
              <input
                type="checkbox"
                checked={logoutOtherDevices}
                onChange={(e) => setLogoutOtherDevices(e.target.checked)}
                className="rounded border-white/20 bg-white/10 accent-blue-500"
              />
              同时让其他已登录设备下线
            </label>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={onClose}
                className="px-3.5 py-2 rounded-xl text-xs bg-white/5 hover:bg-white/10 text-slate-300 transition-colors"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={saving || !currentPassword || newPassword.length < 4 || !confirmPassword}
                className="px-4 py-2 rounded-xl text-xs font-medium bg-blue-500 hover:bg-blue-600 disabled:opacity-40 text-white transition-colors flex items-center gap-1.5"
              >
                {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                保存新密码
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
