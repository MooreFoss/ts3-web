import type { DailyRecapReport, RecapSessionDetail } from "@shared/types";

function formatDur(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}分${r}秒`;
  return `${r}秒`;
}

function wrapText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const lines: string[] = [];
  let current = "";
  for (const ch of text) {
    if (ch === "\n") {
      lines.push(current);
      current = "";
      continue;
    }
    const test = current + ch;
    if (ctx.measureText(test).width > maxWidth && current) {
      lines.push(current);
      current = ch;
    } else {
      current = test;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/**
 * 纯原生 Canvas 渲染高清「开黑战报分享长图」(PNG)，零第三方截图库兼容风险
 */
export function exportRecapPosterPng(
  source:
    | { kind: "session"; data: RecapSessionDetail }
    | { kind: "daily"; data: DailyRecapReport }
) {
  const W = 900;
  const PAD = 44;
  const CONTENT_W = W - PAD * 2;

  const isSession = source.kind === "session";
  const headline = isSession
    ? source.data.aiReport?.headline || source.data.title
    : source.data.headline;
  const subtitle = isSession
    ? source.data.aiReport?.subtitle || `${source.data.channelName} · ${source.data.dayKey}`
    : source.data.subtitle || `${source.data.dayKey} · 共 ${source.data.sessionCount} 场开黑合并`;
  const mood = isSession
    ? source.data.aiReport?.overallMood || "开黑声学档案"
    : source.data.overallMood;
  const summary = isSession ? source.data.aiReport?.summary || "" : source.data.summary;
  const mvp = isSession ? source.data.aiReport?.mvp : source.data.mvp;
  const personas = isSession
    ? source.data.aiReport?.personas || []
    : source.data.personas || [];
  const wordCloud = isSession
    ? source.data.aiReport?.wordCloud || []
    : source.data.wordCloud || [];
  const stats = isSession ? source.data.speakerStats : source.data.speakerStats;
  const durationSec = isSession ? source.data.durationSec : source.data.totalDurationSec;
  const effectiveSec = isSession
    ? source.data.effectiveSpeechSec
    : source.data.totalEffectiveSpeechSec;
  const dayKey = source.data.dayKey;

  // 预测量总高度
  const measureCanvas = document.createElement("canvas");
  const mctx = measureCanvas.getContext("2d")!;
  mctx.font = "bold 36px 'Microsoft YaHei', 'PingFang SC', sans-serif";
  const headlineLines = wrapText(mctx, headline, CONTENT_W - 40);
  mctx.font = "18px 'Microsoft YaHei', 'PingFang SC', sans-serif";
  const summaryLines = summary ? wrapText(mctx, summary, CONTENT_W - 48) : [];

  const personaBlockHeight = personas.slice(0, 8).reduce((acc, p) => {
    mctx.font = "16px 'Microsoft YaHei', 'PingFang SC', sans-serif";
    const roastLines = wrapText(mctx, p.roast || p.bestQuote || "", CONTENT_W - 72);
    return acc + 92 + roastLines.length * 24;
  }, 0);

  const totalHeight = Math.max(
    900,
    240 +
      headlineLines.length * 46 +
      (summaryLines.length > 0 ? 70 + summaryLines.length * 28 : 0) +
      (mvp ? 130 : 0) +
      (personas.length > 0 ? 60 + personaBlockHeight : 0) +
      (wordCloud.length > 0 ? 180 : 0) +
      (stats.length > 0 ? 80 + Math.min(6, stats.length) * 44 : 0) +
      90
  );

  const canvas = document.createElement("canvas");
  canvas.width = W * 2;
  canvas.height = totalHeight * 2;
  const ctx = canvas.getContext("2d")!;
  ctx.scale(2, 2);

  // 深海渐变背景
  const bg = ctx.createLinearGradient(0, 0, W, totalHeight);
  bg.addColorStop(0, "#020617");
  bg.addColorStop(0.45, "#0f172a");
  bg.addColorStop(1, "#090d1f");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, totalHeight);

  // 顶部光晕装饰
  const glow = ctx.createRadialGradient(W * 0.8, 80, 20, W * 0.8, 80, 380);
  glow.addColorStop(0, "rgba(56, 189, 248, 0.22)");
  glow.addColorStop(1, "rgba(56, 189, 248, 0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, 420);

  let y = 44;

  // 顶栏标签
  ctx.font = "bold 14px 'Microsoft YaHei', 'PingFang SC', sans-serif";
  ctx.fillStyle = "#38bdf8";
  ctx.fillText(`TS3 开黑日报 · ${dayKey}`, PAD, y + 16);

  // 氛围徽章
  const moodW = ctx.measureText(mood).width + 28;
  drawRoundedRect(ctx, W - PAD - moodW, y - 4, moodW, 30, 15);
  ctx.fillStyle = "rgba(16, 185, 129, 0.2)";
  ctx.fill();
  ctx.strokeStyle = "rgba(52, 211, 153, 0.45)";
  ctx.stroke();
  ctx.fillStyle = "#6ee7b7";
  ctx.fillText(mood, W - PAD - moodW + 14, y + 16);

  y += 46;

  // 主标题
  ctx.font = "bold 36px 'Microsoft YaHei', 'PingFang SC', sans-serif";
  ctx.fillStyle = "#f8fafc";
  for (const line of headlineLines) {
    ctx.fillText(line, PAD, y + 32);
    y += 46;
  }

  // 副标题与指标
  ctx.font = "16px 'Microsoft YaHei', 'PingFang SC', sans-serif";
  ctx.fillStyle = "#94a3b8";
  ctx.fillText(
    `${subtitle}  |  总时长 ${formatDur(durationSec)}  ·  有效人声 ${formatDur(effectiveSec)}  ·  ${stats.length} 人参战`,
    PAD,
    y + 18
  );
  y += 42;

  // 综述卡片
  if (summaryLines.length > 0) {
    const boxH = 38 + summaryLines.length * 28;
    drawRoundedRect(ctx, PAD, y, CONTENT_W, boxH, 16);
    ctx.fillStyle = "rgba(255, 255, 255, 0.05)";
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.1)";
    ctx.stroke();

    ctx.font = "18px 'Microsoft YaHei', 'PingFang SC', sans-serif";
    ctx.fillStyle = "#e2e8f0";
    let sy = y + 34;
    for (const line of summaryLines) {
      ctx.fillText(line, PAD + 24, sy);
      sy += 28;
    }
    y += boxH + 22;
  }

  // MVP 颁奖卡
  if (mvp) {
    drawRoundedRect(ctx, PAD, y, CONTENT_W, 102, 16);
    const mvpGrad = ctx.createLinearGradient(PAD, y, PAD + CONTENT_W, y + 102);
    mvpGrad.addColorStop(0, "rgba(245, 158, 11, 0.22)");
    mvpGrad.addColorStop(1, "rgba(244, 63, 94, 0.16)");
    ctx.fillStyle = mvpGrad;
    ctx.fill();
    ctx.strokeStyle = "rgba(251, 191, 36, 0.4)";
    ctx.stroke();

    ctx.font = "bold 14px 'Microsoft YaHei', 'PingFang SC', sans-serif";
    ctx.fillStyle = "#fcd34d";
    ctx.fillText("🏆 本场最佳节目效果 MVP", PAD + 22, y + 28);

    ctx.font = "bold 24px 'Microsoft YaHei', 'PingFang SC', sans-serif";
    ctx.fillStyle = "#ffffff";
    ctx.fillText(`${mvp.speaker}  ·  「${mvp.title}」`, PAD + 22, y + 60);

    ctx.font = "15px 'Microsoft YaHei', 'PingFang SC', sans-serif";
    ctx.fillStyle = "#fde68a";
    ctx.fillText(mvp.reason.slice(0, 52), PAD + 22, y + 86);
    y += 124;
  }

  // 个人战报画像
  if (personas.length > 0) {
    ctx.font = "bold 20px 'Microsoft YaHei', 'PingFang SC', sans-serif";
    ctx.fillStyle = "#f1f5f9";
    ctx.fillText("🎭 成员趣味画像", PAD, y + 22);
    y += 38;

    for (const p of personas.slice(0, 8)) {
      const roast = p.roast || p.bestQuote || "";
      ctx.font = "16px 'Microsoft YaHei', 'PingFang SC', sans-serif";
      const lines = wrapText(ctx, roast, CONTENT_W - 72);
      const cardH = 74 + lines.length * 24;

      drawRoundedRect(ctx, PAD, y, CONTENT_W, cardH, 14);
      ctx.fillStyle = "rgba(255, 255, 255, 0.045)";
      ctx.fill();
      ctx.strokeStyle = "rgba(255, 255, 255, 0.09)";
      ctx.stroke();

      ctx.font = "bold 19px 'Microsoft YaHei', 'PingFang SC', sans-serif";
      ctx.fillStyle = "#ffffff";
      ctx.fillText(`${p.badge || "🎮"} ${p.speaker}`, PAD + 20, y + 30);

      ctx.font = "bold 14px 'Microsoft YaHei', 'PingFang SC', sans-serif";
      ctx.fillStyle = "#38bdf8";
      ctx.fillText(`「${p.title}」  ·  ${p.mood}`, PAD + 20, y + 54);

      ctx.font = "16px 'Microsoft YaHei', 'PingFang SC', sans-serif";
      ctx.fillStyle = "#cbd5e1";
      let ry = y + 80;
      for (const l of lines) {
        ctx.fillText(l, PAD + 20, ry);
        ry += 24;
      }
      y += cardH + 14;
    }
    y += 10;
  }

  // 词云胶囊
  if (wordCloud.length > 0) {
    ctx.font = "bold 20px 'Microsoft YaHei', 'PingFang SC', sans-serif";
    ctx.fillStyle = "#f1f5f9";
    ctx.fillText("☁️ 今日热词词云", PAD, y + 22);
    y += 40;

    let cx = PAD;
    let cy = y;
    const palette = ["#38bdf8", "#34d399", "#fbbf24", "#fb7185", "#c084fc", "#60a5fa"];
    for (let i = 0; i < Math.min(20, wordCloud.length); i++) {
      const w = wordCloud[i];
      const fontSize = Math.round(14 + Math.min(10, w.weight) * 1.1);
      ctx.font = `bold ${fontSize}px 'Microsoft YaHei', 'PingFang SC', sans-serif`;
      const tw = ctx.measureText(w.word).width + 24;
      if (cx + tw > W - PAD) {
        cx = PAD;
        cy += 42;
      }
      if (cy - y > 120) break;
      drawRoundedRect(ctx, cx, cy, tw, 32, 16);
      ctx.fillStyle = "rgba(255, 255, 255, 0.07)";
      ctx.fill();
      ctx.fillStyle = palette[i % palette.length];
      ctx.fillText(w.word, cx + 12, cy + 22);
      cx += tw + 10;
    }
    y = cy + 56;
  }

  // 声学排行榜
  if (stats.length > 0) {
    ctx.font = "bold 20px 'Microsoft YaHei', 'PingFang SC', sans-serif";
    ctx.fillStyle = "#f1f5f9";
    ctx.fillText("📊 声学数据排行", PAD, y + 22);
    y += 38;

    for (const s of stats.slice(0, 6)) {
      ctx.font = "15px 'Microsoft YaHei', 'PingFang SC', sans-serif";
      ctx.fillStyle = "#e2e8f0";
      ctx.fillText(s.speaker, PAD, y + 18);

      const barX = PAD + 170;
      const barW = 360;
      drawRoundedRect(ctx, barX, y + 6, barW, 14, 7);
      ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
      ctx.fill();

      const fillW = Math.max(10, (Math.min(100, s.speakingRatio) / 100) * barW);
      drawRoundedRect(ctx, barX, y + 6, fillW, 14, 7);
      ctx.fillStyle = s.clippingCount > 0 ? "#fb7185" : "#38bdf8";
      ctx.fill();

      ctx.fillStyle = "#94a3b8";
      ctx.fillText(
        `${formatDur(s.speakingSec)} (${s.speakingRatio}%) · 峰值 ${s.peakDb}dB${s.clippingCount > 0 ? ` · 爆麦${s.clippingCount}` : ""}`,
        barX + barW + 16,
        y + 18
      );
      y += 38;
    }
  }

  // 页脚
  ctx.font = "13px 'Microsoft YaHei', 'PingFang SC', sans-serif";
  ctx.fillStyle = "#64748b";
  ctx.fillText(
    `Generated by ts3-web 开黑日报  ·  ${new Date().toLocaleString("zh-CN")}`,
    PAD,
    totalHeight - 24
  );

  const link = document.createElement("a");
  link.download = `TS3开黑战报_${dayKey}.png`;
  link.href = canvas.toDataURL("image/png");
  link.click();
}
