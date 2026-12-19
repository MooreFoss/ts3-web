# ts3-web — TeamSpeak 3 音乐点歌台 & 网页语音聊天控制台

基于 **Vite 6 + React 19 + Tailwind CSS v4 + Hono (Node 22+)** 的现代轻量全栈 TeamSpeak 3 Web 管理、**网页低延迟双向语音聊天**与音乐点歌系统，配合 **TS3AudioBot** 与纯 TypeScript 的 **`@honeybbq/teamspeak`** 实现免客户端网页开黑、高音质 Opus Music 推流、多平台点歌以及持久化曲库与音效板。

---

## 核心功能

### 0. 多用户账号与网页低延迟双向语音聊天
- **多设备账号体系**：首次访问输入「用户名 + 服务器准入密码 (`AUTH_PASSWORD`)」即可自动注册并引导设置个人密码，随后在电脑/手机等多台设备均使用个人密码登录（30 天免密 `HttpOnly` Cookie），并自动记录每一首歌的点歌人归属。
- **独立 TS3 身份 & `[web]` 强制前缀**：每个账号服务端持久化保存专属 TS3 Identity（跨设备 UID 保持不变），加入服务器时强制携带 **`[web]` 前缀**（如 `[web]Admin`）；同账号在另一设备加入语音时自动平滑接管，防止频道重影与回声。
- **零转码超低延迟双向语音（~80–150ms）**：浏览器采用 `AudioWorklet (20ms 帧) + WebCodecs 原生 Opus` 经现有 HTTPS/WSS (`/ws/voice`) 直发后端 `@honeybbq/teamspeak` UDP 协议，**无需额外部署 Rust 容器，也无需额外放行公网 UDP 端口**；支持自由切换频道、开麦/闭麦/听筒静音、语音激活 (VOX) / 按键说话 (PTT) / 自由麦、说话绿灯高亮、**按成员独立调节音量 (0%–200%)**，并可一键切换 **音乐直通模式**（关闭降噪/AEC/AGC，48kHz 立体声 `Opus Music`，直接兼容 VoiceMeeter 虚拟输入设备）。
- **个人身份文字聊天与戳一戳**：加入网页语音后，发频道消息、服务器消息、私聊与戳人（Poke）均以你本人的 `[web]用户名` 身份直接发送，对方回复的私聊与戳一戳也仅推送给本人。

### 1. 五大音乐来源
- **网易云音乐**：对接 `moefurina/ncm-api` 容器，支持搜索、链接点歌、**网页 App 扫码登录**或手动粘贴 `MUSIC_U` 解锁黑胶 VIP 完整曲目。
- **QQ 音乐**：内置基于 [`L-1124/QQMusicApi`](https://github.com/L-1124/QQMusicApi)（`qqmusic-api-python`）的 FastAPI 微服务，支持搜索、多音质降级取链、**网页 QQ / 微信扫码登录**与凭据自动刷新持久化。
- **哔哩哔哩（B站）**：支持关键词搜索、完整链接、`b23.tv` 短链、纯 `BV号` 与分 P（`?p=2`）；开播时由 `yt-dlp` 仅提取纯音频轨并经服务端自动注入防盗链 `Referer` 与可选 `SESSDATA` 流式中转。
- **音频直链 / 网络电台**：支持 MP3 / FLAC / OGG / WAV / M3U8 直链播放（内置防 SSRF 校验）。
- **本地持久曲库 & 音效板（Soundboard）**：支持拖拽上传音频（上限 100MB），`music-metadata` 自动解析歌名/歌手/时长并持久化保存在 `./data/`；点击音效板按钮自动 **记录当前歌曲进度 → 插播音效 → 播完断点续播原歌**。

### 2. 播控、历史与音质优化
- **跨平台动态响度均衡（默认开启）**：服务端通过 FFmpeg **EBU R128 (`loudnorm=I=-16:TP=-1.5:LRA=11`)** 统一各平台输出响度并防止切歌峰值炸麦；播控栏支持一键切换「响度均衡 / 原声直通」，设置中可自定义目标 LUFS（-24 ~ -10），支持无缝进度条 Seek。
- **持久化本地播放历史**：新歌开播自动去重置顶记录至 `./data/db.json`（最多保留 100 首，容器重启不丢），支持在「点歌与队列」中一键切到「播放历史」重新入队或重播，多端 SSE 实时同步。
- **TS3 深度联动**：
  - 在线用户列表支持一键 **🎵 召唤音乐 Bot 到该频道**，且 ServerQuery `WebBot` 自动跟随移动至同一频道；
  - 切歌自动同步音乐 Bot **头像**（封面经 FFmpeg 压缩为 300×300 JPEG，兼容 B站防盗链与本地音频内嵌封面）、**昵称**（按 TS3 30 字节 UTF-8 上限安全截断 + 节流防洪）与 **描述**；
  - 频道内无真人超过 60 秒（可配置）自动暂停；
  - 多人打开网页通过 `/api/ts3/events` SSE 实时同步在线状态、聊天消息、音乐进度、队列、曲库与历史。

### 3. TS 聊天框指令

在音乐 Bot 所在频道（或私聊 `WebBot` / 服务器消息）均可使用，支持中英文感叹号（`!` / `！`）：

| 指令 | 别名 | 说明 |
| :--- | :--- | :--- |
| `!play <歌名或链接>` | `!p` | 点歌入队（自动识别 B站/BV号/网易云/QQ/直链，纯文本默认搜网易云）；无参数则继续播放 |
| `!skip` | `!s`、`!next` | 切下一首 |
| `!pause` / `!resume` / `!stop` | — | 暂停 / 继续 / 停止 |
| `!vol <0-100>` | `!volume` | 设置或查看音量 |
| `!come` | `!join` | 召唤音乐 Bot（及 WebBot）到你的频道 |
| `!np` | `!now` | 查看当前播放曲目与进度 |
| `!queue` | `!q` | 查看当前待播队列（前 5 首） |
| `!sfx <音效名>` | — | 插播本地音效板音效，播完自动续播原歌 |
| `!help` | — | 查看指令帮助 |

### 4. AI 开黑日报、完整录音与高光名场面剪辑
- **手动开关旁听记录**：在网页「开黑日报」Tab 选择频道一键开启/停止录制；独立旁听记录员（`🎙 AI记录员`）经 `@honeybbq/teamspeak` 只收不发、自动过滤音乐 Bot，并在频道无真人超过 10 分钟时自动停录封装。
- **完整录音归档 + 零成本声学分析**：停录即刻用 FFmpeg 压制紧凑 MP3 存档（支持 HTTP Range 拖拽播放、下载与星标永久锁定），同时生成零成本本地声学数据——成员发言时长/占比、峰值分贝、爆麦红温次数、互动接话 CP 榜，以及支持**点击任意尖峰直跳录音对应秒数**的交互式「分贝与活跃度心电图」（联动当场点歌时间点）。
- **随录随处理 / 手动触发双模式多模态分析与高光剪辑**：兼容任意 OpenAI `input_audio` 原生音频多模态接口（通过 `.env` 或「音源设置」热更新配置）；支持**「边录边分析」**（每满约 8 分钟纯人声自动后台 32k MP3 流式听音、逐批原子存档并支持录制中实时查看分段剧情草稿与随时暂停，停录无缝接管尾批自动出战报）与**「仅录音」**（停录后按需手动触发）双模式；输出新闻头条式战报、**整晚剧情分幕（Chapters）**、个人趣味画像与金句、全频道/个人高频词云、大事件精准跳转与快捷剪辑，并由 FFmpeg 从完整录音精准剪辑出多段高光音频（支持在线试听、下载、**一键导入本地音效板**以及一键导出含剧情分幕的高清 PNG 分享长图与同日多场合并总战报）。

---

## 快速部署（Docker Compose，推荐）

### 1. 准备环境变量与 TS3AudioBot 配置

```bash
git clone https://github.com/MooreFoss/ts3-web.git
cd ts3-web

# 配置环境变量（填写 TS3 ServerQuery 信息、网页密码 AUTH_PASSWORD 和随机 AUTH_SECRET）
cp .env.example .env
sed -i "s/^AUTH_SECRET=.*/AUTH_SECRET=$(openssl rand -hex 32)/" .env
nano .env

# 初始化 TS3AudioBot 免交互配置
mkdir -p data/ts3audiobot/bots/default data/qqmusic data/uploads
cp deploy/ts3audiobot/ts3audiobot.toml.example data/ts3audiobot/ts3audiobot.toml
cp deploy/ts3audiobot/rights.toml.example data/ts3audiobot/rights.toml
cp deploy/ts3audiobot/bot.toml.example data/ts3audiobot/bots/default/bot.toml
# 编辑 data/ts3audiobot/bots/default/bot.toml，填写 TS3 服务器地址（及可选进入密码 server_password.pw）
nano data/ts3audiobot/bots/default/bot.toml
```

### 2. 启动全套 4 个容器

```bash
docker compose up -d --build
docker compose ps
```

服务默认绑定宿主机 `127.0.0.1:3100`。`TS3AudioBot`（`58913`）、`ncm-api`（`3000`）和 `qqmusic-api`（`3300`）仅暴露在 Docker 内部桥接网络中。

### 3. 配置 HTTPS 反向代理（网页语音开麦必需）

浏览器仅允许在 **HTTPS** 域名或 `http://localhost` 下调用麦克风 / VoiceMeeter 设备。参考模板 [deploy/nginx/ts3-web.conf.example](deploy/nginx/ts3-web.conf.example) 配置 Nginx（已预置 SSE 禁缓冲、`/ws/` WebSocket 升级与 `100m` 上传上限）。

---

## 本地开发

```bash
cp config.example.json config.json
# 编辑 config.json 填入你的 TS3 服务器配置
npm install
npm run dev
```

- 前端 Vite 开发服务：`http://localhost:5173`
- 后端 Hono API / SSE / WS：`http://localhost:3100`
- 类型检查与构建：`npm run typecheck && npm run build`

---

## 目录结构

```text
ts3-web/
├── config.example.json          # 基础配置模板（本地运行可复制为 config.json）
├── .env.example                 # Docker 部署环境变量模板
├── Dockerfile                   # ts3-web 镜像（Node 22 + FFmpeg + yt-dlp）
├── docker-compose.yml           # 编排 ts3-web + ts3audiobot + ncm-api + qqmusic-api
├── src/
│   ├── shared/types.ts          # 前后端共享类型
│   ├── server/                  # Hono 后端、鉴权、TS3 ServerQuery、音源解析、响度均衡与实时流
│   └── client/                  # React 19 前端界面与自定义玻璃拟态组件
└── deploy/
    ├── ts3audiobot/             # TS3AudioBot Dockerfile 及配置模板
    ├── qqmusic-api/             # 基于 L-1124/QQMusicApi 的 FastAPI 微服务
    └── nginx/                   # Nginx 反向代理模板
```

---

## 常见问题

1. **听歌时有人说话音乐会变小**
   - 这是 TS3 客户端自带的闪避功能：打开 TS3 客户端 `工具 → 选项 (Alt+P)` → `采集` 取消勾选 **回声衰减（Echo reduction）**；检查 `插件` 中的 `Volume Control`；将 Windows `声音 → 通信` 设为 **不执行任何操作**。
2. **音乐发闷或只有单声道**
   - 在 TS3 客户端右键放歌频道 → 编辑频道 → 音频编解码器务必改为 **Opus Music**（质量建议 6–10）。
3. **音乐 Bot 描述未自动更新**
   - TS3 默认访客组缺少 `b_client_modify_own_description` 权限；在 TS3 客户端右键音乐 Bot 将其加入有该权限的服务器组即可。

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。第三方音频接口仅用于个人学习与技术研究，请遵守各音乐平台的服务条款。
