import { useState } from "react";
import {
  HeadphoneOff,
  Headphones,
  Loader2,
  Mic,
  MicOff,
  Music,
  PhoneCall,
  PhoneOff,
  Radio,
  RefreshCw,
  SlidersHorizontal,
} from "lucide-react";
import type {
  ChannelInfo,
  UserPublic,
  VoiceActivationMode,
  VoiceAudioMode,
  VoiceSessionState,
} from "@shared/types";
import GlassSelect from "@/components/GlassSelect";
import RangeSlider from "@/components/RangeSlider";

interface VoiceChatBarProps {
  user: UserPublic;
  voiceState: VoiceSessionState;
  channels: ChannelInfo[];
  getChannelName: (cid: string) => string;
  inputDevices: MediaDeviceInfo[];
  outputDevices: MediaDeviceInfo[];
  inputDeviceId: string;
  outputDeviceId: string;
  activationMode: VoiceActivationMode;
  voxThreshold: number;
  browserProcessing: boolean;
  pttActive: boolean;
  inputLevel: number;
  selfTransmitting: boolean;
  onJoin: (channelId?: string) => void;
  onLeave: () => void;
  onMoveChannel: (channelId: string) => void;
  onToggleInputMute: () => void;
  onToggleOutputMute: () => void;
  onSetAudioMode: (mode: VoiceAudioMode) => void;
  onSetInputDevice: (id: string) => void;
  onSetOutputDevice: (id: string) => void;
  onSetActivationMode: (mode: VoiceActivationMode) => void;
  onSetVoxThreshold: (val: number) => void;
  onSetBrowserProcessing: (enabled: boolean) => void;
  onSetPttActive: (pressed: boolean) => void;
  onRefreshDevices: () => void;
}

export default function VoiceChatBar({
  user,
  voiceState,
  channels,
  getChannelName,
  inputDevices,
  outputDevices,
  inputDeviceId,
  outputDeviceId,
  activationMode,
  voxThreshold,
  browserProcessing,
  pttActive,
  inputLevel,
  selfTransmitting,
  onJoin,
  onLeave,
  onMoveChannel,
  onToggleInputMute,
  onToggleOutputMute,
  onSetAudioMode,
  onSetInputDevice,
  onSetOutputDevice,
  onSetActivationMode,
  onSetVoxThreshold,
  onSetBrowserProcessing,
  onSetPttActive,
  onRefreshDevices,
}: VoiceChatBarProps) {
  const [selectedJoinChannel, setSelectedJoinChannel] = useState("");
  const [showSettings, setShowSettings] = useState(false);

  const channelOptions = channels.map((ch) => ({
    value: ch.cid,
    label: ch.name,
  }));

  const inputOptions = [
    { value: "", label: "系统默认麦克风" },
    ...inputDevices.map((d, idx) => ({
      value: d.deviceId,
      label: d.label || `输入设备 ${idx + 1}`,
      sublabel: /voicemeeter/i.test(d.label) ? "VoiceMeeter 虚拟总线" : undefined,
    })),
  ];

  const outputOptions = [
    { value: "", label: "系统默认扬声器" },
    ...outputDevices.map((d, idx) => ({
      value: d.deviceId,
      label: d.label || `输出设备 ${idx + 1}`,
    })),
  ];

  return (
    <div className="bg-white/5 backdrop-blur-sm rounded-2xl border border-white/10 p-4 space-y-3 relative z-30">
      {/* 顶部标题与连接状态 */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div
            className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 border ${
              voiceState.connected
                ? "bg-emerald-500/20 border-emerald-500/35 text-emerald-300"
                : "bg-blue-500/15 border-blue-500/25 text-blue-300"
            }`}
          >
            {voiceState.connected ? (
              <Radio className="w-4 h-4 animate-pulse" />
            ) : (
              <Headphones className="w-4 h-4" />
            )}
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-sm font-semibold truncate">网页语音聊天</span>
              {voiceState.connected && (
                <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 shrink-0">
                  低延迟直连
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-400 truncate">
              {voiceState.connected
                ? `${voiceState.nickname || user.ts3Nickname} · 频道 ${getChannelName(voiceState.channelId || "")}`
                : `身份 ${user.ts3Nickname} · 未加入语音频道`}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => {
            if (!showSettings) onRefreshDevices();
            setShowSettings((v) => !v);
          }}
          title="音频设备与灵敏度设置"
          className={`p-1.5 rounded-lg border text-xs transition-colors shrink-0 ${
            showSettings
              ? "bg-blue-500/20 text-blue-300 border-blue-500/30"
              : "bg-white/5 text-slate-400 border-white/10 hover:text-white hover:bg-white/10"
          }`}
        >
          <SlidersHorizontal className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* 未加入：选择频道 + 一键加入 */}
      {!voiceState.connected ? (
        <div className="flex items-center gap-2">
          {channels.length > 0 && (
            <div className="flex-1 min-w-0">
              <GlassSelect
                value={selectedJoinChannel || channels[0]?.cid || ""}
                onChange={setSelectedJoinChannel}
                options={channelOptions}
                size="sm"
              />
            </div>
          )}
          <button
            type="button"
            disabled={voiceState.connecting}
            onClick={() => onJoin(selectedJoinChannel || channels[0]?.cid || undefined)}
            className="px-3.5 py-1.5 rounded-xl bg-emerald-500 hover:bg-emerald-600 disabled:opacity-50 text-white text-xs font-medium transition-colors flex items-center gap-1.5 shrink-0"
          >
            {voiceState.connecting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <PhoneCall className="w-3.5 h-3.5" />
            )}
            {voiceState.connecting ? "连接中..." : "加入语音频道"}
          </button>
        </div>
      ) : (
        <div className="space-y-2.5">
          {/* 已加入：频道切换 + 挂断 */}
          <div className="flex items-center gap-2">
            {channels.length > 0 && (
              <div className="flex-1 min-w-0">
                <GlassSelect
                  value={voiceState.channelId || ""}
                  onChange={onMoveChannel}
                  options={channelOptions}
                  size="sm"
                />
              </div>
            )}
            <button
              type="button"
              onClick={onLeave}
              className="px-3 py-1.5 rounded-xl bg-red-500/20 hover:bg-red-500/30 text-red-200 border border-red-500/30 text-xs font-medium transition-colors flex items-center gap-1.5 shrink-0"
            >
              <PhoneOff className="w-3.5 h-3.5" />
              退出
            </button>
          </div>

          {/* 快捷控制行：闭麦 / 听筒 / 模式切换 */}
          <div className="grid grid-cols-3 gap-1.5">
            <button
              type="button"
              onClick={onToggleInputMute}
              className={`py-1.5 px-2 rounded-xl text-xs font-medium border transition-all flex items-center justify-center gap-1 ${
                voiceState.inputMuted
                  ? "bg-red-500/20 text-red-200 border-red-500/30"
                  : "bg-white/5 text-slate-200 border-white/10 hover:bg-white/10"
              }`}
            >
              {voiceState.inputMuted ? (
                <MicOff className="w-3.5 h-3.5" />
              ) : (
                <Mic className="w-3.5 h-3.5 text-emerald-400" />
              )}
              {voiceState.inputMuted ? "已闭麦" : "开麦中"}
            </button>

            <button
              type="button"
              onClick={onToggleOutputMute}
              className={`py-1.5 px-2 rounded-xl text-xs font-medium border transition-all flex items-center justify-center gap-1 ${
                voiceState.outputMuted
                  ? "bg-red-500/20 text-red-200 border-red-500/30"
                  : "bg-white/5 text-slate-200 border-white/10 hover:bg-white/10"
              }`}
            >
              {voiceState.outputMuted ? (
                <HeadphoneOff className="w-3.5 h-3.5" />
              ) : (
                <Headphones className="w-3.5 h-3.5 text-blue-300" />
              )}
              {voiceState.outputMuted ? "已静音" : "收听中"}
            </button>

            <button
              type="button"
              onClick={() =>
                onSetAudioMode(voiceState.audioMode === "music" ? "voice" : "music")
              }
              title="切换人声降噪聊天模式 / VoiceMeeter 立体声音乐直通"
              className={`py-1.5 px-2 rounded-xl text-xs font-medium border transition-all flex items-center justify-center gap-1 ${
                voiceState.audioMode === "music"
                  ? "bg-purple-500/20 text-purple-200 border-purple-500/30"
                  : "bg-white/5 text-slate-200 border-white/10 hover:bg-white/10"
              }`}
            >
              <Music className="w-3.5 h-3.5" />
              {voiceState.audioMode === "music" ? "音乐直通" : "人声模式"}
            </button>
          </div>

          {/* 实时输入电平条 + 触发模式 */}
          <div className="space-y-1.5">
            <div className="h-1.5 rounded-full bg-black/40 overflow-hidden relative">
              {voiceState.audioMode === "voice" && activationMode === "vox" && (
                <div
                  className="absolute top-0 bottom-0 w-0.5 bg-amber-300/80 z-10"
                  style={{ left: `${voxThreshold}%` }}
                />
              )}
              <div
                className={`h-full rounded-full transition-all duration-75 ${
                  selfTransmitting
                    ? "bg-gradient-to-r from-emerald-400 to-cyan-400"
                    : "bg-slate-500/70"
                }`}
                style={{ width: `${Math.min(100, inputLevel)}%` }}
              />
            </div>

            {voiceState.audioMode === "music" && (
              <p className="text-[11px] text-purple-300/90 bg-purple-500/10 border border-purple-500/20 rounded-lg px-2.5 py-1">
                音乐直通模式：48kHz 立体声 Opus Music，已关闭降噪与回声消除（适合 VoiceMeeter 放歌）
              </p>
            )}

            {voiceState.audioMode === "voice" && activationMode === "ptt" && (
              <button
                type="button"
                onPointerDown={() => onSetPttActive(true)}
                onPointerUp={() => onSetPttActive(false)}
                onPointerLeave={() => onSetPttActive(false)}
                className={`w-full py-2 rounded-xl text-xs font-medium border select-none transition-all ${
                  pttActive
                    ? "bg-emerald-500/30 text-emerald-100 border-emerald-400/50 scale-[0.99]"
                    : "bg-white/5 text-slate-300 border-white/10 hover:bg-white/10"
                }`}
              >
                {pttActive ? "正在发射语音..." : "按住说话（或按键盘 ` 键）"}
              </button>
            )}
          </div>
        </div>
      )}

      {/* 可折叠的音频设备与触发设置 */}
      {showSettings && (
        <div className="pt-2.5 border-t border-white/10 space-y-2.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-slate-400">音频设备设置</span>
            <button
              type="button"
              onClick={onRefreshDevices}
              className="flex items-center gap-1 text-[11px] text-blue-300 hover:text-blue-200"
            >
              <RefreshCw className="w-3 h-3" />
              刷新设备
            </button>
          </div>

          <div className="space-y-1">
            <label className="text-[11px] text-slate-400">输入设备（麦克风 / VoiceMeeter）</label>
            <GlassSelect
              value={inputDeviceId}
              onChange={onSetInputDevice}
              options={inputOptions}
              size="sm"
            />
          </div>

          {outputDevices.length > 0 && (
            <div className="space-y-1">
              <label className="text-[11px] text-slate-400">输出设备（耳机 / 扬声器）</label>
              <GlassSelect
                value={outputDeviceId}
                onChange={onSetOutputDevice}
                options={outputOptions}
                size="sm"
              />
            </div>
          )}

          <div className="space-y-1">
            <label className="text-[11px] text-slate-400">人声开麦方式</label>
            <div className="grid grid-cols-3 gap-1">
              {(
                [
                  { id: "vox", label: "语音激活" },
                  { id: "ptt", label: "按键说话" },
                  { id: "always", label: "自由麦" },
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => onSetActivationMode(m.id)}
                  className={`py-1 rounded-lg text-[11px] border transition-colors ${
                    activationMode === m.id
                      ? "bg-blue-500/20 text-blue-200 border-blue-500/35"
                      : "bg-white/5 text-slate-400 border-white/10 hover:text-white"
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          {activationMode === "vox" && (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span>语音激活阈值</span>
                <span className="text-slate-200">{voxThreshold}%</span>
              </div>
              <RangeSlider
                min={2}
                max={60}
                value={voxThreshold}
                onChange={onSetVoxThreshold}
                accent="emerald"
              />
            </div>
          )}

          <label className="flex items-start gap-2 pt-1 text-[11px] text-slate-300 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={browserProcessing}
              onChange={(e) => onSetBrowserProcessing(e.target.checked)}
              className="mt-0.5 rounded border-white/20 bg-white/10 accent-emerald-500"
            />
            <span>
              开启浏览器降噪与回声消除
              <span className="block text-[10px] text-slate-500">
                使用 VoiceMeeter / 独立声卡或感觉人声发闷带毛刺时建议关闭
              </span>
            </span>
          </label>
        </div>
      )}
    </div>
  );
}
