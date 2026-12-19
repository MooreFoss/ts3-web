import { useState, useCallback, useEffect, useRef } from "react";
import { AudioLines, ListMusic, MessageSquare, PanelLeftClose, PanelLeftOpen, Settings, Sparkles } from "lucide-react";
import { toast } from "sonner";
import type { ClientInfo } from "@shared/types";
import * as api from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";
import { useChatMessages, useNotification, useTS3Data } from "@/hooks/use-ts3";
import { useMusic } from "@/hooks/use-music";
import { useVoice } from "@/hooks/use-voice";
import { useRecap } from "@/hooks/use-recap";
import LoginGate from "@/components/LoginGate";
import AccountModal from "@/components/AccountModal";
import Header from "@/components/Header";
import VoiceChatBar from "@/components/VoiceChatBar";
import UserList from "@/components/UserList";
import UserDetail from "@/components/UserDetail";
import MessagePanel from "@/components/MessagePanel";
import MusicPlayerBar from "@/components/MusicPlayerBar";
import MusicQueueTab from "@/components/MusicQueueTab";
import SoundboardTab from "@/components/SoundboardTab";
import RecapTab from "@/components/RecapTab";
import MusicSettingsTab from "@/components/MusicSettingsTab";

type ActiveTab = "queue" | "soundboard" | "recap" | "messages" | "settings";

export default function App() {
  const auth = useAuth();
  const notify = useNotification();
  const ts3 = useTS3Data(auth.authenticated, notify.enabled);
  const chat = useChatMessages();
  const music = useMusic(auth.authenticated);
  const voice = useVoice(auth.authenticated);
  const recap = useRecap(auth.authenticated);

  const [activeTab, setActiveTab] = useState<ActiveTab>("queue");
  const [recapShowSidebar, setRecapShowSidebar] = useState(false);
  const [selectedClient, setSelectedClient] = useState<ClientInfo | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [showDetail, setShowDetail] = useState(false);
  const [showAccountModal, setShowAccountModal] = useState(false);
  const [pokeMessage, setPokeMessage] = useState("");
  const [messageInput, setMessageInput] = useState("");
  const [messageTarget, setMessageTarget] = useState("channel");
  const [sendingMessage, setSendingMessage] = useState(false);

  // 用于去重：已加入个人 TS3 连接时，相同频道/服务器消息可能同时经由 SSE 和个人连接到达
  const recentMsgKeysRef = useRef<Map<string, number>>(new Map());
  const shouldAcceptIncoming = useCallback(
    (invoker: string, msg: string, targetmode: string) => {
      const now = Date.now();
      const key = `${targetmode}|${invoker}|${msg}`;
      const last = recentMsgKeysRef.current.get(key);
      if (last && now - last < 1500) return false;
      recentMsgKeysRef.current.set(key, now);
      if (recentMsgKeysRef.current.size > 60) {
        for (const [k, ts] of recentMsgKeysRef.current) {
          if (now - ts > 5000) recentMsgKeysRef.current.delete(k);
        }
      }
      return true;
    },
    []
  );

  // 将个人 TS3 连接收到的专属私聊 / 频道消息 / 戳一戳分发至消息面板
  useEffect(() => {
    voice.setPersonalHandlers({
      onIncomingText: (ev) => {
        if (!shouldAcceptIncoming(ev.invoker, ev.msg, ev.targetmode)) return;
        chat.addIncoming(ev.invoker, ev.msg, ev.targetmode);
        if (ev.targetmode === "private") {
          toast.info(`收到 ${ev.invoker} 的私聊：${ev.msg}`);
        }
      },
      onIncomingPoke: (ev) => {
        chat.addSystem(
          `${ev.invoker} 戳了你${ev.message ? `: ${ev.message}` : ""}`
        );
      },
      onClientsRefresh: () => {
        setTimeout(() => ts3.refreshClients(), 350);
      },
    });
  }, [voice, chat, ts3, shouldAcceptIncoming]);

  // 将 SSE 事件分发给聊天日志、音乐状态和本地曲库
  useEffect(() => {
    ts3.setSSEHandlers({
      onChatEvent: (type, data) => {
        if (type === "clientconnect") {
          chat.addSystem(`${data.nickname} 上线了`);
        } else if (type === "clientdisconnect") {
          chat.addSystem(`${data.nickname || "未知用户"} 下线了`);
        } else if (type === "textmessage") {
          const mode = (data.targetmode as "private" | "server" | "channel") || "channel";
          // 已加入个人语音时，跳过自己刚发出的回环以及 SSE 上与个人私聊无关的 WebBot 私聊
          if (voice.state.connected && voice.state.nickname && data.invoker === voice.state.nickname) {
            return;
          }
          if (!shouldAcceptIncoming(data.invoker, data.msg, mode)) return;
          chat.addIncoming(data.invoker, data.msg, mode);
        }
      },
      onMusicState: music.applyState,
      onMusicLibrary: music.setLibrary,
      onMusicHistory: music.setHistory,
      onRecapStatus: recap.applyLiveStatus,
      onRecapUpdated: recap.handleRecapUpdated,
    });
  }, [
    ts3,
    chat,
    music.applyState,
    music.setLibrary,
    music.setHistory,
    recap.applyLiveStatus,
    recap.handleRecapUpdated,
    voice.state.connected,
    voice.state.nickname,
    shouldAcceptIncoming,
  ]);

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
        const res = await api.pokeClient(clid, pokeMessage || undefined);
        const byWho = res.identity === "user" && res.sender ? `（以 ${res.sender} 身份）` : "";
        toast.success(`已戳 ${nickname}${byWho}`);
        chat.addSystem(`已戳 ${nickname}${byWho}${pokeMessage ? `: ${pokeMessage}` : ""}`);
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

  const handleJoinOrMoveChannel = useCallback(
    (channelId: string) => {
      if (voice.state.connected) {
        voice.moveChannel(channelId);
      } else {
        voice.join({ channelId });
      }
    },
    [voice]
  );

  const handleSendMessage = useCallback(async () => {
    if (!messageInput.trim()) return;
    setSendingMessage(true);
    const text = messageInput.trim();
    const isServer = messageTarget === "server";
    const isChannel = messageTarget === "channel";
    const mode = isServer ? "server" : isChannel ? "channel" : "private";
    try {
      await api.sendMessage({
        clid: mode === "private" ? messageTarget : undefined,
        message: text,
        server: isServer,
        mode,
      });
      const targetName = isServer
        ? "服务器全局"
        : isChannel
        ? `频道 ${ts3.getChannelName(voice.state.channelId || "") || "当前"}`
        : ts3.clients.find((c) => c.clid === messageTarget)?.nickname || messageTarget;
      chat.addOutgoing(`→ ${targetName}: ${text}`, mode);
      setMessageInput("");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "消息发送失败");
    } finally {
      setSendingMessage(false);
    }
  }, [messageInput, messageTarget, ts3, voice.state.channelId, chat]);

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
    return (
      <LoginGate
        authEnabled={auth.authEnabled}
        mustChangePassword={auth.mustChangePassword}
        pendingUser={auth.user}
        onLogin={auth.signIn}
        onSetPassword={(newPassword) => auth.updatePassword({ newPassword })}
        onLogout={auth.signOut}
      />
    );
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
      id: "recap",
      label: "开黑日报",
      icon: <AudioLines className="w-4 h-4" />,
      badge: recap.status.recording ? "REC" : recap.sessions.length || undefined,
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
        user={auth.user}
        voiceConnected={voice.state.connected}
        hasTs3Error={Boolean(ts3.error)}
        botConnected={music.state.botConnected}
        notifyEnabled={notify.enabled}
        authEnabled={auth.authEnabled}
        onToggleNotify={notify.toggle}
        onOpenAccount={() => setShowAccountModal(true)}
        onLogout={() => {
          voice.leave();
          auth.signOut();
        }}
      />

      {showAccountModal && auth.user && (
        <AccountModal
          user={auth.user}
          onClose={() => setShowAccountModal(false)}
          onChangePassword={auth.updatePassword}
        />
      )}

      <main className="max-w-7xl mx-auto px-4 sm:px-6 py-4">
        <div
          className={`grid grid-cols-1 gap-5 items-start ${
            activeTab === "recap" && !recapShowSidebar ? "lg:grid-cols-1" : "lg:grid-cols-3"
          }`}
        >
          {/* 左侧：网页语音通话条 + 在线用户列表（切到开黑日报时默认收起释放宽屏阅读空间，可一键随时展开） */}
          {(activeTab !== "recap" || recapShowSidebar) && (
            <div className="lg:col-span-1 space-y-4">
              {auth.user && (
                <VoiceChatBar
                  user={auth.user}
                  voiceState={voice.state}
                  channels={ts3.channels}
                  getChannelName={ts3.getChannelName}
                  inputDevices={voice.inputDevices}
                  outputDevices={voice.outputDevices}
                  inputDeviceId={voice.inputDeviceId}
                  outputDeviceId={voice.outputDeviceId}
                  activationMode={voice.activationMode}
                  voxThreshold={voice.voxThreshold}
                  browserProcessing={voice.browserProcessing}
                  pttActive={voice.pttActive}
                  inputLevel={voice.inputLevel}
                  selfTransmitting={voice.selfTransmitting}
                  onJoin={(channelId) => voice.join({ channelId, audioMode: "voice" })}
                  onLeave={voice.leave}
                  onMoveChannel={voice.moveChannel}
                  onToggleInputMute={voice.toggleInputMute}
                  onToggleOutputMute={voice.toggleOutputMute}
                  onSetAudioMode={voice.setAudioMode}
                  onSetInputDevice={voice.setInputDevice}
                  onSetOutputDevice={voice.setOutputDevice}
                  onSetActivationMode={voice.setActivationMode}
                  onSetVoxThreshold={voice.setVoxThreshold}
                  onSetBrowserProcessing={voice.setBrowserProcessing}
                  onSetPttActive={voice.setPttActive}
                  onRefreshDevices={() => voice.refreshDevices(true)}
                />
              )}

              <UserList
                clients={ts3.clients}
                loading={ts3.loading}
                error={ts3.error}
                pokeMessage={pokeMessage}
                botChannelId={music.state.botChannelId}
                voiceConnected={voice.state.connected}
                selfClid={voice.state.clid}
                selfChannelId={voice.state.channelId}
                speakingClids={voice.speakingClids}
                speakerVolumes={voice.speakerVolumes}
                getChannelName={ts3.getChannelName}
                onViewDetail={viewDetail}
                onPoke={handlePoke}
                onSummonBot={handleSummonBot}
                onJoinChannel={handleJoinOrMoveChannel}
                onSpeakerVolumeChange={voice.setSpeakerVolume}
                onPokeMessageChange={setPokeMessage}
                onRefresh={ts3.refreshClients}
              />
            </div>
          )}

          {/* 右侧：主工作区（开黑日报模式下隐藏顶部音乐播控条，把首屏完全还给战报与原声体验） */}
          <div
            className={`flex flex-col gap-4 ${
              activeTab === "recap" && !recapShowSidebar ? "lg:col-span-1" : "lg:col-span-2"
            }`}
          >
            {activeTab !== "recap" && (
              <MusicPlayerBar
                state={music.state}
                displayPos={music.displayPos}
                channels={ts3.channels}
                getChannelName={ts3.getChannelName}
                onControl={music.runControl}
              />
            )}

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
              <div className="flex items-center justify-between gap-2 p-2 border-b border-white/10 bg-black/15 rounded-t-2xl">
                <div className="flex items-center gap-1 overflow-x-auto scrollbar-none">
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
                              tab.badge === "LIVE" || tab.badge === "REC"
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
                {activeTab === "recap" && (
                  <button
                    type="button"
                    onClick={() => setRecapShowSidebar((v) => !v)}
                    className="hidden lg:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-[11px] bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 hover:text-white shrink-0 transition-colors"
                    title={recapShowSidebar ? "收起左侧 TS3 频道栏进入宽屏阅读模式" : "展开左侧 TS3 在线成员与语音频道栏"}
                  >
                    {recapShowSidebar ? (
                      <>
                        <PanelLeftClose className="w-3.5 h-3.5" />
                        宽屏阅读
                      </>
                    ) : (
                      <>
                        <PanelLeftOpen className="w-3.5 h-3.5" />
                        频道侧栏 ({ts3.clients.length})
                      </>
                    )}
                  </button>
                )}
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
              {activeTab === "recap" && (
                <RecapTab
                  status={recap.status}
                  sessions={recap.sessions}
                  dailyReports={recap.dailyReports}
                  selectedId={recap.selectedId}
                  detail={recap.detail}
                  loadingList={recap.loadingList}
                  loadingDetail={recap.loadingDetail}
                  generatingDay={recap.generatingDay}
                  channels={ts3.channels}
                  preferredChannelId={voice.state.channelId}
                  onSelectSession={recap.setSelectedId}
                  onStartRecording={recap.startRecording}
                  onStopRecording={recap.stopRecording}
                  onToggleLiveAiPause={recap.toggleLiveAiPause}
                  onCancelAnalyze={recap.cancelAnalyze}
                  onTriggerAnalyze={recap.triggerAnalyze}
                  onToggleStar={recap.toggleStar}
                  onRenameSession={recap.renameSession}
                  onDeleteSession={recap.removeSession}
                  onImportHighlightToSfx={recap.importHighlightToSfx}
                  onCreateCustomHighlight={recap.createCustomHighlight}
                  onDeleteHighlight={recap.deleteHighlight}
                  onGenerateDaily={recap.generateDaily}
                  onJumpToSettings={() => setActiveTab("settings")}
                />
              )}
              {activeTab === "messages" && (
                <MessagePanel
                  messages={chat.messages}
                  clients={ts3.clients}
                  voiceConnected={voice.state.connected}
                  voiceNickname={voice.state.nickname}
                  selfClid={voice.state.clid}
                  currentChannelName={
                    voice.state.channelId
                      ? ts3.getChannelName(voice.state.channelId)
                      : undefined
                  }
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
