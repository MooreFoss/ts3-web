import { Hand, MessageSquare, Music, X } from "lucide-react";
import type { ClientInfo } from "@shared/types";
import { formatDuration, formatTimestamp, getInitial } from "@/lib/utils";

interface UserDetailProps {
  client: ClientInfo | null;
  loading: boolean;
  getChannelName: (cid: string) => string;
  onClose: () => void;
  onPoke: (clid: string, nickname: string) => void;
  onSendMessage: (clid: string) => void;
  onSummonBot: (channelId: string, channelName: string) => void;
}

export default function UserDetail({
  client,
  loading,
  getChannelName,
  onClose,
  onPoke,
  onSendMessage,
  onSummonBot,
}: UserDetailProps) {
  return (
    <div className="bg-white/5 backdrop-blur-sm rounded-2xl border border-white/10 overflow-hidden">
      <div className="px-4 py-3 border-b border-white/10 flex items-center justify-between">
        <h2 className="font-semibold text-base">用户详情</h2>
        <button
          onClick={onClose}
          className="w-7 h-7 flex items-center justify-center rounded-lg hover:bg-white/10 text-slate-400 hover:text-white transition-colors"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
      <div className="p-4">
        {loading ? (
          <div className="flex items-center justify-center py-6">
            <div className="w-6 h-6 border-2 border-blue-400/30 border-t-blue-400 rounded-full animate-spin" />
          </div>
        ) : client ? (
          <div className="space-y-4">
            <div className="flex items-center gap-4">
              <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-blue-500 to-purple-500 flex items-center justify-center text-white font-bold text-xl shrink-0">
                {getInitial(client.nickname)}
              </div>
              <div className="min-w-0">
                <h3 className="text-lg font-bold truncate">{client.nickname}</h3>
                <p className="text-xs text-slate-400">
                  {client.clientCountry && <span className="mr-2">{client.clientCountry}</span>}
                  {client.clientPlatform && <span>{client.clientPlatform}</span>}
                </p>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
              <InfoCard label="客户端 ID" value={client.clid} />
              <InfoCard label="数据库 ID" value={client.clientDatabaseId || "-"} />
              <InfoCard label="当前频道" value={getChannelName(client.channelId || "")} />
              <InfoCard label="唯一标识" value={client.clientUniqueIdentifier || "-"} />
              {client.clientVersion && (
                <InfoCard label="客户端版本" value={client.clientVersion.split(" ")[0]} />
              )}
              {client.connectionClientIp && <InfoCard label="IP 地址" value={client.connectionClientIp} />}
              {client.clientIdleTime != null && (
                <InfoCard label="空闲时间" value={formatDuration(client.clientIdleTime)} />
              )}
              {client.clientTotalconnections != null && (
                <InfoCard label="总连接次数" value={String(client.clientTotalconnections)} />
              )}
              {client.clientCreated != null && (
                <InfoCard label="首次连接" value={formatTimestamp(client.clientCreated)} />
              )}
              {client.clientLastconnected != null && (
                <InfoCard label="最后连接" value={formatTimestamp(client.clientLastconnected)} />
              )}
            </div>

            <div className="flex flex-wrap gap-2 pt-1">
              {client.channelId && (
                <button
                  onClick={() =>
                    onSummonBot(client.channelId!, getChannelName(client.channelId!))
                  }
                  className="px-3.5 py-2 rounded-xl bg-purple-500/20 text-purple-300 border border-purple-500/30 hover:bg-purple-500/30 transition-colors text-xs font-medium flex items-center gap-1.5"
                >
                  <Music className="w-3.5 h-3.5" />
                  召唤音乐 Bot 到 TA 的频道
                </button>
              )}
              <button
                onClick={() => onPoke(client.clid, client.nickname)}
                className="px-3.5 py-2 rounded-xl bg-amber-500/20 text-amber-300 border border-amber-500/30 hover:bg-amber-500/30 transition-colors text-xs font-medium flex items-center gap-1.5"
              >
                <Hand className="w-3.5 h-3.5" />
                戳一戳
              </button>
              <button
                onClick={() => onSendMessage(client.clid)}
                className="px-3.5 py-2 rounded-xl bg-blue-500/20 text-blue-300 border border-blue-500/30 hover:bg-blue-500/30 transition-colors text-xs font-medium flex items-center gap-1.5"
              >
                <MessageSquare className="w-3.5 h-3.5" />
                发私聊消息
              </button>
            </div>
          </div>
        ) : (
          <p className="text-center text-slate-400 text-xs py-6">无法获取用户信息</p>
        )}
      </div>
    </div>
  );
}

function InfoCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="bg-white/5 rounded-xl px-3 py-2 border border-white/5">
      <p className="text-[11px] text-slate-500 mb-0.5">{label}</p>
      <p className="text-xs text-slate-200 truncate" title={value}>
        {value}
      </p>
    </div>
  );
}
