import { useState, type FormEvent } from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpToLine,
  History,
  Link2,
  ListMusic,
  Loader2,
  Play,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import type { HistoryItem, MusicState, SearchResult } from "@shared/types";
import * as api from "@/lib/api";
import { formatTrackTime, SOURCE_META } from "@/lib/utils";

interface MusicQueueTabProps {
  state: MusicState;
  history: HistoryItem[];
  onStateChange: (state: MusicState) => void;
  onHistoryChange: (items: HistoryItem[]) => void;
}

type SearchTab = "netease" | "qqmusic" | "bilibili" | "url";

export default function MusicQueueTab({
  state,
  history,
  onStateChange,
  onHistoryChange,
}: MusicQueueTabProps) {
  const [source, setSource] = useState<SearchTab>("netease");
  const [listView, setListView] = useState<"queue" | "history">("queue");
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<SearchResult[]>([]);
  const [addingKey, setAddingKey] = useState<string | null>(null);

  async function handleSearchOrAdd(e: FormEvent) {
    e.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) return;

    // 「链接直达」或直接贴入 URL / BV号时直接解析入队
    if (
      source === "url" ||
      /^https?:\/\//i.test(trimmed) ||
      /^BV[0-9A-Za-z]{10}$/i.test(trimmed)
    ) {
      setSearching(true);
      try {
        const res = await api.addToQueue({ input: trimmed, source });
        onStateChange(res.state);
        toast.success(`已添加「${res.track.title}」`);
        setQuery("");
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "解析链接失败");
      } finally {
        setSearching(false);
      }
      return;
    }

    setSearching(true);
    try {
      const list = await api.searchMusicApi(source, trimmed);
      setResults(list);
      if (list.length === 0) toast.info("未搜索到匹配歌曲");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "搜索失败");
    } finally {
      setSearching(false);
    }
  }

  async function handleEnqueueResult(item: SearchResult, playNow: boolean) {
    const key = `${item.source}:${item.sourceId}:${playNow}`;
    setAddingKey(key);
    try {
      const res = await api.addToQueue({ item, playNow });
      onStateChange(res.state);
      toast.success(playNow ? `正在播放「${item.title}」` : `已加入队列「${item.title}」`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "添加失败");
    } finally {
      setAddingKey(null);
    }
  }

  async function handleReorder(id: string, action: "top" | "up" | "down") {
    try {
      onStateChange(await api.reorderQueue(id, action));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "调整失败");
    }
  }

  async function handleRemove(id: string) {
    try {
      onStateChange(await api.removeQueueTrack(id));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "移除失败");
    }
  }

  async function handleClear() {
    try {
      onStateChange(await api.clearQueueApi());
      toast.success("已清空待播队列");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "清空失败");
    }
  }

  async function handleReplayHistory(item: HistoryItem, playNow: boolean) {
    try {
      const payload =
        item.source === "local"
          ? { libraryId: item.sourceId, playNow }
          : {
              item: {
                source: item.source,
                sourceId: item.sourceId,
                title: item.title,
                artist: item.artist,
                cover: item.cover,
                duration: item.duration,
                sourceUrl: item.sourceUrl,
              },
              playNow,
            };
      const res = await api.addToQueue(payload);
      onStateChange(res.state);
      toast.success(playNow ? `正在播放「${item.title}」` : `已重新加入队列「${item.title}」`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "重播失败");
    }
  }

  async function handleRemoveHistory(id: string) {
    try {
      onHistoryChange(await api.removeHistoryApi(id));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除失败");
    }
  }

  async function handleClearHistory() {
    try {
      onHistoryChange(await api.clearHistoryApi());
      toast.success("已清空播放历史");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "清空历史失败");
    }
  }

  function formatPlayedAt(ts: number): string {
    const diffMin = Math.floor((Date.now() - ts) / 60000);
    if (diffMin < 1) return "刚刚";
    if (diffMin < 60) return `${diffMin} 分钟前`;
    const diffHour = Math.floor(diffMin / 60);
    if (diffHour < 24) return `${diffHour} 小时前`;
    return new Date(ts).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
  }

  const tabs: Array<{ id: SearchTab; label: string }> = [
    { id: "netease", label: "网易云音乐" },
    { id: "qqmusic", label: "QQ 音乐" },
    { id: "bilibili", label: "哔哩哔哩 B站" },
    { id: "url", label: "链接 / BV号直达" },
  ];

  return (
    <div className="p-4 space-y-4">
      {/* 音源切换 */}
      <div className="flex flex-wrap gap-1.5">
        {tabs.map((t) => (
          <button
            key={t.id}
            onClick={() => {
              setSource(t.id);
              setResults([]);
            }}
            className={`px-3 py-1.5 rounded-xl text-xs font-medium transition-all ${
              source === t.id
                ? "bg-purple-500/25 text-purple-200 border border-purple-400/40"
                : "bg-white/5 text-slate-400 border border-white/10 hover:bg-white/10 hover:text-white"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* 搜索 / 贴链接框 */}
      <form onSubmit={handleSearchOrAdd} className="flex gap-2">
        <div className="relative flex-1">
          {source === "url" ? (
            <Link2 className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
          ) : (
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
          )}
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              source === "url"
                ? "粘贴 B站链接 / b23.tv / BV号 / 网易云链接 / MP3·FLAC·M3U8 直链..."
                : `在${tabs.find((t) => t.id === source)?.label}搜索歌名、歌手，或直接粘贴链接...`
            }
            className="w-full bg-white/5 border border-white/10 rounded-xl pl-10 pr-4 py-2 text-sm text-white placeholder-slate-500 outline-none focus:border-purple-400/60 transition-colors"
          />
        </div>
        <button
          type="submit"
          disabled={searching || !query.trim()}
          className="px-4 py-2 rounded-xl bg-purple-500 hover:bg-purple-600 disabled:opacity-40 text-white text-sm font-medium transition-colors flex items-center gap-1.5 shrink-0"
        >
          {searching ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
          {source === "url" ? "解析入队" : "搜索"}
        </button>
      </form>

      {/* 搜索结果 */}
      {results.length > 0 && (
        <div className="bg-black/20 rounded-xl border border-white/10 overflow-hidden">
          <div className="px-3.5 py-2 border-b border-white/10 flex items-center justify-between text-xs text-slate-400">
            <span>搜索结果 ({results.length})</span>
            <button
              onClick={() => setResults([])}
              className="text-slate-400 hover:text-white flex items-center gap-1"
            >
              <X className="w-3.5 h-3.5" />
              收起
            </button>
          </div>
          <div className="divide-y divide-white/5 max-h-64 overflow-y-auto scrollbar-thin">
            {results.map((item) => (
              <div
                key={`${item.source}:${item.sourceId}`}
                className="flex items-center gap-3 px-3.5 py-2.5 hover:bg-white/5 transition-colors"
              >
                {item.cover ? (
                  <img
                    src={item.cover}
                    alt={item.title}
                    referrerPolicy="no-referrer"
                    className="w-9 h-9 rounded-lg object-cover shrink-0 bg-white/10"
                  />
                ) : (
                  <div className="w-9 h-9 rounded-lg bg-white/10 shrink-0" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <p className="text-sm font-medium truncate">{item.title}</p>
                    {item.vip && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30 shrink-0">
                        VIP
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-400 truncate">
                    {item.artist}
                    {item.album ? ` · ${item.album}` : ""}
                    {item.duration > 0 ? ` · ${formatTrackTime(item.duration)}` : ""}
                  </p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    onClick={() => handleEnqueueResult(item, false)}
                    disabled={addingKey === `${item.source}:${item.sourceId}:false`}
                    className="px-2.5 py-1.5 rounded-lg bg-white/5 hover:bg-purple-500/25 text-slate-200 border border-white/10 text-xs flex items-center gap-1 transition-colors"
                    title="加入队列"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    入队
                  </button>
                  <button
                    onClick={() => handleEnqueueResult(item, true)}
                    disabled={addingKey === `${item.source}:${item.sourceId}:true`}
                    className="p-1.5 rounded-lg bg-purple-500/20 hover:bg-purple-500/35 text-purple-200 border border-purple-400/30 transition-colors"
                    title="立即插播"
                  >
                    <Play className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 待播队列 / 持久化播放历史 */}
      <div className="bg-black/20 rounded-xl border border-white/10 overflow-hidden">
        <div className="px-3.5 py-2 border-b border-white/10 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setListView("queue")}
              className={`px-2.5 py-1 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors ${
                listView === "queue"
                  ? "bg-white/12 text-white"
                  : "text-slate-400 hover:text-white hover:bg-white/5"
              }`}
            >
              <ListMusic className="w-3.5 h-3.5" />
              待播队列 ({state.queue.length})
            </button>
            <button
              type="button"
              onClick={() => setListView("history")}
              className={`px-2.5 py-1 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors ${
                listView === "history"
                  ? "bg-white/12 text-white"
                  : "text-slate-400 hover:text-white hover:bg-white/5"
              }`}
            >
              <History className="w-3.5 h-3.5" />
              播放历史 ({history.length})
            </button>
          </div>

          {listView === "queue" && state.queue.length > 0 && (
            <button
              onClick={handleClear}
              className="text-xs text-slate-400 hover:text-red-300 flex items-center gap-1 transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" />
              清空队列
            </button>
          )}
          {listView === "history" && history.length > 0 && (
            <button
              onClick={handleClearHistory}
              className="text-xs text-slate-400 hover:text-red-300 flex items-center gap-1 transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" />
              清空历史
            </button>
          )}
        </div>

        {listView === "queue" ? (
          state.queue.length === 0 ? (
            <div className="py-10 text-center text-xs text-slate-500">
              待播队列为空，去上面搜一首歌或粘贴 B站/网易云链接吧
            </div>
          ) : (
            <div className="divide-y divide-white/5 max-h-72 overflow-y-auto scrollbar-thin">
              {state.queue.map((track, idx) => {
                const meta = SOURCE_META[track.source];
                return (
                  <div
                    key={track.id}
                    className="flex items-center gap-3 px-3.5 py-2.5 hover:bg-white/5 transition-colors"
                  >
                    <span className="text-xs text-slate-500 w-5 text-center tabular-nums shrink-0">
                      {idx + 1}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <p className="text-sm font-medium truncate">{track.title}</p>
                        {meta && (
                          <span
                            className={`text-[10px] px-1.5 py-0.5 rounded border shrink-0 ${meta.badgeClass}`}
                          >
                            {meta.label}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-400 truncate">
                        {track.artist} · 点歌: {track.requestedBy}
                        {track.duration > 0 ? ` · ${formatTrackTime(track.duration)}` : ""}
                      </p>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {idx > 0 && (
                        <>
                          <button
                            onClick={() => handleReorder(track.id, "top")}
                            className="p-1.5 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white"
                            title="置顶（下一首播）"
                          >
                            <ArrowUpToLine className="w-3.5 h-3.5" />
                          </button>
                          <button
                            onClick={() => handleReorder(track.id, "up")}
                            className="p-1.5 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white"
                            title="上移"
                          >
                            <ArrowUp className="w-3.5 h-3.5" />
                          </button>
                        </>
                      )}
                      {idx < state.queue.length - 1 && (
                        <button
                          onClick={() => handleReorder(track.id, "down")}
                          className="p-1.5 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white"
                          title="下移"
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                      )}
                      <button
                        onClick={() => handleRemove(track.id)}
                        className="p-1.5 rounded-lg hover:bg-red-500/20 text-slate-400 hover:text-red-300"
                        title="移出队列"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : history.length === 0 ? (
          <div className="py-10 text-center text-xs text-slate-500">
            暂无播放历史，点播过的歌曲会自动持久化保存在这里（最多保留 100 首）
          </div>
        ) : (
          <div className="divide-y divide-white/5 max-h-72 overflow-y-auto scrollbar-thin">
            {history.map((item) => {
              const meta = SOURCE_META[item.source];
              return (
                <div
                  key={item.id}
                  className="flex items-center gap-3 px-3.5 py-2.5 hover:bg-white/5 transition-colors"
                >
                  {item.cover ? (
                    <img
                      src={item.cover}
                      alt={item.title}
                      referrerPolicy="no-referrer"
                      className="w-9 h-9 rounded-lg object-cover shrink-0 bg-white/10"
                    />
                  ) : (
                    <div className="w-9 h-9 rounded-lg bg-white/10 shrink-0 flex items-center justify-center text-xs text-slate-400">
                      ♪
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <p className="text-sm font-medium truncate">{item.title}</p>
                      {meta && (
                        <span
                          className={`text-[10px] px-1.5 py-0.5 rounded border shrink-0 ${meta.badgeClass}`}
                        >
                          {meta.label}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-slate-400 truncate">
                      {item.artist}
                      {item.duration > 0 ? ` · ${formatTrackTime(item.duration)}` : ""}
                      {item.requestedBy ? ` · 点歌: ${item.requestedBy}` : ""} ·{" "}
                      {formatPlayedAt(item.playedAt)}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      onClick={() => handleReplayHistory(item, false)}
                      className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-purple-500/25 text-slate-200 border border-white/10 text-xs flex items-center gap-1 transition-colors"
                      title="重新加入队列"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      入队
                    </button>
                    <button
                      onClick={() => handleReplayHistory(item, true)}
                      className="p-1.5 rounded-lg bg-purple-500/20 hover:bg-purple-500/35 text-purple-200 border border-purple-400/30 transition-colors"
                      title="立即重播"
                    >
                      <Play className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => handleRemoveHistory(item.id)}
                      className="p-1.5 rounded-lg hover:bg-red-500/20 text-slate-400 hover:text-red-300"
                      title="删除此条历史"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
