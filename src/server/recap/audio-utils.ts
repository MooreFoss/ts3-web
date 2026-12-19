import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { baseConfig } from "../config.js";
import type { RecapUtterance } from "../../shared/types.js";

/** 录制器统一内部混音与 AI 输入格式：16kHz 单声道 16-bit Signed LE PCM */
export const RECORDER_SAMPLE_RATE = 16000;
export const RECORDER_BYTES_PER_SAMPLE = 2;
export const RECORDER_BYTES_PER_SEC = RECORDER_SAMPLE_RATE * RECORDER_BYTES_PER_SAMPLE;

let ffmpegAvailableCache: boolean | null = null;

/** 检测当前运行环境是否可用 ffmpeg（Docker 容器内默认已安装） */
export function hasFfmpeg(): boolean {
  if (ffmpegAvailableCache !== null) return ffmpegAvailableCache;
  try {
    const res = spawnSync(baseConfig.music.ffmpegPath || "ffmpeg", ["-version"], {
      stdio: "ignore",
      timeout: 3000,
    });
    ffmpegAvailableCache = res.status === 0;
  } catch {
    ffmpegAvailableCache = false;
  }
  return ffmpegAvailableCache;
}

/** 执行 ffmpeg 命令并返回 Promise */
function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(baseConfig.music.ffmpegPath || "ffmpeg", args, {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg 退出码 ${code}: ${stderr.trim().slice(-300)}`));
    });
  });
}

/** 构造 16kHz 单声道 16-bit PCM WAV 文件头（44 字节） */
export function buildWavHeader(pcmByteLength: number, sampleRate = RECORDER_SAMPLE_RATE): Buffer {
  const hdr = Buffer.alloc(44);
  hdr.write("RIFF", 0);
  hdr.writeUInt32LE(36 + pcmByteLength, 4);
  hdr.write("WAVEfmt ", 8);
  hdr.writeUInt32LE(16, 16); // fmt chunk size
  hdr.writeUInt16LE(1, 20); // PCM
  hdr.writeUInt16LE(1, 22); // mono
  hdr.writeUInt32LE(sampleRate, 24);
  hdr.writeUInt32LE(sampleRate * 2, 28); // byte rate
  hdr.writeUInt16LE(2, 32); // block align
  hdr.writeUInt16LE(16, 34); // bits per sample
  hdr.write("data", 36);
  hdr.writeUInt32LE(pcmByteLength, 40);
  return hdr;
}

/**
 * 将录制生成的 16kHz mono Int16 PCM 封装为最终存档音频：
 * - 有 ffmpeg：压成 64kbps MP3（约 28MB/小时，浏览器全平台原生拖拽播放）
 * - 无 ffmpeg（如本地 Windows 开发环境）：优雅回退为 16kHz 单声道 WAV
 */
export async function encodePcmToArchiveAudio(
  pcmPath: string,
  outDir: string,
  baseName = "full"
): Promise<{ filename: string; fullPath: string; mimeType: string; size: number }> {
  await fs.promises.mkdir(outDir, { recursive: true });

  if (hasFfmpeg()) {
    const filename = `${baseName}.mp3`;
    const fullPath = path.join(outDir, filename);
    await runFfmpeg([
      "-y",
      "-f",
      "s16le",
      "-ar",
      String(RECORDER_SAMPLE_RATE),
      "-ac",
      "1",
      "-i",
      pcmPath,
      "-c:a",
      "libmp3lame",
      "-b:a",
      "64k",
      "-ar",
      String(RECORDER_SAMPLE_RATE),
      "-ac",
      "1",
      fullPath,
    ]);
    const stat = await fs.promises.stat(fullPath);
    return { filename, fullPath, mimeType: "audio/mpeg", size: stat.size };
  }

  // 无 ffmpeg 时的纯 Node 回退：直接拼接 WAV 头与 PCM 流
  const filename = `${baseName}.wav`;
  const fullPath = path.join(outDir, filename);
  const pcmStat = await fs.promises.stat(pcmPath);
  const header = buildWavHeader(pcmStat.size);

  await new Promise<void>((resolve, reject) => {
    const ws = fs.createWriteStream(fullPath);
    ws.on("error", reject);
    ws.on("finish", resolve);
    ws.write(header);
    const rs = fs.createReadStream(pcmPath);
    rs.on("error", reject);
    rs.pipe(ws);
  });

  const stat = await fs.promises.stat(fullPath);
  return { filename, fullPath, mimeType: "audio/wav", size: stat.size };
}

/**
 * 将任意已存档音频（MP3/WAV）还原为 16kHz mono 16-bit PCM Buffer，
 * 用于在停录后随时按需组装紧凑 WAV 喂给多模态模型。
 */
export async function decodeArchiveAudioToPcm16k(audioPath: string): Promise<Buffer> {
  const ext = path.extname(audioPath).toLowerCase();

  // 若本身就是我们生成的 16kHz mono WAV，可直接零成本读取 PCM 区域
  if (ext === ".wav") {
    const raw = await fs.promises.readFile(audioPath);
    let offset = 12;
    let channels = 1;
    let sampleRate = RECORDER_SAMPLE_RATE;
    let bitsPerSample = 16;
    let dataOffset = 44;
    let dataSize = Math.max(0, raw.length - 44);
    while (offset < raw.length - 8) {
      const id = raw.toString("ascii", offset, offset + 4);
      const sz = raw.readUInt32LE(offset + 4);
      if (id === "fmt ") {
        channels = raw.readUInt16LE(offset + 10);
        sampleRate = raw.readUInt32LE(offset + 12);
        bitsPerSample = raw.readUInt16LE(offset + 22);
      } else if (id === "data") {
        dataOffset = offset + 8;
        dataSize = Math.min(sz, raw.length - dataOffset);
        break;
      }
      offset += 8 + sz + (sz % 2);
    }
    if (channels === 1 && sampleRate === RECORDER_SAMPLE_RATE && bitsPerSample === 16) {
      return raw.subarray(dataOffset, dataOffset + dataSize);
    }
  }

  if (!hasFfmpeg()) {
    throw new Error("当前环境未安装 ffmpeg，无法解码非 16kHz WAV 音频文件");
  }

  return new Promise<Buffer>((resolve, reject) => {
    const proc = spawn(
      baseConfig.music.ffmpegPath || "ffmpeg",
      [
        "-i",
        audioPath,
        "-f",
        "s16le",
        "-ar",
        String(RECORDER_SAMPLE_RATE),
        "-ac",
        "1",
        "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    const chunks: Buffer[] = [];
    let stderr = "";
    proc.stdout.on("data", (c: Buffer) => chunks.push(c));
    proc.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf-8");
      if (stderr.length > 2000) stderr = stderr.slice(-2000);
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`ffmpeg 解码失败 (${code}): ${stderr.trim().slice(-240)}`));
    });
  });
}

export interface CompactAudioSegmentMap {
  compactStartSec: number;
  compactEndSec: number;
  origStartSec: number;
  origEndSec: number;
  speakers: string[];
  peakDb: number;
  isClipping: boolean;
  isOverlap: boolean;
  utteranceIds: string[];
}

export interface CompactAudioBatch {
  batchIndex: number;
  wavBuffer: Buffer;
  durationSec: number;
  segments: CompactAudioSegmentMap[];
}

/**
 * 根据说话段元数据将有效人声区间合并去重、自动剔除大段静音，
 * 打包成若干批 16kHz 单声道 WAV（每批默认 ≤ 150 秒有效语音）以大幅节省音频 Token。
 */
export function buildCompactAudioBatches(
  pcm16k: Buffer,
  utterances: RecapUtterance[],
  maxBatchSec = 150
): CompactAudioBatch[] {
  const totalSec = pcm16k.length / RECORDER_BYTES_PER_SEC;
  if (totalSec <= 0.5) return [];

  // 若没有检测到细粒度 utterance（例如极短测试录音），兜底整段切分
  const sorted = [...utterances]
    .filter((u) => u.durationSec >= 0.45)
    .sort((a, b) => a.startSec - b.startSec);

  interface MergedSpan {
    origStartSec: number;
    origEndSec: number;
    speakers: Set<string>;
    peakDb: number;
    isClipping: boolean;
    isOverlap: boolean;
    utteranceIds: string[];
  }

  const spans: MergedSpan[] = [];
  if (sorted.length === 0) {
    // 无有效人声记录时，最多取前 60 秒兜底
    const fallbackEnd = Math.min(totalSec, 60);
    spans.push({
      origStartSec: 0,
      origEndSec: fallbackEnd,
      speakers: new Set(["频道成员"]),
      peakDb: -20,
      isClipping: false,
      isOverlap: false,
      utteranceIds: [],
    });
  } else {
    for (const u of sorted) {
      // 给每句前后留 0.25s 呼吸缓冲避免截断首尾字
      const s = Math.max(0, u.startSec - 0.25);
      const e = Math.min(totalSec, u.endSec + 0.25);
      const prev = spans[spans.length - 1];
      // 若与上一段重叠或间隔 <= 1.2s 且合并后不超过 45s，则直接合并保持自然对话连贯性
      if (prev && s <= prev.origEndSec + 1.2 && e - prev.origStartSec <= 45) {
        prev.origEndSec = Math.max(prev.origEndSec, e);
        prev.speakers.add(u.speaker);
        prev.peakDb = Math.max(prev.peakDb, u.peakDb);
        prev.isClipping = prev.isClipping || u.isClipping;
        prev.isOverlap = prev.isOverlap || u.isOverlap;
        prev.utteranceIds.push(u.id);
      } else {
        spans.push({
          origStartSec: s,
          origEndSec: e,
          speakers: new Set([u.speaker]),
          peakDb: u.peakDb,
          isClipping: u.isClipping,
          isOverlap: u.isOverlap,
          utteranceIds: [u.id],
        });
      }
    }
  }

  // 每两段紧凑片段间插入 0.35s 静音间隔，便于大模型区分段落切换
  const gapSamples = Math.round(0.35 * RECORDER_SAMPLE_RATE);
  const gapBuf = Buffer.alloc(gapSamples * RECORDER_BYTES_PER_SAMPLE);

  const batches: CompactAudioBatch[] = [];
  let curChunks: Buffer[] = [];
  let curSegments: CompactAudioSegmentMap[] = [];
  let curSec = 0;

  const flushBatch = () => {
    if (curChunks.length === 0) return;
    const pcmAll = Buffer.concat(curChunks);
    const wavBuffer = Buffer.concat([buildWavHeader(pcmAll.length), pcmAll]);
    batches.push({
      batchIndex: batches.length,
      wavBuffer,
      durationSec: Number((pcmAll.length / RECORDER_BYTES_PER_SEC).toFixed(2)),
      segments: curSegments,
    });
    curChunks = [];
    curSegments = [];
    curSec = 0;
  };

  for (const span of spans) {
    const spanDur = span.origEndSec - span.origStartSec;
    if (spanDur <= 0.2) continue;
    if (curSec > 0 && curSec + spanDur > maxBatchSec) {
      flushBatch();
    }

    if (curChunks.length > 0) {
      curChunks.push(gapBuf);
      curSec += 0.35;
    }

    const startByte = Math.floor(span.origStartSec * RECORDER_SAMPLE_RATE) * 2;
    const endByte = Math.min(pcm16k.length, Math.ceil(span.origEndSec * RECORDER_SAMPLE_RATE) * 2);
    if (endByte <= startByte) continue;

    const slice = pcm16k.subarray(startByte, endByte);
    const actualDur = slice.length / RECORDER_BYTES_PER_SEC;
    curSegments.push({
      compactStartSec: Number(curSec.toFixed(2)),
      compactEndSec: Number((curSec + actualDur).toFixed(2)),
      origStartSec: Number(span.origStartSec.toFixed(2)),
      origEndSec: Number(span.origEndSec.toFixed(2)),
      speakers: Array.from(span.speakers),
      peakDb: Number(span.peakDb.toFixed(1)),
      isClipping: span.isClipping,
      isOverlap: span.isOverlap,
      utteranceIds: span.utteranceIds,
    });
    curChunks.push(slice);
    curSec += actualDur;
  }

  flushBatch();
  return batches;
}

/**
 * 从完整录音精准剪辑高光音频片段（前后自动各扩 2 秒铺垫 + 柔和淡入淡出）：
 * - 有 ffmpeg：输出 96kbps MP3
 * - 无 ffmpeg：纯 Node 从 WAV 按字节切片并线性淡入淡出输出 WAV
 */
export async function clipHighlightAudio(
  sourceAudioPath: string,
  rawStartSec: number,
  rawEndSec: number,
  totalDurationSec: number,
  outDir: string,
  baseName: string
): Promise<{
  audioFile: string;
  fullPath: string;
  mimeType: string;
  size: number;
  startSec: number;
  endSec: number;
  durationSec: number;
}> {
  await fs.promises.mkdir(outDir, { recursive: true });

  // 前后各留 2 秒铺垫，夹紧在录音总时长内，限制单段高光在 4~40 秒
  const startSec = Math.max(0, Number((rawStartSec - 2).toFixed(2)));
  let endSec = Math.min(totalDurationSec, Number((rawEndSec + 2).toFixed(2)));
  if (endSec - startSec < 4) {
    endSec = Math.min(totalDurationSec, startSec + 4);
  }
  if (endSec - startSec > 40) {
    endSec = Number((startSec + 40).toFixed(2));
  }
  const durationSec = Math.max(1, Number((endSec - startSec).toFixed(2)));

  if (hasFfmpeg()) {
    const audioFile = `${baseName}.mp3`;
    const fullPath = path.join(outDir, audioFile);
    const fadeOutStart = Math.max(0, durationSec - 0.35);
    await runFfmpeg([
      "-y",
      "-ss",
      String(startSec),
      "-t",
      String(durationSec),
      "-i",
      sourceAudioPath,
      "-af",
      `afade=t=in:st=0:d=0.2,afade=t=out:st=${fadeOutStart.toFixed(2)}:d=0.35`,
      "-c:a",
      "libmp3lame",
      "-b:a",
      "96k",
      "-ar",
      String(RECORDER_SAMPLE_RATE),
      "-ac",
      "1",
      fullPath,
    ]);
    const stat = await fs.promises.stat(fullPath);
    return { audioFile, fullPath, mimeType: "audio/mpeg", size: stat.size, startSec, endSec, durationSec };
  }

  // 无 ffmpeg 回退：解码为 16kHz PCM 后按样本切片并做 0.2s 线性淡入淡出写 WAV
  const pcm = await decodeArchiveAudioToPcm16k(sourceAudioPath);
  const startSample = Math.max(0, Math.floor(startSec * RECORDER_SAMPLE_RATE));
  const endSample = Math.min(Math.floor(pcm.length / 2), Math.ceil(endSec * RECORDER_SAMPLE_RATE));
  const sliceSamples = Math.max(1, endSample - startSample);
  const outPcm = Buffer.from(pcm.subarray(startSample * 2, (startSample + sliceSamples) * 2));

  const fadeSamples = Math.min(Math.floor(sliceSamples / 4), Math.round(0.2 * RECORDER_SAMPLE_RATE));
  for (let i = 0; i < fadeSamples; i++) {
    const gain = i / fadeSamples;
    outPcm.writeInt16LE(Math.round(outPcm.readInt16LE(i * 2) * gain), i * 2);
    const tailIdx = sliceSamples - 1 - i;
    outPcm.writeInt16LE(Math.round(outPcm.readInt16LE(tailIdx * 2) * gain), tailIdx * 2);
  }

  const audioFile = `${baseName}.wav`;
  const fullPath = path.join(outDir, audioFile);
  await fs.promises.writeFile(fullPath, Buffer.concat([buildWavHeader(outPcm.length), outPcm]));
  const stat = await fs.promises.stat(fullPath);
  return { audioFile, fullPath, mimeType: "audio/wav", size: stat.size, startSec, endSec, durationSec };
}
