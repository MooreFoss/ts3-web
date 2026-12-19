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

export const DEFAULT_AUDIO_BATCH_MAX_SEC = 480;

/** 获取当前生效的单批紧凑人声上限秒数（默认 480s = 8 分钟纯人声，可用环境变量微调） */
export function getAudioBatchMaxSec(): number {
  const raw = Number(process.env.RECAP_AUDIO_BATCH_MAX_SEC);
  if (Number.isFinite(raw) && raw >= 8 && raw <= 900) {
    return Math.round(raw);
  }
  return DEFAULT_AUDIO_BATCH_MAX_SEC;
}

export interface CompactAudioBatch {
  batchIndex: number;
  audioBuffer: Buffer;
  format: "mp3" | "wav";
  durationSec: number;
  segments: CompactAudioSegmentMap[];
}

export interface CompactAudioBatchPlan {
  batchIndex: number;
  durationSec: number;
  windowStartSec: number;
  windowEndSec: number;
  segments: CompactAudioSegmentMap[];
}

/**
 * 仅根据说话段元数据规划全部紧凑人声批次（纯内存元数据计算，不解码音频文件）：
 * 默认每批 ≤ 480 秒纯人声（约等于 20~30 分钟实战开黑），无论录 10 分钟还是通宵 12 小时，
 * 规划阶段零内存开销，且支持录制中随录随处理与停录后按需补批！
 */
export function planCompactAudioBatches(
  totalDurationSec: number,
  utterances: RecapUtterance[],
  maxBatchSec = DEFAULT_AUDIO_BATCH_MAX_SEC
): CompactAudioBatchPlan[] {
  const totalSec = Math.max(0, totalDurationSec);
  if (totalSec <= 0.5) return [];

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
      const s = Math.max(0, u.startSec - 0.25);
      const e = Math.min(totalSec, u.endSec + 0.25);
      const prev = spans[spans.length - 1];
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

  const plans: CompactAudioBatchPlan[] = [];
  let curSegments: CompactAudioSegmentMap[] = [];
  let curSec = 0;

  const flushPlan = () => {
    if (curSegments.length === 0) return;
    plans.push({
      batchIndex: plans.length,
      durationSec: Number(curSec.toFixed(2)),
      windowStartSec: curSegments[0].origStartSec,
      windowEndSec: curSegments[curSegments.length - 1].origEndSec,
      segments: curSegments,
    });
    curSegments = [];
    curSec = 0;
  };

  for (const span of spans) {
    const spanDur = span.origEndSec - span.origStartSec;
    if (spanDur <= 0.2) continue;
    if (curSec > 0 && curSec + spanDur > maxBatchSec) {
      flushPlan();
    }
    if (curSegments.length > 0) {
      curSec += 0.35;
    }
    curSegments.push({
      compactStartSec: Number(curSec.toFixed(2)),
      compactEndSec: Number((curSec + spanDur).toFixed(2)),
      origStartSec: Number(span.origStartSec.toFixed(2)),
      origEndSec: Number(span.origEndSec.toFixed(2)),
      speakers: Array.from(span.speakers),
      peakDb: Number(span.peakDb.toFixed(1)),
      isClipping: span.isClipping,
      isOverlap: span.isOverlap,
      utteranceIds: span.utteranceIds,
    });
    curSec += spanDur;
  }

  flushPlan();
  return plans;
}

/** 仅解码指定时间窗口 [startSec, endSec] 为 16kHz mono PCM，避免 10 小时通宵录音全量加载爆内存 */
async function decodeAudioWindowToPcm16k(
  audioPath: string,
  startSec: number,
  endSec: number
): Promise<Buffer> {
  const durSec = Math.max(0.2, endSec - startSec);
  const ext = path.extname(audioPath).toLowerCase();

  // 本地 16kHz mono WAV 直接按字节偏移定点读取，零全量读盘
  if (ext === ".wav") {
    const fh = await fs.promises.open(audioPath, "r");
    try {
      const head = Buffer.alloc(128);
      await fh.read(head, 0, 128, 0);
      let offset = 12;
      let channels = 1;
      let sampleRate = RECORDER_SAMPLE_RATE;
      let bitsPerSample = 16;
      let dataOffset = 44;
      let dataSize = 0;
      while (offset < head.length - 8) {
        const id = head.toString("ascii", offset, offset + 4);
        const sz = head.readUInt32LE(offset + 4);
        if (id === "fmt ") {
          channels = head.readUInt16LE(offset + 10);
          sampleRate = head.readUInt32LE(offset + 12);
          bitsPerSample = head.readUInt16LE(offset + 22);
        } else if (id === "data") {
          dataOffset = offset + 8;
          dataSize = sz;
          break;
        }
        offset += 8 + sz + (sz % 2);
      }
      if (channels === 1 && sampleRate === RECORDER_SAMPLE_RATE && bitsPerSample === 16 && dataSize > 0) {
        const startByte = Math.min(dataSize, Math.floor(startSec * RECORDER_SAMPLE_RATE) * 2);
        const endByte = Math.min(dataSize, Math.ceil(endSec * RECORDER_SAMPLE_RATE) * 2);
        const len = Math.max(0, endByte - startByte);
        const out = Buffer.alloc(len);
        if (len > 0) {
          await fh.read(out, 0, len, dataOffset + startByte);
        }
        return out;
      }
    } finally {
      await fh.close();
    }
  }

  if (!hasFfmpeg()) {
    // 兜底回退全量读取
    const full = await decodeArchiveAudioToPcm16k(audioPath);
    const s = Math.floor(startSec * RECORDER_SAMPLE_RATE) * 2;
    const e = Math.min(full.length, Math.ceil(endSec * RECORDER_SAMPLE_RATE) * 2);
    return full.subarray(s, Math.max(s, e));
  }

  return new Promise<Buffer>((resolve, reject) => {
    const proc = spawn(
      baseConfig.music.ffmpegPath || "ffmpeg",
      [
        "-ss",
        String(Math.max(0, startSec)),
        "-t",
        String(durSec),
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
      else reject(new Error(`ffmpeg 窗口解码失败 (${code}): ${stderr.trim().slice(-240)}`));
    });
  });
}

/**
 * 将内存中的 16kHz 单声道 Int16 PCM 编码为 32kbps 单声道 MP3（体积比 WAV 小 ~8 倍，大幅加速上传）；
 * 若宿主机未安装 ffmpeg 或编码失败，自动无感回退为 16kHz WAV。
 */
export async function encodePcm16kBufferToAudio(
  pcmAll: Buffer
): Promise<{ buffer: Buffer; format: "mp3" | "wav" }> {
  const wavFallback = () => ({
    buffer: Buffer.concat([buildWavHeader(pcmAll.length), pcmAll]),
    format: "wav" as const,
  });
  if (!hasFfmpeg() || pcmAll.length === 0) {
    return wavFallback();
  }
  try {
    const mp3Buffer = await new Promise<Buffer>((resolve, reject) => {
      const proc = spawn(
        baseConfig.music.ffmpegPath || "ffmpeg",
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-f",
          "s16le",
          "-ar",
          String(RECORDER_SAMPLE_RATE),
          "-ac",
          "1",
          "-i",
          "pipe:0",
          "-codec:a",
          "libmp3lame",
          "-b:a",
          "32k",
          "-ac",
          "1",
          "-ar",
          String(RECORDER_SAMPLE_RATE),
          "-f",
          "mp3",
          "pipe:1",
        ],
        { stdio: ["pipe", "pipe", "pipe"] }
      );
      const chunks: Buffer[] = [];
      let stderr = "";
      proc.stdout.on("data", (c: Buffer) => chunks.push(c));
      proc.stderr.on("data", (c: Buffer) => {
        stderr += c.toString("utf-8");
        if (stderr.length > 1000) stderr = stderr.slice(-1000);
      });
      proc.stdin.on("error", () => {
        // 忽略子进程提前退出引发的 EPIPE
      });
      proc.on("error", reject);
      proc.on("close", (code) => {
        if (code === 0 && chunks.length > 0) {
          resolve(Buffer.concat(chunks));
        } else {
          reject(new Error(`ffmpeg mp3 内存编码失败 (${code}): ${stderr.trim()}`));
        }
      });
      proc.stdin.end(pcmAll);
    });
    return { buffer: mp3Buffer, format: "mp3" };
  } catch (err) {
    console.warn("[Recap] MP3 压缩失败，回退 WAV 传输:", err);
    return wavFallback();
  }
}

/**
 * 录制中专用：直接从正在顺序追加写入的 raw.pcm 中按字节偏移精准提取已封口的单批紧凑音频。
 * 文件读取仅耗时几毫秒并立即关闭句柄，随后在内存中压缩为 MP3/WAV，不干扰录音写入也不阻塞停录封装。
 */
export async function extractCompactBatchFromPcmFile(
  pcmPath: string,
  plan: CompactAudioBatchPlan
): Promise<CompactAudioBatch> {
  const gapSamples = Math.round(0.35 * RECORDER_SAMPLE_RATE);
  const gapBuf = Buffer.alloc(gapSamples * RECORDER_BYTES_PER_SAMPLE);

  const chunks: Buffer[] = [];
  const actualSegments: CompactAudioSegmentMap[] = [];
  let curSec = 0;

  const fh = await fs.promises.open(pcmPath, "r");
  try {
    const stat = await fh.stat();
    const fileSize = stat.size;
    for (const seg of plan.segments) {
      const sByte = Math.min(fileSize, Math.max(0, Math.floor(seg.origStartSec * RECORDER_SAMPLE_RATE) * 2));
      const eByte = Math.min(fileSize, Math.max(sByte, Math.ceil(seg.origEndSec * RECORDER_SAMPLE_RATE) * 2));
      // 确保按 2 字节对齐
      const len = Math.floor((eByte - sByte) / 2) * 2;
      if (len <= 0) continue;
      const slice = Buffer.alloc(len);
      const { bytesRead } = await fh.read(slice, 0, len, sByte);
      const validLen = Math.floor(bytesRead / 2) * 2;
      if (validLen <= 0) continue;
      const validSlice = validLen === len ? slice : slice.subarray(0, validLen);
      if (chunks.length > 0) {
        chunks.push(gapBuf);
        curSec += 0.35;
      }
      const dur = validSlice.length / RECORDER_BYTES_PER_SEC;
      actualSegments.push({
        ...seg,
        compactStartSec: Number(curSec.toFixed(2)),
        compactEndSec: Number((curSec + dur).toFixed(2)),
      });
      chunks.push(validSlice);
      curSec += dur;
    }
  } finally {
    await fh.close();
  }

  const pcmAll = Buffer.concat(chunks);
  const encoded = await encodePcm16kBufferToAudio(pcmAll);
  return {
    batchIndex: plan.batchIndex,
    audioBuffer: encoded.buffer,
    format: encoded.format,
    durationSec: Number((pcmAll.length / RECORDER_BYTES_PER_SEC).toFixed(2)),
    segments: actualSegments,
  };
}

/** 按需从存档音频文件精准提取单批紧凑音频（优先 32k MP3，无 ffmpeg 回退 WAV） */
export async function extractSingleCompactBatchAudio(
  audioPath: string,
  plan: CompactAudioBatchPlan
): Promise<CompactAudioBatch> {
  const gapSamples = Math.round(0.35 * RECORDER_SAMPLE_RATE);
  const gapBuf = Buffer.alloc(gapSamples * RECORDER_BYTES_PER_SAMPLE);

  const chunks: Buffer[] = [];
  const actualSegments: CompactAudioSegmentMap[] = [];
  let curSec = 0;

  // 若整批窗口跨度 ≤ 20 分钟，一次窗口解码后内存切段更快；若跨度很大（中间静默很久），按段定点解码防大窗占内存
  const spanWindow = plan.windowEndSec - plan.windowStartSec;
  if (spanWindow <= 1200) {
    const windowPcm = await decodeAudioWindowToPcm16k(
      audioPath,
      plan.windowStartSec,
      plan.windowEndSec
    );
    for (const seg of plan.segments) {
      const relStart = Math.max(0, seg.origStartSec - plan.windowStartSec);
      const relEnd = Math.max(relStart, seg.origEndSec - plan.windowStartSec);
      const sByte = Math.floor(relStart * RECORDER_SAMPLE_RATE) * 2;
      const eByte = Math.min(windowPcm.length, Math.ceil(relEnd * RECORDER_SAMPLE_RATE) * 2);
      if (eByte <= sByte) continue;
      if (chunks.length > 0) {
        chunks.push(gapBuf);
        curSec += 0.35;
      }
      const slice = windowPcm.subarray(sByte, eByte);
      const dur = slice.length / RECORDER_BYTES_PER_SEC;
      actualSegments.push({
        ...seg,
        compactStartSec: Number(curSec.toFixed(2)),
        compactEndSec: Number((curSec + dur).toFixed(2)),
      });
      chunks.push(slice);
      curSec += dur;
    }
  } else {
    for (const seg of plan.segments) {
      const slice = await decodeAudioWindowToPcm16k(audioPath, seg.origStartSec, seg.origEndSec);
      if (slice.length === 0) continue;
      if (chunks.length > 0) {
        chunks.push(gapBuf);
        curSec += 0.35;
      }
      const dur = slice.length / RECORDER_BYTES_PER_SEC;
      actualSegments.push({
        ...seg,
        compactStartSec: Number(curSec.toFixed(2)),
        compactEndSec: Number((curSec + dur).toFixed(2)),
      });
      chunks.push(slice);
      curSec += dur;
    }
  }

  const pcmAll = Buffer.concat(chunks);
  const encoded = await encodePcm16kBufferToAudio(pcmAll);
  return {
    batchIndex: plan.batchIndex,
    audioBuffer: encoded.buffer,
    format: encoded.format,
    durationSec: Number((pcmAll.length / RECORDER_BYTES_PER_SEC).toFixed(2)),
    segments: actualSegments,
  };
}

/**
 * 根据说话段元数据将有效人声区间合并去重、自动剔除大段静音，
 * 打包成若干批 16kHz 单声道 WAV（每批默认 ≤ 150 秒有效语音）以大幅节省音频 Token。
 */
export function buildCompactAudioBatches(
  pcm16k: Buffer,
  utterances: RecapUtterance[],
  maxBatchSec = DEFAULT_AUDIO_BATCH_MAX_SEC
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
      audioBuffer: wavBuffer,
      format: "wav",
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
 * 从完整录音精准剪辑高光音频片段：
 * - 自动高光默认前后各扩 2 秒铺垫（总长上限 40 秒）
 * - 手动剪辑可完整保留用户选区（最长 45 秒选区 + 可选 0~2 秒铺垫，成片上限 50 秒，绝不静默截掉最后几秒笑点）
 * - 有 ffmpeg：输出 96kbps MP3；无 ffmpeg：纯 Node 按字节切片 + 淡入淡出输出 WAV
 */
export async function clipHighlightAudio(
  sourceAudioPath: string,
  rawStartSec: number,
  rawEndSec: number,
  totalDurationSec: number,
  outDir: string,
  baseName: string,
  options?: { padSec?: number; maxDurationSec?: number; preserveSelection?: boolean }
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

  const padSec = Math.max(0, Math.min(5, options?.padSec ?? 2));
  const maxDur = options?.maxDurationSec ?? (options?.preserveSelection ? 50 : 40);

  const selStart = Math.max(0, Math.min(totalDurationSec, Number(rawStartSec.toFixed(2))));
  let selEnd = Math.max(selStart, Math.min(totalDurationSec, Number(rawEndSec.toFixed(2))));
  if (selEnd - selStart < 1) {
    selEnd = Math.min(totalDurationSec, selStart + 2);
  }

  let startSec: number;
  let endSec: number;
  if (options?.preserveSelection) {
    // 先保证用户选区 100% 完整保留，再在剩余预算内均分前后铺垫
    const selDur = selEnd - selStart;
    const extraAllowance = Math.max(0, maxDur - selDur);
    const actualPad = Math.min(padSec, extraAllowance / 2);
    startSec = Math.max(0, Number((selStart - actualPad).toFixed(2)));
    endSec = Math.min(totalDurationSec, Number((selEnd + actualPad).toFixed(2)));
  } else {
    startSec = Math.max(0, Number((selStart - padSec).toFixed(2)));
    endSec = Math.min(totalDurationSec, Number((selEnd + padSec).toFixed(2)));
    if (endSec - startSec < 4) {
      endSec = Math.min(totalDurationSec, startSec + 4);
    }
    if (endSec - startSec > maxDur) {
      endSec = Number((startSec + maxDur).toFixed(2));
    }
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
