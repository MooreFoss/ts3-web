import { useState, useEffect, useCallback } from "react";
import { toast } from "sonner";
import type { HistoryItem, LibraryItem, MusicState, PlayMode } from "@shared/types";
import * as api from "@/lib/api";

const INITIAL_MUSIC_STATE: MusicState = {
  botConnected: false,
  botNickname: "🎵 音乐电台",
  status: "idle",
  currentTrack: null,
  position: 0,
  duration: 0,
  volume: 50,
  playMode: "order",
  queue: [],
  liveStream: { active: false, muted: false },
  sfx: { active: false },
  loudnessNormalization: true,
  updatedAt: 0,
};

export function useMusic(enabled: boolean) {
  const [state, setState] = useState<MusicState>(INITIAL_MUSIC_STATE);
  const [library, setLibrary] = useState<LibraryItem[]>([]);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [displayPos, setDisplayPos] = useState(0);

  const refreshState = useCallback(async () => {
    try {
      const s = await api.fetchMusicState();
      setState(s);
      setDisplayPos(s.position);
    } catch {
      // ignore initial failure
    }
  }, []);

  const refreshLibrary = useCallback(async () => {
    try {
      setLibrary(await api.fetchLibrary());
    } catch {
      // ignore
    }
  }, []);

  const refreshHistory = useCallback(async () => {
    try {
      setHistory(await api.fetchHistory());
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    refreshState();
    refreshLibrary();
    refreshHistory();
  }, [enabled, refreshState, refreshLibrary, refreshHistory]);

  // 收到 SSE 状态推送时同步并校准进度条
  const applyState = useCallback((next: MusicState) => {
    setState(next);
    setDisplayPos(next.position);
  }, []);

  // 播放中本地每秒平滑递增进度，减少服务端高频广播
  useEffect(() => {
    if (state.status !== "playing" || state.sfx.active) return;
    const timer = setInterval(() => {
      setDisplayPos((p) => {
        const next = p + 1;
        return state.duration > 0 ? Math.min(next, state.duration) : next;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [state.status, state.duration, state.sfx.active]);

  const runControl = useCallback(
    async (
      action:
        | "pause"
        | "resume"
        | "stop"
        | "skip"
        | "seek"
        | "volume"
        | "mode"
        | "move"
        | "loudnorm",
      value?: string | number | boolean | PlayMode,
      successMsg?: string
    ) => {
      try {
        const next = await api.musicControl(action, value);
        applyState(next);
        if (successMsg) toast.success(successMsg);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "操作失败");
      }
    },
    [applyState]
  );

  const playSfx = useCallback(
    async (item: LibraryItem) => {
      try {
        const next = await api.playSfxApi(item.id);
        applyState(next);
        toast.success(`💥 插播音效：${item.title}`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "音效播放失败");
      }
    },
    [applyState]
  );

  return {
    state,
    displayPos,
    library,
    history,
    setLibrary,
    setHistory,
    applyState,
    refreshState,
    refreshLibrary,
    refreshHistory,
    runControl,
    playSfx,
  };
}
