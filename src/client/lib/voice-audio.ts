import type { VoiceActivationMode, VoiceAudioMode } from "@shared/types";

/** 与后端 ts3-voice.ts 约定的二进制帧头常量 */
export const FRAME_UPLINK_OPUS = 0x01;
export const FRAME_UPLINK_END = 0x02;
export const FRAME_DOWNLINK_OPUS = 0x11;

export const CODEC_OPUS_VOICE = 4;
export const CODEC_OPUS_MUSIC = 5;
const MAX_OPUS_FRAME_BYTES = 484;
const SAMPLE_RATE = 48000;
const FRAME_SAMPLES = 960; // 20ms @ 48kHz

/**
 * 上行采集 AudioWorklet：
 * - 每 20ms (960 samples) 零拷贝输出平面 Float32 帧与 RMS 电平
 * - 接入静音输出端以保证 Chrome/Edge 实时音频线程稳定调度不丢帧
 */
const CAPTURE_WORKLET_CODE = `
class Ts3CaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.channels = (options.processorOptions && options.processorOptions.channels) || 1;
    this.frameSize = ${FRAME_SAMPLES};
    this.buffers = [];
    for (let c = 0; c < this.channels; c++) {
      this.buffers.push(new Float32Array(this.frameSize));
    }
    this.offset = 0;
  }

  process(inputs, outputs) {
    // 保持输出端静音（避免本机回声），同时维持音频渲染管线高优先级运行
    const out = outputs[0];
    if (out) {
      for (let c = 0; c < out.length; c++) {
        out[c].fill(0);
      }
    }

    const input = inputs[0];
    if (!input || input.length === 0 || !input[0]) return true;
    const ch0 = input[0];
    const frames = ch0.length;

    let readPos = 0;
    while (readPos < frames) {
      const remain = this.frameSize - this.offset;
      const take = Math.min(remain, frames - readPos);

      for (let c = 0; c < this.channels; c++) {
        const src = input[c] || ch0;
        this.buffers[c].set(src.subarray(readPos, readPos + take), this.offset);
      }

      this.offset += take;
      readPos += take;

      if (this.offset >= this.frameSize) {
        const planar = new Float32Array(this.frameSize * this.channels);
        let sumSq = 0;
        for (let c = 0; c < this.channels; c++) {
          const buf = this.buffers[c];
          const base = c * this.frameSize;
          for (let i = 0; i < this.frameSize; i++) {
            let s = buf[i];
            // 软限幅防削波：避免 VoiceMeeter 或高增益麦克风超过 ±1.0 产生刺耳削波电流声
            if (s > 0.92) {
              s = 0.92 + 0.08 * Math.tanh((s - 0.92) / 0.08);
            } else if (s < -0.92) {
              s = -0.92 + 0.08 * Math.tanh((s + 0.92) / 0.08);
            }
            planar[base + i] = s;
            sumSq += s * s;
          }
        }
        const rms = Math.sqrt(sumSq / (this.frameSize * this.channels));
        const level = Math.min(100, Math.round(rms * 380));
        this.port.postMessage({ planar, level }, [planar.buffer]);
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor("ts3-capture-processor", Ts3CaptureProcessor);
`;

/**
 * 下行播放 AudioWorklet（连续环形缓冲区）：
 * - 彻底取代 20ms AudioBufferSourceNode 拼接，消除样本对齐误差造成的滋滋电流声与咔哒毛刺
 * - 内置 60ms 抗公网抖动预缓冲、>200ms 自动追帧防延迟累积，以及起音/欠载柔和包络淡入淡出
 */
const PLAYBACK_WORKLET_CODE = `
class Ts3PlaybackProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.channels = (options.processorOptions && options.processorOptions.channels) || 1;
    this.capacity = 24000; // 500ms @ 48kHz
    this.prebufferFrames = 2880; // 60ms (3 Opus frames) 抗抖动预缓冲
    this.maxBufferFrames = 9600; // 200ms 延迟上限，超出时平滑丢弃旧样本
    this.rings = [];
    for (let c = 0; c < this.channels; c++) {
      this.rings.push(new Float32Array(this.capacity));
    }
    this.readIdx = 0;
    this.writeIdx = 0;
    this.available = 0;
    this.buffering = true;
    this.fadeInRemaining = 0;
    this.fadeSamples = 128; // ~2.6ms 柔和包络消除跳变爆音
    this.lastOut = new Float32Array(this.channels);

    this.port.onmessage = (evt) => {
      const msg = evt.data;
      if (!msg) return;
      if (msg.type === "reset") {
        this.readIdx = 0;
        this.writeIdx = 0;
        this.available = 0;
        this.buffering = true;
        this.fadeInRemaining = 0;
        this.lastOut.fill(0);
        return;
      }
      if (msg.type === "pcm" && msg.planes && msg.frames > 0) {
        this.pushFrames(msg.planes, msg.frames);
      }
    };
  }

  pushFrames(planes, frames) {
    // 缓冲积压超过上限时快进至预缓冲水位，避免延迟不断累积
    if (this.available + frames > this.maxBufferFrames) {
      const drop = this.available + frames - this.prebufferFrames;
      if (drop > 0) {
        const actualDrop = Math.min(drop, this.available);
        this.readIdx = (this.readIdx + actualDrop) % this.capacity;
        this.available -= actualDrop;
      }
    }

    const toWrite = Math.min(frames, this.capacity - this.available);
    const firstPart = Math.min(toWrite, this.capacity - this.writeIdx);
    const secondPart = toWrite - firstPart;

    for (let c = 0; c < this.channels; c++) {
      const src = planes[c] || planes[0];
      const ring = this.rings[c];
      ring.set(src.subarray(0, firstPart), this.writeIdx);
      if (secondPart > 0) {
        ring.set(src.subarray(firstPart, firstPart + secondPart), 0);
      }
    }

    this.writeIdx = (this.writeIdx + toWrite) % this.capacity;
    this.available += toWrite;

    if (this.buffering && this.available >= this.prebufferFrames) {
      this.buffering = false;
      this.fadeInRemaining = this.fadeSamples;
    }
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const blockLen = out[0].length;

    if (this.buffering) {
      for (let c = 0; c < out.length; c++) {
        out[c].fill(0);
      }
      return true;
    }

    if (this.available < blockLen) {
      // 发生短时欠载：输出剩余样本并柔和淡出至 0，切回预缓冲态避免硬截断毛刺
      const avail = this.available;
      for (let i = 0; i < blockLen; i++) {
        if (i < avail) {
          const fade = avail > 1 ? 1 - i / avail : 0;
          const idx = (this.readIdx + i) % this.capacity;
          for (let c = 0; c < out.length; c++) {
            const ring = this.rings[c] || this.rings[0];
            const val = ring[idx] * fade;
            out[c][i] = val;
            if (c < this.channels) this.lastOut[c] = val;
          }
        } else {
          for (let c = 0; c < out.length; c++) {
            out[c][i] = 0;
          }
        }
      }
      this.readIdx = (this.readIdx + avail) % this.capacity;
      this.available = 0;
      this.buffering = true;
      return true;
    }

    for (let i = 0; i < blockLen; i++) {
      let gain = 1;
      if (this.fadeInRemaining > 0) {
        gain = (this.fadeSamples - this.fadeInRemaining + 1) / this.fadeSamples;
        this.fadeInRemaining--;
      }
      const idx = (this.readIdx + i) % this.capacity;
      for (let c = 0; c < out.length; c++) {
        const ring = this.rings[c] || this.rings[0];
        const val = ring[idx] * gain;
        out[c][i] = val;
        if (c < this.channels) this.lastOut[c] = val;
      }
    }

    this.readIdx = (this.readIdx + blockLen) % this.capacity;
    this.available -= blockLen;
    return true;
  }
}
registerProcessor("ts3-playback-processor", Ts3PlaybackProcessor);
`;

interface PendingPacket {
  seq: number;
  payload: Uint8Array;
}

interface SpeakerStream {
  clid: string;
  codec: number;
  channels: number;
  decoder: AudioDecoder;
  workletNode: AudioWorkletNode;
  gainNode: GainNode;
  timestampUs: number;
  expectedSeq: number | null;
  pending: Map<number, PendingPacket>;
  reorderTimer: ReturnType<typeof setTimeout> | null;
  lastPacketAt: number;
  speakingTimer: ReturnType<typeof setTimeout> | null;
}

export interface VoiceEngineCallbacks {
  onSendBinary: (data: Uint8Array) => void;
  onInputLevel: (level: number, transmitting: boolean) => void;
  onSpeakingChange: (speakingClids: Set<string>) => void;
  onCaptureError?: (message: string) => void;
}

export function isWebCodecsOpusSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof AudioEncoder !== "undefined" &&
    typeof AudioDecoder !== "undefined" &&
    typeof AudioData !== "undefined" &&
    typeof EncodedAudioChunk !== "undefined"
  );
}

/** 计算 16 位循环序号的有符号差值 (a - b) */
function seqDiff(a: number, b: number): number {
  return ((a - b) << 16) >> 16;
}

/**
 * 浏览器端零转码低延迟双向 Opus 语音引擎：
 * - 上行：AudioWorklet (20ms 帧 + 平滑起音包络) -> WebCodecs AudioEncoder -> WS 二进制直推
 * - 下行：seq 乱序重排 -> WebCodecs AudioDecoder -> AudioWorklet 连续环形缓冲区 + GainNode 播放
 */
export class BrowserVoiceEngine {
  private callbacks: VoiceEngineCallbacks;

  // 播放端状态
  private playCtx: AudioContext | null = null;
  private playWorkletReady = false;
  private playWorkletUrl: string | null = null;
  private masterGain: GainNode | null = null;
  private speakers = new Map<string, SpeakerStream>();
  private speakerVolumes = new Map<string, number>();
  private speakingClids = new Set<string>();
  private outputMuted = false;
  private outputDeviceId = "";

  // 采集端状态
  private captureCtx: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private captureWorklet: AudioWorkletNode | null = null;
  private captureSilentGain: GainNode | null = null;
  private captureWorkletUrl: string | null = null;
  private encoder: AudioEncoder | null = null;
  private encoderChannels = 1;
  private encoderCodecByte = CODEC_OPUS_VOICE;
  private encoderTimestampUs = 0;

  // 发射门控与 UI 节流（避免每 20ms 触发一次 React 重渲染阻塞音频主线程）
  private inputMuted = false;
  private audioMode: VoiceAudioMode = "voice";
  private activationMode: VoiceActivationMode = "vox";
  private voxThreshold = 12;
  private pttPressed = false;
  private voxHoldUntil = 0;
  private wasTransmitting = false;
  /** 停麦后多送 2 帧静音以冲刷 Opus 编码器内部 6.5ms 前瞻缓冲，防止尾音串进下句话开头爆音 */
  private trailingFlushFrames = 0;
  private lastLevelEmitAt = 0;
  private lastEmittedLevel = -1;
  private lastEmittedTransmitting = false;

  constructor(callbacks: VoiceEngineCallbacks) {
    this.callbacks = callbacks;
  }

  /** 初始化播放上下文并预加载环形缓冲 AudioWorklet */
  async initPlayback(outputDeviceId?: string): Promise<void> {
    if (!this.playCtx) {
      this.playCtx = new AudioContext({
        sampleRate: SAMPLE_RATE,
        latencyHint: "interactive",
      });
      this.masterGain = this.playCtx.createGain();
      this.masterGain.gain.value = this.outputMuted ? 0 : 1;
      this.masterGain.connect(this.playCtx.destination);

      const blob = new Blob([PLAYBACK_WORKLET_CODE], { type: "application/javascript" });
      this.playWorkletUrl = URL.createObjectURL(blob);
      await this.playCtx.audioWorklet.addModule(this.playWorkletUrl);
      this.playWorkletReady = true;
    }
    if (this.playCtx.state === "suspended") {
      await this.playCtx.resume().catch(() => {});
    }
    if (outputDeviceId !== undefined) {
      await this.setOutputDevice(outputDeviceId);
    }
  }

  /** 启动或热重启麦克风 / VoiceMeeter 采集与 WebCodecs Opus 编码 */
  async startCapture(options: {
    deviceId?: string;
    audioMode: VoiceAudioMode;
    browserProcessing?: boolean;
  }): Promise<{ deviceLabel: string }> {
    this.stopCapture();
    this.audioMode = options.audioMode;

    if (!isWebCodecsOpusSupported()) {
      throw new Error("当前浏览器不支持 WebCodecs Opus 编码，请使用最新版 Chrome / Edge / Firefox / Safari");
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("当前页面不支持麦克风采集，请通过 HTTPS 或 localhost 访问");
    }

    const isMusic = options.audioMode === "music";
    const enableApm = !isMusic && (options.browserProcessing ?? true);
    const channels = isMusic ? 2 : 1;
    const codecByte = isMusic ? CODEC_OPUS_MUSIC : CODEC_OPUS_VOICE;

    const audioConstraints: MediaTrackConstraints = {
      deviceId: options.deviceId ? { exact: options.deviceId } : undefined,
      echoCancellation: enableApm,
      noiseSuppression: enableApm,
      autoGainControl: enableApm,
      channelCount: isMusic ? { ideal: 2 } : { ideal: 1 },
      sampleRate: { ideal: SAMPLE_RATE },
    };

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints,
      video: false,
    });
    this.mediaStream = stream;
    const deviceLabel = stream.getAudioTracks()[0]?.label || "默认麦克风";

    // 配置 WebCodecs Opus 编码器：开启带内前向纠错 (useinbandfec) 与自然 VBR，大幅降低丢包/瞬态毛刺
    const primaryConfig: AudioEncoderConfig = {
      codec: "opus",
      sampleRate: SAMPLE_RATE,
      numberOfChannels: channels,
      bitrate: isMusic ? 112000 : 64000,
      bitrateMode: "variable",
      opus: {
        format: "opus",
        frameDuration: 20000,
        complexity: isMusic ? 8 : 6,
        useinbandfec: true,
        usedtx: false,
      },
    };
    const fallbackConfig: AudioEncoderConfig = {
      codec: "opus",
      sampleRate: SAMPLE_RATE,
      numberOfChannels: channels,
      bitrate: isMusic ? 112000 : 64000,
    };

    let selectedConfig = fallbackConfig;
    try {
      const check = await AudioEncoder.isConfigSupported(primaryConfig);
      if (check.supported) selectedConfig = primaryConfig;
    } catch {
      // 使用降级基础配置
    }

    this.encoderChannels = channels;
    this.encoderCodecByte = codecByte;
    this.encoderTimestampUs = 0;
    this.trailingFlushFrames = 0;

    const encoder = new AudioEncoder({
      output: (chunk) => {
        if (chunk.byteLength === 0 || chunk.byteLength > MAX_OPUS_FRAME_BYTES) {
          return;
        }
        const packet = new Uint8Array(2 + chunk.byteLength);
        packet[0] = FRAME_UPLINK_OPUS;
        packet[1] = this.encoderCodecByte;
        chunk.copyTo(packet.subarray(2));
        this.callbacks.onSendBinary(packet);
      },
      error: (err) => {
        this.callbacks.onCaptureError?.(`Opus 编码异常: ${err.message}`);
      },
    });
    encoder.configure(selectedConfig);
    this.encoder = encoder;

    // 采集端使用 balanced 缓冲模式，避免 Windows WASAPI 与 TS3/VoiceMeeter 争抢超小缓冲产生采集撕裂
    const captureCtx = new AudioContext({
      sampleRate: SAMPLE_RATE,
      latencyHint: "balanced",
    });
    this.captureCtx = captureCtx;
    if (captureCtx.state === "suspended") {
      await captureCtx.resume().catch(() => {});
    }

    const blob = new Blob([CAPTURE_WORKLET_CODE], { type: "application/javascript" });
    this.captureWorkletUrl = URL.createObjectURL(blob);
    await captureCtx.audioWorklet.addModule(this.captureWorkletUrl);

    const source = captureCtx.createMediaStreamSource(stream);
    const worklet = new AudioWorkletNode(captureCtx, "ts3-capture-processor", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: channels,
      channelCountMode: "explicit",
      outputChannelCount: [channels],
      processorOptions: { channels },
    });
    const silentGain = captureCtx.createGain();
    silentGain.gain.value = 0;

    this.captureWorklet = worklet;
    this.captureSilentGain = silentGain;

    worklet.port.onmessage = (
      evt: MessageEvent<{ planar: Float32Array<ArrayBuffer>; level: number }>
    ) => {
      const { planar, level } = evt.data;
      const shouldSend = this.evaluateTransmitGate(level);
      this.emitLevelThrottled(this.inputMuted ? 0 : level, shouldSend);

      if (shouldSend) {
        const isStartOfSpeech = !this.wasTransmitting && this.trailingFlushFrames === 0;
        this.wasTransmitting = true;
        this.trailingFlushFrames = 0;

        // 起音帧做 4ms (192 samples) 线性淡入，避免 VOX/PTT 开启瞬间产生阶跃爆音
        if (isStartOfSpeech) {
          const ramp = Math.min(192, FRAME_SAMPLES);
          for (let c = 0; c < this.encoderChannels; c++) {
            const base = c * FRAME_SAMPLES;
            for (let i = 0; i < ramp; i++) {
              planar[base + i] *= i / ramp;
            }
          }
        }

        this.encodeFrame(planar);
      } else if (this.wasTransmitting) {
        // 首帧停麦：将当前帧柔和淡出，并安排后续 2 帧静音冲刷 Opus lookahead 缓冲
        this.wasTransmitting = false;
        const ramp = Math.min(240, FRAME_SAMPLES);
        for (let c = 0; c < this.encoderChannels; c++) {
          const base = c * FRAME_SAMPLES;
          for (let i = 0; i < FRAME_SAMPLES; i++) {
            planar[base + i] *= i < ramp ? 1 - i / ramp : 0;
          }
        }
        this.encodeFrame(planar);
        this.trailingFlushFrames = 2;
      } else if (this.trailingFlushFrames > 0) {
        this.trailingFlushFrames--;
        const silence = new Float32Array(FRAME_SAMPLES * this.encoderChannels);
        this.encodeFrame(silence);
        if (this.trailingFlushFrames === 0) {
          this.sendEndOfSpeech();
        }
      }
    };

    source.connect(worklet);
    worklet.connect(silentGain);
    silentGain.connect(captureCtx.destination);
    return { deviceLabel };
  }

  private encodeFrame(planar: Float32Array<ArrayBuffer>) {
    if (!this.encoder || this.encoder.state !== "configured") return;
    try {
      const audioData = new AudioData({
        format: "f32-planar",
        sampleRate: SAMPLE_RATE,
        numberOfFrames: FRAME_SAMPLES,
        numberOfChannels: this.encoderChannels,
        timestamp: this.encoderTimestampUs,
        data: planar,
      });
      this.encoderTimestampUs += 20000;
      this.encoder.encode(audioData);
      audioData.close();
    } catch {
      // 忽略单帧编码异常
    }
  }

  /** 将 UI 电平更新节流至 ~12fps，防止 50Hz React 重渲染阻塞主线程音频编解码 */
  private emitLevelThrottled(level: number, transmitting: boolean) {
    const now = performance.now();
    const stateChanged = transmitting !== this.lastEmittedTransmitting;
    const levelChanged = Math.abs(level - this.lastEmittedLevel) >= 2;
    if (!stateChanged && (!levelChanged || now - this.lastLevelEmitAt < 85)) {
      return;
    }
    this.lastLevelEmitAt = now;
    this.lastEmittedLevel = level;
    this.lastEmittedTransmitting = transmitting;
    this.callbacks.onInputLevel(level, transmitting);
  }

  /** 判断当前 20ms 帧是否应当发射至 TS3 频道 */
  private evaluateTransmitGate(level: number): boolean {
    if (this.inputMuted) return false;
    // 音乐直通模式或自由麦模式：只要未闭麦就持续直推，防止弱音段落被掐断
    if (this.audioMode === "music" || this.activationMode === "always") {
      return true;
    }
    if (this.activationMode === "ptt") {
      return this.pttPressed;
    }
    // 语音激活 (VOX)：带 320ms 尾音保持，避免词尾被截断
    const now = performance.now();
    if (level >= this.voxThreshold) {
      this.voxHoldUntil = now + 320;
      return true;
    }
    return now < this.voxHoldUntil;
  }

  private sendEndOfSpeech() {
    this.callbacks.onSendBinary(new Uint8Array([FRAME_UPLINK_END, this.encoderCodecByte]));
  }

  /** 停止采集端（保留播放端以支持热切设备/模式或纯收听） */
  stopCapture(): void {
    if (this.wasTransmitting) {
      this.wasTransmitting = false;
      this.sendEndOfSpeech();
    }
    if (this.captureWorklet) {
      this.captureWorklet.port.onmessage = null;
      try {
        this.captureWorklet.disconnect();
      } catch {
        // ignore
      }
      this.captureWorklet = null;
    }
    if (this.captureSilentGain) {
      try {
        this.captureSilentGain.disconnect();
      } catch {
        // ignore
      }
      this.captureSilentGain = null;
    }
    if (this.captureWorkletUrl) {
      URL.revokeObjectURL(this.captureWorkletUrl);
      this.captureWorkletUrl = null;
    }
    if (this.encoder) {
      try {
        if (this.encoder.state !== "closed") this.encoder.close();
      } catch {
        // ignore
      }
      this.encoder = null;
    }
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((t) => t.stop());
      this.mediaStream = null;
    }
    if (this.captureCtx) {
      this.captureCtx.close().catch(() => {});
      this.captureCtx = null;
    }
    this.lastEmittedLevel = 0;
    this.lastEmittedTransmitting = false;
    this.callbacks.onInputLevel(0, false);
  }

  /** 处理后端转发的下行二进制 Opus 语音帧（带 16 位 seq 乱序重排） */
  handleDownlinkBinary(raw: Uint8Array): void {
    if (raw.byteLength < 7 || raw[0] !== FRAME_DOWNLINK_OPUS) return;
    if (!this.playCtx || !this.playWorkletReady || !this.masterGain || this.outputMuted) return;

    const clidNum = (raw[1] << 8) | raw[2];
    const seq = (raw[3] << 8) | raw[4];
    const clid = String(clidNum);
    const codec = raw[5];
    const flags = raw[6];
    const isEnd = (flags & 2) !== 0 || raw.byteLength === 7;

    if (isEnd) {
      const existing = this.speakers.get(clid);
      if (existing) {
        this.flushPendingOrdered(existing);
        existing.expectedSeq = null;
      }
      this.clearSpeakerSpeaking(clid);
      return;
    }

    if (codec !== CODEC_OPUS_VOICE && codec !== CODEC_OPUS_MUSIC) {
      return;
    }

    const opusPayload = raw.slice(7);
    const speaker = this.getOrCreateSpeaker(clid, codec);
    if (!speaker || speaker.decoder.state !== "configured") return;

    this.markSpeakerSpeaking(clid, speaker);

    const now = performance.now();
    // 新一轮发言或间隔 >250ms，重置序号锚点
    if (speaker.expectedSeq === null || now - speaker.lastPacketAt > 250) {
      this.clearReorderTimer(speaker);
      speaker.pending.clear();
      speaker.expectedSeq = seq;
    }
    speaker.lastPacketAt = now;

    const diff = seqDiff(seq, speaker.expectedSeq);
    if (diff < 0) {
      // 过时的乱序迟到包直接丢弃，防止破坏 Opus 解码器内部预测状态产生爆音
      return;
    }

    if (diff === 0) {
      this.decodePacket(speaker, opusPayload);
      speaker.expectedSeq = (seq + 1) & 0xffff;
      this.drainContiguousPending(speaker);
    } else if (diff <= 6) {
      // 轻微乱序或丢包：暂存并等待最多 35ms，若仍未到达则跳过缺口按序解码
      speaker.pending.set(seq, { seq, payload: opusPayload });
      if (!speaker.reorderTimer) {
        speaker.reorderTimer = setTimeout(() => {
          speaker.reorderTimer = null;
          this.flushPendingOrdered(speaker);
        }, 35);
      }
    } else {
      // 序号跳跃过大，直接重锚并解码
      this.clearReorderTimer(speaker);
      speaker.pending.clear();
      this.decodePacket(speaker, opusPayload);
      speaker.expectedSeq = (seq + 1) & 0xffff;
    }
  }

  private clearReorderTimer(speaker: SpeakerStream) {
    if (speaker.reorderTimer) {
      clearTimeout(speaker.reorderTimer);
      speaker.reorderTimer = null;
    }
  }

  private drainContiguousPending(speaker: SpeakerStream) {
    while (speaker.expectedSeq !== null && speaker.pending.has(speaker.expectedSeq)) {
      const next = speaker.pending.get(speaker.expectedSeq)!;
      speaker.pending.delete(speaker.expectedSeq);
      this.decodePacket(speaker, next.payload);
      speaker.expectedSeq = (speaker.expectedSeq + 1) & 0xffff;
    }
    if (speaker.pending.size === 0) {
      this.clearReorderTimer(speaker);
    }
  }

  private flushPendingOrdered(speaker: SpeakerStream) {
    this.clearReorderTimer(speaker);
    if (speaker.pending.size === 0 || speaker.expectedSeq === null) return;
    const base = speaker.expectedSeq;
    const ordered = [...speaker.pending.values()].sort(
      (a, b) => seqDiff(a.seq, base) - seqDiff(b.seq, base)
    );
    speaker.pending.clear();
    for (const pkt of ordered) {
      this.decodePacket(speaker, pkt.payload);
      speaker.expectedSeq = (pkt.seq + 1) & 0xffff;
    }
  }

  private decodePacket(speaker: SpeakerStream, opusPayload: Uint8Array) {
    if (speaker.decoder.state !== "configured") return;
    try {
      const chunk = new EncodedAudioChunk({
        type: "key",
        timestamp: speaker.timestampUs,
        data: opusPayload,
      });
      speaker.timestampUs += 20000;
      speaker.decoder.decode(chunk);
    } catch {
      // 偶发损坏帧跳过即可
    }
  }

  private getOrCreateSpeaker(clid: string, codec: number): SpeakerStream | null {
    if (!this.playCtx || !this.playWorkletReady || !this.masterGain || !isWebCodecsOpusSupported()) {
      return null;
    }

    const channels = codec === CODEC_OPUS_MUSIC ? 2 : 1;
    const existing = this.speakers.get(clid);
    if (existing && existing.channels === channels && existing.decoder.state === "configured") {
      return existing;
    }
    if (existing) {
      this.destroySpeaker(clid);
    }

    const workletNode = new AudioWorkletNode(this.playCtx, "ts3-playback-processor", {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [channels],
      processorOptions: { channels },
    });

    const gainNode = this.playCtx.createGain();
    gainNode.gain.value = this.speakerVolumes.get(clid) ?? 1.0;
    workletNode.connect(gainNode);
    gainNode.connect(this.masterGain);

    const stream: SpeakerStream = {
      clid,
      codec,
      channels,
      decoder: null as unknown as AudioDecoder,
      workletNode,
      gainNode,
      timestampUs: 0,
      expectedSeq: null,
      pending: new Map(),
      reorderTimer: null,
      lastPacketAt: 0,
      speakingTimer: null,
    };

    const decoder = new AudioDecoder({
      output: (audioData) => {
        try {
          this.pushDecodedToRing(stream, audioData);
        } finally {
          audioData.close();
        }
      },
      error: () => {
        this.destroySpeaker(clid);
      },
    });

    decoder.configure({
      codec: "opus",
      sampleRate: SAMPLE_RATE,
      numberOfChannels: channels,
    });

    stream.decoder = decoder;
    this.speakers.set(clid, stream);
    return stream;
  }

  /** 将解码后的 PCM 零拷贝送入该发言人独立的 AudioWorklet 环形缓冲区 */
  private pushDecodedToRing(speaker: SpeakerStream, audioData: AudioData): void {
    const ctx = this.playCtx;
    if (!ctx || this.outputMuted) return;
    if (ctx.state === "suspended") {
      ctx.resume().catch(() => {});
    }

    const numFrames = audioData.numberOfFrames;
    const numChannels = audioData.numberOfChannels;
    if (numFrames <= 0 || numChannels <= 0) return;

    const planes: Float32Array[] = [];
    const transfers: ArrayBuffer[] = [];

    try {
      const isPlanar = audioData.format?.endsWith("-planar");
      if (isPlanar) {
        for (let ch = 0; ch < numChannels; ch++) {
          const plane = new Float32Array(numFrames);
          audioData.copyTo(plane, { planeIndex: ch, format: "f32-planar" });
          planes.push(plane);
          transfers.push(plane.buffer);
        }
      } else {
        const interleaved = new Float32Array(numFrames * numChannels);
        audioData.copyTo(interleaved, { planeIndex: 0, format: "f32" });
        for (let ch = 0; ch < numChannels; ch++) {
          const plane = new Float32Array(numFrames);
          for (let i = 0; i < numFrames; i++) {
            plane[i] = interleaved[i * numChannels + ch];
          }
          planes.push(plane);
          transfers.push(plane.buffer);
        }
      }

      speaker.workletNode.port.postMessage(
        { type: "pcm", planes, frames: numFrames },
        transfers
      );
    } catch {
      // 忽略偶发格式拷贝异常
    }
  }

  private markSpeakerSpeaking(clid: string, speaker: SpeakerStream) {
    if (speaker.speakingTimer) clearTimeout(speaker.speakingTimer);
    if (!this.speakingClids.has(clid)) {
      this.speakingClids.add(clid);
      this.callbacks.onSpeakingChange(new Set(this.speakingClids));
    }
    speaker.speakingTimer = setTimeout(() => {
      this.clearSpeakerSpeaking(clid);
    }, 320);
  }

  private clearSpeakerSpeaking(clid: string) {
    const speaker = this.speakers.get(clid);
    if (speaker?.speakingTimer) {
      clearTimeout(speaker.speakingTimer);
      speaker.speakingTimer = null;
    }
    if (this.speakingClids.delete(clid)) {
      this.callbacks.onSpeakingChange(new Set(this.speakingClids));
    }
  }

  private destroySpeaker(clid: string) {
    const speaker = this.speakers.get(clid);
    if (!speaker) return;
    this.clearReorderTimer(speaker);
    speaker.pending.clear();
    if (speaker.speakingTimer) clearTimeout(speaker.speakingTimer);
    try {
      if (speaker.decoder.state !== "closed") speaker.decoder.close();
    } catch {
      // ignore
    }
    try {
      speaker.workletNode.disconnect();
    } catch {
      // ignore
    }
    try {
      speaker.gainNode.disconnect();
    } catch {
      // ignore
    }
    this.speakers.delete(clid);
    if (this.speakingClids.delete(clid)) {
      this.callbacks.onSpeakingChange(new Set(this.speakingClids));
    }
  }

  setInputMuted(muted: boolean) {
    this.inputMuted = muted;
    if (muted && this.wasTransmitting) {
      this.wasTransmitting = false;
      this.sendEndOfSpeech();
      this.lastEmittedLevel = 0;
      this.lastEmittedTransmitting = false;
      this.callbacks.onInputLevel(0, false);
    }
  }

  setOutputMuted(muted: boolean) {
    this.outputMuted = muted;
    if (this.masterGain) {
      this.masterGain.gain.value = muted ? 0 : 1;
    }
    if (muted) {
      for (const speaker of this.speakers.values()) {
        speaker.workletNode.port.postMessage({ type: "reset" });
      }
    }
  }

  setActivationMode(mode: VoiceActivationMode) {
    this.activationMode = mode;
    if (mode !== "ptt") this.pttPressed = false;
  }

  setVoxThreshold(threshold: number) {
    this.voxThreshold = Math.max(1, Math.min(95, threshold));
  }

  setPttPressed(pressed: boolean) {
    this.pttPressed = pressed;
  }

  /** 按发言人 clid 独立调节音量（0.0 ~ 2.0） */
  setSpeakerVolume(clid: string, volume: number) {
    const clamped = Math.max(0, Math.min(2, volume));
    this.speakerVolumes.set(clid, clamped);
    const speaker = this.speakers.get(clid);
    if (speaker) {
      speaker.gainNode.gain.value = clamped;
    }
  }

  /** 切换输出扬声器设备（Chrome / Edge 支持 setSinkId） */
  async setOutputDevice(deviceId: string): Promise<void> {
    this.outputDeviceId = deviceId;
    const ctx = this.playCtx as (AudioContext & { setSinkId?: (id: string) => Promise<void> }) | null;
    if (ctx && typeof ctx.setSinkId === "function") {
      try {
        await ctx.setSinkId(deviceId);
      } catch {
        // 忽略不支持或权限受限情况
      }
    }
  }

  getOutputDeviceId(): string {
    return this.outputDeviceId;
  }

  /** 彻底销毁所有采集与播放资源 */
  dispose(): void {
    this.stopCapture();
    for (const clid of [...this.speakers.keys()]) {
      this.destroySpeaker(clid);
    }
    this.speakingClids.clear();
    this.callbacks.onSpeakingChange(new Set());
    if (this.playWorkletUrl) {
      URL.revokeObjectURL(this.playWorkletUrl);
      this.playWorkletUrl = null;
    }
    this.playWorkletReady = false;
    if (this.masterGain) {
      try {
        this.masterGain.disconnect();
      } catch {
        // ignore
      }
      this.masterGain = null;
    }
    if (this.playCtx) {
      this.playCtx.close().catch(() => {});
      this.playCtx = null;
    }
  }
}
