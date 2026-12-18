import { useRef, useEffect } from "react";
import { Globe, Loader2, Send, Trash2 } from "lucide-react";
import type { ChatMessage, ClientInfo } from "@shared/types";

interface MessagePanelProps {
  messages: ChatMessage[];
  clients: ClientInfo[];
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
      <div className="px-4 py-2.5 border-b border-white/10 flex items-center justify-between text-xs text-slate-400">
        <span>实时监控服务器、频道与私聊消息（支持 !play / !skip / !sfx 等聊天指令）</span>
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
            .filter((c) => !c.isMusicBot)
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
            placeholder="输入消息内容..."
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
  const align =
    msg.type === "outgoing"
      ? "justify-end"
      : msg.type === "system"
      ? "justify-center"
      : "justify-start";

  if (msg.type === "system") {
    return (
      <div className={`flex ${align}`}>
        <div className="px-3 py-1 rounded-full bg-white/5 text-slate-400 text-xs">
          {msg.text}
          <span className="ml-2 opacity-60">{msg.time}</span>
        </div>
      </div>
    );
  }

  return (
    <div className={`flex ${align}`}>
      <div
        className={`max-w-[78%] rounded-2xl px-3.5 py-2 ${
          msg.type === "outgoing"
            ? "bg-blue-500/20 border border-blue-500/25"
            : "bg-white/10 border border-white/10"
        }`}
      >
        <div className="flex items-center gap-2 mb-0.5">
          <span
            className={`text-xs font-medium ${
              msg.type === "outgoing" ? "text-blue-300" : "text-purple-300"
            }`}
          >
            {msg.from}
          </span>
          {msg.channel && (
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-white/10 text-slate-300">
              {msg.channel === "private" ? "私聊" : msg.channel === "server" ? "服务器" : "频道"}
            </span>
          )}
          <span className="text-[11px] text-slate-500">{msg.time}</span>
        </div>
        <p className="text-sm text-slate-100 break-words">{msg.text}</p>
      </div>
    </div>
  );
}
