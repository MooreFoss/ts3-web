"""
基于 L-1124/QQMusicApi (qqmusic-api-python 0.9+) 的轻量 HTTP 微服务
提供：歌曲搜索、多音质降级取直链、QQ/微信扫码登录与凭据自动刷新持久化
"""

import base64
import json
import os
import time
import uuid
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query
from pydantic import BaseModel

from qqmusic_api import Client, Credential
from qqmusic_api.models.login import QRCodeLoginEvents, QRLoginType
from qqmusic_api.modules.song import SongFileInfo, SongFileType

DATA_DIR = Path(os.environ.get("QQMUSIC_DATA_DIR", "/app/data"))
CRED_FILE = DATA_DIR / "credential.json"

app = FastAPI(title="ts3-web QQMusicApi Sidecar")

# 内存保存进行中的扫码会话
qr_sessions: dict[str, dict[str, Any]] = {}


def parse_cookie_to_credential(cookie_str: str) -> Credential:
    """将浏览器复制的 QQ 音乐 Cookie 字符串解析为 Credential"""
    kv: dict[str, str] = {}
    for part in cookie_str.split(";"):
        if "=" in part:
            k, v = part.split("=", 1)
            kv[k.strip()] = v.strip()

    musicid_raw = kv.get("uin") or kv.get("wxuin") or kv.get("musicid") or "0"
    musicid_digits = "".join(ch for ch in musicid_raw if ch.isdigit())
    musicid = int(musicid_digits) if musicid_digits else 0
    musickey = kv.get("qm_keyst") or kv.get("qqmusic_key") or kv.get("musickey") or ""

    return Credential(
        openid=kv.get("openid") or kv.get("wxopenid") or "",
        refresh_token=kv.get("refresh_token") or kv.get("wxrefresh_token") or "",
        access_token=kv.get("access_token") or "",
        musicid=musicid,
        musickey=musickey,
        unionid=kv.get("unionid") or kv.get("wxunionid") or "",
        str_musicid=str(musicid) if musicid else "",
        refresh_key=kv.get("refresh_key") or "",
        encrypt_uin=kv.get("euin") or kv.get("encrypt_uin") or "",
    )


def load_credential() -> Credential | None:
    if not CRED_FILE.exists():
        return None
    try:
        raw_text = CRED_FILE.read_text(encoding="utf-8")
        raw = json.loads(raw_text)
        if isinstance(raw, dict) and "cookies_str" in raw:
            return parse_cookie_to_credential(raw["cookies_str"])
        return Credential.model_validate(raw)
    except Exception:
        return None


def save_credential(cred: Credential) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    CRED_FILE.write_text(cred.model_dump_json(indent=2), encoding="utf-8")


async def ensure_fresh_credential(
    client: Client, override_cookie: str | None = None
) -> Credential | None:
    if override_cookie and override_cookie.strip():
        return parse_cookie_to_credential(override_cookie.strip())

    cred = load_credential()
    if cred is None:
        return None

    # 自动检测过期并尝试静默刷新凭据
    try:
        expired = await client.login.check_expired(cred)
        if expired:
            refreshed = await client.login.refresh_credential(cred)
            if refreshed:
                save_credential(refreshed)
                return refreshed
    except Exception:
        pass
    return cred


@app.get("/health")
async def health():
    return {"ok": True}


@app.get("/api/login/status")
async def login_status():
    async with Client() as client:
        cred = await ensure_fresh_credential(client)
        if not cred or not cred.musickey:
            return {"loggedIn": False}
        return {"loggedIn": True, "musicid": str(cred.musicid or cred.str_musicid or "")}


class CookiePayload(BaseModel):
    cookie: str


@app.post("/api/credential/cookie")
async def set_cookie(payload: CookiePayload):
    raw = payload.cookie.strip()
    if not raw:
        if CRED_FILE.exists():
            CRED_FILE.unlink()
        return {"success": True}
    cred = parse_cookie_to_credential(raw)
    save_credential(cred)
    return {"success": True, "musicid": str(cred.musicid or "")}


@app.get("/api/login/qr")
async def create_qr(type: str = Query("qq", pattern="^(qq|wx)$")):
    try:
        target_type = QRLoginType.WX if type == "wx" else QRLoginType.QQ
        async with Client() as client:
            qr = await client.login.get_qrcode(target_type)

        raw_bytes = getattr(qr, "data", b"")
        if not isinstance(raw_bytes, (bytes, bytearray)):
            raise RuntimeError("二维码返回数据格式异常")

        session_id = str(uuid.uuid4())
        qr_sessions[session_id] = {"qr": qr, "created_at": time.time()}
        # 清理超过 5 分钟的过期会话
        now = time.time()
        for sid in [k for k, v in qr_sessions.items() if now - v["created_at"] > 300]:
            qr_sessions.pop(sid, None)

        return {
            "loginType": type,
            "sessionId": session_id,
            "qrImageBase64": base64.b64encode(bytes(raw_bytes)).decode("ascii"),
        }
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"获取二维码失败: {exc}") from exc


@app.get("/api/login/qr/check")
async def check_qr(session_id: str = Query(...)):
    entry = qr_sessions.get(session_id)
    if not entry:
        return {"status": "expired", "message": "二维码已过期，请重新生成"}

    qr = entry["qr"]
    try:
        async with Client() as client:
            res = await client.login.check_qrcode(qr)

        event = res.event
        if event == QRCodeLoginEvents.DONE:
            if res.credential is not None:
                save_credential(res.credential)
            qr_sessions.pop(session_id, None)
            return {"status": "confirmed", "message": "登录成功", "loggedIn": True}
        if event == QRCodeLoginEvents.CONF:
            return {"status": "scanned", "message": "已扫码，请在手机上点击确认"}
        if event == QRCodeLoginEvents.TIMEOUT:
            qr_sessions.pop(session_id, None)
            return {"status": "expired", "message": "二维码已过期，请重新生成"}
        if event == QRCodeLoginEvents.REFUSE:
            qr_sessions.pop(session_id, None)
            return {"status": "refused", "message": "已取消授权"}
        return {"status": "waiting", "message": "等待扫码..."}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"查询扫码状态失败: {exc}") from exc


@app.get("/api/search")
async def search_songs(keyword: str = Query(..., min_length=1), limit: int = Query(15, ge=1, le=30)):
    try:
        async with Client() as client:
            res = await client.search.search_by_type(keyword=keyword, num=limit)

        data = res.model_dump()
        songs = data.get("song") or []
        items = []
        for s in songs[:limit]:
            mid = s.get("mid") or ""
            if not mid:
                continue
            singers = s.get("singer") or []
            artist = " / ".join(a.get("name", "") for a in singers if a.get("name"))
            album = s.get("album") or {}
            album_mid = album.get("mid") or ""
            cover = (
                f"https://y.gtimg.cn/music/photo_new/T002R300x300M000{album_mid}.jpg"
                if album_mid
                else None
            )
            pay = s.get("pay") or {}
            items.append(
                {
                    "source": "qqmusic",
                    "sourceId": str(mid),
                    "title": s.get("title") or s.get("name") or "未知曲目",
                    "artist": artist or "未知歌手",
                    "album": album.get("name") or album.get("title") or None,
                    "cover": cover,
                    "duration": int(s.get("interval") or 0),
                    "sourceUrl": f"https://y.qq.com/n/ryqq/songDetail/{mid}",
                    "vip": bool(pay.get("pay_play") == 1 or pay.get("payplay") == 1),
                }
            )
        return {"items": items}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"QQ音乐搜索失败: {exc}") from exc


class UrlRequest(BaseModel):
    mid: str
    cookie: str | None = None


@app.post("/api/url")
async def get_url(req: UrlRequest):
    try:
        async with Client() as client:
            cred = await ensure_fresh_credential(client, req.cookie)
            for ft in (SongFileType.MP3_320, SongFileType.MP3_128, SongFileType.FLAC):
                try:
                    res = await client.song.get_song_urls(
                        file_info=[SongFileInfo(mid=req.mid)],
                        file_type=ft,
                        credential=cred,
                    )
                    for entry in res.data:
                        if entry.purl:
                            full_url = (
                                entry.purl
                                if entry.purl.startswith("http")
                                else f"https://isure.stream.qqmusic.qq.com/{entry.purl}"
                            )
                            return {"url": full_url, "quality": ft.name}
                except Exception:
                    continue

        return {
            "url": None,
            "error": "未获取到可用音频链接（该曲目可能需要绿钻会员或重新扫码登录）",
        }
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"获取 QQ 音乐播放链接失败: {exc}") from exc
