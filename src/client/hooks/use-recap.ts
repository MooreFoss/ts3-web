import { useState, useEffect, useCallback, useRef } from "react";
import { toast } from "sonner";
import type {
  DailyRecapReport,
  RecapHighlightCategory,
  RecapLiveStatus,
  RecapSessionDetail,
  RecapSessionListItem,
} from "@shared/types";
import * as api from "@/lib/api";

const INITIAL_STATUS: RecapLiveStatus = {
  recording: false,
  starting: false,
  stopping: false,
  sessionId: null,
  channelId: null,
  channelName: null,
  botNickname: "🎙 AI记录员",
  startedAt: null,
  startedBy: null,
  elapsedSec: 0,
  activeSpeakers: [],
  utteranceCount: 0,
  currentDb: -90,
  peakDb: -90,
  aiConfigured: false,
  aiAudioModel: "gpt-6.3-astra",
  aiSummaryModel: "gpt-6.3-astra",
  error: null,
};

const STORAGE_SELECTED_KEY = "ts3web_recap_selected_id";

export function useRecap(enabled: boolean) {
  const [status, setStatus] = useState<RecapLiveStatus>(INITIAL_STATUS);
  const [sessions, setSessions] = useState<RecapSessionListItem[]>([]);
  const [dailyReports, setDailyReports] = useState<DailyRecapReport[]>([]);
  const [selectedId, setSelectedIdState] = useState<string | null>(() => {
    try {
      return localStorage.getItem(STORAGE_SELECTED_KEY);
    } catch {
      return null;
    }
  });
  const [detail, setDetail] = useState<RecapSessionDetail | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [generatingDay, setGeneratingDay] = useState<string | null>(null);

  const selectedIdRef = useRef<string | null>(selectedId);
  selectedIdRef.current = selectedId;
  /** 递增请求序号：彻底杜绝快速切换场次时慢请求后返回覆盖当前详情的竞态错位 */
  const detailReqSeqRef = useRef(0);
  /** 录制秒表相对锚点（以服务端返回的 elapsedSec 为基准按本地相对差值递增，彻底免疫客户端与服务器时钟偏差导致的秒表回跳！） */
  const statusClockAnchorRef = useRef<{ baseElapsed: number; syncedAtMs: number }>({
    baseElapsed: 0,
    syncedAtMs: Date.now(),
  });

  const syncStatusFromServer = useCallback((next: RecapLiveStatus) => {
    statusClockAnchorRef.current = {
      baseElapsed: Math.max(0, Number(next.elapsedSec) || 0),
      syncedAtMs: Date.now(),
    };
    setStatus(next);
  }, []);

  const setSelectedId = useCallback((id: string | null) => {
    setSelectedIdState(id);
    try {
      if (id) localStorage.setItem(STORAGE_SELECTED_KEY, id);
      else localStorage.removeItem(STORAGE_SELECTED_KEY);
    } catch {
      // ignore
    }
  }, []);

  const refreshList = useCallback(async () => {
    setLoadingList(true);
    try {
      const [st, list] = await Promise.all([
        api.fetchRecapStatus(),
        api.fetchRecapSessions(),
      ]);
      syncStatusFromServer(st);
      setSessions(list.sessions);
      setDailyReports(list.dailyReports);

      const cur = selectedIdRef.current;
      if (list.sessions.length === 0) {
        if (cur) setSelectedId(null);
      } else if (!cur || !list.sessions.some((s) => s.id === cur)) {
        setSelectedId(list.sessions[0].id);
      }
    } catch {
      // 忽略初次或断线瞬态失败
    } finally {
      setLoadingList(false);
    }
  }, [setSelectedId, syncStatusFromServer]);

  const loadDetail = useCallback(async (id: string) => {
    const seq = ++detailReqSeqRef.current;
    setLoadingDetail(true);
    try {
      const d = await api.fetchRecapSessionDetail(id);
      // 仅当仍然是最新请求且依然选中该场次时才写入，防竞态覆盖
      if (seq !== detailReqSeqRef.current || selectedIdRef.current !== id) return;
      setDetail(d);
    } catch (err) {
      if (seq !== detailReqSeqRef.current) return;
      toast.error(err instanceof Error ? err.message : "加载场次详情失败");
    } finally {
      if (seq === detailReqSeqRef.current) {
        setLoadingDetail(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    refreshList();
  }, [enabled, refreshList]);

  useEffect(() => {
    if (!enabled || !selectedId) {
      detailReqSeqRef.current += 1;
      setDetail(null);
      return;
    }
    loadDetail(selectedId);
  }, [enabled, selectedId, loadDetail]);

  // 标签页切回可见或网络恢复时自动补拉最新状态与详情（防止后台休眠期间漏掉 SSE）
  useEffect(() => {
    if (!enabled) return;
    const handleSync = () => {
      if (document.visibilityState === "visible") {
        refreshList();
        if (selectedIdRef.current) {
          loadDetail(selectedIdRef.current);
        }
      }
    };
    document.addEventListener("visibilitychange", handleSync);
    window.addEventListener("online", handleSync);
    return () => {
      document.removeEventListener("visibilitychange", handleSync);
      window.removeEventListener("online", handleSync);
    };
  }, [enabled, refreshList, loadDetail]);

  // 仅当存在进行中的 AI 分析场次时，每 10 秒低频同步一次状态（防前台 SSE 静默断开漏掉 done 事件）
  const hasAnalyzingSession =
    detail?.aiStatus === "analyzing" || sessions.some((s) => s.aiStatus === "analyzing");
  useEffect(() => {
    if (!enabled || !hasAnalyzingSession) return;
    const timer = window.setInterval(() => {
      refreshList();
      if (selectedIdRef.current) {
        loadDetail(selectedIdRef.current);
      }
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [enabled, hasAnalyzingSession, refreshList, loadDetail]);

  // 录制中前端本地每秒相对递增计时（完全不依赖客户端与服务端时钟对齐）
  useEffect(() => {
    if (!status.recording) return;
    const timer = window.setInterval(() => {
      const anchor = statusClockAnchorRef.current;
      const deltaSec = Math.max(0, Math.floor((Date.now() - anchor.syncedAtMs) / 1000));
      const nextElapsed = anchor.baseElapsed + deltaSec;
      setStatus((prev) =>
        prev.recording && prev.elapsedSec !== nextElapsed
          ? { ...prev, elapsedSec: nextElapsed }
          : prev
      );
    }, 1000);
    return () => window.clearInterval(timer);
  }, [status.recording]);

  const applyLiveStatus = useCallback(
    (next: RecapLiveStatus) => {
      syncStatusFromServer(next);
    },
    [syncStatusFromServer]
  );

  const handleRecapUpdated = useCallback(
    (payload: {
      sessionId?: string;
      deletedSessionId?: string;
      dayKey?: string;
      aiStatus?: string;
      aiProgress?: number;
      aiStage?: string;
      aiError?: string;
    }) => {
      if (payload.sessionId && payload.aiStatus === "analyzing") {
        setSessions((prev) =>
          prev.map((s) =>
            s.id === payload.sessionId
              ? {
                  ...s,
                  aiStatus: "analyzing",
                  aiProgress: payload.aiProgress ?? s.aiProgress,
                  aiStage: payload.aiStage ?? s.aiStage,
                }
              : s
          )
        );
        setDetail((prev) =>
          prev && prev.id === payload.sessionId
            ? {
                ...prev,
                aiStatus: "analyzing",
                aiProgress: payload.aiProgress ?? prev.aiProgress,
                aiStage: payload.aiStage ?? prev.aiStage,
              }
            : prev
        );
        return;
      }

      if (payload.aiStatus === "done" && payload.sessionId) {
        toast.success("AI 开黑战报与高光剪辑已生成！");
      } else if (payload.aiStatus === "error" && payload.aiError) {
        toast.error(`AI 分析失败：${payload.aiError}`);
      }

      refreshList();
      if (payload.deletedSessionId && selectedIdRef.current === payload.deletedSessionId) {
        setSelectedId(null);
        setDetail(null);
      } else if (payload.sessionId && selectedIdRef.current === payload.sessionId) {
        loadDetail(payload.sessionId);
      }
    },
    [refreshList, loadDetail, setSelectedId]
  );

  const startRecording = useCallback(
    async (channelId?: string, liveAi?: boolean) => {
      try {
        const next = await api.startRecapRecording({ channelId, liveAi });
        syncStatusFromServer(next);
        toast.success(
          `已开启录制：${next.channelName || "当前频道"}${next.liveAiEnabled ? "（已启用随录随处理）" : ""}`
        );
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "开启录制失败");
      }
    },
    [syncStatusFromServer]
  );

  const stopRecording = useCallback(async (): Promise<RecapSessionDetail | null> => {
    try {
      const res = await api.stopRecapRecording();
      syncStatusFromServer(res.status);
      detailReqSeqRef.current += 1;
      setSelectedId(res.session.id);
      setDetail(res.session);
      await refreshList();
      toast.success(
        res.session.aiStatus === "analyzing"
          ? "已停止录制，正在自动收尾尾批并生成 AI 战报..."
          : "已停止录制，完整录音与声学统计已保存（可随时点击生成 AI 战报）"
      );
      return res.session;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "停止录制失败");
      return null;
    }
  }, [refreshList, setSelectedId, syncStatusFromServer]);

  const toggleLiveAiPause = useCallback(
    async (paused: boolean) => {
      try {
        const next = await api.toggleRecapLiveAiPauseApi(paused);
        syncStatusFromServer(next);
        toast.info(
          paused
            ? "已暂停派发新的随录听音批次（继续录音，已完成缓存保留）"
            : "已恢复随录随处理后台听音"
        );
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "切换随录分析状态失败");
      }
    },
    [syncStatusFromServer]
  );

  const cancelAnalyze = useCallback(async (id: string) => {
    try {
      await api.cancelRecapAnalyzeApi(id);
      toast.info("已发送停止信号，正在保留已完成断点缓存...");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "停止分析失败");
    }
  }, []);

  const triggerAnalyze = useCallback(async (id: string, options?: { forceRestart?: boolean }) => {
    try {
      const res = await api.analyzeRecapSessionApi(id, options);
      if (selectedIdRef.current === id) setDetail(res.session);
      setSessions((prev) =>
        prev.map((s) =>
          s.id === id
            ? { ...s, aiStatus: "analyzing", aiProgress: 5, aiStage: res.session.aiStage }
            : s
        )
      );
      toast.info(
        options?.forceRestart
          ? "已清空缓存，正在重新听音分析..."
          : "已启动原声多模态分析与高光剪辑，请稍候..."
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "启动 AI 分析失败");
    }
  }, []);

  const toggleStar = useCallback(async (id: string, nextStarred: boolean) => {
    try {
      const updated = await api.patchRecapSessionApi(id, { starred: nextStarred });
      setDetail((prev) => (prev?.id === id ? updated : prev));
      setSessions((prev) => prev.map((s) => (s.id === id ? { ...s, starred: nextStarred } : s)));
      toast.success(nextStarred ? "已星标锁定（完整录音永久保留）" : "已取消星标锁定");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新失败");
    }
  }, []);

  const renameSession = useCallback(async (id: string, title: string) => {
    try {
      const updated = await api.patchRecapSessionApi(id, { title });
      setDetail((prev) => (prev?.id === id ? updated : prev));
      setSessions((prev) => prev.map((s) => (s.id === id ? { ...s, title: updated.title } : s)));
      toast.success("已更新场次名称");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "重命名失败");
    }
  }, []);

  const removeSession = useCallback(
    async (id: string) => {
      try {
        await api.deleteRecapSessionApi(id);
        setSessions((prev) => {
          const rest = prev.filter((s) => s.id !== id);
          if (selectedIdRef.current === id) {
            setSelectedId(rest[0]?.id ?? null);
          }
          return rest;
        });
        toast.success("已删除该录制场次与音频");
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "删除失败");
      }
    },
    [setSelectedId]
  );

  const importHighlightToSfx = useCallback(async (sessionId: string, highlightId: string) => {
    try {
      const res = await api.importHighlightToSfxApi(sessionId, highlightId);
      setDetail((prev) => (prev?.id === sessionId ? res.session : prev));
      toast.success(`已存入音效板：「${res.item.title}」，随时可在 TS3 频道播放！`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "导入音效板失败");
    }
  }, []);

  const createCustomHighlight = useCallback(
    async (
      sessionId: string,
      payload: {
        startSec: number;
        endSec: number;
        title: string;
        reason?: string;
        category?: RecapHighlightCategory;
        padSec?: number;
      }
    ): Promise<RecapSessionDetail["highlights"][number] | null> => {
      try {
        const res = await api.createCustomHighlightApi(sessionId, payload);
        setDetail((prev) => (prev?.id === sessionId ? res.session : prev));
        setSessions((prev) =>
          prev.map((s) =>
            s.id === sessionId ? { ...s, highlightCount: res.session.highlights.length } : s
          )
        );
        toast.success(`已剪辑高光：「${res.highlight.title}」`);
        return res.highlight;
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "自定义剪辑失败");
        return null;
      }
    },
    []
  );

  const deleteHighlight = useCallback(async (sessionId: string, highlightId: string) => {
    try {
      const updated = await api.deleteHighlightApi(sessionId, highlightId);
      setDetail((prev) => (prev?.id === sessionId ? updated : prev));
      setSessions((prev) =>
        prev.map((s) =>
          s.id === sessionId ? { ...s, highlightCount: updated.highlights.length } : s
        )
      );
      toast.success("已删除该高光片段");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除高光失败");
    }
  }, []);

  const generateDaily = useCallback(
    async (dayKey: string): Promise<DailyRecapReport | null> => {
      setGeneratingDay(dayKey);
      try {
        const report = await api.generateDailyRecapApi(dayKey);
        await refreshList();
        toast.success(`${dayKey} 当日合并开黑总战报已生成！`);
        return report;
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "生成当日总战报失败");
        return null;
      } finally {
        setGeneratingDay(null);
      }
    },
    [refreshList]
  );

  return {
    status,
    sessions,
    dailyReports,
    selectedId,
    setSelectedId,
    detail,
    loadingList,
    loadingDetail,
    generatingDay,
    refreshList,
    applyLiveStatus,
    handleRecapUpdated,
    startRecording,
    stopRecording,
    toggleLiveAiPause,
    cancelAnalyze,
    triggerAnalyze,
    toggleStar,
    renameSession,
    removeSession,
    importHighlightToSfx,
    createCustomHighlight,
    deleteHighlight,
    generateDaily,
  };
}
