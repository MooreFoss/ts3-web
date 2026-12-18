import { useState, useRef, type DragEvent } from "react";
import {
  ArrowRightLeft,
  Loader2,
  Music,
  Play,
  Plus,
  Sparkles,
  Trash2,
  Upload,
} from "lucide-react";
import { toast } from "sonner";
import type { LibraryCategory, LibraryItem, MusicState } from "@shared/types";
import * as api from "@/lib/api";
import { formatFileSize, formatTrackTime } from "@/lib/utils";

interface SoundboardTabProps {
  library: LibraryItem[];
  musicState: MusicState;
  onRefreshLibrary: () => void;
  onStateChange: (state: MusicState) => void;
  onPlaySfx: (item: LibraryItem) => void;
}

export default function SoundboardTab({
  library,
  musicState,
  onRefreshLibrary,
  onStateChange,
  onPlaySfx,
}: SoundboardTabProps) {
  const [uploadCategory, setUploadCategory] = useState<LibraryCategory>("sfx");
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const sfxItems = library.filter((i) => i.category === "sfx");
  const musicItems = library.filter((i) => i.category === "music");

  async function handleFiles(files: FileList | null) {
    if (!files || files.length === 0) return;
    setUploading(true);
    let successCount = 0;
    try {
      for (const file of Array.from(files)) {
        try {
          await api.uploadAudioFile(file, { category: uploadCategory });
          successCount++;
        } catch (err) {
          toast.error(`${file.name}: ${err instanceof Error ? err.message : "上传失败"}`);
        }
      }
      if (successCount > 0) {
        toast.success(`成功上传 ${successCount} 个音频文件（持久保存）`);
        onRefreshLibrary();
      }
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  function onDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragOver(false);
    handleFiles(e.dataTransfer.files);
  }

  async function handleEnqueueLocal(item: LibraryItem, playNow: boolean) {
    try {
      const res = await api.addToQueue({ libraryId: item.id, playNow });
      onStateChange(res.state);
      toast.success(playNow ? `正在播放「${item.title}」` : `已加入队列「${item.title}」`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "播放失败");
    }
  }

  async function handleToggleCategory(item: LibraryItem) {
    const next: LibraryCategory = item.category === "sfx" ? "music" : "sfx";
    try {
      await api.updateLibraryApi(item.id, { category: next });
      toast.success(`已移至${next === "sfx" ? "音效板" : "音乐曲库"}`);
      onRefreshLibrary();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "修改失败");
    }
  }

  async function handleDelete(item: LibraryItem) {
    if (!confirm(`确定删除「${item.title}」吗？磁盘文件也会一并移除。`)) return;
    try {
      await api.deleteLibraryApi(item.id);
      toast.success("已删除");
      onRefreshLibrary();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除失败");
    }
  }

  return (
    <div className="p-4 space-y-5">
      {/* 上传区域 */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
        className={`rounded-2xl border-2 border-dashed p-4 transition-all ${
          dragOver
            ? "border-amber-400 bg-amber-500/10"
            : "border-white/15 bg-black/15 hover:border-white/25"
        }`}
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/25 flex items-center justify-center shrink-0">
              {uploading ? (
                <Loader2 className="w-5 h-5 text-amber-300 animate-spin" />
              ) : (
                <Upload className="w-5 h-5 text-amber-300" />
              )}
            </div>
            <div>
              <p className="text-sm font-medium">拖拽或选择本地音频上传（永久保留）</p>
              <p className="text-xs text-slate-400">
                支持 MP3 / FLAC / WAV / OGG / M4A / OPUS，单文件上限 100MB
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <div className="flex rounded-xl bg-white/5 p-0.5 border border-white/10 text-xs">
              <button
                type="button"
                onClick={() => setUploadCategory("sfx")}
                className={`px-2.5 py-1 rounded-lg transition-colors ${
                  uploadCategory === "sfx"
                    ? "bg-amber-500/30 text-amber-200 font-medium"
                    : "text-slate-400 hover:text-white"
                }`}
              >
                存为音效
              </button>
              <button
                type="button"
                onClick={() => setUploadCategory("music")}
                className={`px-2.5 py-1 rounded-lg transition-colors ${
                  uploadCategory === "music"
                    ? "bg-blue-500/30 text-blue-200 font-medium"
                    : "text-slate-400 hover:text-white"
                }`}
              >
                存为音乐
              </button>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              accept=".mp3,.flac,.wav,.ogg,.m4a,.opus,.aac,.webm,audio/*"
              multiple
              className="hidden"
              onChange={(e) => handleFiles(e.target.files)}
            />
            <button
              type="button"
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
              className="px-3.5 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-600 disabled:opacity-40 text-slate-950 font-semibold text-xs transition-colors"
            >
              选择文件
            </button>
          </div>
        </div>
      </div>

      {/* 音效板网格（一键插播 + 自动续播原歌） */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-amber-400" />
            <h3 className="text-sm font-semibold">音效板 Soundboard ({sfxItems.length})</h3>
          </div>
          <span className="text-[11px] text-slate-400">
            点击即插播，播完自动从断点续播原歌曲（聊天框支持 !sfx 名称）
          </span>
        </div>

        {sfxItems.length === 0 ? (
          <div className="rounded-xl bg-black/15 border border-white/5 py-6 text-center text-xs text-slate-500">
            还没有上传音效，把常用的鼓掌、梗音效拖到上方并选「存为音效」吧
          </div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2.5">
            {sfxItems.map((item) => {
              const active = musicState.sfx.active && musicState.sfx.itemId === item.id;
              return (
                <div
                  key={item.id}
                  className={`group relative rounded-xl border transition-all overflow-hidden ${
                    active
                      ? "bg-amber-500/25 border-amber-400 shadow-lg shadow-amber-500/20"
                      : "bg-white/5 border-white/10 hover:bg-amber-500/15 hover:border-amber-400/40"
                  }`}
                >
                  <button
                    onClick={() => onPlaySfx(item)}
                    className="w-full text-left p-3 pr-8"
                  >
                    <p className="text-sm font-semibold truncate text-white">{item.title}</p>
                    <p className="text-[11px] text-slate-400 mt-1 tabular-nums">
                      {item.duration > 0 ? formatTrackTime(item.duration) : "短音效"} ·{" "}
                      {formatFileSize(item.size)}
                    </p>
                  </button>
                  <div className="absolute top-1.5 right-1.5 flex flex-col gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                    <button
                      onClick={() => handleToggleCategory(item)}
                      className="p-1 rounded bg-black/50 text-slate-300 hover:text-blue-300"
                      title="移至音乐曲库"
                    >
                      <ArrowRightLeft className="w-3 h-3" />
                    </button>
                    <button
                      onClick={() => handleDelete(item)}
                      className="p-1 rounded bg-black/50 text-slate-300 hover:text-red-300"
                      title="删除"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 持久本地音乐曲库 */}
      <div className="space-y-2.5">
        <div className="flex items-center gap-2">
          <Music className="w-4 h-4 text-blue-400" />
          <h3 className="text-sm font-semibold">本地持久曲库 ({musicItems.length})</h3>
        </div>

        {musicItems.length === 0 ? (
          <div className="rounded-xl bg-black/15 border border-white/5 py-6 text-center text-xs text-slate-500">
            暂无本地音乐文件
          </div>
        ) : (
          <div className="bg-black/20 rounded-xl border border-white/10 divide-y divide-white/5 max-h-60 overflow-y-auto scrollbar-thin">
            {musicItems.map((item) => (
              <div
                key={item.id}
                className="flex items-center gap-3 px-3.5 py-2.5 hover:bg-white/5 transition-colors"
              >
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium truncate">{item.title}</p>
                  <p className="text-xs text-slate-400 truncate">
                    {item.artist}
                    {item.duration > 0 ? ` · ${formatTrackTime(item.duration)}` : ""} ·{" "}
                    {formatFileSize(item.size)}
                  </p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    onClick={() => handleEnqueueLocal(item, false)}
                    className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-blue-500/20 border border-white/10 text-xs flex items-center gap-1"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    入队
                  </button>
                  <button
                    onClick={() => handleEnqueueLocal(item, true)}
                    className="p-1.5 rounded-lg bg-purple-500/20 hover:bg-purple-500/35 text-purple-200 border border-purple-400/30"
                    title="立即播放"
                  >
                    <Play className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onClick={() => handleToggleCategory(item)}
                    className="p-1.5 rounded-lg hover:bg-white/10 text-slate-400 hover:text-amber-300"
                    title="设为音效板"
                  >
                    <ArrowRightLeft className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onClick={() => handleDelete(item)}
                    className="p-1.5 rounded-lg hover:bg-red-500/20 text-slate-400 hover:text-red-300"
                    title="删除"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
