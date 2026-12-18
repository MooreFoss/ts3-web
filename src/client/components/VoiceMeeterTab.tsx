import { useState, useEffect, useRef, useCallback } from "react";
import {
  AlertTriangle,
  Mic,
  MicOff,
  Radio,
  RefreshCw,
  ShieldCheck,
  Square,
} from "lucide-react";
import { toast } from "sonner";
import type { MusicState } from "@shared/types";
import GlassSelect from "@/components/GlassSelect";

interface VoiceMeeterTabProps {
  musicState: MusicState;
}

export default function VoiceMeeterTab({ musicState }: VoiceMeeterTabProps) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState("");
  const [streamerName, setStreamerName] = useState("Admin");
  const [resumeAfterStop, setResumeAfterStop] = useState(true);
  const [streaming, setStreaming] = useState(false);
  const [muted, setMuted] = useState(false);
  const [level, setLevel] = useState(0);
  const [statusText, setStatusText] = useState("未开始推流");
  const [elapsedSec, setElapsedSec] = useState(0);

  const wsRef = useRef<WebSocket | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);

  const isSecureContext = typeof window !== "undefined" && window.isSecureContext;
  const mediaSupported =
    typeof navigator !== "undefined" && Boolean(navigator.mediaDevices?.getUserMedia);

  const loadDevices = useCallback(async (requestPermission = false) => {
    if (!mediaSupported) return;
    try {
      if (requestPermission) {
        const temp = await navigator.mediaDevices.getUserMedia({ audio: true });
        temp.getTracks().forEach((t) => t.stop());
      }
      const all = await navigator.mediaDevices.enumerateDevices();
      const inputs = all.filter((d) => d.kind === "audioinput");
      setDevices(inputs);
      if (inputs.length > 0 && !selectedDeviceId) {
        // 自动优先选中包含 VoiceMeeter 的虚拟设备
        const vm = inputs.find((d) => /voicemeeter/i.test(d.label));
        setSelectedDeviceId(vm ? vm.deviceId : inputs[0].deviceId);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "获取麦克风设备失败");
    }
  }, [mediaSupported, selectedDeviceId]);

  useEffect(() => {
    loadDevices(false);
  }, [loadDevices]);

  // 推流计时器
  useEffect(() => {
    if (!streaming) {
      setElapsedSec(0);
      return;
    }
    const timer = setInterval(() => setElapsedSec((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, [streaming]);

  const cleanupResources = useCallback(() => {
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

    setLevel(0);
    setStreaming(false);
    setMuted(false);
  }, []);

  useEffect(() => {
    return () => cleanupResources();
  }, [cleanupResources]);

  const startStreaming = async () => {
    if (!mediaSupported) {
      toast.error("当前浏览器环境不支持麦克风采集（请确认通过 HTTPS 访问）");
      return;
    }

    try {
      setStatusText("正在打开音频设备...");
      // 强制关闭回声消除、降噪和自动增益，保留 48kHz 立体声保真音乐效果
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

      // 刷新一次设备名以拿到真实标签
      const freshInputs = (await navigator.mediaDevices.enumerateDevices()).filter(
        (d) => d.kind === "audioinput"
      );
      setDevices(freshInputs);
      const currentDevice =
        freshInputs.find((d) => d.deviceId === selectedDeviceId) ||
        freshInputs.find((d) => d.label === stream.getAudioTracks()[0]?.label);
      const deviceLabel =
        currentDevice?.label || stream.getAudioTracks()[0]?.label || "VoiceMeeter / 麦克风";

      // 启动实时音量电平表（AnalyserNode）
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
        setLevel(Math.min(100, Math.round(rms * 240)));
        rafRef.current = requestAnimationFrame(tickMeter);
      };
      tickMeter();

      // 建立 WebSocket 连接到 /ws/live
      setStatusText("正在连接服务端推流通道...");
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(`${proto}//${window.location.host}/ws/live`);
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: "start",
            deviceLabel,
            streamer: streamerName.trim() || "网页用户",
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

          // 100ms 切片兼顾低延迟与稳定度
          recorder.start(100);
          setStreaming(true);
          setStatusText("正在连接 TS3AudioBot 播放实时流...");
        } else if (msg.type === "streaming") {
          setStatusText(`实时推流中 · ${deviceLabel}`);
          toast.success("VoiceMeeter 实时推流已上线");
        } else if (msg.type === "error") {
          toast.error(msg.message || "推流出错");
          setStatusText(msg.message || "推流异常");
          cleanupResources();
        }
      };

      ws.onerror = () => {
        toast.error("WebSocket 推流连接异常");
        setStatusText("推流连接断开");
        cleanupResources();
      };

      ws.onclose = () => {
        setStatusText("已停止推流");
        cleanupResources();
      };
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "启动推流失败");
      setStatusText("启动失败");
      cleanupResources();
    }
  };

  const stopStreaming = () => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "stop", resumeQueue: resumeAfterStop }));
    }
    cleanupResources();
    setStatusText("已停止推流");
    toast.info("已停止实时推流");
  };

  const toggleMute = () => {
    const nextMuted = !muted;
    setMuted(nextMuted);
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

      {/* 音频保真说明 */}
      <div className="flex items-center gap-2.5 text-xs text-emerald-200 bg-emerald-500/10 border border-emerald-500/20 rounded-xl px-3.5 py-2.5">
        <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
        <span>
          已自动关闭浏览器降噪 / 回声消除 / 自动增益，以 <strong>48kHz 立体声 Opus 128kbps</strong> 推送 VoiceMeeter 音乐至独立音乐 Bot。
        </span>
      </div>

      {/* 设备与推流人配置 */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div className="sm:col-span-2 space-y-1.5">
          <label className="text-xs text-slate-400">选择本地音频输入（推荐选择 VoiceMeeter Output）</label>
          <div className="flex gap-2">
            <GlassSelect
              value={selectedDeviceId}
              disabled={streaming}
              accent="rose"
              icon={<Mic className="w-4 h-4 text-rose-300" />}
              placeholder="点击右侧按钮授权并扫描设备"
              className="flex-1 min-w-0"
              options={devices.map((d, idx) => ({
                value: d.deviceId,
                label: d.label || `音频输入设备 ${idx + 1}（点击扫描授权后显示名称）`,
                sublabel: /voicemeeter/i.test(d.label) ? "推荐 · VoiceMeeter 虚拟总线" : undefined,
              }))}
              onChange={setSelectedDeviceId}
            />
            <button
              type="button"
              disabled={streaming}
              onClick={() => loadDevices(true)}
              className="px-3.5 py-2.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/12 text-xs text-slate-200 flex items-center gap-1.5 shrink-0 disabled:opacity-40 transition-colors"
              title="授权并刷新设备列表"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              扫描
            </button>
          </div>
        </div>

        <div className="space-y-1.5">
          <label className="text-xs text-slate-400">推流人显示名称</label>
          <input
            type="text"
            value={streamerName}
            disabled={streaming}
            onChange={(e) => setStreamerName(e.target.value)}
            className="w-full bg-white/5 border border-white/10 rounded-xl px-3 py-2 text-sm text-white outline-none focus:border-rose-400 disabled:opacity-50"
          />
        </div>
      </div>

      {/* 实时音量电平表 */}
      <div className="bg-black/25 rounded-xl border border-white/10 p-4 space-y-2.5">
        <div className="flex items-center justify-between text-xs">
          <div className="flex items-center gap-2">
            <Radio
              className={`w-4 h-4 ${
                streaming ? "text-rose-400 animate-pulse" : "text-slate-500"
              }`}
            />
            <span className={streaming ? "text-rose-200 font-medium" : "text-slate-400"}>
              {statusText}
            </span>
          </div>
          {streaming && (
            <span className="font-mono text-rose-300 bg-rose-500/15 px-2 py-0.5 rounded-md">
              {formatElapsed(elapsedSec)}
            </span>
          )}
        </div>

        <div className="h-3 rounded-full bg-white/5 overflow-hidden border border-white/10">
          <div
            className="h-full transition-all duration-75 rounded-full bg-gradient-to-r from-emerald-400 via-amber-400 to-rose-500"
            style={{ width: `${muted ? 0 : level}%` }}
          />
        </div>

        {musicState.liveStream.active && !streaming && (
          <p className="text-xs text-amber-300">
            注意：当前已有另一位推流者（{musicState.liveStream.streamer}）正在推流，启动新推流将自动接管。
          </p>
        )}
      </div>

      {/* 操作按钮 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={resumeAfterStop}
            onChange={(e) => setResumeAfterStop(e.target.checked)}
            className="accent-rose-500"
          />
          停止推流后自动恢复之前暂停的队列歌曲
        </label>

        <div className="flex items-center gap-2.5">
          {streaming && (
            <button
              type="button"
              onClick={toggleMute}
              className={`px-4 py-2.5 rounded-xl text-sm font-medium border transition-colors flex items-center gap-2 ${
                muted
                  ? "bg-amber-500/20 text-amber-200 border-amber-500/40"
                  : "bg-white/5 text-slate-200 border-white/10 hover:bg-white/10"
              }`}
            >
              {muted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
              {muted ? "取消静音" : "临时静音"}
            </button>
          )}

          {!streaming ? (
            <button
              type="button"
              onClick={startStreaming}
              className="px-5 py-2.5 rounded-xl bg-rose-500 hover:bg-rose-600 text-white text-sm font-semibold transition-colors flex items-center gap-2 shadow-lg shadow-rose-500/20"
            >
              <Mic className="w-4 h-4" />
              开始实时推流到 TS3
            </button>
          ) : (
            <button
              type="button"
              onClick={stopStreaming}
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
