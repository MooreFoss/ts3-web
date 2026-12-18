import { useState, useRef, useCallback, useEffect } from "react";
import { toast } from "sonner";
import type {
  VoiceActivationMode,
  VoiceAudioMode,
  VoiceSessionState,
} from "@shared/types";
import {
  BrowserVoiceEngine,
  isWebCodecsOpusSupported,
} from "@/lib/voice-audio";

const SPEAKER_VOL_STORAGE = "ts3web_speaker_volumes";
const VOICE_PREFS_STORAGE = "ts3web_voice_prefs";

interface VoicePrefs {
  inputDeviceId: string;
  outputDeviceId: string;
  activationMode: VoiceActivationMode;
  voxThreshold: number;
  browserProcessing: boolean;
}

function loadVoicePrefs(): VoicePrefs {
  try {
    const raw = localStorage.getItem(VOICE_PREFS_STORAGE);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<VoicePrefs>;
      return {
        inputDeviceId: parsed.inputDeviceId || "",
        outputDeviceId: parsed.outputDeviceId || "",
        activationMode: parsed.activationMode || "vox",
        voxThreshold: typeof parsed.voxThreshold === "number" ? parsed.voxThreshold : 12,
        browserProcessing: parsed.browserProcessing ?? true,
      };
    }
  } catch {
    // ignore
  }
  return {
    inputDeviceId: "",
    outputDeviceId: "",
    activationMode: "vox",
    voxThreshold: 12,
    browserProcessing: true,
  };
}

function loadSpeakerVolumes(): Record<string, number> {
  try {
    const raw = localStorage.getItem(SPEAKER_VOL_STORAGE);
    if (raw) return JSON.parse(raw) as Record<string, number>;
  } catch {
    // ignore
  }
  return {};
}

export interface PersonalChatCallbacks {
  onIncomingText?: (ev: {
    invoker: string;
    invokerId: string;
    msg: string;
    targetmode: "private" | "channel" | "server";
  }) => void;
  onIncomingPoke?: (ev: { invoker: string; invokerId: string; message: string }) => void;
  onClientsRefresh?: () => void;
}

const INITIAL_STATE: VoiceSessionState = {
  connected: false,
  connecting: false,
  clid: null,
  channelId: null,
  nickname: null,
  uid: null,
  inputMuted: false,
  outputMuted: false,
  audioMode: "voice",
  error: null,
};

export function useVoice(authenticated: boolean) {
  const initialPrefs = loadVoicePrefs();
  const [state, setState] = useState<VoiceSessionState>(INITIAL_STATE);
  const [inputDevices, setInputDevices] = useState<MediaDeviceInfo[]>([]);
  const [outputDevices, setOutputDevices] = useState<MediaDeviceInfo[]>([]);
  const [inputDeviceId, setInputDeviceIdState] = useState(initialPrefs.inputDeviceId);
  const [outputDeviceId, setOutputDeviceIdState] = useState(initialPrefs.outputDeviceId);
  const [activationMode, setActivationModeState] = useState<VoiceActivationMode>(
    initialPrefs.activationMode
  );
  const [voxThreshold, setVoxThresholdState] = useState(initialPrefs.voxThreshold);
  const [browserProcessing, setBrowserProcessingState] = useState(initialPrefs.browserProcessing);
  const [pttActive, setPttActiveState] = useState(false);
  const [inputLevel, setInputLevel] = useState(0);
  const [selfTransmitting, setSelfTransmitting] = useState(false);
  const [speakingClids, setSpeakingClids] = useState<Set<string>>(new Set());
  const [speakerVolumes, setSpeakerVolumes] = useState<Record<string, number>>(loadSpeakerVolumes);
  const [captureActive, setCaptureActive] = useState(false);
  const [activeDeviceLabel, setActiveDeviceLabel] = useState("");

  const wsRef = useRef<WebSocket | null>(null);
  const engineRef = useRef<BrowserVoiceEngine | null>(null);
  const callbacksRef = useRef<PersonalChatCallbacks>({});
  const stateRef = useRef(state);
  stateRef.current = state;

  const persistPrefs = useCallback((patch: Partial<VoicePrefs>) => {
    try {
      const curr = loadVoicePrefs();
      localStorage.setItem(VOICE_PREFS_STORAGE, JSON.stringify({ ...curr, ...patch }));
    } catch {
      // ignore
    }
  }, []);

  const setPersonalHandlers = useCallback((handlers: PersonalChatCallbacks) => {
    callbacksRef.current = handlers;
  }, []);

  const refreshDevices = useCallback(async (requestPermission = false) => {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) return;
    try {
      if (requestPermission && navigator.mediaDevices.getUserMedia) {
        const temp = await navigator.mediaDevices.getUserMedia({ audio: true });
        temp.getTracks().forEach((t) => t.stop());
      }
      const all = await navigator.mediaDevices.enumerateDevices();
      const inputs = all.filter((d) => d.kind === "audioinput");
      const outputs = all.filter((d) => d.kind === "audiooutput");
      setInputDevices(inputs);
      setOutputDevices(outputs);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (authenticated) {
      refreshDevices(false);
    }
  }, [authenticated, refreshDevices]);

  const cleanupAll = useCallback((resetError = false) => {
    if (wsRef.current) {
      const ws = wsRef.current;
      wsRef.current = null;
      ws.onclose = null;
      ws.onerror = null;
      ws.onmessage = null;
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "leave" }));
        }
        ws.close();
      } catch {
        // ignore
      }
    }
    if (engineRef.current) {
      engineRef.current.dispose();
      engineRef.current = null;
    }
    setCaptureActive(false);
    setActiveDeviceLabel("");
    setInputLevel(0);
    setSelfTransmitting(false);
    setSpeakingClids(new Set());
    setPttActiveState(false);
    setState((prev) => ({
      ...INITIAL_STATE,
      audioMode: prev.audioMode,
      error: resetError ? null : prev.error,
    }));
  }, []);

  // 退出登录或卸载页面时自动断开 TS3 语音
  useEffect(() => {
    if (!authenticated) {
      cleanupAll(true);
    }
  }, [authenticated, cleanupAll]);

  useEffect(() => {
    return () => cleanupAll(true);
  }, [cleanupAll]);

  /** 加入 TS3 语音频道（可指定频道与人声/VoiceMeeter 音乐直通模式） */
  const join = useCallback(
    async (options?: {
      channelId?: string;
      channelPassword?: string;
      audioMode?: VoiceAudioMode;
      deviceId?: string;
    }) => {
      if (!isWebCodecsOpusSupported()) {
        toast.error("当前浏览器不支持 WebCodecs Opus，请升级至新版 Chrome / Edge / Firefox");
        return;
      }

      const targetMode: VoiceAudioMode = options?.audioMode ?? stateRef.current.audioMode;
      const targetDevice = options?.deviceId ?? inputDeviceId;

      // 如果已在语音中，仅切频道或热切模式/设备
      if (stateRef.current.connected && wsRef.current?.readyState === WebSocket.OPEN) {
        if (options?.channelId && options.channelId !== stateRef.current.channelId) {
          wsRef.current.send(
            JSON.stringify({
              type: "move",
              channelId: options.channelId,
              channelPassword: options.channelPassword,
            })
          );
        }
        if (
          engineRef.current &&
          (options?.audioMode !== undefined || options?.deviceId !== undefined)
        ) {
          try {
            const { deviceLabel } = await engineRef.current.startCapture({
              deviceId: targetDevice || undefined,
              audioMode: targetMode,
              browserProcessing,
            });
            setCaptureActive(true);
            setActiveDeviceLabel(deviceLabel);
            setState((prev) => ({ ...prev, audioMode: targetMode }));
            if (options?.deviceId !== undefined) {
              setInputDeviceIdState(options.deviceId);
              persistPrefs({ inputDeviceId: options.deviceId });
            }
          } catch (err) {
            toast.error(err instanceof Error ? err.message : "切换音频设备失败");
          }
        }
        return;
      }

      cleanupAll(true);
      setState((prev) => ({
        ...prev,
        connecting: true,
        audioMode: targetMode,
        error: null,
      }));

      const engine = new BrowserVoiceEngine({
        onSendBinary: (data) => {
          const ws = wsRef.current;
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(data);
          }
        },
        onInputLevel: (level, transmitting) => {
          setInputLevel(level);
          setSelfTransmitting(transmitting);
        },
        onSpeakingChange: (clids) => {
          setSpeakingClids(clids);
        },
        onCaptureError: (msg) => {
          toast.error(msg);
        },
      });
      engineRef.current = engine;

      // 载入之前保存的独立成员音量偏好与门控配置
      engine.setActivationMode(activationMode);
      engine.setVoxThreshold(voxThreshold);
      const savedVols = loadSpeakerVolumes();
      for (const [clid, vol] of Object.entries(savedVols)) {
        engine.setSpeakerVolume(clid, vol);
      }

      try {
        await engine.initPlayback(outputDeviceId || undefined);
      } catch {
        // ignore
      }

      // 启动麦克风 / VoiceMeeter 采集（若无麦克风权限则优雅降级为「仅收听+闭麦」模式）
      let initialInputMuted = false;
      try {
        const { deviceLabel } = await engine.startCapture({
          deviceId: targetDevice || undefined,
          audioMode: targetMode,
          browserProcessing,
        });
        setCaptureActive(true);
        setActiveDeviceLabel(deviceLabel);
        refreshDevices(false);
      } catch (err) {
        initialInputMuted = true;
        engine.setInputMuted(true);
        setCaptureActive(false);
        toast.warning(
          `未能打开麦克风（已自动切为仅收听模式）：${
            err instanceof Error ? err.message : "无权限或无设备"
          }`
        );
      }

      if (options?.deviceId !== undefined) {
        setInputDeviceIdState(options.deviceId);
        persistPrefs({ inputDeviceId: options.deviceId });
      }

      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(`${proto}//${window.location.host}/ws/voice`);
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: "join",
            channelId: options?.channelId,
            channelPassword: options?.channelPassword,
            inputMuted: initialInputMuted,
            outputMuted: false,
          })
        );
      };

      ws.onmessage = (evt) => {
        if (evt.data instanceof ArrayBuffer) {
          engineRef.current?.handleDownlinkBinary(new Uint8Array(evt.data));
          return;
        }
        if (typeof evt.data !== "string") return;

        try {
          const msg = JSON.parse(evt.data) as Record<string, unknown>;
          const type = msg.type as string;

          if (type === "connected") {
            const s = msg.state as Partial<VoiceSessionState>;
            setState((prev) => ({
              ...prev,
              connected: true,
              connecting: false,
              clid: s.clid || null,
              channelId: s.channelId || null,
              nickname: s.nickname || null,
              uid: s.uid || null,
              inputMuted: Boolean(s.inputMuted),
              outputMuted: Boolean(s.outputMuted),
              error: null,
            }));
            toast.success(`已以 ${s.nickname} 身份加入 TS3 语音频道`);
            callbacksRef.current.onClientsRefresh?.();
          } else if (type === "channel_changed") {
            setState((prev) => ({
              ...prev,
              channelId: String(msg.channelId || ""),
            }));
            callbacksRef.current.onClientsRefresh?.();
          } else if (type === "text_message") {
            callbacksRef.current.onIncomingText?.({
              invoker: String(msg.invoker || ""),
              invokerId: String(msg.invokerId || ""),
              msg: String(msg.msg || ""),
              targetmode: (msg.targetmode as "private" | "channel" | "server") || "channel",
            });
          } else if (type === "poke") {
            const invoker = String(msg.invoker || "某人");
            const text = String(msg.message || "");
            toast.info(`${invoker} 戳了你${text ? `: ${text}` : ""}`);
            callbacksRef.current.onIncomingPoke?.({
              invoker,
              invokerId: String(msg.invokerId || ""),
              message: text,
            });
          } else if (type === "taken_over") {
            toast.warning(String(msg.message || "账号已在其他设备加入语音频道"));
            cleanupAll(true);
          } else if (type === "kicked") {
            toast.error(`你被 ${String(msg.invoker || "管理员")} 移出：${String(msg.reason || "")}`);
            cleanupAll(true);
          } else if (type === "disconnected") {
            cleanupAll(true);
            callbacksRef.current.onClientsRefresh?.();
          } else if (type === "error") {
            const errMsg = String(msg.message || "语音连接出错");
            toast.error(errMsg);
            if (!stateRef.current.connected) {
              cleanupAll(false);
              setState((prev) => ({ ...prev, error: errMsg }));
            }
          }
        } catch {
          // ignore
        }
      };

      ws.onerror = () => {
        if (!stateRef.current.connected) {
          toast.error("无法建立语音 WebSocket 连接");
        }
      };

      ws.onclose = () => {
        if (wsRef.current === ws) {
          cleanupAll(true);
          callbacksRef.current.onClientsRefresh?.();
        }
      };
    },
    [
      activationMode,
      browserProcessing,
      cleanupAll,
      inputDeviceId,
      outputDeviceId,
      persistPrefs,
      refreshDevices,
      voxThreshold,
    ]
  );

  const leave = useCallback(() => {
    cleanupAll(true);
    toast.info("已退出 TS3 语音频道");
    callbacksRef.current.onClientsRefresh?.();
  }, [cleanupAll]);

  const moveChannel = useCallback((channelId: string, channelPassword?: string) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return;
    }
    ws.send(JSON.stringify({ type: "move", channelId, channelPassword }));
  }, []);

  const toggleInputMute = useCallback(async () => {
    const nextMuted = !stateRef.current.inputMuted;
    // 如果之前处于无麦仅收听状态，取消闭麦时尝试重新打开麦克风
    if (!nextMuted && !captureActive && engineRef.current) {
      try {
        const { deviceLabel } = await engineRef.current.startCapture({
          deviceId: inputDeviceId || undefined,
          audioMode: stateRef.current.audioMode,
          browserProcessing,
        });
        setCaptureActive(true);
        setActiveDeviceLabel(deviceLabel);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "无法打开麦克风");
        return;
      }
    }

    engineRef.current?.setInputMuted(nextMuted);
    setState((prev) => ({ ...prev, inputMuted: nextMuted }));
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "mute", inputMuted: nextMuted }));
    }
  }, [captureActive, inputDeviceId, browserProcessing]);

  const toggleOutputMute = useCallback(() => {
    const nextMuted = !stateRef.current.outputMuted;
    engineRef.current?.setOutputMuted(nextMuted);
    setState((prev) => ({ ...prev, outputMuted: nextMuted }));
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "mute", outputMuted: nextMuted }));
    }
  }, []);

  const setAudioMode = useCallback(
    async (mode: VoiceAudioMode) => {
      setState((prev) => ({ ...prev, audioMode: mode }));
      if (stateRef.current.connected && engineRef.current) {
        try {
          const { deviceLabel } = await engineRef.current.startCapture({
            deviceId: inputDeviceId || undefined,
            audioMode: mode,
            browserProcessing,
          });
          setCaptureActive(true);
          setActiveDeviceLabel(deviceLabel);
          toast.success(
            mode === "music"
              ? "已切至 VoiceMeeter 音乐直通（48kHz 立体声低延迟）"
              : "已切至人声聊天模式（已开启回声消除与降噪）"
          );
        } catch (err) {
          toast.error(err instanceof Error ? err.message : "切换模式失败");
        }
      }
    },
    [inputDeviceId, browserProcessing]
  );

  const setInputDevice = useCallback(async (deviceId: string) => {
    setInputDeviceIdState(deviceId);
    persistPrefs({ inputDeviceId: deviceId });
    if (stateRef.current.connected && engineRef.current) {
      try {
        const { deviceLabel } = await engineRef.current.startCapture({
          deviceId: deviceId || undefined,
          audioMode: stateRef.current.audioMode,
          browserProcessing,
        });
        setCaptureActive(true);
        setActiveDeviceLabel(deviceLabel);
        toast.success(`已切换输入设备：${deviceLabel}`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "切换输入设备失败");
      }
    }
  }, [persistPrefs, browserProcessing]);

  const setBrowserProcessing = useCallback(
    async (enabled: boolean) => {
      setBrowserProcessingState(enabled);
      persistPrefs({ browserProcessing: enabled });
      if (stateRef.current.connected && engineRef.current && stateRef.current.audioMode === "voice") {
        try {
          await engineRef.current.startCapture({
            deviceId: inputDeviceId || undefined,
            audioMode: "voice",
            browserProcessing: enabled,
          });
          toast.success(
            enabled
              ? "已开启浏览器降噪与回声消除"
              : "已关闭浏览器降噪/AEC（原始麦克风直采，适合外置声卡或 VoiceMeeter）"
          );
        } catch (err) {
          toast.error(err instanceof Error ? err.message : "切换降噪设置失败");
        }
      }
    },
    [inputDeviceId, persistPrefs]
  );

  const setOutputDevice = useCallback(async (deviceId: string) => {
    setOutputDeviceIdState(deviceId);
    persistPrefs({ outputDeviceId: deviceId });
    if (engineRef.current) {
      await engineRef.current.setOutputDevice(deviceId);
    }
  }, [persistPrefs]);

  const setActivationMode = useCallback(
    (mode: VoiceActivationMode) => {
      setActivationModeState(mode);
      persistPrefs({ activationMode: mode });
      engineRef.current?.setActivationMode(mode);
    },
    [persistPrefs]
  );

  const setVoxThreshold = useCallback(
    (threshold: number) => {
      setVoxThresholdState(threshold);
      persistPrefs({ voxThreshold: threshold });
      engineRef.current?.setVoxThreshold(threshold);
    },
    [persistPrefs]
  );

  const setPttActive = useCallback((pressed: boolean) => {
    setPttActiveState(pressed);
    engineRef.current?.setPttPressed(pressed);
  }, []);

  const setSpeakerVolume = useCallback((clid: string, volume: number) => {
    const clamped = Math.max(0, Math.min(2, Number(volume.toFixed(2))));
    engineRef.current?.setSpeakerVolume(clid, clamped);
    setSpeakerVolumes((prev) => {
      const next = { ...prev, [clid]: clamped };
      try {
        localStorage.setItem(SPEAKER_VOL_STORAGE, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  // PTT 快捷键支持（按下左 Alt 或空格键——仅当焦点不在输入框中时生效）
  useEffect(() => {
    if (!state.connected || activationMode !== "ptt" || state.audioMode === "music") return;

    const isEditable = (el: EventTarget | null) => {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || el.isContentEditable;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Backquote" && !e.repeat && !isEditable(e.target)) {
        e.preventDefault();
        setPttActive(true);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Backquote") {
        setPttActive(false);
      }
    };
    const onBlur = () => setPttActive(false);

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [state.connected, state.audioMode, activationMode, setPttActive]);

  // 合并自己正在发言的状态进 speakingClids，方便 UserList 统一渲染绿灯
  const allSpeakingClids = new Set(speakingClids);
  if (state.connected && state.clid && selfTransmitting && !state.inputMuted) {
    allSpeakingClids.add(state.clid);
  }

  return {
    state,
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
    speakingClids: allSpeakingClids,
    speakerVolumes,
    captureActive,
    activeDeviceLabel,
    webCodecsSupported: isWebCodecsOpusSupported(),
    join,
    leave,
    moveChannel,
    toggleInputMute,
    toggleOutputMute,
    setAudioMode,
    setInputDevice,
    setOutputDevice,
    setActivationMode,
    setVoxThreshold,
    setBrowserProcessing,
    setPttActive,
    setSpeakerVolume,
    refreshDevices,
    setPersonalHandlers,
  };
}
