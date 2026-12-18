import { useRef, useEffect } from "react";
import { Globe, Hash, Loader2, Send, Trash2 } from "lucide-react";
import type { ChatMessage, ClientInfo } from "@shared/types";

interface MessagePanelProps {
  messages: ChatMessage[];
  clients: ClientInfo[];
  voiceConnected: boolean;
  voiceNickname: string | null;
  selfClid: string | null;
  currentChannelName?: string;
  messageInput: string;
  messageTarget: string;
  sendingMessage: boolean;
  onInputChange: (val: string) => void;
  onTargetChange: (val: string) => void;
  onSend: () => void;
  onClear: () => void;
}

export default function MessagePanel({
  messages,
  clients,
  voiceConnected,
  voiceNickname,
  selfClid,
  currentChannelName,
  messageInput,
  messageTarget,
  sendingMessage,
  onInputChange,
  onTargetChange,
  onSend,
  onClear,
}: MessagePanelProps) {
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  return (
    <div className="flex flex-col h-[460px]">
      <div className="px-4 py-2.5 border-b border-white/10 flex items-center justify-between text-xs text-slate-400 gap-2">
        <span className="truncate">
          {voiceConnected && voiceNickname ? (
            <>
              已以 <span className="text-emerald-300 font-medium">{voiceNickname}</span>{" "}
              身份直连聊天（含专属私聊与频道消息）
            </>
          ) : (
            "未加入语音时经由 WebBot 附带用户名代发 · 加入语音频道后以本人身份独立收发"
          )}
        </span>
        {messages.length > 0 && (
          <button
            onClick={onClear}
            className="flex items-center gap-1 text-slate-400 hover:text-white transition-colors shrink-0 ml-2"
          >
            <Trash2 className="w-3.5 h-3.5" />
            清空
          </button>
        )}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-2 scrollbar-thin">
        {messages.length === 0 ? (
          <div className="flex items-center justify-center h-full text-slate-500 text-xs">
            暂无消息记录
          </div>
        ) : (
          messages.map((msg) => <MessageBubble key={msg.id} msg={msg} />)
        )}
        <div ref={endRef} />
      </div>

      <div className="p-3.5 border-t border-white/10 space-y-2.5 bg-black/15">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-xs text-slate-500 shrink-0">发送到:</span>
          <button
            onClick={() => onTargetChange("channel")}
            className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-all flex items-center gap-1 ${
              messageTarget === "channel"
                ? "bg-purple-500/20 text-purple-300 border border-purple-500/30"
                : "bg-white/5 text-slate-400 border border-white/10 hover:bg-white/10"
            }`}
          >
            <Hash className="w-3 h-3" />
            {voiceConnected && currentChannelName ? `频道 · ${currentChannelName}` : "当前频道"}
          </button>
          <button
            onClick={() => onTargetChange("server")}
            className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-all flex items-center gap-1 ${
              messageTarget === "server"
                ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/30"
                : "bg-white/5 text-slate-400 border border-white/10 hover:bg-white/10"
            }`}
          >
            <Globe className="w-3 h-3" />
            服务器全局
          </button>
          {clients
            .filter((c) => !c.isMusicBot && c.clid !== selfClid)
            .map((c) => (
              <button
                key={c.clid}
                onClick={() => onTargetChange(c.clid)}
                className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-all truncate max-w-[120px] ${
                  messageTarget === c.clid
                    ? "bg-blue-500/20 text-blue-300 border border-blue-500/30"
                    : "bg-white/5 text-slate-400 border border-white/10 hover:bg-white/10"
                }`}
              >
                {c.nickname}
              </button>
            ))}
        </div>

        <div className="flex gap-2">
          <input
            id="messageInput"
            type="text"
            value={messageInput}
            onChange={(e) => onInputChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                onSend();
              }
            }}
            placeholder={
              messageTarget === "channel"
                ? "发送到当前频道（支持 !play / !skip 等指令）..."
                : messageTarget === "server"
                ? "发送到服务器全局..."
                : "发送私聊消息..."
            }
            className="flex-1 bg-white/5 border border-white/10 rounded-xl px-3.5 py-2 text-sm text-white placeholder-slate-500 outline-none focus:border-blue-500/50 transition-colors"
          />
          <button
            onClick={onSend}
            disabled={sendingMessage || !messageInput.trim()}
            className="px-4 py-2 rounded-xl bg-blue-500 hover:bg-blue-600 disabled:opacity-40 disabled:cursor-not-allowed text-white text-sm font-medium transition-colors flex items-center gap-1.5"
          >
            {sendingMessage ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Send className="w-4 h-4" />
            )}
            发送
          </button>
        </div>
      </div>
    </div>
  );
}

function MessageBubble({ msg }: { msg: ChatMessage }) {
  if (msg.type === "system") {
    return (
      <div className="text-center text-[11px] text-slate-500 py-0.5">
        <span className="bg-white/5 px-2.5 py-0.5 rounded-full">
          {msg.time} · {msg.text}
        </span>
      </div>
    );
  }

  const isOut = msg.type === "outgoing";
  const badge =
    msg.channel === "server"
      ? { text: "服务器", cls: "bg-emerald-500/20 text-emerald-300" }
      : msg.channel === "private"
      ? { text: "私聊", cls: "bg-blue-500/20 text-blue-300" }
      : { text: "频道", cls: "bg-purple-500/20 text-purple-300" };

  return (
    <div className={`flex flex-col ${isOut ? "items-end" : "items-start"}`}>
      <div className="flex items-center gap-1.5 text-[11px] text-slate-400 mb-0.5 px-1">
        <span className={`px-1.5 py-0.2 rounded text-[10px] ${badge.cls}`}>{badge.text}</span>
        <span className="font-medium text-slate-300">{msg.from}</span>
        <span>{msg.time}</span>
      </div>
      <div
        className={`max-w-[82%] px-3 py-1.5 rounded-2xl text-xs break-words ${
          isOut
            ? "bg-blue-500/25 border border-blue-500/30 text-blue-50"
            : "bg-white/8 border border-white/10 text-slate-100"
        }`}
      >
        {msg.text}
      </div>
    </div>
  );
}
