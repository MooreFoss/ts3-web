import { useState } from "react";
import {
  AlertTriangle,
  Hand,
  Headphones,
  MicOff,
  Music,
  RefreshCw,
  Volume2,
  VolumeX,
} from "lucide-react";
import type { ClientInfo } from "@shared/types";
import { getInitial } from "@/lib/utils";
import RangeSlider from "@/components/RangeSlider";

interface UserListProps {
  clients: ClientInfo[];
  loading: boolean;
  error: string | null;
  pokeMessage: string;
  botChannelId?: string;
  voiceConnected: boolean;
  selfClid: string | null;
  selfChannelId: string | null;
  speakingClids: Set<string>;
  speakerVolumes: Record<string, number>;
  getChannelName: (cid: string) => string;
  onViewDetail: (clid: string) => void;
  onPoke: (clid: string, nickname: string) => void;
  onSummonBot: (channelId: string, channelName: string) => void;
  onJoinChannel: (channelId: string) => void;
  onSpeakerVolumeChange: (clid: string, volume: number) => void;
  onPokeMessageChange: (val: string) => void;
  onRefresh: () => void;
}

export default function UserList({
  clients,
  loading,
  error,
  pokeMessage,
  botChannelId,
  voiceConnected,
  selfClid,
  selfChannelId,
  speakingClids,
  speakerVolumes,
  getChannelName,
  onViewDetail,
  onPoke,
  onSummonBot,
  onJoinChannel,
  onSpeakerVolumeChange,
  onPokeMessageChange,
  onRefresh,
}: UserListProps) {
  const [volumeOpenClid, setVolumeOpenClid] = useState<string | null>(null);

  return (
    <div className="bg-white/5 backdrop-blur-sm rounded-2xl border border-white/10 overflow-hidden">
      <div className="p-4 border-b border-white/10 flex items-center justify-between">
        <h2 className="font-semibold text-base">在线用户</h2>
        <div className="flex items-center gap-2">
          <button
            onClick={onRefresh}
            className="w-7 h-7 flex items-center justify-center rounded-lg hover:bg-white/10 text-slate-400 hover:text-white transition-colors"
            title="刷新在线列表"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
          <span className="px-2.5 py-0.5 rounded-full bg-blue-500/20 text-blue-300 text-xs font-medium">
            {clients.length}
          </span>
        </div>
      </div>

      {/* 戳消息输入框 */}
      <div className="px-4 py-2 border-b border-white/5">
        <input
          type="text"
          value={pokeMessage}
          onChange={(e) => onPokeMessageChange(e.target.value)}
          placeholder={
            voiceConnected
              ? "自定义戳消息（以你的 [web] 身份直接戳）"
              : "自定义戳消息（留空使用默认）"
          }
          className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-1.5 text-xs text-white placeholder-slate-500 outline-none focus:border-amber-500/50 transition-colors"
        />
      </div>

      {loading ? (
        <div className="p-8 text-center">
          <div className="inline-block w-7 h-7 border-2 border-blue-400/30 border-t-blue-400 rounded-full animate-spin" />
          <p className="mt-3 text-slate-400 text-xs">正在连接 TS3 服务器...</p>
        </div>
      ) : error ? (
        <div className="p-6 text-center">
          <div className="w-11 h-11 mx-auto mb-3 rounded-full bg-red-500/10 flex items-center justify-center">
            <AlertTriangle className="w-5 h-5 text-red-400" />
          </div>
          <p className="text-red-300 text-xs break-words">{error}</p>
          <button onClick={onRefresh} className="mt-3 text-xs text-blue-400 hover:text-blue-300">
            重试连接
          </button>
        </div>
      ) : clients.length === 0 ? (
        <div className="p-8 text-center text-slate-400 text-xs">暂无在线用户</div>
      ) : (
        <div className="divide-y divide-white/5 max-h-[600px] overflow-y-auto scrollbar-thin">
          {clients.map((client) => {
            const cid = client.channelId || "";
            const chName = getChannelName(cid);
            const botHere = Boolean(botChannelId && cid && botChannelId === cid);
            const isSelf = Boolean(selfClid && client.clid === selfClid);
            const isSpeaking = speakingClids.has(client.clid);
            const inSameChannel = Boolean(voiceConnected && selfChannelId && cid === selfChannelId);
            const memberVol = Math.round((speakerVolumes[client.clid] ?? 1) * 100);
            const showVolSlider = volumeOpenClid === client.clid && voiceConnected && !isSelf;

            return (
              <div
                key={client.clid}
                className={`p-3 hover:bg-white/5 transition-colors ${
                  client.isMusicBot
                    ? "bg-purple-500/5"
                    : isSelf
                    ? "bg-emerald-500/5"
                    : ""
                }`}
              >
                <div className="flex items-center gap-2.5">
                  <button
                    onClick={() => onViewDetail(client.clid)}
                    className="flex items-center gap-2.5 flex-1 min-w-0 text-left"
                  >
                    <div className="relative shrink-0">
                      <div
                        className={`w-9 h-9 rounded-full flex items-center justify-center text-white font-bold text-xs transition-all ${
                          client.isMusicBot
                            ? "bg-gradient-to-br from-purple-500 to-pink-500"
                            : isSelf
                            ? "bg-gradient-to-br from-emerald-500 to-teal-500"
                            : "bg-gradient-to-br from-blue-500 to-indigo-500"
                        } ${
                          isSpeaking
                            ? "ring-2 ring-emerald-400 ring-offset-2 ring-offset-slate-900 shadow-[0_0_12px_rgba(52,211,153,0.75)]"
                            : ""
                        }`}
                      >
                        {client.isMusicBot ? (
                          <Music className="w-4 h-4" />
                        ) : (
                          getInitial(client.nickname)
                        )}
                      </div>
                      <div
                        className={`absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full border-2 border-slate-900 ${
                          isSpeaking ? "bg-emerald-300 animate-ping" : "bg-emerald-400"
                        }`}
                      />
                      {isSpeaking && (
                        <div className="absolute -bottom-0.5 -right-0.5 w-3 h-3 bg-emerald-400 rounded-full border-2 border-slate-900" />
                      )}
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <p className="font-medium text-sm truncate">{client.nickname}</p>
                        {client.isMusicBot && (
                          <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-purple-500/20 text-purple-300 border border-purple-500/30">
                            Bot
                          </span>
                        )}
                        {isSelf && (
                          <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                            我
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-400 truncate">
                        频道 · {chName}
                        {client.clientAway && (
                          <span className="ml-1 text-amber-400">
                            · 离开{client.clientAwayMessage ? `: ${client.clientAwayMessage}` : ""}
                          </span>
                        )}
                      </p>
                    </div>
                  </button>

                  {/* 静音状态图标 */}
                  <div className="flex items-center gap-1 shrink-0">
                    {client.clientInputMuted && (
                      <span title="麦克风静音">
                        <MicOff className="w-3.5 h-3.5 text-red-400" />
                      </span>
                    )}
                    {client.clientOutputMuted && (
                      <span title="扬声器静音">
                        <VolumeX className="w-3.5 h-3.5 text-red-400" />
                      </span>
                    )}
                  </div>

                  {/* 快捷操作：独立成员音量 / 加入该频道 / 召唤音乐 Bot / 戳一戳 */}
                  <div className="flex items-center gap-1 shrink-0">
                    {voiceConnected && !isSelf && inSameChannel && (
                      <button
                        onClick={() =>
                          setVolumeOpenClid((prev) => (prev === client.clid ? null : client.clid))
                        }
                        title={`调节 ${client.nickname} 的音量 (${memberVol}%)`}
                        className={`p-1.5 rounded-lg border text-xs transition-all ${
                          showVolSlider || memberVol !== 100
                            ? "bg-blue-500/20 text-blue-300 border-blue-500/30"
                            : "bg-white/5 text-slate-300 border-white/10 hover:bg-blue-500/20 hover:text-blue-200"
                        }`}
                      >
                        <Volume2 className="w-3.5 h-3.5" />
                      </button>
                    )}

                    {!isSelf && cid && !inSameChannel && (
                      <button
                        onClick={() => onJoinChannel(cid)}
                        title={
                          voiceConnected
                            ? `切换到「${chName}」频道`
                            : `加入「${chName}」语音频道`
                        }
                        className="p-1.5 rounded-lg bg-white/5 text-slate-300 hover:bg-emerald-500/20 hover:text-emerald-300 border border-white/10 hover:border-emerald-500/30 transition-all"
                      >
                        <Headphones className="w-3.5 h-3.5" />
                      </button>
                    )}

                    {!client.isMusicBot && cid && (
                      <button
                        onClick={() => onSummonBot(cid, chName)}
                        title={botHere ? "音乐 Bot 已在此频道" : `召唤音乐 Bot 到「${chName}」`}
                        className={`p-1.5 rounded-lg border text-xs transition-all ${
                          botHere
                            ? "bg-purple-500/20 text-purple-300 border-purple-500/30"
                            : "bg-white/5 text-slate-300 border-white/10 hover:bg-purple-500/20 hover:text-purple-200 hover:border-purple-500/30"
                        }`}
                      >
                        <Music className="w-3.5 h-3.5" />
                      </button>
                    )}

                    {!client.isMusicBot && !isSelf && (
                      <button
                        onClick={() => onPoke(client.clid, client.nickname)}
                        title={`戳一戳 ${client.nickname}`}
                        className="p-1.5 rounded-lg bg-white/5 text-slate-300 hover:bg-amber-500/20 hover:text-amber-300 border border-white/10 hover:border-amber-500/30 transition-all"
                      >
                        <Hand className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {/* 成员独立音量调节滑块 */}
                {showVolSlider && (
                  <div className="mt-2.5 pt-2 border-t border-white/5 flex items-center gap-2.5 px-1">
                    <span className="text-[11px] text-slate-400 shrink-0">TA 的音量</span>
                    <div className="flex-1">
                      <RangeSlider
                        min={0}
                        max={200}
                        value={memberVol}
                        onChange={(v) => onSpeakerVolumeChange(client.clid, v / 100)}
                        accent="blue"
                      />
                    </div>
                    <span className="text-[11px] text-blue-300 w-9 text-right shrink-0">
                      {memberVol}%
                    </span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
