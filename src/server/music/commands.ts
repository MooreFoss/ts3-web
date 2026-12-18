import { ts3Manager, type IncomingTextMessage } from "../ts3.js";
import { musicManager } from "./manager.js";
import { findSfxByQuery } from "./library.js";
import { resolveSmartInputToTrack } from "./resolvers/index.js";

function formatSec(sec: number): string {
  if (!sec || sec <= 0) return "--:--";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

async function reply(ev: IncomingTextMessage, text: string): Promise<void> {
  if (ev.targetmode === "private") {
    await ts3Manager.sendMessage(ev.invokerId, text);
  } else if (ev.targetmode === "server") {
    await ts3Manager.sendServerMessage(text);
  } else {
    await ts3Manager.sendChannelMessage(text);
  }
}

/** 处理 TS3 聊天框音乐指令（!play / !skip / !pause / !resume / !stop / !vol / !come / !queue / !np / !sfx / !help） */
async function handleTextCommand(ev: IncomingTextMessage): Promise<void> {
  const raw = ev.msg.trim();
  if (!raw.startsWith("!") && !raw.startsWith("！")) return;

  const normalized = raw.slice(1).trim();
  const spaceIdx = normalized.indexOf(" ");
  const cmd = (spaceIdx === -1 ? normalized : normalized.slice(0, spaceIdx)).toLowerCase();
  const arg = spaceIdx === -1 ? "" : normalized.slice(spaceIdx + 1).trim();

  try {
    switch (cmd) {
      case "play":
      case "p": {
        if (!arg) {
          await musicManager.resume();
          await reply(ev, "▶️ 已继续播放");
          return;
        }
        await reply(ev, `🔎 正在解析「${arg.slice(0, 40)}」...`);
        const track = await resolveSmartInputToTrack(arg, ev.invoker, "netease");
        const state = await musicManager.enqueue(track, false);
        const isCurrent = state.currentTrack?.id === track.id;
        await reply(
          ev,
          isCurrent
            ? `🎵 开始播放: ${track.title} - ${track.artist} [${formatSec(track.duration)}]`
            : `➕ 已加入队列 (#${state.queue.length}): ${track.title} - ${track.artist}`
        );
        return;
      }

      case "skip":
      case "s":
      case "next": {
        const state = await musicManager.skip();
        await reply(
          ev,
          state.currentTrack
            ? `⏭️ 已切歌，正在播放: ${state.currentTrack.title} - ${state.currentTrack.artist}`
            : "⏭️ 队列已播完，停止播放"
        );
        return;
      }

      case "pause": {
        await musicManager.pause();
        await reply(ev, "⏸️ 已暂停播放");
        return;
      }

      case "resume": {
        await musicManager.resume();
        await reply(ev, "▶️ 已继续播放");
        return;
      }

      case "stop": {
        await musicManager.stop();
        await reply(ev, "⏹️ 已停止播放");
        return;
      }

      case "vol":
      case "volume": {
        const v = Number(arg);
        if (!arg || Number.isNaN(v) || v < 0 || v > 100) {
          await reply(ev, `🔊 当前音量: ${musicManager.getState().volume}%（用法: !vol 0-100）`);
          return;
        }
        const state = await musicManager.setVolume(v);
        await reply(ev, `🔊 音量已设为 ${state.volume}%`);
        return;
      }

      case "come":
      case "join": {
        const cid = await ts3Manager.getClientChannelId(ev.invokerId);
        if (!cid) {
          await reply(ev, "❌ 无法获取你当前所在频道");
          return;
        }
        await musicManager.moveToChannel(cid);
        await reply(ev, "🚀 音乐机器人已来到你的频道！");
        return;
      }

      case "np":
      case "now": {
        const state = musicManager.getState();
        if (state.status === "live") {
          await reply(ev, `🎙️ 正在实时推流: ${state.liveStream.deviceLabel || "VoiceMeeter"}`);
          return;
        }
        if (!state.currentTrack) {
          await reply(ev, "💤 当前没有正在播放的歌曲");
          return;
        }
        await reply(
          ev,
          `🎵 正在播放: ${state.currentTrack.title} - ${state.currentTrack.artist} (${formatSec(
            state.position
          )} / ${formatSec(state.duration)}) | 点歌人: ${state.currentTrack.requestedBy}`
        );
        return;
      }

      case "queue":
      case "q": {
        const state = musicManager.getState();
        const lines: string[] = [];
        if (state.currentTrack) {
          lines.push(`▶ 当前: ${state.currentTrack.title} - ${state.currentTrack.artist}`);
        }
        if (state.queue.length === 0) {
          lines.push("📋 待播队列为空");
        } else {
          lines.push(`📋 待播队列 (${state.queue.length} 首):`);
          state.queue.slice(0, 5).forEach((t, idx) => {
            lines.push(`  ${idx + 1}. ${t.title} - ${t.artist} (${t.requestedBy})`);
          });
          if (state.queue.length > 5) {
            lines.push(`  ... 还有 ${state.queue.length - 5} 首`);
          }
        }
        await reply(ev, lines.join("\n"));
        return;
      }

      case "sfx": {
        if (!arg) {
          await reply(ev, "用法: !sfx <音效关键词>");
          return;
        }
        const item = await findSfxByQuery(arg);
        if (!item) {
          await reply(ev, `❌ 未找到包含「${arg}」的本地音效`);
          return;
        }
        await musicManager.playSfx(item.id);
        await reply(ev, `💥 插播音效: ${item.title}`);
        return;
      }

      case "help": {
        await reply(
          ev,
          [
            "🎵 音乐机器人指令帮助：",
            "  !play <歌名/B站链接/BV号/网易云链接/直链>  点歌入队",
            "  !skip / !pause / !resume / !stop  播控",
            "  !vol <0-100>  调节音量",
            "  !come  召唤音乐 Bot 到你的频道",
            "  !np / !queue  查看当前播放与队列",
            "  !sfx <音效名>  插播本地音效",
          ].join("\n")
        );
        return;
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await reply(ev, `❌ 执行失败: ${msg}`);
  }
}

let initialized = false;

export function registerChatCommands(): void {
  if (initialized) return;
  initialized = true;
  ts3Manager.addTextHook(handleTextCommand);
}
