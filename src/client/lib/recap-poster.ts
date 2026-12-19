import type { DailyRecapReport, RecapSessionDetail } from "@shared/types";

const FONT_FAMILY = "'Microsoft YaHei', 'PingFang SC', 'Noto Sans SC', system-ui, sans-serif";
const NO_LINE_START_PUNCT = new Set(["，", "。", "！", "？", "：", "；", "、", "”", "’", "）", "》", "】", ".", ",", "!", "?", ";", ":", ")"]);

function formatDur(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}分${r}秒`;
  return `${r}秒`;
}

function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

/** 避头点中文换行（防止句号/逗号出现在行首，同时不硬拆连续英文单词） */
function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  const paragraphs = text.split("\n");
  for (const para of paragraphs) {
    if (!para) {
      lines.push("");
      continue;
    }
    const tokens = para.match(/[A-Za-z0-9._-]+|\s+|./g) || [];
    let current = "";
    for (const tok of tokens) {
      const test = current + tok;
      if (ctx.measureText(test).width > maxWidth && current) {
        if (tok.length === 1 && NO_LINE_START_PUNCT.has(tok)) {
          lines.push(current + tok);
          current = "";
        } else {
          lines.push(current.trimEnd());
          current = tok.trimStart();
        }
      } else {
        current = test;
      }
    }
    if (current) lines.push(current.trimEnd());
  }
  return lines;
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let out = "";
  for (const ch of text) {
    if (ctx.measureText(out + ch + "…").width > maxWidth) break;
    out += ch;
  }
  return out + "…";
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

/** 绘制固定几何矢量小标，避免不同操作系统 Emoji 字体渲染成空框 */
function drawBadgeDot(ctx: CanvasRenderingContext2D, x: number, y: number, color: string) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, 5, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
}

export type PosterSource =
  | { kind: "session"; data: RecapSessionDetail }
  | { kind: "daily"; data: DailyRecapReport };

/**
 * 单套测量 + 绘制同源渲染引擎：
 * - 彻底消除高度估算偏差导致的底部大面积留白或文字裁切
 * - 完整包含：精选高光名场面（含手剪）、MVP（全换行）、队友真实金句 + 锐评、全部热词词云、声学排行
 * - 返回 PNG DataURL 与推荐下载文件名，供弹窗预览后再一键下载发群
 */
export function renderRecapPosterPng(source: PosterSource): { dataUrl: string; filename: string } {
  const W = 900;
  const PAD = 44;
  const CONTENT_W = W - PAD * 2;

  const isSession = source.kind === "session";
  const dayKey = source.data.dayKey;
  const headline = isSession
    ? source.data.aiReport?.headline || source.data.title
    : source.data.headline;
  const subtitle = isSession
    ? source.data.aiReport?.subtitle || `${source.data.channelName} · ${source.data.title}`
    : source.data.subtitle || `${source.data.dayKey} · 共 ${source.data.sessionCount} 场开黑合并`;
  const mood = isSession
    ? source.data.aiReport?.overallMood || "开黑声学档案"
    : source.data.overallMood;
  const summary = isSession ? source.data.aiReport?.summary || "" : source.data.summary;
  const chapters = isSession ? source.data.aiReport?.chapters || [] : [];
  const mvp = isSession ? source.data.aiReport?.mvp : source.data.mvp;
  const personas = isSession
    ? source.data.aiReport?.personas || []
    : source.data.personas || [];
  const wordCloud = isSession
    ? source.data.aiReport?.wordCloud || []
    : source.data.wordCloud || [];
  const stats = source.data.speakerStats;
  const highlights = isSession ? source.data.highlights : [];
  const events = isSession ? source.data.aiReport?.events || [] : source.data.events || [];
  const durationSec = isSession ? source.data.durationSec : source.data.totalDurationSec;
  const effectiveSec = isSession
    ? source.data.effectiveSpeechSec
    : source.data.totalEffectiveSpeechSec;

  const palette = ["#38bdf8", "#34d399", "#fbbf24", "#fb7185", "#c084fc", "#60a5fa"];

  // 同一套渲染函数：dryRun=true 时纯计算最终精确高度，dryRun=false 时实际绘制到精确高度画布
  const runLayout = (ctx: CanvasRenderingContext2D, dryRun: boolean): number => {
    let y = 44;

    // 1. 顶栏标签与氛围徽章
    ctx.font = `bold 14px ${FONT_FAMILY}`;
    if (!dryRun) {
      ctx.fillStyle = "#38bdf8";
      ctx.fillText(
        isSession ? `TS3 开黑日报 · ${dayKey}` : `TS3 当日总战报 · ${dayKey}`,
        PAD,
        y + 16
      );
    }

    const moodW = Math.min(240, ctx.measureText(mood).width + 28);
    if (!dryRun) {
      drawRoundedRect(ctx, W - PAD - moodW, y - 4, moodW, 28, 14);
      ctx.fillStyle = "rgba(16, 185, 129, 0.2)";
      ctx.fill();
      ctx.strokeStyle = "rgba(52, 211, 153, 0.45)";
      ctx.stroke();
      ctx.fillStyle = "#6ee7b7";
      ctx.fillText(truncateText(ctx, mood, moodW - 22), W - PAD - moodW + 14, y + 15);
    }
    y += 42;

    // 2. 主标题（自适应换行）
    ctx.font = `bold 34px ${FONT_FAMILY}`;
    const headlineLines = wrapText(ctx, headline, CONTENT_W);
    for (const line of headlineLines) {
      if (!dryRun) {
        ctx.fillStyle = "#f8fafc";
        ctx.fillText(line, PAD, y + 30);
      }
      y += 44;
    }

    // 3. 副标题独立成段（绝不与元数据挤一行裁切）
    if (subtitle) {
      ctx.font = `16px ${FONT_FAMILY}`;
      const subLines = wrapText(ctx, subtitle, CONTENT_W);
      for (const line of subLines) {
        if (!dryRun) {
          ctx.fillStyle = "#7dd3fc";
          ctx.fillText(line, PAD, y + 16);
        }
        y += 24;
      }
      y += 4;
    }

    // 4. 关键元数据独立一行
    ctx.font = `14px ${FONT_FAMILY}`;
    const metaLine = `${stats.length} 人参战  ·  总时长 ${formatDur(durationSec)}  ·  有效人声 ${formatDur(effectiveSec)}${highlights.length > 0 ? `  ·  ${highlights.length} 段高光` : ""}`;
    if (!dryRun) {
      ctx.fillStyle = "#94a3b8";
      ctx.fillText(truncateText(ctx, metaLine, CONTENT_W), PAD, y + 16);
    }
    y += 36;

    // 5. 今晚回顾正文卡片（长场按自然大阶段展开，短场直接展示整段复盘）
    if (chapters.length > 0) {
      if (summary) {
        ctx.font = `16px ${FONT_FAMILY}`;
        const leadLines = wrapText(ctx, summary, CONTENT_W - 40);
        const leadH = 26 + leadLines.length * 25 + 14;
        if (!dryRun) {
          drawRoundedRect(ctx, PAD, y, CONTENT_W, leadH, 14);
          ctx.fillStyle = "rgba(56, 189, 248, 0.08)";
          ctx.fill();
          ctx.strokeStyle = "rgba(56, 189, 248, 0.22)";
          ctx.stroke();
          ctx.fillStyle = "#e2e8f0";
          let ly = y + 32;
          for (const l of leadLines) {
            ctx.fillText(l, PAD + 20, ly);
            ly += 25;
          }
        }
        y += leadH + 16;
      }

      if (!dryRun) {
        drawBadgeDot(ctx, PAD + 6, y + 14, "#38bdf8");
        ctx.font = `bold 19px ${FONT_FAMILY}`;
        ctx.fillStyle = "#f1f5f9";
        ctx.fillText(`今晚故事线 (${chapters.length} 个阶段)`, PAD + 18, y + 20);
      }
      y += 36;

      for (const ch of chapters) {
        const cleanBody = ch.summary.replace(/[\[【]\d{1,2}:\d{2}(?::\d{2})?[\]】]/g, "").replace(/\s{2,}/g, " ").trim();
        ctx.font = `16px ${FONT_FAMILY}`;
        const bodyLines = wrapText(ctx, cleanBody, CONTENT_W - 44);
        const cardH = 52 + bodyLines.length * 25 + 14;
        if (!dryRun) {
          drawRoundedRect(ctx, PAD, y, CONTENT_W, cardH, 14);
          ctx.fillStyle = "rgba(255, 255, 255, 0.045)";
          ctx.fill();
          ctx.strokeStyle = "rgba(255, 255, 255, 0.09)";
          ctx.stroke();

          ctx.font = `bold 16px ${FONT_FAMILY}`;
          ctx.fillStyle = "#7dd3fc";
          ctx.fillText(truncateText(ctx, ch.title, CONTENT_W - 220), PAD + 20, y + 28);

          const timeTag = ch.wallTimeRange || ch.timeRange;
          ctx.font = `12px monospace`;
          ctx.fillStyle = "#94a3b8";
          const tw = ctx.measureText(timeTag).width;
          ctx.fillText(timeTag, PAD + CONTENT_W - 20 - tw, y + 27);

          ctx.font = `16px ${FONT_FAMILY}`;
          ctx.fillStyle = "#e2e8f0";
          let cy = y + 54;
          for (const l of bodyLines) {
            ctx.fillText(l, PAD + 20, cy);
            cy += 25;
          }
        }
        y += cardH + 12;
      }
      y += 8;
    } else if (summary) {
      const blocks = summary
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((line) => {
          const hm = line.match(/^#{2,4}\s+(.+)$/);
          if (hm) {
            return { kind: "heading" as const, text: hm[1].trim(), lines: [hm[1].trim()] };
          }
          ctx.font = `17px ${FONT_FAMILY}`;
          return { kind: "para" as const, text: line, lines: wrapText(ctx, line, CONTENT_W - 44) };
        });

      let innerH = 26;
      blocks.forEach((b, bi) => {
        if (b.kind === "heading") {
          innerH += (bi > 0 ? 12 : 0) + 28;
        } else {
          innerH += b.lines.length * 27 + (bi < blocks.length - 1 ? 8 : 0);
        }
      });
      const boxH = innerH + 14;

      if (!dryRun) {
        drawRoundedRect(ctx, PAD, y, CONTENT_W, boxH, 16);
        ctx.fillStyle = "rgba(255, 255, 255, 0.05)";
        ctx.fill();
        ctx.strokeStyle = "rgba(255, 255, 255, 0.1)";
        ctx.stroke();

        let sy = y + 32;
        blocks.forEach((b, bi) => {
          if (b.kind === "heading") {
            if (bi > 0) sy += 12;
            ctx.font = `bold 16px ${FONT_FAMILY}`;
            ctx.fillStyle = "#7dd3fc";
            ctx.fillText(`· ${b.text}`, PAD + 22, sy);
            sy += 28;
          } else {
            ctx.font = `17px ${FONT_FAMILY}`;
            ctx.fillStyle = "#e2e8f0";
            for (const l of b.lines) {
              ctx.fillText(l, PAD + 22, sy);
              sy += 27;
            }
            if (bi < blocks.length - 1) sy += 8;
          }
        });
      }
      y += boxH + 20;
    }

    // 6. MVP 颁奖卡（仅确实有出彩人物时展示）
    if (mvp && mvp.speaker) {
      ctx.font = `bold 22px ${FONT_FAMILY}`;
      const mvpTitleText = mvp.title ? `${mvp.speaker} ·「${mvp.title}」` : mvp.speaker;
      const mvpTitleLines = wrapText(ctx, mvpTitleText, CONTENT_W - 44);
      ctx.font = `15px ${FONT_FAMILY}`;
      const mvpReasonLines = mvp.reason ? wrapText(ctx, mvp.reason, CONTENT_W - 44) : [];
      const boxH = 44 + mvpTitleLines.length * 30 + mvpReasonLines.length * 22 + 12;

      if (!dryRun) {
        drawRoundedRect(ctx, PAD, y, CONTENT_W, boxH, 16);
        const mvpGrad = ctx.createLinearGradient(PAD, y, PAD + CONTENT_W, y + boxH);
        mvpGrad.addColorStop(0, "rgba(245, 158, 11, 0.22)");
        mvpGrad.addColorStop(1, "rgba(244, 63, 94, 0.15)");
        ctx.fillStyle = mvpGrad;
        ctx.fill();
        ctx.strokeStyle = "rgba(251, 191, 36, 0.42)";
        ctx.stroke();

        drawBadgeDot(ctx, PAD + 26, y + 24, "#fbbf24");
        ctx.font = `bold 14px ${FONT_FAMILY}`;
        ctx.fillStyle = "#fcd34d";
        ctx.fillText(isSession ? "今晚焦点人物" : "今日焦点人物", PAD + 38, y + 29);

        let my = y + 58;
        ctx.font = `bold 22px ${FONT_FAMILY}`;
        ctx.fillStyle = "#ffffff";
        for (const l of mvpTitleLines) {
          ctx.fillText(l, PAD + 22, my);
          my += 30;
        }
        ctx.font = `15px ${FONT_FAMILY}`;
        ctx.fillStyle = "#fde68a";
        for (const l of mvpReasonLines) {
          ctx.fillText(l, PAD + 22, my);
          my += 22;
        }
      }
      y += boxH + 22;
    }

    // 7. 精选高光名场面（优先展示手动+AI高光，长场最多 8 段；无高光时回退展示关键时间点）
    const topHighlights = highlights.slice(0, 8);
    if (topHighlights.length > 0) {
      if (!dryRun) {
        drawBadgeDot(ctx, PAD + 6, y + 14, "#fbbf24");
        ctx.font = `bold 19px ${FONT_FAMILY}`;
        ctx.fillStyle = "#f1f5f9";
        ctx.fillText(`精选名场面高光 (${highlights.length} 段)`, PAD + 18, y + 20);
      }
      y += 36;

      for (const hl of topHighlights) {
        ctx.font = `14px ${FONT_FAMILY}`;
        const reasonLines = hl.reason ? wrapText(ctx, hl.reason, CONTENT_W - 128) : [];
        const rowH = Math.max(54, 34 + reasonLines.length * 20);
        if (!dryRun) {
          drawRoundedRect(ctx, PAD, y, CONTENT_W, rowH, 12);
          ctx.fillStyle = hl.custom ? "rgba(192, 132, 252, 0.1)" : "rgba(251, 191, 36, 0.08)";
          ctx.fill();
          ctx.strokeStyle = hl.custom ? "rgba(192, 132, 252, 0.3)" : "rgba(251, 191, 36, 0.25)";
          ctx.stroke();

          ctx.font = `bold 13px monospace`;
          ctx.fillStyle = hl.custom ? "#d8b4fe" : "#fcd34d";
          ctx.fillText(formatClock(hl.startSec), PAD + 16, y + 24);

          ctx.font = `bold 16px ${FONT_FAMILY}`;
          ctx.fillStyle = "#ffffff";
          ctx.fillText(truncateText(ctx, hl.title, CONTENT_W - 130), PAD + 92, y + 24);

          ctx.font = `13px ${FONT_FAMILY}`;
          ctx.fillStyle = "#cbd5e1";
          let ry = y + 46;
          for (const l of reasonLines.slice(0, 2)) {
            ctx.fillText(l, PAD + 92, ry);
            ry += 20;
          }
        }
        y += rowH + 10;
      }
      y += 12;
    } else if (events.length > 0) {
      if (!dryRun) {
        drawBadgeDot(ctx, PAD + 6, y + 14, "#38bdf8");
        ctx.font = `bold 19px ${FONT_FAMILY}`;
        ctx.fillStyle = "#f1f5f9";
        ctx.fillText("本场大事件时间线", PAD + 18, y + 20);
      }
      y += 36;
      for (const ev of events.slice(0, 5)) {
        const rowH = 52;
        if (!dryRun) {
          drawRoundedRect(ctx, PAD, y, CONTENT_W, rowH, 12);
          ctx.fillStyle = "rgba(255, 255, 255, 0.04)";
          ctx.fill();
          ctx.font = `bold 13px monospace`;
          ctx.fillStyle = "#7dd3fc";
          ctx.fillText(ev.timeLabel || formatClock(ev.offsetSec), PAD + 16, y + 23);
          ctx.font = `bold 15px ${FONT_FAMILY}`;
          ctx.fillStyle = "#ffffff";
          ctx.fillText(truncateText(ctx, ev.title, CONTENT_W - 120), PAD + 92, y + 23);
          ctx.font = `13px ${FONT_FAMILY}`;
          ctx.fillStyle = "#94a3b8";
          ctx.fillText(truncateText(ctx, ev.description, CONTENT_W - 120), PAD + 92, y + 42);
        }
        y += rowH + 8;
      }
      y += 12;
    }

    // 8. 成员趣味画像（同时展示真实金句 + 锐评，不再互相覆盖；全员展示不截断）
    if (personas.length > 0) {
      if (!dryRun) {
        drawBadgeDot(ctx, PAD + 6, y + 14, "#34d399");
        ctx.font = `bold 19px ${FONT_FAMILY}`;
        ctx.fillStyle = "#f1f5f9";
        ctx.fillText(`今晚的队友们 (${personas.length} 人)`, PAD + 18, y + 20);
      }
      y += 36;

      for (const p of personas) {
        ctx.font = `italic 15px ${FONT_FAMILY}`;
        const quoteLines = p.bestQuote
          ? wrapText(ctx, `“${p.bestQuote}”`, CONTENT_W - 56)
          : [];
        ctx.font = `15px ${FONT_FAMILY}`;
        const roastLines = p.roast ? wrapText(ctx, p.roast, CONTENT_W - 44) : [];
        const quoteBoxH = quoteLines.length > 0 ? 16 + quoteLines.length * 22 : 0;
        const cardH =
          64 +
          (quoteBoxH > 0 ? quoteBoxH + 10 : 0) +
          roastLines.length * 22 +
          12;

        if (!dryRun) {
          drawRoundedRect(ctx, PAD, y, CONTENT_W, cardH, 14);
          ctx.fillStyle = "rgba(255, 255, 255, 0.045)";
          ctx.fill();
          ctx.strokeStyle = "rgba(255, 255, 255, 0.09)";
          ctx.stroke();

          ctx.font = `bold 18px ${FONT_FAMILY}`;
          ctx.fillStyle = "#ffffff";
          ctx.fillText(truncateText(ctx, `${p.speaker}`, CONTENT_W - 220), PAD + 20, y + 28);

          ctx.font = `bold 14px ${FONT_FAMILY}`;
          ctx.fillStyle = "#38bdf8";
          ctx.fillText(
            truncateText(ctx, `「${p.title}」 · ${p.mood}`, CONTENT_W - 40),
            PAD + 20,
            y + 52
          );

          let py = y + 66;
          if (quoteBoxH > 0) {
            drawRoundedRect(ctx, PAD + 18, py, CONTENT_W - 36, quoteBoxH, 8);
            ctx.fillStyle = "rgba(245, 158, 11, 0.12)";
            ctx.fill();
            ctx.font = `italic 15px ${FONT_FAMILY}`;
            ctx.fillStyle = "#fde68a";
            let qy = py + 22;
            for (const ql of quoteLines) {
              ctx.fillText(ql, PAD + 28, qy);
              qy += 22;
            }
            py += quoteBoxH + 10;
          }

          ctx.font = `15px ${FONT_FAMILY}`;
          ctx.fillStyle = "#cbd5e1";
          for (const rl of roastLines) {
            ctx.fillText(rl, PAD + 20, py + 14);
            py += 22;
          }
        }
        y += cardH + 12;
      }
      y += 10;
    }

    // 9. 热词词云（完全自适应行数，绝不硬砍）
    if (wordCloud.length > 0) {
      if (!dryRun) {
        drawBadgeDot(ctx, PAD + 6, y + 14, "#c084fc");
        ctx.font = `bold 19px ${FONT_FAMILY}`;
        ctx.fillStyle = "#f1f5f9";
        ctx.fillText("本场高频热词", PAD + 18, y + 20);
      }
      y += 38;

      let cx = PAD;
      let cy = y;
      for (let i = 0; i < Math.min(24, wordCloud.length); i++) {
        const w = wordCloud[i];
        const fontSize = Math.round(13 + Math.min(10, w.weight) * 0.9);
        ctx.font = `bold ${fontSize}px ${FONT_FAMILY}`;
        const tw = Math.min(CONTENT_W, ctx.measureText(w.word).width + 24);
        if (cx + tw > W - PAD && cx > PAD) {
          cx = PAD;
          cy += 38;
        }
        if (!dryRun) {
          drawRoundedRect(ctx, cx, cy, tw, 30, 15);
          ctx.fillStyle = "rgba(255, 255, 255, 0.07)";
          ctx.fill();
          ctx.fillStyle = palette[i % palette.length];
          ctx.fillText(truncateText(ctx, w.word, tw - 18), cx + 12, cy + 20);
        }
        cx += tw + 9;
      }
      y = cy + 48;
    }

    // 10. 声学发言排行（全员展示，动态省略超长昵称）
    if (stats.length > 0) {
      if (!dryRun) {
        drawBadgeDot(ctx, PAD + 6, y + 14, "#fb7185");
        ctx.font = `bold 19px ${FONT_FAMILY}`;
        ctx.fillStyle = "#f1f5f9";
        ctx.fillText("成员发言与音量排行", PAD + 18, y + 20);
      }
      y += 36;

      for (const s of stats) {
        if (!dryRun) {
          ctx.font = `14px ${FONT_FAMILY}`;
          ctx.fillStyle = "#e2e8f0";
          ctx.fillText(truncateText(ctx, s.speaker, 156), PAD, y + 17);

          const barX = PAD + 168;
          const barW = 320;
          drawRoundedRect(ctx, barX, y + 6, barW, 12, 6);
          ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
          ctx.fill();

          const fillW = Math.max(8, (Math.min(100, s.speakingRatio) / 100) * barW);
          drawRoundedRect(ctx, barX, y + 6, fillW, 12, 6);
          ctx.fillStyle = s.clippingCount > 0 ? "#fb7185" : "#38bdf8";
          ctx.fill();

          ctx.fillStyle = "#94a3b8";
          ctx.fillText(
            `${formatDur(s.speakingSec)} (${s.speakingRatio}%) · ${s.utteranceCount} 句${s.clippingCount >= 5 ? ` · 爆麦 ${s.clippingCount} 次` : ""}`,
            barX + barW + 14,
            y + 17
          );
        }
        y += 34;
      }
      y += 12;
    }

    // 11. 页脚
    if (!dryRun) {
      ctx.font = `12px ${FONT_FAMILY}`;
      ctx.fillStyle = "#64748b";
      ctx.fillText(
        `Generated by ts3-web 开黑日报  ·  ${new Date().toLocaleString("zh-CN")}`,
        PAD,
        y + 18
      );
    }
    return y + 44;
  };

  // 第一遍：精确测量真实高度（无任何硬编码 Math.max(900) 留白）
  const measureCanvas = document.createElement("canvas");
  measureCanvas.width = W;
  measureCanvas.height = 100;
  const mctx = measureCanvas.getContext("2d")!;
  const totalHeight = Math.max(360, runLayout(mctx, true));

  // 第二遍：2x 高清实际绘制
  const canvas = document.createElement("canvas");
  canvas.width = W * 2;
  canvas.height = totalHeight * 2;
  const ctx = canvas.getContext("2d")!;
  ctx.scale(2, 2);

  const bg = ctx.createLinearGradient(0, 0, W, totalHeight);
  bg.addColorStop(0, "#020617");
  bg.addColorStop(0.5, "#0f172a");
  bg.addColorStop(1, "#090d1f");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, totalHeight);

  const glow = ctx.createRadialGradient(W * 0.82, 70, 20, W * 0.82, 70, 360);
  glow.addColorStop(0, "rgba(56, 189, 248, 0.2)");
  glow.addColorStop(1, "rgba(56, 189, 248, 0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, Math.min(totalHeight, 400));

  runLayout(ctx, false);

  const safeSlug = (isSession ? source.data.title : "当日总战报")
    .replace(/[\\/:*?"<>|\s]+/g, "_")
    .slice(0, 20);
  const filename = `TS3开黑战报_${dayKey}_${safeSlug}.png`;

  return {
    dataUrl: canvas.toDataURL("image/png"),
    filename,
  };
}
