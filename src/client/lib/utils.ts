/** 前端通用格式化工具 */

export function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h > 0) return `${h}小时${m % 60}分`;
  if (m > 0) return `${m}分${s % 60}秒`;
  return `${s}秒`;
}

export function formatTrackTime(seconds: number): string {
  if (!seconds || !Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatTimestamp(ts: number): string {
  return new Date(ts * 1000).toLocaleString("zh-CN");
}

export function getInitial(name: string): string {
  return name.charAt(0).toUpperCase();
}

export const SOURCE_META: Record<
  string,
  { label: string; badgeClass: string }
> = {
  netease: { label: "网易云", badgeClass: "bg-rose-500/20 text-rose-300 border-rose-500/30" },
  qqmusic: { label: "QQ音乐", badgeClass: "bg-emerald-500/20 text-emerald-300 border-emerald-500/30" },
  bilibili: { label: "B站", badgeClass: "bg-pink-500/20 text-pink-300 border-pink-500/30" },
  url: { label: "直链", badgeClass: "bg-sky-500/20 text-sky-300 border-sky-500/30" },
  local: { label: "本地", badgeClass: "bg-amber-500/20 text-amber-300 border-amber-500/30" },
};
