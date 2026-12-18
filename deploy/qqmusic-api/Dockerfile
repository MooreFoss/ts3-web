FROM python:3.12-slim
WORKDIR /app

# 使用清华 PyPI 镜像极速安装依赖
RUN pip install --no-cache-dir \
    -i https://pypi.tuna.tsinghua.edu.cn/simple \
    fastapi \
    "uvicorn[standard]" \
    "qqmusic-api-python"

COPY main.py /app/main.py
RUN mkdir -p /app/data

EXPOSE 3300
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "3300"]
