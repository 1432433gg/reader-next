# syntax=docker/dockerfile:1.7

# 三段构建：先编前端（Node），再编后端（Rust），最后只把二进制和前端产物放进精简的运行镜像。
# 镜像标签由 .github/workflows/docker-publish.yml 按发布渠道生成。

FROM node:22-bookworm-slim AS frontend-builder
WORKDIR /app/frontend
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

FROM rust:1-bookworm AS backend-builder
WORKDIR /app
RUN apt-get -o Acquire::Retries=3 update \
    && apt-get install -y -o Acquire::Retries=3 --no-install-recommends pkg-config libsqlite3-dev \
    && rm -rf /var/lib/apt/lists/*
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/app/target \
    cargo build --release --locked \
    && cp /app/target/release/reader-next /app/reader-next

FROM debian:bookworm-slim AS runtime
RUN apt-get -o Acquire::Retries=3 update \
    && apt-get install -y -o Acquire::Retries=3 --no-install-recommends ca-certificates curl libsqlite3-0 tzdata \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ARG REVISION=local
LABEL org.opencontainers.image.title="reader-next" org.opencontainers.image.revision="$REVISION" org.opencontainers.image.version="1.3.0" \
      io.reader-next.bundled-webview="1"
RUN useradd --system --uid 10001 --create-home --home-dir /app reader
COPY --from=backend-builder /app/reader-next /app/reader-next
COPY --from=frontend-builder /app/frontend/dist /app/web/dist
RUN mkdir -p /app/storage/assets \
    && chown -R reader:reader /app/storage

ENV SERVER_HOST=0.0.0.0 \
    SERVER_PORT=18080 \
    DATABASE_URL=sqlite:/app/storage/reader.db?mode=rwc \
    STORAGE_DIR=/app/storage \
    ASSETS_DIR=/app/storage/assets \
    WEB_ROOT=/app/web/dist \
    LOG_LEVEL=info \
    REQUEST_TIMEOUT_SECS=15

EXPOSE 18080
VOLUME ["/app/storage"]
USER reader
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=5 \
    CMD curl -fsS "http://127.0.0.1:${SERVER_PORT:-18080}/" >/dev/null || exit 1
CMD ["/app/reader-next"]
