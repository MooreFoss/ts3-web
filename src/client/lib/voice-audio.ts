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

/** 内联 AudioWorklet 处理器：每 20ms (960 samples) 零拷贝输出平面 Float32 帧与 RMS 电平 */
const WORKLET_CODE = `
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

  process(inputs) {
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
          planar.set(buf, c * this.frameSize);
          for (let i = 0; i < this.frameSize; i++) {
            sumSq += buf[i] * buf[i];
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

interface SpeakerStream {
  clid: string;
  codec: number;
  channels: number;
  decoder: AudioDecoder;
  gainNode: GainNode;
  nextPlayTime: number;
  timestampUs: number;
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

/**
 * 浏览器端零转码低延迟双向 Opus 语音引擎：
 * - 上行：AudioWorklet (20ms 帧) -> WebCodecs AudioEncoder (OpusVoice/OpusMusic) -> WS 二进制直推
 * - 下行：WS 二进制 Opus 帧 -> 按发言人独立 AudioDecoder + GainNode 抖动平滑播放
 */
export class BrowserVoiceEngine {
  private callbacks: VoiceEngineCallbacks;

  // 播放端状态
  private playCtx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private speakers = new Map<string, SpeakerStream>();
  private speakerVolumes = new Map<string, number>();
  private speakingClids = new Set<string>();
  private outputMuted = false;
  private outputDeviceId = "";

  // 采集端状态
  private captureCtx: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private workletUrl: string | null = null;
  private encoder: AudioEncoder | null = null;
  private encoderChannels = 1;
  private encoderCodecByte = CODEC_OPUS_VOICE;
  private encoderTimestampUs = 0;

  // 发射门控（静音 / VOX / PTT / 自由麦）
  private inputMuted = false;
  private audioMode: VoiceAudioMode = "voice";
  private activationMode: VoiceActivationMode = "vox";
  private voxThreshold = 12;
  private pttPressed = false;
  private voxHoldUntil = 0;
  private wasTransmitting = false;

  constructor(callbacks: VoiceEngineCallbacks) {
    this.callbacks = callbacks;
  }

  /** 初始化播放上下文（必须在用户手势触发的 join 流程中调用，以绕过浏览器自动播放限制） */
  async initPlayback(outputDeviceId?: string): Promise<void> {
    if (!this.playCtx) {
      this.playCtx = new AudioContext({
        sampleRate: SAMPLE_RATE,
        latencyHint: "interactive",
      });
      this.masterGain = this.playCtx.createGain();
      this.masterGain.gain.value = this.outputMuted ? 0 : 1;
      this.masterGain.connect(this.playCtx.destination);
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
    const channels = isMusic ? 2 : 1;
    const codecByte = isMusic ? CODEC_OPUS_MUSIC : CODEC_OPUS_VOICE;

    const audioConstraints: MediaTrackConstraints = {
      deviceId: options.deviceId ? { exact: options.deviceId } : undefined,
      echoCancellation: !isMusic,
      noiseSuppression: !isMusic,
      autoGainControl: !isMusic,
      channelCount: isMusic ? { ideal: 2 } : { ideal: 1 },
      sampleRate: { ideal: SAMPLE_RATE },
    };

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints,
      video: false,
    });
    this.mediaStream = stream;
    const deviceLabel = stream.getAudioTracks()[0]?.label || "默认麦克风";

    // 配置 WebCodecs Opus 编码器（20ms 帧、严格控制帧长 <= 484 字节）
    const primaryConfig: AudioEncoderConfig = {
      codec: "opus",
      sampleRate: SAMPLE_RATE,
      numberOfChannels: channels,
      bitrate: isMusic ? 128000 : 48000,
      bitrateMode: "constant",
      opus: {
        frameDuration: 20000,
        complexity: isMusic ? 7 : 5,
      },
    };
    const fallbackConfig: AudioEncoderConfig = {
      codec: "opus",
      sampleRate: SAMPLE_RATE,
      numberOfChannels: channels,
      bitrate: isMusic ? 128000 : 48000,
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

    // 启动 48kHz AudioWorklet 采集管线
    const captureCtx = new AudioContext({
      sampleRate: SAMPLE_RATE,
      latencyHint: "interactive",
    });
    this.captureCtx = captureCtx;
    if (captureCtx.state === "suspended") {
      await captureCtx.resume().catch(() => {});
    }

    const blob = new Blob([WORKLET_CODE], { type: "application/javascript" });
    this.workletUrl = URL.createObjectURL(blob);
    await captureCtx.audioWorklet.addModule(this.workletUrl);

    const source = captureCtx.createMediaStreamSource(stream);
    const worklet = new AudioWorkletNode(captureCtx, "ts3-capture-processor", {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: channels,
      channelCountMode: "explicit",
      processorOptions: { channels },
    });
    this.workletNode = worklet;

    worklet.port.onmessage = (
      evt: MessageEvent<{ planar: Float32Array<ArrayBuffer>; level: number }>
    ) => {
      const { planar, level } = evt.data;
      const shouldSend = this.evaluateTransmitGate(level);
      this.callbacks.onInputLevel(this.inputMuted ? 0 : level, shouldSend);

      if (shouldSend) {
        this.wasTransmitting = true;
        if (this.encoder && this.encoder.state === "configured") {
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
      } else if (this.wasTransmitting) {
        this.wasTransmitting = false;
        this.sendEndOfSpeech();
      }
    };

    source.connect(worklet);
    return { deviceLabel };
  }

  /** 判断当前 20ms 帧是否应当发射至 TS3 频道 */
  private evaluateTransmitGate(level: number): boolean {
    if (this.inputMuted) return false;
    // VoiceMeeter 音乐直通模式或自由麦模式：只要未闭麦就持续直推，防止音乐弱音段落被掐断
    if (this.audioMode === "music" || this.activationMode === "always") {
      return true;
    }
    if (this.activationMode === "ptt") {
      return this.pttPressed;
    }
    // 语音激活 (VOX)：带 280ms 尾音保持，避免词尾被截断
    const now = performance.now();
    if (level >= this.voxThreshold) {
      this.voxHoldUntil = now + 280;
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
    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
      try {
        this.workletNode.disconnect();
      } catch {
        // ignore
      }
      this.workletNode = null;
    }
    if (this.workletUrl) {
      URL.revokeObjectURL(this.workletUrl);
      this.workletUrl = null;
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
    this.callbacks.onInputLevel(0, false);
  }

  /** 处理后端转发的下行二进制 Opus 语音帧 */
  handleDownlinkBinary(raw: Uint8Array): void {
    if (raw.byteLength < 7 || raw[0] !== FRAME_DOWNLINK_OPUS) return;
    if (!this.playCtx || !this.masterGain || this.outputMuted) return;

    const clidNum = (raw[1] << 8) | raw[2];
    const clid = String(clidNum);
    const codec = raw[5];
    const flags = raw[6];
    const isEnd = (flags & 2) !== 0 || raw.byteLength === 7;

    if (isEnd) {
      this.clearSpeakerSpeaking(clid);
      return;
    }

    if (codec !== CODEC_OPUS_VOICE && codec !== CODEC_OPUS_MUSIC) {
      return;
    }

    const opusPayload = raw.subarray(7);
    const speaker = this.getOrCreateSpeaker(clid, codec);
    if (!speaker || speaker.decoder.state !== "configured") return;

    this.markSpeakerSpeaking(clid, speaker);

    try {
      const chunk = new EncodedAudioChunk({
        type: "key",
        timestamp: speaker.timestampUs,
        data: opusPayload,
      });
      speaker.timestampUs += 20000;
      speaker.decoder.decode(chunk);
    } catch {
      // 偶发乱序或损坏帧跳过即可
    }
  }

  private getOrCreateSpeaker(clid: string, codec: number): SpeakerStream | null {
    if (!this.playCtx || !this.masterGain || !isWebCodecsOpusSupported()) return null;

    const channels = codec === CODEC_OPUS_MUSIC ? 2 : 1;
    const existing = this.speakers.get(clid);
    if (existing && existing.channels === channels && existing.decoder.state === "configured") {
      return existing;
    }
    if (existing) {
      this.destroySpeaker(clid);
    }

    const gainNode = this.playCtx.createGain();
    gainNode.gain.value = this.speakerVolumes.get(clid) ?? 1.0;
    gainNode.connect(this.masterGain);

    const stream: SpeakerStream = {
      clid,
      codec,
      channels,
      decoder: null as unknown as AudioDecoder,
      gainNode,
      nextPlayTime: 0,
      timestampUs: 0,
      speakingTimer: null,
    };

    const decoder = new AudioDecoder({
      output: (audioData) => {
        try {
          this.scheduleDecodedAudio(stream, audioData);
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

  /** 将解码后的 PCM 帧按 40ms 抖动提前量平滑排程到 WebAudio 播放 */
  private scheduleDecodedAudio(speaker: SpeakerStream, audioData: AudioData): void {
    const ctx = this.playCtx;
    if (!ctx || this.outputMuted) return;
    if (ctx.state === "suspended") {
      ctx.resume().catch(() => {});
    }

    const numFrames = audioData.numberOfFrames;
    const numChannels = audioData.numberOfChannels;
    const buffer = ctx.createBuffer(numChannels, numFrames, audioData.sampleRate);

    const isPlanar = audioData.format?.endsWith("-planar");
    if (isPlanar) {
      for (let ch = 0; ch < numChannels; ch++) {
        const dest = buffer.getChannelData(ch);
        audioData.copyTo(dest, { planeIndex: ch, format: "f32-planar" });
      }
    } else {
      const interleaved = new Float32Array(numFrames * numChannels);
      audioData.copyTo(interleaved, { planeIndex: 0, format: "f32" });
      for (let ch = 0; ch < numChannels; ch++) {
        const dest = buffer.getChannelData(ch);
        for (let i = 0; i < numFrames; i++) {
          dest[i] = interleaved[i * numChannels + ch];
        }
      }
    }

    const now = ctx.currentTime;
    // 欠载（新发言起音）或漂移过大（>220ms）时重新锚定至 40ms 低延迟缓冲，防止延迟累积
    if (speaker.nextPlayTime < now || speaker.nextPlayTime - now > 0.22) {
      speaker.nextPlayTime = now + 0.04;
    }

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(speaker.gainNode);
    src.start(speaker.nextPlayTime);
    speaker.nextPlayTime += buffer.duration;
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
    if (speaker.speakingTimer) clearTimeout(speaker.speakingTimer);
    try {
      if (speaker.decoder.state !== "closed") speaker.decoder.close();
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
      this.callbacks.onInputLevel(0, false);
    }
  }

  setOutputMuted(muted: boolean) {
    this.outputMuted = muted;
    if (this.masterGain) {
      this.masterGain.gain.value = muted ? 0 : 1;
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
