import { useState, useRef } from "react";
import {
  AlertCircle,
  AudioWaveform,
  ListOrdered,
  MapPin,
  Music2,
  Pause,
  Play,
  Radio,
  Repeat,
  Repeat1,
  Shuffle,
  SkipForward,
  Sparkles,
  Square,
  Volume2,
  VolumeX,
} from "lucide-react";
import type { ChannelInfo, MusicState, PlayMode } from "@shared/types";
import { formatTrackTime, SOURCE_META } from "@/lib/utils";
import GlassSelect from "@/components/GlassSelect";
import RangeSlider from "@/components/RangeSlider";

interface MusicPlayerBarProps {
  state: MusicState;
  displayPos: number;
  channels: ChannelInfo[];
  getChannelName: (cid: string) => string;
  onControl: (
    action: "pause" | "resume" | "stop" | "skip" | "seek" | "volume" | "mode" | "move" | "loudnorm",
    value?: string | number | boolean | PlayMode,
    successMsg?: string
  ) => void;
}

const MODE_ORDER: PlayMode[] = ["order", "repeat-all", "repeat-one", "shuffle"];
const MODE_LABEL: Record<PlayMode, string> = {
  order: "顺序播放",
  "repeat-all": "列表循环",
  "repeat-one": "单曲循环",
  shuffle: "随机播放",
};

export default function MusicPlayerBar({
  state,
  displayPos,
  channels,
  getChannelName,
  onControl,
}: MusicPlayerBarProps) {
  const [draggingPos, setDraggingPos] = useState<number | null>(null);
  const [localVol, setLocalVol] = useState<number | null>(null);
  const lastNonZeroVolRef = useRef(50);

  const effectivePos = draggingPos ?? displayPos;
  const effectiveVol = localVol ?? state.volume;
  const isPlaying = state.status === "playing";
  const isLive = state.status === "live";
  const track = state.currentTrack;

  const nextMode = () => {
    const idx = MODE_ORDER.indexOf(state.playMode);
    const next = MODE_ORDER[(idx + 1) % MODE_ORDER.length];
    onControl("mode", next, `已切换为${MODE_LABEL[next]}`);
  };

  const toggleMute = () => {
    if (effectiveVol > 0) {
      lastNonZeroVolRef.current = effectiveVol;
      setLocalVol(null);
      onControl("volume", 0);
    } else {
      const restore = lastNonZeroVolRef.current || 50;
      setLocalVol(null);
      onControl("volume", restore);
    }
  };

  const sourceBadge = track ? SOURCE_META[track.source] : null;
  const channelOptions = channels.map((ch) => ({
    value: ch.cid,
    label: ch.name,
    sublabel: `频道 ID: ${ch.cid}`,
  }));

  return (
    <div className="bg-gradient-to-br from-white/[0.08] via-white/[0.04] to-purple-500/[0.09] backdrop-blur-md rounded-2xl border border-white/10 p-4 space-y-3.5 shadow-xl relative z-20">
      {/* TS3AudioBot 离线提示 */}
      {!state.botConnected && (
        <div className="flex items-center gap-2 text-xs text-amber-200 bg-amber-500/10 border border-amber-500/25 rounded-xl px-3 py-2">
          <AlertCircle className="w-4 h-4 shrink-0 text-amber-400" />
          <span className="truncate">
            TS3AudioBot 未连接{state.botError ? `：${state.botError}` : "（请先在「音源设置」填写 Bot 地址和 Token）"}
          </span>
        </div>
      )}

      {/* 顶部信息区：封面 + 曲目信息 + 频道召唤下拉 */}
      <div className="flex flex-col sm:flex-row sm:items-center gap-3.5">
        <div className="flex items-center gap-3.5 flex-1 min-w-0">
          <div className="w-14 h-14 rounded-xl overflow-hidden shrink-0 bg-gradient-to-br from-purple-500/30 to-blue-500/30 border border-white/15 flex items-center justify-center relative shadow-inner">
            {isLive ? (
              <Radio className="w-7 h-7 text-rose-300 animate-pulse" />
            ) : state.sfx.active ? (
              <Sparkles className="w-7 h-7 text-amber-300 animate-bounce" />
            ) : track?.cover ? (
              <img
                src={track.cover}
                alt={track.title}
                referrerPolicy="no-referrer"
                className="w-full h-full object-cover"
              />
            ) : (
              <Music2 className={`w-7 h-7 text-blue-300 ${isPlaying ? "animate-pulse" : ""}`} />
            )}
          </div>

          <div className="min-w-0 flex-1">
            {state.sfx.active ? (
              <>
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/30">
                  音效插播中
                </span>
                <p className="font-semibold text-base truncate mt-1">💥 {state.sfx.title}</p>
                <p className="text-xs text-slate-400 truncate">播完后自动续播原曲</p>
              </>
            ) : isLive ? (
              <>
                <div className="flex items-center gap-2">
                  <span className="text-[11px] px-2 py-0.5 rounded-full bg-rose-500/20 text-rose-300 border border-rose-500/30 animate-pulse">
                    LIVE · VoiceMeeter 推流
                  </span>
                  {state.liveStream.muted && (
                    <span className="text-[11px] px-2 py-0.5 rounded-full bg-slate-500/20 text-slate-300">
                      已静音
                    </span>
                  )}
                </div>
                <p className="font-semibold text-base truncate mt-1">
                  {state.liveStream.deviceLabel || "本地麦克风 / VoiceMeeter"}
                </p>
                <p className="text-xs text-slate-400 truncate">
                  推流人: {state.liveStream.streamer || "网页用户"}
                </p>
              </>
            ) : track ? (
              <>
                <div className="flex items-center gap-2 min-w-0">
                  <p className="font-semibold text-base truncate" title={track.title}>
                    {track.title}
                  </p>
                  {sourceBadge && (
                    <span
                      className={`shrink-0 text-[10px] px-1.5 py-0.5 rounded border ${sourceBadge.badgeClass}`}
                    >
                      {sourceBadge.label}
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-400 truncate mt-0.5">
                  {track.artist} · 点歌人: {track.requestedBy}
                </p>
              </>
            ) : (
              <>
                <p className="font-semibold text-base text-slate-200">暂无正在播放的歌曲</p>
                <p className="text-xs text-slate-400 mt-0.5">
                  在下方搜歌、粘贴 B站/网易云链接、点音效或开启 VoiceMeeter 推流
                </p>
              </>
            )}
          </div>
        </div>

        {/* 定制玻璃拟态频道选择器 */}
        <GlassSelect
          value={state.botChannelId || ""}
          options={channelOptions}
          placeholder="召唤 Bot 到频道"
          icon={<MapPin className="w-3.5 h-3.5 text-purple-300" />}
          size="sm"
          accent="purple"
          className="w-full sm:w-48 shrink-0"
          onChange={(cid) => {
            if (cid) onControl("move", cid, `音乐 Bot 已前往「${getChannelName(cid)}」`);
          }}
        />
      </div>

      {/* 定制平滑进度条 */}
      {!isLive && (
        <div className="flex items-center gap-3 text-[11px] text-slate-400">
          <span className="w-10 text-right tabular-nums">{formatTrackTime(effectivePos)}</span>
          <RangeSlider
            value={effectivePos}
            max={Math.max(1, state.duration || 0)}
            disabled={!track || state.duration <= 0 || state.sfx.active}
            accent="purple"
            className="flex-1"
            onChange={(v) => setDraggingPos(v)}
            onCommit={(v) => {
              onControl("seek", v);
              setDraggingPos(null);
            }}
          />
          <span className="w-10 tabular-nums">
            {state.duration > 0 ? formatTrackTime(state.duration) : "--:--"}
          </span>
        </div>
      )}

      {/* 播控与音量栏 */}
      <div className="flex flex-wrap items-center justify-between gap-3 pt-0.5">
        <div className="flex items-center gap-2">
          <button
            onClick={() => onControl(isPlaying ? "pause" : "resume")}
            disabled={isLive || (!track && state.queue.length === 0)}
            className="w-10 h-10 rounded-xl bg-gradient-to-br from-purple-500 to-indigo-500 hover:from-purple-400 hover:to-indigo-400 disabled:opacity-40 disabled:cursor-not-allowed text-white flex items-center justify-center transition-all shadow-lg shadow-purple-500/25"
            title={isPlaying ? "暂停" : "播放"}
          >
            {isPlaying ? <Pause className="w-5 h-5" /> : <Play className="w-5 h-5 ml-0.5" />}
          </button>

          <button
            onClick={() => onControl("skip")}
            disabled={isLive || (!track && state.queue.length === 0)}
            className="w-9 h-9 rounded-xl bg-white/[0.06] hover:bg-white/[0.14] disabled:opacity-40 border border-white/10 text-slate-200 flex items-center justify-center transition-colors"
            title="下一首"
          >
            <SkipForward className="w-4 h-4" />
          </button>

          <button
            onClick={() => onControl("stop", undefined, "已停止播放")}
            disabled={state.status === "idle"}
            className="w-9 h-9 rounded-xl bg-white/[0.06] hover:bg-red-500/20 hover:text-red-300 disabled:opacity-40 border border-white/10 text-slate-200 flex items-center justify-center transition-colors"
            title="停止"
          >
            <Square className="w-4 h-4" />
          </button>

          <button
            onClick={nextMode}
            className="px-3 h-9 rounded-xl bg-white/[0.06] hover:bg-white/[0.14] border border-white/10 text-slate-300 flex items-center gap-1.5 text-xs transition-colors"
            title={`当前：${MODE_LABEL[state.playMode]}（点击切换）`}
          >
            {state.playMode === "order" && <ListOrdered className="w-3.5 h-3.5 text-blue-300" />}
            {state.playMode === "repeat-all" && <Repeat className="w-3.5 h-3.5 text-emerald-300" />}
            {state.playMode === "repeat-one" && <Repeat1 className="w-3.5 h-3.5 text-purple-300" />}
            {state.playMode === "shuffle" && <Shuffle className="w-3.5 h-3.5 text-amber-300" />}
            <span className="hidden sm:inline">{MODE_LABEL[state.playMode]}</span>
          </button>

          {/* 跨平台动态响度均衡快捷开关 */}
          <button
            onClick={() => {
              const next = !state.loudnessNormalization;
              onControl(
                "loudnorm",
                next,
                next ? "已开启响度均衡（下首歌生效，防切歌炸麦）" : "已关闭响度均衡（直通原流）"
              );
            }}
            className={`px-2.5 h-9 rounded-xl border flex items-center gap-1.5 text-xs transition-colors ${
              state.loudnessNormalization
                ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/35 hover:bg-emerald-500/25"
                : "bg-white/[0.06] text-slate-400 border-white/10 hover:bg-white/[0.14] hover:text-slate-200"
            }`}
            title="跨平台 EBU R128 动态响度均衡（统一网易云/QQ/B站/本地音量，防止切歌炸麦）"
          >
            <AudioWaveform className="w-3.5 h-3.5" />
            <span className="hidden md:inline">
              {state.loudnessNormalization ? "响度均衡" : "原声直通"}
            </span>
          </button>
        </div>

        {/* 定制平滑音量条 */}
        <div className="flex items-center gap-2.5 min-w-[170px]">
          <button
            onClick={toggleMute}
            className="text-slate-300 hover:text-white transition-colors"
            title={effectiveVol === 0 ? "取消静音" : "静音"}
          >
            {effectiveVol === 0 ? (
              <VolumeX className="w-4 h-4 text-red-400" />
            ) : (
              <Volume2 className="w-4 h-4" />
            )}
          </button>
          <RangeSlider
            value={effectiveVol}
            max={100}
            accent="blue"
            className="w-24 sm:w-28"
            onChange={(v) => setLocalVol(v)}
            onCommit={(v) => {
              onControl("volume", v);
              setLocalVol(null);
            }}
          />
          <span className="text-xs text-slate-400 w-9 text-right tabular-nums">
            {effectiveVol}%
          </span>
        </div>
      </div>
    </div>
  );
}
