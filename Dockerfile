# Multi-stage Dockerfile for autoStockTrader (Current Production Parity)
# - Backend (Node.js 22 + Python 3 + psycopg2 for PostgreSQL 16 + Toss Executor)
# - Frontend (Static production bundle + Reverse Proxy)
# - LLM Risk Filter Worker (Python 3 + psycopg2)

# 1. Base Node & Python environment
FROM node:22-slim AS base
WORKDIR /app
ENV TZ=Asia/Seoul
ENV DOCKER_ENV=true
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    python3-psycopg2 \
    curl \
    tzdata \
    && ln -snf /usr/share/zoneinfo/$TZ /etc/localtime && echo $TZ > /etc/timezone \
    && rm -rf /var/lib/apt/lists/*

# 2. Frontend Builder
FROM node:22-slim AS frontend-builder
WORKDIR /app/frontend
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

# 3. Backend service (Node.js API + Scheduler + Toss Python Executor)
FROM base AS backend
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY backend ./backend
COPY scripts ./scripts
COPY version.json history.md ./
RUN mkdir -p config data logs && chown -R node:node /app
COPY config/*.example.json ./config/
ENV PORT=8100
ENV BACKEND_HOST=0.0.0.0
ENV USE_POSTGRES=true
ENV DB_MODE=POSTGRESQL
ENV LOCATION=local
ENV LOCAL_PG_HOST=postgres
ENV LOCAL_PG_PORT=5432
ENV LOCAL_PG_DATABASE=stock
ENV LOCAL_PG_USER=stock_trader
EXPOSE 8100
USER node
HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=5 CMD curl -fsS http://127.0.0.1:8100/api/health || exit 1
CMD ["node", "backend/node_server.mjs"]

# 4. LLM Macro Risk Filter Worker (Python)
FROM base AS llm-worker
WORKDIR /app
COPY backend/python ./backend/python
RUN mkdir -p config data logs && chown -R node:node /app
ENV USE_POSTGRES=true
ENV DB_MODE=POSTGRESQL
ENV LOCATION=local
ENV LOCAL_PG_HOST=postgres
ENV LOCAL_PG_PORT=5432
ENV LOCAL_PG_DATABASE=stock
ENV LOCAL_PG_USER=stock_trader
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD pgrep -f llm_filter_worker.py >/dev/null 2>&1 || exit 1
CMD ["python3", "backend/python/llm_filter_worker.py"]

# 5. Frontend service (Static production bundle + /api reverse proxy)
FROM base AS frontend
WORKDIR /app
COPY backend/common/daily_logger.mjs ./backend/common/daily_logger.mjs
COPY backend/common/daily_logger_bootstrap.mjs ./backend/common/daily_logger_bootstrap.mjs
COPY scripts/frontend_server.mjs ./scripts/frontend_server.mjs
COPY --from=frontend-builder /app/frontend/dist ./frontend_dist
RUN mkdir -p logs && chown -R node:node /app
ENV FRONTEND_HOST=0.0.0.0
ENV FRONTEND_PORT=19900
ENV BACKEND_HOST=backend
ENV PORT=8100
EXPOSE 19900
USER node
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 CMD curl -fsS http://127.0.0.1:19900/ >/dev/null || exit 1
CMD ["node", "scripts/frontend_server.mjs"]
