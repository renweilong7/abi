# ABI 代码沙箱镜像
#
# 同一个镜像有两个角色：
#   1. sandbox 服务：FastAPI + Docker SDK，挂载 docker.sock 负责编排
#   2. 被编排的 child container：sleep infinity，由服务通过 docker exec 执行 Python
#
# child 容器以 uid 1000 运行、无网络、只读根文件系统；本镜像里不包含任何平台密钥。
FROM python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_DEFAULT_TIMEOUT=300 \
    PIP_RETRIES=5 \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8

# 中文字体：matplotlib / reportlab 生成中文图表与报表时不能缺字
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        fonts-noto-cjk \
        tzdata \
    && rm -rf /var/lib/apt/lists/*

# 服务框架（也是 child 镜像的基础）
RUN pip install --no-cache-dir \
        "fastapi>=0.115,<1" \
        "uvicorn[standard]>=0.30,<1" \
        "docker>=7,<8"

# 常用数据分析 / 报表库；child 容器无网络，依赖必须预装。
# 锁大版本：pandas 3 / numpy 3 有破坏性变更，模型生成的常见脚本按 2.x 写法更多。
RUN pip install --no-cache-dir \
        "pandas>=2.2,<3" \
        "numpy>=1.26,<3" \
        "matplotlib>=3.8,<4" \
        "seaborn>=0.13,<1" \
        "scipy>=1.11,<2" \
        "scikit-learn>=1.3,<2" \
        "openpyxl>=3.1,<4" \
        "xlsxwriter>=3.1,<4" \
        "python-pptx>=0.6.23,<2" \
        "reportlab>=4,<6" \
        "jinja2>=3.1,<4" \
        "markdown>=3.5,<4" \
        "pyarrow>=15,<30"

# 沙箱执行用户（uid 1000；与 compose / 服务里的 SANDBOX_UID 保持一致）
# /workspace 预先归 sandbox 所有：Docker 新建卷时会复制镜像里该目录的属主，
# 这样挂载出来的持久卷根目录对 1000 可写（否则根目录是 root:root，非 root 用户无法落文件）。
RUN useradd --create-home --uid 1000 --shell /usr/sbin/nologin sandbox \
    && mkdir -p /workspace \
    && chown -R 1000:1000 /workspace

WORKDIR /app
COPY server.py /app/server.py

EXPOSE 8080
CMD ["python", "-m", "uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8080"]
