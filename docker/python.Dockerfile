FROM python:3.12-slim-bookworm AS base
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=/app/package \
    YOLO_AUTOINSTALL=false YOLO_CONFIG_DIR=/tmp/ultralytics OMP_NUM_THREADS=2 MKL_NUM_THREADS=2
WORKDIR /app
COPY docker/python-base-requirements.txt .
RUN --mount=type=cache,target=/root/.cache/pip pip install -r python-base-requirements.txt

FROM base AS demo
COPY package/edge /app/package/edge
CMD ["python", "-m", "edge.main"]

FROM base AS full
ARG TORCH_INDEX_URL=https://download.pytorch.org/whl/cpu
COPY docker/python-requirements.txt .
RUN --mount=type=cache,target=/root/.cache/pip \
    pip install --index-url "$TORCH_INDEX_URL" torch==2.8.0 torchvision==0.23.0 \
    && pip install -r python-requirements.txt \
    && pip install --no-deps ultralytics==8.4.42
COPY package/edge /app/package/edge
COPY package/worker /app/package/worker
CMD ["python", "-m", "edge.main"]
