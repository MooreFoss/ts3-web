import { useState, useCallback, useEffect } from "react";
import { ListMusic, MessageSquare, Mic, Settings, Sparkles } from "lucide-react";
import { toast } from "sonner";
import type { ClientInfo } from "@shared/types";
import * as api from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";
import { useChatMessages, useNotification, useTS3Data } from "@/hooks/use-ts3";
import { useMusic } from "@/hooks/use-music";
import LoginGate from "@/components/LoginGate";
import Header from "@/components/Header";
import UserList from "@/components/UserList";
import UserDetail from "@/components/UserDetail";
import MessagePanel from "@/components/MessagePanel";
import MusicPlayerBar from "@/components/MusicPlayerBar";
import MusicQueueTab from "@/components/MusicQueueTab";
import SoundboardTab from "@/components/SoundboardTab";
import VoiceMeeterTab from "@/components/VoiceMeeterTab";
import MusicSettingsTab from "@/components/MusicSettingsTab";

type ActiveTab = "queue" | "soundboard" | "voicemeeter" | "messages" | "settings";

export default function App() {
  const auth = useAuth();
  const notify = useNotification();
  const ts3 = useTS3Data(auth.authenticated, notify.enabled);
  const chat = useChatMessages();
  const music = useMusic(auth.authenticated);

  const [activeTab, setActiveTab] = useState<ActiveTab>("queue");
  const [selectedClient, setSelectedClient] = useState<ClientInfo | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [showDetail, setShowDetail] = useState(false);
  const [pokeMessage, setPokeMessage] = useState("");
  const [messageInput, setMessageInput] = useState("");
  const [messageTarget, setMessageTarget] = useState("server");
  const [sendingMessage, setSendingMessage] = useState(false);

  // 将 SSE 事件分发给聊天日志、音乐状态和本地曲库
  useEffect(() => {
    ts3.setSSEHandlers({
      onChatEvent: (type, data) => {
        if (type === "clientconnect") {
          chat.addSystem(`${data.nickname} 上线了`);
        } else if (type === "clientdisconnect") {
          chat.addSystem(`${data.nickname || "未知用户"} 下线了`);
        } else if (type === "textmessage") {
          chat.addIncoming(
            data.invoker,
            data.msg,
            data.targetmode as "private" | "server" | "channel"
          );
        }
      },
      onMusicState: music.applyState,
      onMusicLibrary: music.setLibrary,
      onMusicHistory: music.setHistory,
    });
  }, [ts3, chat, music.applyState, music.setLibrary, music.setHistory]);

  const viewDetail = useCallback(async (clid: string) => {
    setDetailLoading(true);
    setShowDetail(true);
    try {
      setSelectedClient(await api.fetchClientDetail(clid));
    } catch {
      setSelectedClient(null);
    } finally {
      setDetailLoading(false);
    }
  }, []);

  const handlePoke = useCallback(
    async (clid: string, nickname: string) => {
      try {
        await api.pokeClient(clid, pokeMessage || undefined);
        toast.success(`已戳 ${nickname}`);
        chat.addSystem(`已戳 ${nickname}${pokeMessage ? `: ${pokeMessage}` : ""}`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "戳一戳失败");
      }
    },
    [chat, pokeMessage]
  );

  const handleSummonBot = useCallback(
    (channelId: string, channelName: string) => {
      music.runControl("move", channelId, `音乐 Bot 已前往「${channelName}」`);
    },
    [music]
  );

  const handleSendMessage = useCallback(async () => {
    if (!messageInput.trim()) return;
    setSendingMessage(true);
    const isServer = messageTarget === "server";
    try {
      await api.sendMessage({
        clid: isServer ? undefined : messageTarget,
        message: messageInput.trim(),
        server: isServer,
      });
      const targetName = isServer
        ? "服务器"
        : ts3.clients.find((c) => c.clid === messageTarget)?.nickname || messageTarget;
      chat.addOutgoing(
        `→ ${targetName}: ${messageInput.trim()}`,
        isServer ? "server" : "private"
      );
      setMessageInput("");
    } catch {
      toast.error("消息发送失败");
    } finally {
      setSendingMessage(false);
    }
  }, [messageInput, messageTarget, ts3.clients, chat]);

  const focusMessageInput = useCallback((clid: string) => {
    setActiveTab("messages");
    setMessageTarget(clid);
    setTimeout(() => document.getElementById("messageInput")?.focus(), 50);
  }, []);

  if (auth.loading) {
    return (
      <div className="min-h-screen bg-slate-950 flex items-center justify-center">
        <div className="w-8 h-8 border-2 border-blue-400/30 border-t-blue-400 rounded-full animate-spin" />
      </div>
    );
  }

  if (!auth.authenticated) {
    return <LoginGate onLogin={auth.signIn} />;
  }

  const tabs: Array<{
    id: ActiveTab;
    label: string;
    icon: React.ReactNode;
    badge?: number | string;
  }> = [
    {
      id: "queue",
      label: "点歌与队列",
      icon: <ListMusic className="w-4 h-4" />,
      badge: music.state.queue.length || undefined,
    },
    {
      id: "soundboard",
      label: "曲库与音效板",
      icon: <Sparkles className="w-4 h-4" />,
      badge: music.library.length || undefined,
    },
    {
      id: "voicemeeter",
      label: "VoiceMeeter 推流",
      icon: <Mic className="w-4 h-4" />,
      badge: music.state.liveStream.active ? "LIVE" : undefined,
    },
    {
      id: "messages",
      label: "消息面板",
      icon: <MessageSquare className="w-4 h-4" />,
      badge: chat.messages.length || undefined,
    },
    {
      id: "settings",
      label: "音源设置",
      icon: <Settings className="w-4 h-4" />,
    },
  ];

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-950 via-blue-950 to-slate-950 text-white">
      <Header
        hasTs3Error={Boolean(ts3.error)}
        botConnected={music.state.botConnected}
        isLive={music.state.status === "live"}
        notifyEnabled={notify.enabled}
        authEnabled={auth.authEnabled}
        onToggleNotify={notify.toggle}
        onLogout={auth.signOut}
      />

      <main className="max-w-7xl mx-auto px-4 sm:px-6 py-5">
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 items-start">
          {/* 左侧：在线用户与一键召唤音乐 Bot */}
          <div className="lg:col-span-1">
            <UserList
              clients={ts3.clients}
              loading={ts3.loading}
              error={ts3.error}
              pokeMessage={pokeMessage}
              botChannelId={music.state.botChannelId}
              getChannelName={ts3.getChannelName}
              onViewDetail={viewDetail}
              onPoke={handlePoke}
              onSummonBot={handleSummonBot}
              onPokeMessageChange={setPokeMessage}
              onRefresh={ts3.refreshClients}
            />
          </div>

          {/* 右侧：常驻音乐播控 + 详情 + 5 Tab 主工作区 */}
          <div className="lg:col-span-2 flex flex-col gap-5">
            <MusicPlayerBar
              state={music.state}
              displayPos={music.displayPos}
              channels={ts3.channels}
              getChannelName={ts3.getChannelName}
              onControl={music.runControl}
            />

            {showDetail && (
              <UserDetail
                client={selectedClient}
                loading={detailLoading}
                getChannelName={ts3.getChannelName}
                onClose={() => {
                  setShowDetail(false);
                  setSelectedClient(null);
                }}
                onPoke={handlePoke}
                onSendMessage={focusMessageInput}
                onSummonBot={handleSummonBot}
              />
            )}

            <div className="bg-white/5 backdrop-blur-sm rounded-2xl border border-white/10 relative z-10">
              {/* 顶部 Tab 切换栏 */}
              <div className="flex items-center gap-1 p-2 border-b border-white/10 overflow-x-auto scrollbar-thin bg-black/15 rounded-t-2xl">
                {tabs.map((tab) => {
                  const active = activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      onClick={() => setActiveTab(tab.id)}
                      className={`px-3 py-2 rounded-xl text-xs font-medium transition-all flex items-center gap-1.5 shrink-0 ${
                        active
                          ? "bg-white/12 text-white border border-white/15 shadow-sm"
                          : "text-slate-400 hover:text-white hover:bg-white/5 border border-transparent"
                      }`}
                    >
                      {tab.icon}
                      {tab.label}
                      {tab.badge !== undefined && (
                        <span
                          className={`text-[10px] px-1.5 py-0.5 rounded-full ${
                            tab.badge === "LIVE"
                              ? "bg-rose-500/30 text-rose-200 animate-pulse"
                              : "bg-white/10 text-slate-300"
                          }`}
                        >
                          {tab.badge}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              {/* Tab 内容区 */}
              {activeTab === "queue" && (
                <MusicQueueTab
                  state={music.state}
                  history={music.history}
                  onStateChange={music.applyState}
                  onHistoryChange={music.setHistory}
                />
              )}
              {activeTab === "soundboard" && (
                <SoundboardTab
                  library={music.library}
                  musicState={music.state}
                  onRefreshLibrary={music.refreshLibrary}
                  onStateChange={music.applyState}
                  onPlaySfx={music.playSfx}
                />
              )}
              {activeTab === "voicemeeter" && <VoiceMeeterTab musicState={music.state} />}
              {activeTab === "messages" && (
                <MessagePanel
                  messages={chat.messages}
                  clients={ts3.clients}
                  messageInput={messageInput}
                  messageTarget={messageTarget}
                  sendingMessage={sendingMessage}
                  onInputChange={setMessageInput}
                  onTargetChange={setMessageTarget}
                  onSend={handleSendMessage}
                  onClear={chat.clearMessages}
                />
              )}
              {activeTab === "settings" && <MusicSettingsTab />}
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
