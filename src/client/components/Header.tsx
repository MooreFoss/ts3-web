import { Bell, BellOff, LogOut, Music2, Radio, User } from "lucide-react";
import type { UserPublic } from "@shared/types";

interface HeaderProps {
  user: UserPublic | null;
  voiceConnected: boolean;
  hasTs3Error: boolean;
  botConnected: boolean;
  isLive: boolean;
  notifyEnabled: boolean;
  authEnabled: boolean;
  onToggleNotify: () => void;
  onOpenAccount: () => void;
  onLogout: () => void;
}

export default function Header({
  user,
  voiceConnected,
  hasTs3Error,
  botConnected,
  isLive,
  notifyEnabled,
  authEnabled,
  onToggleNotify,
  onOpenAccount,
  onLogout,
}: HeaderProps) {
  return (
    <header className="border-b border-white/10 bg-black/30 backdrop-blur-md sticky top-0 z-50">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 py-3.5 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-blue-500/25 to-purple-500/25 border border-white/10 flex items-center justify-center shrink-0">
            <Music2 className="w-5 h-5 text-blue-300" />
          </div>
          <div className="min-w-0">
            <h1 className="text-lg font-bold tracking-tight truncate">TeamSpeak 3 音乐与语音台</h1>
            <p className="text-xs text-slate-400 truncate">
              网页双向语音 · 多音源点歌 · 音效板 · VoiceMeeter 极速推流
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
          {/* TS3 ServerQuery 连接状态 */}
          <div className="hidden lg:flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/5 border border-white/10 text-xs">
            <span
              className={`w-2 h-2 rounded-full ${hasTs3Error ? "bg-red-400" : "bg-emerald-400"} animate-pulse`}
            />
            <span className="text-slate-300">{hasTs3Error ? "TS3 异常" : "TS3 已连"}</span>
          </div>

          {/* TS3AudioBot 状态 */}
          <div className="hidden sm:flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/5 border border-white/10 text-xs">
            {isLive ? (
              <>
                <Radio className="w-3.5 h-3.5 text-rose-400 animate-pulse" />
                <span className="text-rose-300 font-medium">Bot推流中</span>
              </>
            ) : (
              <>
                <span
                  className={`w-2 h-2 rounded-full ${botConnected ? "bg-purple-400" : "bg-amber-400"}`}
                />
                <span className="text-slate-300">{botConnected ? "音乐Bot在线" : "音乐Bot离线"}</span>
              </>
            )}
          </div>

          {/* 当前登录账号（点击查看 UID / 修改密码） */}
          {user && (
            <button
              onClick={onOpenAccount}
              title="查看 TS3 身份与修改密码"
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs bg-blue-500/15 hover:bg-blue-500/25 text-blue-200 border border-blue-500/30 transition-all max-w-[160px]"
            >
              <span
                className={`w-2 h-2 rounded-full shrink-0 ${
                  voiceConnected ? "bg-emerald-400 animate-pulse" : "bg-blue-400"
                }`}
              />
              <User className="w-3.5 h-3.5 shrink-0 hidden sm:block" />
              <span className="truncate font-medium">{user.username}</span>
            </button>
          )}

          <button
            onClick={onToggleNotify}
            className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-all ${
              notifyEnabled
                ? "bg-blue-500/20 text-blue-300 border border-blue-500/30"
                : "bg-white/5 text-slate-400 border border-white/10 hover:bg-white/10 hover:text-white"
            }`}
          >
            {notifyEnabled ? <Bell className="w-3.5 h-3.5" /> : <BellOff className="w-3.5 h-3.5" />}
            <span className="hidden md:inline">{notifyEnabled ? "通知已开" : "开启通知"}</span>
          </button>

          {(authEnabled || user) && (
            <button
              onClick={onLogout}
              title="退出登录"
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs bg-white/5 text-slate-400 border border-white/10 hover:bg-red-500/15 hover:text-red-300 hover:border-red-500/30 transition-all"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden md:inline">退出</span>
            </button>
          )}
        </div>
      </div>
    </header>
  );
}
