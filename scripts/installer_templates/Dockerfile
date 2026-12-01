# AutoStockTrader Install Package Dockerfile (Clean Factory State + PostgreSQL 16)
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

# Backend (Node.js 22 API + Scheduler + Toss Python Executor)
FROM base AS backend
WORKDIR /app
COPY app/package*.json ./
RUN npm install --omit=dev
COPY app/backend ./backend
COPY app/scripts ./scripts
COPY app/config/*.example.json ./config/
COPY app/version.json app/history.md ./
RUN mkdir -p data logs config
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
CMD ["node", "backend/node_server.mjs"]

# LLM Macro Risk Filter Worker (Python + psycopg2)
FROM base AS llm-worker
WORKDIR /app
COPY app/backend/python ./backend/python
RUN mkdir -p data logs config
ENV USE_POSTGRES=true
ENV DB_MODE=POSTGRESQL
ENV LOCATION=local
ENV LOCAL_PG_HOST=postgres
ENV LOCAL_PG_PORT=5432
ENV LOCAL_PG_DATABASE=stock
ENV LOCAL_PG_USER=stock_trader
CMD ["python3", "backend/python/llm_filter_worker.py"]

# Frontend (Production Static Bundle + Reverse Proxy)
FROM base AS frontend
WORKDIR /app
COPY app/backend/common/daily_logger.mjs ./backend/common/daily_logger.mjs
COPY app/backend/common/daily_logger_bootstrap.mjs ./backend/common/daily_logger_bootstrap.mjs
COPY app/scripts/frontend_server.mjs ./scripts/frontend_server.mjs
COPY app/frontend_dist ./frontend_dist
RUN mkdir -p logs
ENV FRONTEND_HOST=0.0.0.0
ENV FRONTEND_PORT=19900
ENV BACKEND_HOST=backend
ENV PORT=8100
EXPOSE 19900
CMD ["node", "scripts/frontend_server.mjs"]
