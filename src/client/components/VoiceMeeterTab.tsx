import { useState, useEffect, useRef, useCallback } from "react";
import {
  AlertTriangle,
  Mic,
  MicOff,
  Radio,
  RefreshCw,
  ShieldCheck,
  Square,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import type {
  ChannelInfo,
  MusicState,
  UserPublic,
  VoiceSessionState,
} from "@shared/types";
import GlassSelect from "@/components/GlassSelect";

interface VoiceMeeterTabProps {
  user: UserPublic;
  musicState: MusicState;
  channels: ChannelInfo[];
  voiceState: VoiceSessionState;
  voiceInputLevel: number;
  voiceInputDeviceId: string;
  voiceDevices: MediaDeviceInfo[];
  webCodecsSupported: boolean;
  onRefreshVoiceDevices: (requestPermission?: boolean) => Promise<void>;
  onStartDirectMusic: (options: { deviceId?: string; channelId?: string }) => Promise<void>;
  onStopDirectMusic: () => void;
  onToggleDirectMute: () => void;
}

export default function VoiceMeeterTab({
  user,
  musicState,
  channels,
  voiceState,
  voiceInputLevel,
  voiceInputDeviceId,
  voiceDevices,
  webCodecsSupported,
  onRefreshVoiceDevices,
  onStartDirectMusic,
  onStopDirectMusic,
  onToggleDirectMute,
}: VoiceMeeterTabProps) {
  const [engineMode, setEngineMode] = useState<"direct" | "bot">(
    webCodecsSupported ? "direct" : "bot"
  );
  const [selectedDeviceId, setSelectedDeviceId] = useState(voiceInputDeviceId);
  const [selectedChannelId, setSelectedChannelId] = useState("");
  const [resumeAfterStop, setResumeAfterStop] = useState(true);

  // 兼容模式（走音乐 Bot）状态
  const [botStreaming, setBotStreaming] = useState(false);
  const [botMuted, setBotMuted] = useState(false);
  const [botLevel, setBotLevel] = useState(0);
  const [botStatusText, setBotStatusText] = useState("未开始推流");
  const [elapsedSec, setElapsedSec] = useState(0);

  const wsRef = useRef<WebSocket | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);

  const isSecureContext = typeof window !== "undefined" && window.isSecureContext;
  const mediaSupported =
    typeof navigator !== "undefined" && Boolean(navigator.mediaDevices?.getUserMedia);

  const isDirectActive = voiceState.connected && voiceState.audioMode === "music";
  const isAnyActive = engineMode === "direct" ? isDirectActive : botStreaming;

  // 自动优先选中包含 VoiceMeeter 的虚拟设备
  useEffect(() => {
    if (!selectedDeviceId && voiceDevices.length > 0) {
      const vm = voiceDevices.find((d) => /voicemeeter/i.test(d.label));
      setSelectedDeviceId(vm ? vm.deviceId : voiceDevices[0].deviceId);
    }
  }, [voiceDevices, selectedDeviceId]);

  useEffect(() => {
    if (!selectedChannelId && channels.length > 0) {
      setSelectedChannelId(voiceState.channelId || channels[0].cid);
    }
  }, [channels, selectedChannelId, voiceState.channelId]);

  // 推流计时器
  useEffect(() => {
    if (!isAnyActive) {
      setElapsedSec(0);
      return;
    }
    const timer = setInterval(() => setElapsedSec((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, [isAnyActive]);

  const cleanupBotResources = useCallback(() => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      try {
        recorderRef.current.stop();
      } catch {
        // ignore
      }
    }
    recorderRef.current = null;

    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((t) => t.stop());
      mediaStreamRef.current = null;
    }

    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }

    if (wsRef.current) {
      if (wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.close();
      }
      wsRef.current = null;
    }

    setBotLevel(0);
    setBotStreaming(false);
    setBotMuted(false);
  }, []);

  useEffect(() => {
    return () => cleanupBotResources();
  }, [cleanupBotResources]);

  const startBotStreaming = async () => {
    if (!mediaSupported) {
      toast.error("当前浏览器环境不支持麦克风采集（请确认通过 HTTPS 访问）");
      return;
    }

    try {
      setBotStatusText("正在打开音频设备...");
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: selectedDeviceId ? { exact: selectedDeviceId } : undefined,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 2,
          sampleRate: 48000,
        },
        video: false,
      });

      mediaStreamRef.current = stream;
      await onRefreshVoiceDevices(false);

      const currentDevice =
        voiceDevices.find((d) => d.deviceId === selectedDeviceId) ||
        voiceDevices.find((d) => d.label === stream.getAudioTracks()[0]?.label);
      const deviceLabel =
        currentDevice?.label || stream.getAudioTracks()[0]?.label || "VoiceMeeter / 麦克风";

      const audioCtx = new AudioContext({ sampleRate: 48000 });
      audioCtxRef.current = audioCtx;
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const dataArray = new Uint8Array(analyser.frequencyBinCount);

      const tickMeter = () => {
        analyser.getByteTimeDomainData(dataArray);
        let sumSq = 0;
        for (let i = 0; i < dataArray.length; i++) {
          const norm = (dataArray[i] - 128) / 128;
          sumSq += norm * norm;
        }
        const rms = Math.sqrt(sumSq / dataArray.length);
        setBotLevel(Math.min(100, Math.round(rms * 240)));
        rafRef.current = requestAnimationFrame(tickMeter);
      };
      tickMeter();

      setBotStatusText("正在连接服务端推流通道...");
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(`${proto}//${window.location.host}/ws/live`);
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: "start",
            deviceLabel,
            streamer: user.username,
          })
        );
      };

      ws.onmessage = (evt) => {
        if (typeof evt.data !== "string") return;
        const msg = JSON.parse(evt.data) as { type?: string; message?: string };
        if (msg.type === "ready") {
          const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
            ? "audio/webm;codecs=opus"
            : "audio/webm";
          const recorder = new MediaRecorder(stream, {
            mimeType,
            audioBitsPerSecond: 128000,
          });
          recorderRef.current = recorder;

          recorder.ondataavailable = (ev) => {
            if (ev.data.size > 0 && ws.readyState === WebSocket.OPEN) {
              ev.data.arrayBuffer().then((buf) => {
                if (ws.readyState === WebSocket.OPEN) ws.send(buf);
              });
            }
          };

          recorder.start(100);
          setBotStreaming(true);
          setBotStatusText("正在连接 TS3AudioBot 播放实时流...");
        } else if (msg.type === "streaming") {
          setBotStatusText(`实时推流中 · ${deviceLabel}`);
          toast.success("VoiceMeeter 兼容推流已上线");
        } else if (msg.type === "error") {
          toast.error(msg.message || "推流出错");
          setBotStatusText(msg.message || "推流异常");
          cleanupBotResources();
        }
      };

      ws.onerror = () => {
        toast.error("WebSocket 推流连接异常");
        setBotStatusText("推流连接断开");
        cleanupBotResources();
      };

      ws.onclose = () => {
        setBotStatusText("已停止推流");
        cleanupBotResources();
      };
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "启动推流失败");
      setBotStatusText("启动失败");
      cleanupBotResources();
    }
  };

  const stopBotStreaming = () => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "stop", resumeQueue: resumeAfterStop }));
    }
    cleanupBotResources();
    setBotStatusText("已停止推流");
    toast.info("已停止实时推流");
  };

  const toggleBotMute = () => {
    const nextMuted = !botMuted;
    setBotMuted(nextMuted);
    mediaStreamRef.current?.getAudioTracks().forEach((track) => {
      track.enabled = !nextMuted;
    });
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "mute", muted: nextMuted }));
    }
  };

  const formatElapsed = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  };

  const activeLevel = engineMode === "direct" ? (voiceState.inputMuted ? 0 : voiceInputLevel) : botMuted ? 0 : botLevel;
  const activeMuted = engineMode === "direct" ? voiceState.inputMuted : botMuted;

  return (
    <div className="p-4 space-y-4">
      {!isSecureContext && (
        <div className="flex items-start gap-2.5 text-xs text-amber-200 bg-amber-500/10 border border-amber-500/25 rounded-xl p-3">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <div>
            <p className="font-medium">浏览器安全限制提示</p>
            <p className="text-amber-200/80 mt-0.5">
              调用本地麦克风 / VoiceMeeter 必须通过 HTTPS 域名或 localhost 访问。
            </p>
          </div>
        </div>
      )}

      {/* 推流通道模式切换：极速直通 vs 音乐 Bot 兼容 */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <button
          type="button"
          disabled={botStreaming}
          onClick={() => setEngineMode("direct")}
          className={`p-3 rounded-xl border text-left transition-all ${
            engineMode === "direct"
              ? "bg-emerald-500/15 border-emerald-500/40 text-white"
              : "bg-white/5 border-white/10 text-slate-400 hover:bg-white/8"
          }`}
        >
          <div className="flex items-center gap-1.5 text-xs font-semibold">
            <Zap className="w-3.5 h-3.5 text-emerald-400" />
            <span>极速低延迟直通（推荐 · ~100ms）</span>
          </div>
          <p className="text-[11px] text-slate-400 mt-1">
            零 FFmpeg 转码，以 <span className="text-emerald-300">{user.ts3Nickname}</span> 身份直发 48kHz 立体声 Opus 帧，不抢占音乐 Bot。
          </p>
        </button>

        <button
          type="button"
          disabled={isDirectActive}
          onClick={() => setEngineMode("bot")}
          className={`p-3 rounded-xl border text-left transition-all ${
            engineMode === "bot"
              ? "bg-rose-500/15 border-rose-500/40 text-white"
              : "bg-white/5 border-white/10 text-slate-400 hover:bg-white/8"
          }`}
        >
          <div className="flex items-center gap-1.5 text-xs font-semibold">
            <Radio className="w-3.5 h-3.5 text-rose-400" />
            <span>音乐 Bot 兼容模式（延迟 2~4 秒）</span>
          </div>
          <p className="text-[11px] text-slate-400 mt-1">
            经由音乐 Bot 播报推流，适合老旧浏览器或需要替代音乐 Bot 播放的场景。
          </p>
        </button>
      </div>

      {/* 音频保真说明 */}
      <div className="flex items-center gap-2.5 text-xs text-emerald-200 bg-emerald-500/10 border border-emerald-500/20 rounded-xl px-3.5 py-2.5">
        <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
        <span>
          已自动关闭浏览器降噪 / 回声消除 / 自动增益，以 <strong>48kHz 立体声 Opus Music 128kbps</strong> 无损感直推 VoiceMeeter 音频。
        </span>
      </div>

      {/* 设备与目标频道选择 */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div className="sm:col-span-2 space-y-1.5">
          <label className="text-xs text-slate-400">选择本地音频输入（推荐选择 VoiceMeeter Output）</label>
          <div className="flex gap-2">
            <GlassSelect
              value={selectedDeviceId}
              disabled={botStreaming}
              accent={engineMode === "direct" ? "emerald" : "rose"}
              icon={<Mic className="w-4 h-4 text-emerald-300" />}
              placeholder="点击右侧按钮授权并扫描设备"
              className="flex-1 min-w-0"
              options={voiceDevices.map((d, idx) => ({
                value: d.deviceId,
                label: d.label || `音频输入设备 ${idx + 1}（点击扫描授权后显示名称）`,
                sublabel: /voicemeeter/i.test(d.label) ? "推荐 · VoiceMeeter 虚拟总线" : undefined,
              }))}
              onChange={setSelectedDeviceId}
            />
            <button
              type="button"
              disabled={botStreaming}
              onClick={() => onRefreshVoiceDevices(true)}
              className="px-3.5 py-2.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/12 text-xs text-slate-200 flex items-center gap-1.5 shrink-0 disabled:opacity-40 transition-colors"
              title="授权并刷新设备列表"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              扫描
            </button>
          </div>
        </div>

        {engineMode === "direct" ? (
          <div className="space-y-1.5">
            <label className="text-xs text-slate-400">推送到目标频道</label>
            <GlassSelect
              value={selectedChannelId}
              accent="emerald"
              options={channels.map((ch) => ({ value: ch.cid, label: ch.name }))}
              onChange={setSelectedChannelId}
              placeholder="默认频道"
            />
          </div>
        ) : (
          <div className="space-y-1.5">
            <label className="text-xs text-slate-400">推流人名称</label>
            <div className="w-full bg-white/5 border border-white/10 rounded-xl px-3 py-2.5 text-sm text-slate-200">
              {user.username}
            </div>
          </div>
        )}
      </div>

      {/* 实时音量电平表 */}
      <div className="bg-black/25 rounded-xl border border-white/10 p-4 space-y-2.5">
        <div className="flex items-center justify-between text-xs">
          <div className="flex items-center gap-2">
            <Radio
              className={`w-4 h-4 ${
                isAnyActive
                  ? engineMode === "direct"
                    ? "text-emerald-400 animate-pulse"
                    : "text-rose-400 animate-pulse"
                  : "text-slate-500"
              }`}
            />
            <span className={isAnyActive ? "text-emerald-200 font-medium" : "text-slate-400"}>
              {engineMode === "direct"
                ? isDirectActive
                  ? `极速直通推流中（${user.ts3Nickname} · 48kHz Opus Music）`
                  : "准备就绪 · 点击开始极速直通推流"
                : botStatusText}
            </span>
          </div>
          {isAnyActive && (
            <span className="font-mono text-emerald-300 bg-emerald-500/15 px-2 py-0.5 rounded-md">
              {formatElapsed(elapsedSec)}
            </span>
          )}
        </div>

        <div className="h-3 rounded-full bg-white/5 overflow-hidden border border-white/10">
          <div
            className="h-full transition-all duration-75 rounded-full bg-gradient-to-r from-emerald-400 via-amber-400 to-rose-500"
            style={{ width: `${activeLevel}%` }}
          />
        </div>

        {engineMode === "bot" && musicState.liveStream.active && !botStreaming && (
          <p className="text-xs text-amber-300">
            注意：当前已有另一位推流者（{musicState.liveStream.streamer}）正在使用 Bot 推流，启动将自动接管。
          </p>
        )}
      </div>

      {/* 操作按钮 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        {engineMode === "bot" ? (
          <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={resumeAfterStop}
              onChange={(e) => setResumeAfterStop(e.target.checked)}
              className="accent-rose-500"
            />
            停止推流后自动恢复之前暂停的队列歌曲
          </label>
        ) : (
          <p className="text-xs text-slate-400">
            提示：停止音乐直通后会自动切回人声聊天模式（或可在左侧语音卡片随时退出频道）。
          </p>
        )}

        <div className="flex items-center gap-2.5">
          {isAnyActive && (
            <button
              type="button"
              onClick={engineMode === "direct" ? onToggleDirectMute : toggleBotMute}
              className={`px-4 py-2.5 rounded-xl text-sm font-medium border transition-colors flex items-center gap-2 ${
                activeMuted
                  ? "bg-amber-500/20 text-amber-200 border-amber-500/40"
                  : "bg-white/5 text-slate-200 border-white/10 hover:bg-white/10"
              }`}
            >
              {activeMuted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
              {activeMuted ? "取消静音" : "临时静音"}
            </button>
          )}

          {!isAnyActive ? (
            <button
              type="button"
              disabled={engineMode === "direct" && voiceState.connecting}
              onClick={() => {
                if (engineMode === "direct") {
                  onStartDirectMusic({
                    deviceId: selectedDeviceId || undefined,
                    channelId: selectedChannelId || undefined,
                  });
                } else {
                  startBotStreaming();
                }
              }}
              className={`px-5 py-2.5 rounded-xl text-white text-sm font-semibold transition-colors flex items-center gap-2 shadow-lg ${
                engineMode === "direct"
                  ? "bg-emerald-500 hover:bg-emerald-600 shadow-emerald-500/20"
                  : "bg-rose-500 hover:bg-rose-600 shadow-rose-500/20"
              }`}
            >
              {engineMode === "direct" ? <Zap className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
              {engineMode === "direct" ? "开始极速直通推流" : "开始 Bot 兼容推流"}
            </button>
          ) : (
            <button
              type="button"
              onClick={engineMode === "direct" ? onStopDirectMusic : stopBotStreaming}
              className="px-5 py-2.5 rounded-xl bg-slate-700 hover:bg-slate-600 text-white text-sm font-semibold transition-colors flex items-center gap-2"
            >
              <Square className="w-4 h-4" />
              停止推流
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
