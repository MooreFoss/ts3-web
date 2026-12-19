import { useState, useEffect, useRef, type FormEvent } from "react";
import { CheckCircle2, Loader2, QrCode, Save, XCircle } from "lucide-react";
import { toast } from "sonner";
import type {
  MusicSettingsPublic,
  NcmLoginStatus,
  NcmQrSession,
  QqQrLoginSession,
} from "@shared/types";
import * as api from "@/lib/api";

export default function MusicSettingsTab() {
  const [settings, setSettings] = useState<MusicSettingsPublic | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  // 表单字段
  const [ncmApiUrl, setNcmApiUrl] = useState("");
  const [ncmCookie, setNcmCookie] = useState("");
  const [qqMusicApiUrl, setQqMusicApiUrl] = useState("");
  const [qqMusicCookie, setQqMusicCookie] = useState("");
  const [bilibiliCookie, setBilibiliCookie] = useState("");
  const [audioBotBaseUrl, setAudioBotBaseUrl] = useState("");
  const [audioBotId, setAudioBotId] = useState("0");
  const [audioBotToken, setAudioBotToken] = useState("");
  const [defaultNickname, setDefaultNickname] = useState("🎵 音乐电台");
  const [defaultVolume, setDefaultVolume] = useState(50);
  const [autoPauseIdleSeconds, setAutoPauseIdleSeconds] = useState(60);
  const [loudnessNormalization, setLoudnessNormalization] = useState(true);
  const [targetLoudnessLufs, setTargetLoudnessLufs] = useState(-16);

  // 开黑日报 AI 多模态配置
  const [recapAiBaseUrl, setRecapAiBaseUrl] = useState("");
  const [recapAiApiKey, setRecapAiApiKey] = useState("");
  const [recapAiAudioModel, setRecapAiAudioModel] = useState("gpt-6.3-astra");
  const [recapAiSummaryModel, setRecapAiSummaryModel] = useState("gpt-6.3-astra");
  const [recapSummaryReasoningEffort, setRecapSummaryReasoningEffort] = useState<
    "" | "low" | "medium" | "high"
  >("high");
  const [recapCustomGlossary, setRecapCustomGlossary] = useState("");
  const [recapBotNickname, setRecapBotNickname] = useState("🎙 AI记录员");
  const [recapRetentionDays, setRecapRetentionDays] = useState(30);
  const [testingAi, setTestingAi] = useState(false);

  // QQ 音乐扫码登录状态
  const [qqStatus, setQqStatus] = useState<{
    available: boolean;
    loggedIn: boolean;
    musicid?: string;
  } | null>(null);
  const [qrSession, setQrSession] = useState<QqQrLoginSession | null>(null);
  const [qrMsg, setQrMsg] = useState("");
  const [qrLoading, setQrLoading] = useState(false);
  const qrTimerRef = useRef<number | null>(null);

  // 网易云扫码登录状态
  const [ncmStatus, setNcmStatus] = useState<NcmLoginStatus | null>(null);
  const [ncmQr, setNcmQr] = useState<NcmQrSession | null>(null);
  const [ncmQrMsg, setNcmQrMsg] = useState("");
  const [ncmQrLoading, setNcmQrLoading] = useState(false);
  const ncmQrTimerRef = useRef<number | null>(null);

  const loadAll = async () => {
    setLoading(true);
    try {
      // 主设置立即返回并渲染表单，避免因网易云/QQ 外部登录接口离线阻塞整页 5 秒
      const s = await api.fetchMusicSettings();
      setSettings(s);
      setNcmApiUrl(s.ncmApiUrl);
      setQqMusicApiUrl(s.qqMusicApiUrl);
      setAudioBotBaseUrl(s.audioBotBaseUrl);
      setAudioBotId(s.audioBotId);
      setDefaultNickname(s.defaultNickname);
      setDefaultVolume(s.defaultVolume);
      setAutoPauseIdleSeconds(s.autoPauseIdleSeconds);
      setLoudnessNormalization(s.loudnessNormalization);
      setTargetLoudnessLufs(s.targetLoudnessLufs);
      setRecapAiBaseUrl(s.recapAiBaseUrl || "");
      setRecapAiAudioModel(s.recapAiAudioModel || "gpt-6.3-astra");
      setRecapAiSummaryModel(s.recapAiSummaryModel || "gpt-6.3-astra");
      setRecapSummaryReasoningEffort(s.recapSummaryReasoningEffort ?? "high");
      setRecapCustomGlossary(s.recapCustomGlossary || "");
      setRecapBotNickname(s.recapBotNickname || "🎙 AI记录员");
      setRecapRetentionDays(s.recapRetentionDays ?? 30);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "加载设置失败");
    } finally {
      setLoading(false);
    }

    // 外部登录状态异步并行刷新，不阻塞主表单操作
    api.fetchQqLoginStatus().then(setQqStatus).catch(() => {});
    api.fetchNcmLoginStatus().then(setNcmStatus).catch(() => {});
  };

  useEffect(() => {
    loadAll();
    return () => {
      if (qrTimerRef.current) window.clearInterval(qrTimerRef.current);
      if (ncmQrTimerRef.current) window.clearInterval(ncmQrTimerRef.current);
    };
  }, []);

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const patch: Record<string, string | number | boolean> = {
        ncmApiUrl: ncmApiUrl.trim(),
        qqMusicApiUrl: qqMusicApiUrl.trim(),
        audioBotBaseUrl: audioBotBaseUrl.trim(),
        audioBotId: audioBotId.trim() || "0",
        defaultNickname: defaultNickname.trim() || "🎵 音乐电台",
        defaultVolume: Number(defaultVolume),
        autoPauseIdleSeconds: Number(autoPauseIdleSeconds),
        loudnessNormalization,
        targetLoudnessLufs: Number(targetLoudnessLufs),
        recapAiBaseUrl: recapAiBaseUrl.trim(),
        recapAiAudioModel: recapAiAudioModel.trim() || "gpt-6.3-astra",
        recapAiSummaryModel: recapAiSummaryModel.trim(),
        recapSummaryReasoningEffort,
        recapCustomGlossary: recapCustomGlossary.trim(),
        recapBotNickname: recapBotNickname.trim() || "🎙 AI记录员",
        recapRetentionDays: Number(recapRetentionDays) || 30,
      };
      // Cookie / Token 仅在用户输入新值时才覆盖，避免误清空
      if (ncmCookie.trim()) patch.ncmCookie = ncmCookie.trim();
      if (qqMusicCookie.trim()) patch.qqMusicCookie = qqMusicCookie.trim();
      if (bilibiliCookie.trim()) patch.bilibiliCookie = bilibiliCookie.trim();
      if (audioBotToken.trim()) patch.audioBotToken = audioBotToken.trim();
      if (recapAiApiKey.trim()) patch.recapAiApiKey = recapAiApiKey.trim();

      const updated = await api.saveMusicSettings(patch);
      setSettings(updated);
      setNcmCookie("");
      setQqMusicCookie("");
      setBilibiliCookie("");
      setAudioBotToken("");
      setRecapAiApiKey("");
      toast.success("设置已保存并立即生效");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSaving(false);
    }
  }

  async function clearCookieField(
    field: "ncmCookie" | "qqMusicCookie" | "bilibiliCookie" | "recapAiApiKey"
  ) {
    try {
      const updated = await api.saveMusicSettings({ [field]: "" });
      setSettings(updated);
      if (field === "ncmCookie") {
        setNcmStatus(await api.fetchNcmLoginStatus());
      }
      toast.success("已清除该项 Cookie");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "操作失败");
    }
  }

  async function startNcmQr() {
    if (ncmQrTimerRef.current) window.clearInterval(ncmQrTimerRef.current);
    setNcmQrLoading(true);
    setNcmQrMsg("正在生成二维码...");
    try {
      const session = await api.createNcmQrApi();
      setNcmQr(session);
      setNcmQrMsg("请使用网易云音乐 App 扫描二维码登录");

      ncmQrTimerRef.current = window.setInterval(async () => {
        try {
          const check = await api.checkNcmQrApi(session.key);
          setNcmQrMsg(check.message);
          if (check.status === "confirmed") {
            if (ncmQrTimerRef.current) window.clearInterval(ncmQrTimerRef.current);
            setNcmQr(null);
            toast.success("网易云音乐扫码登录成功！");
            const [s, ncm] = await Promise.all([
              api.fetchMusicSettings(),
              api.fetchNcmLoginStatus(),
            ]);
            setSettings(s);
            setNcmStatus(ncm);
          } else if (check.status === "expired") {
            if (ncmQrTimerRef.current) window.clearInterval(ncmQrTimerRef.current);
            setNcmQr(null);
          }
        } catch {
          // 忽略单次轮询失败
        }
      }, 2000);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "获取网易云二维码失败");
      setNcmQrMsg("");
    } finally {
      setNcmQrLoading(false);
    }
  }

  async function startQqQr(type: "qq" | "wx") {
    if (qrTimerRef.current) window.clearInterval(qrTimerRef.current);
    setQrLoading(true);
    setQrMsg("正在生成二维码...");
    try {
      const session = await api.createQqQrApi(type);
      setQrSession(session);
      setQrMsg(type === "qq" ? "请使用手机 QQ 扫描二维码登录" : "请使用微信扫描二维码登录");

      qrTimerRef.current = window.setInterval(async () => {
        try {
          const check = await api.checkQqQrApi(session.sessionId);
          setQrMsg(check.message);
          if (check.status === "confirmed") {
            if (qrTimerRef.current) window.clearInterval(qrTimerRef.current);
            setQrSession(null);
            toast.success("QQ 音乐扫码登录成功，凭据已自动保存！");
            setQqStatus(await api.fetchQqLoginStatus());
          } else if (check.status === "expired" || check.status === "refused") {
            if (qrTimerRef.current) window.clearInterval(qrTimerRef.current);
            setQrSession(null);
          }
        } catch {
          // 忽略单次轮询失败
        }
      }, 2000);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "获取二维码失败");
      setQrMsg("");
    } finally {
      setQrLoading(false);
    }
  }

  if (loading) {
    return (
      <div className="p-8 flex justify-center">
        <Loader2 className="w-6 h-6 text-purple-400 animate-spin" />
      </div>
    );
  }

  return (
    <div className="p-4 space-y-5 max-h-[560px] overflow-y-auto scrollbar-thin">
      {/* 网易云音乐扫码登录卡片 */}
      <div className="bg-rose-500/10 border border-rose-500/20 rounded-2xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-rose-200 flex items-center gap-2">
              <QrCode className="w-4 h-4" />
              网易云音乐登录（App 扫码）
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              {!ncmStatus?.available ? (
                <span className="text-amber-300">ncm-api 微服务未启动或地址不可达</span>
              ) : ncmStatus.loggedIn ? (
                <span className="text-rose-200 inline-flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                  已登录（{ncmStatus.nickname}
                  {ncmStatus.vipType && ncmStatus.vipType > 0 ? " · 黑胶 VIP" : ""}）
                </span>
              ) : (
                <span className="text-slate-300 inline-flex items-center gap-1">
                  <XCircle className="w-3.5 h-3.5 text-slate-400" />
                  未登录（扫码后自动保存 Cookie，解锁 VIP 完整版歌曲）
                </span>
              )}
            </p>
          </div>
          <button
            type="button"
            disabled={ncmQrLoading || !ncmStatus?.available}
            onClick={startNcmQr}
            className="px-3.5 py-1.5 rounded-xl bg-rose-500/20 hover:bg-rose-500/30 disabled:opacity-40 text-rose-200 border border-rose-500/30 text-xs font-medium transition-colors"
          >
            {ncmQrLoading ? "生成中..." : "网易云扫码登录"}
          </button>
        </div>

        {ncmQr && (
          <div className="flex items-center gap-4 bg-black/30 rounded-xl p-3 border border-white/10">
            <img
              src={ncmQr.qrImgDataUrl}
              alt="网易云登录二维码"
              className="w-28 h-28 rounded-lg bg-white p-1.5 shrink-0"
            />
            <div className="text-xs space-y-1.5">
              <p className="text-rose-200 font-medium">{ncmQrMsg}</p>
              <p className="text-slate-400">打开手机「网易云音乐」App 扫一扫确认，成功后会自动写入 Cookie。</p>
            </div>
          </div>
        )}
      </div>

      {/* QQ 音乐扫码登录卡片（对接 L-1124/QQMusicApi 微服务） */}
      <div className="bg-emerald-500/10 border border-emerald-500/20 rounded-2xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-emerald-200 flex items-center gap-2">
              <QrCode className="w-4 h-4" />
              QQ 音乐登录（L-1124/QQMusicApi）
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              {!qqStatus?.available ? (
                <span className="text-amber-300">qqmusic-api 微服务未启动或地址不可达</span>
              ) : qqStatus.loggedIn ? (
                <span className="text-emerald-300 inline-flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  已登录（MusicID: {qqStatus.musicid || "有效"}），支持自动刷新凭据
                </span>
              ) : (
                <span className="text-slate-300 inline-flex items-center gap-1">
                  <XCircle className="w-3.5 h-3.5 text-slate-400" />
                  未登录（仅可播放免费试听/普通音质，扫码后可解锁绿钻完整曲目）
                </span>
              )}
            </p>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={qrLoading || !qqStatus?.available}
              onClick={() => startQqQr("qq")}
              className="px-3 py-1.5 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 disabled:opacity-40 text-emerald-200 border border-emerald-500/30 text-xs font-medium"
            >
              QQ 扫码登录
            </button>
            <button
              type="button"
              disabled={qrLoading || !qqStatus?.available}
              onClick={() => startQqQr("wx")}
              className="px-3 py-1.5 rounded-xl bg-white/5 hover:bg-white/15 disabled:opacity-40 text-slate-200 border border-white/10 text-xs font-medium"
            >
              微信扫码
            </button>
          </div>
        </div>

        {qrSession && (
          <div className="flex items-center gap-4 bg-black/30 rounded-xl p-3 border border-white/10">
            <img
              src={`data:image/png;base64,${qrSession.qrImageBase64}`}
              alt="QQ 音乐登录二维码"
              className="w-28 h-28 rounded-lg bg-white p-1.5 shrink-0"
            />
            <div className="text-xs space-y-1.5">
              <p className="text-emerald-200 font-medium">{qrMsg}</p>
              <p className="text-slate-400">建议使用小号扫码，登录成功后凭据自动持久化在服务器端。</p>
            </div>
          </div>
        )}
      </div>

      {/* 音源与 Bot 偏好表单 */}
      <form onSubmit={handleSave} className="space-y-4">
        {/* TS3AudioBot 配置 */}
        <div className="space-y-2.5">
          <h4 className="text-xs font-semibold text-slate-300 uppercase tracking-wider">
            TS3AudioBot 连接与行为
          </h4>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Field label="TS3AudioBot Web API 地址" className="sm:col-span-2">
              <input
                type="text"
                value={audioBotBaseUrl}
                onChange={(e) => setAudioBotBaseUrl(e.target.value)}
                placeholder="http://ts3audiobot:58913"
                className="input-dark"
              />
            </Field>
            <Field label="Bot 实例 ID">
              <input
                type="text"
                value={audioBotId}
                onChange={(e) => setAudioBotId(e.target.value)}
                placeholder="0"
                className="input-dark"
              />
            </Field>
          </div>

          <Field
            label={`API Token（!api token 获取，格式 uid:secret）${
              settings?.audioBotTokenSet ? " · 已配置" : " · 未配置"
            }`}
          >
            <input
              type="password"
              value={audioBotToken}
              onChange={(e) => setAudioBotToken(e.target.value)}
              placeholder="留空保持当前值不变"
              className="input-dark"
            />
          </Field>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Field label="空闲时 Bot 默认昵称">
              <input
                type="text"
                value={defaultNickname}
                onChange={(e) => setDefaultNickname(e.target.value)}
                maxLength={30}
                className="input-dark"
              />
            </Field>
            <Field label="默认音量 (0-100)">
              <input
                type="number"
                min={0}
                max={100}
                value={defaultVolume}
                onChange={(e) => setDefaultVolume(Number(e.target.value))}
                className="input-dark"
              />
            </Field>
            <Field label="频道无人自动暂停（秒，0 关闭）">
              <input
                type="number"
                min={0}
                max={3600}
                value={autoPauseIdleSeconds}
                onChange={(e) => setAutoPauseIdleSeconds(Number(e.target.value))}
                className="input-dark"
              />
            </Field>
          </div>

          {/* 跨平台动态响度均衡设置 */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-center bg-white/[0.03] border border-white/10 rounded-xl p-3">
            <label className="sm:col-span-2 flex items-center gap-2.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={loudnessNormalization}
                onChange={(e) => setLoudnessNormalization(e.target.checked)}
                className="accent-emerald-400 w-4 h-4"
              />
              <div>
                <p className="text-xs font-medium text-slate-200">
                  开启跨平台动态响度均衡（EBU R128 loudnorm）
                </p>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  自动统一网易云 / QQ 音乐 / B站 / 本地曲库的输出音量并防峰值炸麦（下首歌生效）
                </p>
              </div>
            </label>
            <Field label="目标响度 (LUFS, 建议 -16)">
              <input
                type="number"
                min={-24}
                max={-10}
                value={targetLoudnessLufs}
                disabled={!loudnessNormalization}
                onChange={(e) => setTargetLoudnessLufs(Number(e.target.value))}
                className="input-dark disabled:opacity-40"
              />
            </Field>
          </div>
        </div>

        {/* 音源 API 与 Cookie */}
        <div className="space-y-2.5 pt-2 border-t border-white/10">
          <h4 className="text-xs font-semibold text-slate-300 uppercase tracking-wider">
            音源 API 与 Cookie（热更新，即时生效）
          </h4>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="网易云 ncm-api 地址">
              <input
                type="text"
                value={ncmApiUrl}
                onChange={(e) => setNcmApiUrl(e.target.value)}
                placeholder="http://ncm-api:3000"
                className="input-dark"
              />
            </Field>
            <Field label="QQ 音乐微服务地址">
              <input
                type="text"
                value={qqMusicApiUrl}
                onChange={(e) => setQqMusicApiUrl(e.target.value)}
                placeholder="http://qqmusic-api:3300"
                className="input-dark"
              />
            </Field>
          </div>

          <CookieField
            label="网易云音乐 Cookie（可选，解锁 VIP 完整曲目）"
            hint={settings?.ncmCookieHint}
            isSet={Boolean(settings?.ncmCookieSet)}
            value={ncmCookie}
            onChange={setNcmCookie}
            onClear={() => clearCookieField("ncmCookie")}
            placeholder="粘贴 MUSIC_U=...（留空保持不变）"
          />

          <CookieField
            label="QQ 音乐手动 Cookie（可选，一般直接用上方扫码登录即可）"
            hint={settings?.qqMusicCookieHint}
            isSet={Boolean(settings?.qqMusicCookieSet)}
            value={qqMusicCookie}
            onChange={setQqMusicCookie}
            onClear={() => clearCookieField("qqMusicCookie")}
            placeholder="粘贴 QQ 音乐 Cookie 字符串（留空保持不变）"
          />

          <CookieField
            label="B站 SESSDATA（可选，解锁高码率音频与防止搜索限流）"
            hint={settings?.bilibiliCookieHint}
            isSet={Boolean(settings?.bilibiliCookieSet)}
            value={bilibiliCookie}
            onChange={setBilibiliCookie}
            onClear={() => clearCookieField("bilibiliCookie")}
            placeholder="粘贴 SESSDATA 值或完整 Cookie（留空保持不变）"
          />
        </div>

        {/* 开黑日报多模态 AI 配置 */}
        <div className="space-y-2.5 pt-3 border-t border-white/10">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold text-sky-300 uppercase tracking-wider">
              开黑日报 AI 多模态配置（OpenAI 兼容 input_audio）
            </h4>
            <button
              type="button"
              disabled={testingAi}
              onClick={async () => {
                setTestingAi(true);
                try {
                  const res = await api.testRecapAiApi();
                  toast.success(`连接成功 (${res.model}, ${res.latencyMs}ms): ${res.reply}`);
                } catch (err) {
                  toast.error(err instanceof Error ? err.message : "AI 连接测试失败");
                } finally {
                  setTestingAi(false);
                }
              }}
              className="px-2.5 py-1 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 border border-sky-400/30 text-sky-200 text-[11px] flex items-center gap-1 transition-colors"
            >
              {testingAi && <Loader2 className="w-3 h-3 animate-spin" />}
              测试 AI 连通性
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="AI Base URL">
              <input
                type="text"
                value={recapAiBaseUrl}
                onChange={(e) => setRecapAiBaseUrl(e.target.value)}
                placeholder="https://api.example.com/v1"
                className="input-dark"
              />
            </Field>
            <Field label="旁听记录员昵称">
              <input
                type="text"
                value={recapBotNickname}
                onChange={(e) => setRecapBotNickname(e.target.value)}
                placeholder="🎙 AI记录员"
                className="input-dark"
              />
            </Field>
          </div>

          <CookieField
            label="AI API Key（仅存服务端，不暴露前端）"
            hint={settings?.recapAiApiKeyHint}
            isSet={Boolean(settings?.recapAiApiKeySet)}
            value={recapAiApiKey}
            onChange={setRecapAiApiKey}
            onClear={() => clearCookieField("recapAiApiKey")}
            placeholder="粘贴 sk-...（留空保持当前配置或 .env 默认值）"
          />

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Field label="原声理解模型 (input_audio)">
              <input
                type="text"
                value={recapAiAudioModel}
                onChange={(e) => setRecapAiAudioModel(e.target.value)}
                placeholder="gpt-6.3-astra"
                className="input-dark"
              />
            </Field>
            <Field label="战报总结模型（留空同左）">
              <input
                type="text"
                value={recapAiSummaryModel}
                onChange={(e) => setRecapAiSummaryModel(e.target.value)}
                placeholder="gpt-6.3-astra"
                className="input-dark"
              />
            </Field>
            <Field label="未星标录音保留天数">
              <input
                type="number"
                min={1}
                max={365}
                value={recapRetentionDays}
                onChange={(e) => setRecapRetentionDays(Number(e.target.value))}
                className="input-dark"
              />
            </Field>
          </div>

          <Field label="整晚战报汇总思考强度（高强度更擅长长局大局观，不支持的中转站会自动降级）">
            <div className="flex items-center gap-1.5 flex-wrap">
              {(
                [
                  { value: "high", label: "高思考（推荐）" },
                  { value: "medium", label: "适中" },
                  { value: "low", label: "快速" },
                  { value: "", label: "服务端默认" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.value || "default"}
                  type="button"
                  onClick={() => setRecapSummaryReasoningEffort(opt.value)}
                  className={`px-3 py-1.5 rounded-xl text-xs border transition-colors ${
                    recapSummaryReasoningEffort === opt.value
                      ? "bg-sky-500/25 border-sky-400/50 text-sky-100 font-medium"
                      : "bg-white/5 border-white/10 text-slate-400 hover:text-white"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </Field>

          <Field label="开黑词典 / 成员外号与常见游戏黑话（显著降低谐音误识与游戏术语听错，仅存本机）">
            <textarea
              rows={4}
              maxLength={4000}
              value={recapCustomGlossary}
              onChange={(e) => setRecapCustomGlossary(e.target.value)}
              placeholder={"每行一条，例如：\n某队友TS3昵称 = 外号1, 外号2, 常见谐音\n常见游戏词：海克斯, 锻体, 斗魂竞技场, 金铲铲"}
              className="input-dark resize-y leading-relaxed"
            />
          </Field>
        </div>

        <div className="flex justify-end pt-2">
          <button
            type="submit"
            disabled={saving}
            className="px-5 py-2 rounded-xl bg-blue-500 hover:bg-blue-600 disabled:opacity-40 text-white text-sm font-medium transition-colors flex items-center gap-2"
          >
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
            保存设置
          </button>
        </div>
      </form>

      <style>{`
        .input-dark {
          width: 100%;
          background: rgba(255, 255, 255, 0.05);
          border: 1px solid rgba(255, 255, 255, 0.1);
          border-radius: 0.75rem;
          padding: 0.5rem 0.75rem;
          font-size: 0.875rem;
          color: #fff;
          outline: none;
        }
        .input-dark:focus {
          border-color: rgba(96, 165, 250, 0.6);
        }
      `}</style>
    </div>
  );
}

function Field({
  label,
  className = "",
  children,
}: {
  label: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={`space-y-1 ${className}`}>
      <label className="text-xs text-slate-400 block">{label}</label>
      {children}
    </div>
  );
}

function CookieField({
  label,
  hint,
  isSet,
  value,
  onChange,
  onClear,
  placeholder,
}: {
  label: string;
  hint?: string;
  isSet: boolean;
  value: string;
  onChange: (val: string) => void;
  onClear: () => void;
  placeholder: string;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <label className="text-xs text-slate-400">{label}</label>
        {isSet && (
          <div className="flex items-center gap-2 text-[11px]">
            <span className="text-emerald-300">{hint}</span>
            <button
              type="button"
              onClick={onClear}
              className="text-red-300 hover:text-red-200 underline"
            >
              清除
            </button>
          </div>
        )}
      </div>
      <input
        type="password"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="input-dark"
      />
    </div>
  );
}
