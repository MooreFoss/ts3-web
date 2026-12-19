import { useState, useEffect, useCallback, useRef } from "react";
import { toast } from "sonner";
import type {
  ChannelInfo,
  ChatMessage,
  ClientInfo,
  HistoryItem,
  LibraryItem,
  MusicState,
  RecapLiveStatus,
} from "@shared/types";
import * as api from "@/lib/api";

export interface SSEHandlers {
  onChatEvent?: (type: string, data: Record<string, string>) => void;
  onMusicState?: (state: MusicState) => void;
  onMusicLibrary?: (items: LibraryItem[]) => void;
  onMusicHistory?: (items: HistoryItem[]) => void;
  onRecapStatus?: (status: RecapLiveStatus) => void;
  onRecapUpdated?: (payload: {
    sessionId?: string;
    deletedSessionId?: string;
    dayKey?: string;
    aiStatus?: string;
    aiProgress?: number;
    aiStage?: string;
    aiError?: string;
  }) => void;
}

export function useTS3Data(enabled: boolean, notifyEnabled: boolean) {
  const [clients, setClients] = useState<ClientInfo[]>([]);
  const [channels, setChannels] = useState<ChannelInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const handlersRef = useRef<SSEHandlers>({});

  const refreshClients = useCallback(async () => {
    try {
      const data = await api.fetchClients();
      setClients(data);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshChannels = useCallback(async () => {
    try {
      setChannels(await api.fetchChannels());
    } catch {
      // 忽略单次频道刷新错误
    }
  }, []);

  const setSSEHandlers = useCallback((handlers: SSEHandlers) => {
    handlersRef.current = handlers;
  }, []);

  useEffect(() => {
    if (!enabled) return;

    refreshClients();
    refreshChannels();

    const es = api.createEventSource();

    es.addEventListener("clientconnect", (e) => {
      const data = JSON.parse(e.data);
      refreshClients();
      handlersRef.current.onChatEvent?.("clientconnect", data);
      if (notifyEnabled && "Notification" in window && Notification.permission === "granted") {
        new Notification("TeamSpeak 3 - 用户上线", { body: `${data.nickname} 已连接到服务器` });
      }
    });

    es.addEventListener("clientdisconnect", (e) => {
      const data = JSON.parse(e.data);
      refreshClients();
      handlersRef.current.onChatEvent?.("clientdisconnect", data);
      if (notifyEnabled && "Notification" in window && Notification.permission === "granted") {
        new Notification("TeamSpeak 3 - 用户下线", {
          body: `${data.nickname || "未知用户"} 已离开服务器`,
        });
      }
    });

    es.addEventListener("textmessage", (e) => {
      const data = JSON.parse(e.data);
      handlersRef.current.onChatEvent?.("textmessage", data);
    });

    es.addEventListener("clientmoved", () => {
      refreshClients();
    });

    es.addEventListener("music_state", (e) => {
      try {
        const state = JSON.parse(e.data) as MusicState;
        handlersRef.current.onMusicState?.(state);
      } catch {
        // ignore
      }
    });

    es.addEventListener("music_library", (e) => {
      try {
        const items = JSON.parse(e.data) as LibraryItem[];
        handlersRef.current.onMusicLibrary?.(items);
      } catch {
        // ignore
      }
    });

    es.addEventListener("music_history", (e) => {
      try {
        const items = JSON.parse(e.data) as HistoryItem[];
        handlersRef.current.onMusicHistory?.(items);
      } catch {
        // ignore
      }
    });

    es.addEventListener("music_notice", (e) => {
      try {
        const data = JSON.parse(e.data) as { level?: string; message?: string };
        if (data.message) {
          if (data.level === "error") toast.error(data.message);
          else toast.info(data.message);
        }
      } catch {
        // ignore
      }
    });

    es.addEventListener("recap_status", (e) => {
      try {
        const status = JSON.parse(e.data) as RecapLiveStatus;
        handlersRef.current.onRecapStatus?.(status);
      } catch {
        // ignore
      }
    });

    es.addEventListener("recap_updated", (e) => {
      try {
        const payload = JSON.parse(e.data) as Record<string, unknown>;
        handlersRef.current.onRecapUpdated?.(payload as never);
      } catch {
        // ignore
      }
    });

    const interval = setInterval(refreshClients, 10000);

    return () => {
      es.close();
      clearInterval(interval);
    };
  }, [enabled, notifyEnabled, refreshClients, refreshChannels]);

  const getChannelName = useCallback(
    (cid: string) => channels.find((ch) => ch.cid === cid)?.name || `频道 ${cid}`,
    [channels]
  );

  return { clients, channels, loading, error, refreshClients, getChannelName, setSSEHandlers };
}

export function useChatMessages() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const idRef = useRef(0);

  const addMessage = useCallback(
    (type: ChatMessage["type"], from: string, text: string, channel?: ChatMessage["channel"]) => {
      setMessages((prev) => [
        ...prev.slice(-199),
        { id: ++idRef.current, type, from, text, time: new Date().toLocaleTimeString(), channel },
      ]);
    },
    []
  );

  const addSystem = useCallback((text: string) => addMessage("system", "系统", text), [addMessage]);
  const addIncoming = useCallback(
    (from: string, text: string, channel?: ChatMessage["channel"]) =>
      addMessage("incoming", from, text, channel),
    [addMessage]
  );
  const addOutgoing = useCallback(
    (text: string, channel?: ChatMessage["channel"]) =>
      addMessage("outgoing", "我", text, channel),
    [addMessage]
  );
  const clearMessages = useCallback(() => setMessages([]), []);

  return { messages, addSystem, addIncoming, addOutgoing, clearMessages };
}

export function useNotification() {
  const [enabled, setEnabled] = useState(false);

  const toggle = useCallback(() => {
    if (!enabled) {
      if ("Notification" in window) {
        Notification.requestPermission().then((perm) => {
          if (perm === "granted") setEnabled(true);
          else toast.error("浏览器未授予通知权限");
        });
      }
    } else {
      setEnabled(false);
    }
  }, [enabled]);

  return { enabled, toggle };
}
