# ============================================================
# TS3AudioBot 轻量无头镜像（官方 Linux x64 预编译版 + 清华源）
# 无需拉取 1GB .NET SDK 编译，构建极快
# ============================================================
FROM debian:bullseye-slim
WORKDIR /app

ENV DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1

# 切换 Debian Bullseye 主源为清华镜像（移除已归档的 bullseye-security 避免 404）
RUN printf 'deb http://mirrors.tuna.tsinghua.edu.cn/debian bullseye main\ndeb http://mirrors.tuna.tsinghua.edu.cn/debian bullseye-updates main\n' > /etc/apt/sources.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
      libopus0 \
      ffmpeg \
      libicu67 \
      libssl1.1 \
      ca-certificates \
      curl \
    && curl -fSL https://github.com/Splamy/TS3AudioBot/releases/download/0.12.0/TS3AudioBot_linux_x64.tar.gz -o /tmp/ts3ab.tar.gz \
    && tar -xzf /tmp/ts3ab.tar.gz -C /app \
    && rm -f /tmp/ts3ab.tar.gz \
    && chmod +x /app/TS3AudioBot \
    && ln -sf /usr/lib/x86_64-linux-gnu/libopus.so.0 /usr/lib/x86_64-linux-gnu/libopus.so \
    && ln -sf /usr/lib/x86_64-linux-gnu/libopus.so.0 /app/libopus.so \
    && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /app/data

WORKDIR /app/data
EXPOSE 58913

ENTRYPOINT ["/app/TS3AudioBot"]
