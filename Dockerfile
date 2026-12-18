# ==========================================
# 阶段 1：构建前端 (Vite) 与后端 (TypeScript)
# ==========================================
FROM node:22-bookworm-slim AS builder
WORKDIR /app

RUN npm config set registry https://registry.npmmirror.com

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

# ==========================================
# 阶段 2：轻量生产镜像（Node 22 + FFmpeg + yt-dlp，清华源加速）
# ==========================================
FROM node:22-bookworm-slim AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3100

# 切换 Debian APT 与 PyPI 至清华镜像源，极速安装 ffmpeg 与 yt-dlp
RUN sed -i 's|deb.debian.org|mirrors.tuna.tsinghua.edu.cn|g; s|security.debian.org|mirrors.tuna.tsinghua.edu.cn|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
      ffmpeg \
      python3 \
      python3-pip \
      ca-certificates \
    && pip3 install --no-cache-dir --break-system-packages \
      -i https://pypi.tuna.tsinghua.edu.cn/simple \
      yt-dlp \
    && rm -rf /var/lib/apt/lists/*

RUN npm config set registry https://registry.npmmirror.com

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY --from=builder /app/dist ./dist
COPY config.example.json ./config.example.json

RUN mkdir -p /app/data/uploads

EXPOSE 3100

CMD ["node", "dist/server/index.js"]
