import { useState, useEffect, useCallback, useRef } from "react";
import { toast } from "sonner";
import type {
  DailyRecapReport,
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

export function useRecap(enabled: boolean) {
  const [status, setStatus] = useState<RecapLiveStatus>(INITIAL_STATUS);
  const [sessions, setSessions] = useState<RecapSessionListItem[]>([]);
  const [dailyReports, setDailyReports] = useState<DailyRecapReport[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<RecapSessionDetail | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [generatingDay, setGeneratingDay] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;

  const refreshList = useCallback(async () => {
    setLoadingList(true);
    try {
      const [st, list] = await Promise.all([
        api.fetchRecapStatus(),
        api.fetchRecapSessions(),
      ]);
      setStatus(st);
      setSessions(list.sessions);
      setDailyReports(list.dailyReports);
      if (!selectedIdRef.current && list.sessions.length > 0) {
        setSelectedId(list.sessions[0].id);
      }
    } catch {
      // 忽略初次刷新错误
    } finally {
      setLoadingList(false);
    }
  }, []);

  const loadDetail = useCallback(async (id: string) => {
    setLoadingDetail(true);
    try {
      const d = await api.fetchRecapSessionDetail(id);
      setDetail(d);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "加载场次详情失败");
    } finally {
      setLoadingDetail(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    refreshList();
  }, [enabled, refreshList]);

  useEffect(() => {
    if (!enabled || !selectedId) {
      setDetail(null);
      return;
    }
    loadDetail(selectedId);
  }, [enabled, selectedId, loadDetail]);

  // 录制中前端本地每秒递增计时，防止偶发网络抖动造成秒表卡顿
  useEffect(() => {
    if (!status.recording || !status.startedAt) return;
    const timer = window.setInterval(() => {
      setStatus((prev) =>
        prev.recording && prev.startedAt
          ? { ...prev, elapsedSec: Math.max(0, Math.floor((Date.now() - prev.startedAt) / 1000)) }
          : prev
      );
    }, 1000);
    return () => window.clearInterval(timer);
  }, [status.recording, status.startedAt]);

  const applyLiveStatus = useCallback((next: RecapLiveStatus) => {
    setStatus(next);
  }, []);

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
      // 快速更新当前进度，避免整表抖动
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
    [refreshList, loadDetail]
  );

  const startRecording = useCallback(async (channelId?: string) => {
    try {
      const next = await api.startRecapRecording({ channelId });
      setStatus(next);
      toast.success(`已开启录制：${next.channelName || "当前频道"}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "开启录制失败");
    }
  }, []);

  const stopRecording = useCallback(async () => {
    try {
      const res = await api.stopRecapRecording();
      setStatus(res.status);
      setSelectedId(res.session.id);
      setDetail(res.session);
      await refreshList();
      toast.success("已停止录制，完整录音与声学统计已保存（可随时点击 AI 生成战报）");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "停止录制失败");
    }
  }, [refreshList]);

  const triggerAnalyze = useCallback(async (id: string, options?: { forceRestart?: boolean }) => {
    try {
      const res = await api.analyzeRecapSessionApi(id, options);
      setDetail(res.session);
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

  const createCustomHighlight = useCallback(
    async (
      sessionId: string,
      payload: {
        startSec: number;
        endSec: number;
        title: string;
        reason?: string;
        category?: "funny" | "rage" | "quote" | "chaos" | "moment";
      }
    ) => {
      try {
        const res = await api.createCustomHighlightApi(sessionId, payload);
        setDetail((prev) => (prev?.id === sessionId ? res.session : prev));
        setSessions((prev) =>
          prev.map((s) =>
            s.id === sessionId ? { ...s, highlightCount: res.session.highlights.length } : s
          )
        );
        toast.success(`已剪辑高光：「${res.highlight.title}」`);
        return true;
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "自定义剪辑失败");
        return false;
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
    []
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
