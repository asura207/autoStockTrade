"""
init_db.py - SQLite (내장 WAL 모드) & PostgreSQL 16 듀얼 모드 데이터베이스 연결 및 초기화 모듈 (Python)
- DB_MODE=SQLITE_ONLY (기본/초간편): Python 내장 sqlite3 모듈 사용, data/auto_stock_trade.db 연결
- DB_MODE=POSTGRESQL (고급): psycopg2를 통한 PostgreSQL 16 연결
- LLM 시장 체제 & 감성 필터 상태 테이블 (market_regime_filter, id=1 단일 행)
"""

# [Antigravity-Comment]
# ==============================================================================
# 파일 역할: Python 백엔드 워커들이 공통으로 사용하는 듀얼 모드 DB 연결 및 스키마 초기화 모듈
# 아키텍처 위치: Node.js 측 DB 계층(backend/db/index.mjs)과 동일한 환경변수 분기 규칙을 따르며,
#               llm_filter_worker.py 등 Python 워커에 SQLite/PostgreSQL 호환 커넥션을 제공합니다.
# 주요 의존성: Python 표준 라이브러리(sqlite3, os, logging, pathlib) 및 선택적 psycopg2(PostgreSQL 모드 시 지연 임포트)
# ==============================================================================

import logging
import os
import sqlite3
import sys
from pathlib import Path
from typing import Optional

# [Antigravity-Comment] 표준 로깅 포맷 설정 (타임스탬프, 레벨, 로거명 포함)
logging.basicConfig(
    level=logging.INFO,
    format="[%(asctime)s] [%(levelname)s] [%(name)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("init_db")

# [Antigravity-Comment] PROJECT_ROOT: backend/python/init_db.py 기준으로 3단계 상위(프로젝트 루트) 경로 계산
# [Antigravity-Comment] ENV_PATH: 프로젝트 루트의 .env 파일 경로 (변경 시 환경변수 로드 대상 파일이 바뀜)
PROJECT_ROOT = Path(__file__).resolve().parent.parent.parent
ENV_PATH = PROJECT_ROOT / ".env"


# [Antigravity-Comment] .env 파일을 읽어 아직 os.environ에 등록되지 않은 환경변수를 주입합니다.
# [Antigravity-Comment] 매개변수/반환값: 없음 | 부수효과: os.environ 딕셔너리 갱신 (이미 설정된 쉘 환경변수는 덮어쓰지 않음)
def load_env():
    if ENV_PATH.exists():
        with open(ENV_PATH, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                # [Antigravity-Comment] 빈 줄이나 '#' 주석 줄은 무시
                if not line or line.startswith("#"):
                    continue
                if "=" in line:
                    k, v = line.split("=", 1)
                    k, v = k.strip(), v.strip()
                    # [Antigravity-Comment] 프로세스 실행 시 외부에서 이미 주입한 환경변수를 우선 보존
                    if k and k not in os.environ:
                        os.environ[k] = v


# [Antigravity-Comment] 모듈 임포트 시점에 .env를 선제 로드하여 이후 get_db_connection 등에서 즉시 참조 가능하게 함
load_env()


# [Antigravity-Comment] SQLite 커서를 psycopg2(RealDictCursor)와 동일한 인터페이스로 감싸는 어댑터 클래스
# [Antigravity-Comment] 역할: '%s' 바인딩 문법과 dict 기반 행 반환을 제공하여 호출부 SQL을 DB 종류와 무관하게 단일화
class SqliteCursorWrapper:
    # [Antigravity-Comment] 원본 sqlite3.Cursor 인스턴스를 보관합니다.
    def __init__(self, cur):
        self.cur = cur

    # [Antigravity-Comment] PostgreSQL 스타일 파라미터 플레이스홀더('%s')를 SQLite용('?')으로 치환해 쿼리를 실행합니다.
    # [Antigravity-Comment] 매개변수: sql(SQL 문자열), params(바인딩 시퀀스 또는 None) | 반환값: sqlite3.Cursor 실행 결과
    def execute(self, sql, params=None):
        sql = sql.replace("%s", "?")
        if params is None:
            return self.cur.execute(sql)
        return self.cur.execute(sql, tuple(params))

    # [Antigravity-Comment] 조회된 모든 행을 sqlite3.Row에서 일반 dict 리스트로 변환하여 반환합니다.
    def fetchall(self):
        return [dict(r) for r in self.cur.fetchall()]

    # [Antigravity-Comment] 조회된 단일 행을 dict로 변환해 반환하며, 결과가 없으면 None을 반환합니다.
    def fetchone(self):
        r = self.cur.fetchone()
        return dict(r) if r else None

    # [Antigravity-Comment] 'with conn.cursor() as cur:' 컨텍스트 매니저 진입 지원
    def __enter__(self):
        return self

    # [Antigravity-Comment] 컨텍스트 매니저 종료 훅 (커서 자원 정리는 sqlite3 연결/GC에 위임)
    def __exit__(self, exc_type, exc_val, exc_tb):
        pass


# [Antigravity-Comment] SQLite 연결 객체를 psycopg2 연결과 호환되는 인터페이스로 감싸는 래퍼 클래스
class SqliteConnectionWrapper:
    # [Antigravity-Comment] row_factory를 sqlite3.Row로 고정(dict 변환 전제)하고 autocommit 속성을 호환용으로 노출합니다.
    def __init__(self, conn):
        self.conn = conn
        self.conn.row_factory = sqlite3.Row
        self.autocommit = True

    # [Antigravity-Comment] SqliteCursorWrapper로 감싼 커서 객체를 반환합니다.
    def cursor(self):
        return SqliteCursorWrapper(self.conn.cursor())

    # [Antigravity-Comment] 보류 중인 트랜잭션을 디스크에 커밋합니다.
    def commit(self):
        self.conn.commit()

    # [Antigravity-Comment] 연결 종료 전 미커밋 변경사항을 안전하게 커밋한 뒤 SQLite 연결을 닫습니다.
    def close(self):
        try:
            self.conn.commit()
        except Exception:
            pass
        self.conn.close()


# [Antigravity-Comment] LOCATION 환경변수('local' 또는 'outer')에 따라 PostgreSQL 접속 설정 딕셔너리를 구성합니다.
# [Antigravity-Comment] 반환값: host, port(int), dbname, user, password 키를 가진 설정 dict
def get_pg_config():
    location = os.getenv("LOCATION", "local").strip().lower()
    # [Antigravity-Comment] 외부망/원격 DB 환경(outer)과 로컬 DB 환경(local)의 환경변수 접두사를 분리 참조
    if location == "outer":
        return {
            "host": os.getenv("OUTER_PG_HOST", ""),
            "port": int(os.getenv("OUTER_PG_PORT", os.getenv("PGPORT", "5432"))),
            "dbname": os.getenv("OUTER_PG_DATABASE", "stock"),
            "user": os.getenv("OUTER_PG_USER", "stock_trader"),
            "password": os.getenv("OUTER_PG_PASSWORD", ""),
        }
    return {
        "host": os.getenv("LOCAL_PG_HOST", "127.0.0.1"),
        "port": int(os.getenv("LOCAL_PG_PORT", os.getenv("PGPORT", "5432"))),
        "dbname": os.getenv("LOCAL_PG_DATABASE", "stock"),
        "user": os.getenv("LOCAL_PG_USER", "stock_trader"),
        "password": os.getenv("LOCAL_PG_PASSWORD", ""),
    }


# [Antigravity-Comment] 실행 환경 설정에 따라 SQLite(SqliteConnectionWrapper) 또는 PostgreSQL(psycopg2 connection) 연결을 반환합니다.
# [Antigravity-Comment] 매개변수: db_path(SQLite 파일 경로 강제 지정 시 사용, ':memory:' 지원)
# [Antigravity-Comment] 반환값: 커서 컨텍스트 매니저 및 dict 행 조회를 지원하는 DB 연결 객체
# [Antigravity-Comment] 부수효과: SQLite 파일 상위 디렉터리 자동 생성 및 WAL/동기화/잠금 대기 PRAGMA 적용
def get_db_connection(db_path: Optional[str] = None):
    db_mode = os.getenv("DB_MODE", "").strip().upper()
    use_postgres = os.getenv("USE_POSTGRES", "").strip().lower()
    sqlite_env_path = os.getenv("SQLITE_DB_PATH", "").strip()

    # 1. USE_POSTGRES=false 또는 SQLite 전용 모드인 경우 (Node backend/db/index.mjs와 분기 규칙 일치)
    # [Antigravity-Comment] PostgreSQL 비활성화 플래그가 있거나 DB_MODE가 SQLite이고, 또는 로컬 PG 비밀번호가 없으면서 명시적 PG 모드가 아닌 경우 SQLite 선택
    if (
        use_postgres in ("false", "0", "no", "off")
        or db_mode in ("SQLITE_ONLY", "SQLITE")
        or (not os.getenv("LOCAL_PG_PASSWORD") and db_mode not in ("POSTGRESQL", "POSTGRES"))
    ):
        # [Antigravity-Comment] 경로 우선순위: 함수 인자 db_path > 환경변수 SQLITE_DB_PATH > 기본값 data/auto_stock_trade.db
        target_path = Path(db_path) if db_path else (Path(sqlite_env_path) if sqlite_env_path else PROJECT_ROOT / "data" / "auto_stock_trade.db")
        if str(target_path) != ":memory:":
            target_path.parent.mkdir(parents=True, exist_ok=True)
        raw_conn = sqlite3.connect(str(target_path))
        # [Antigravity-Comment] WAL 모드(읽기/쓰기 동시성 향상), NORMAL 동기화(성능/안전 균형), 5초 busy_timeout(잠금 경합 완화) 적용
        raw_conn.execute("PRAGMA journal_mode = WAL;")
        raw_conn.execute("PRAGMA synchronous = NORMAL;")
        raw_conn.execute("PRAGMA busy_timeout = 5000;")
        return SqliteConnectionWrapper(raw_conn)

    # 2. PostgreSQL 모드
    try:
        import psycopg2
        from psycopg2.extras import RealDictCursor

        cfg = get_pg_config()
        # [Antigravity-Comment] RealDictCursor 및 autocommit=True 설정으로 SqliteConnectionWrapper와 동일한 동작 보장 (연결 타임아웃 5초)
        conn = psycopg2.connect(
            host=cfg["host"],
            port=cfg["port"],
            dbname=cfg["dbname"],
            user=cfg["user"],
            password=cfg["password"],
            cursor_factory=RealDictCursor,
            connect_timeout=5,
        )
        conn.autocommit = True
        return conn
    except Exception as pg_err:
        # [Antigravity-Comment] DB_MODE가 엄격한 'POSTGRESQL'이 아닌 자동 판별 상태라면 PostgreSQL 장애 시 내장 SQLite로 안전 폴백
        if db_mode != "POSTGRESQL":
            logger.warning("PostgreSQL 연결 불가(%s). 내장 SQLite로 안전 폴백합니다.", pg_err)
            target_path = Path(db_path) if db_path else PROJECT_ROOT / "data" / "auto_stock_trade.db"
            target_path.parent.mkdir(parents=True, exist_ok=True)
            raw_conn = sqlite3.connect(str(target_path))
            raw_conn.execute("PRAGMA journal_mode = WAL;")
            raw_conn.execute("PRAGMA synchronous = NORMAL;")
            return SqliteConnectionWrapper(raw_conn)
        raise


# [Antigravity-Comment] LLM 거시 시장 체제 필터 상태 테이블(market_regime_filter)을 생성하고 id=1 기본 시드 행을 삽입합니다.
# [Antigravity-Comment] 매개변수: db_path(테스트/특정 DB 지정 시 경로) | 반환값: None
# [Antigravity-Comment] 부수효과: 테이블 DDL 실행 및 초기 단일 행(id=1) INSERT (이미 존재하면 무시)
def init_database(db_path: Optional[str] = None) -> None:
    conn = get_db_connection(db_path)
    try:
        with conn.cursor() as cur:
            # [Antigravity-Comment] CHECK (id = 1) 제약으로 단일 상태 행만 유지하며, 통합 컬럼과 KR/US 국가별 독립 컬럼을 함께 정의
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS market_regime_filter (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    sentiment_score REAL DEFAULT 0.0,
                    market_regime TEXT DEFAULT 'SIDEWAYS',
                    risk_alert INTEGER DEFAULT 0,
                    recommended_action TEXT DEFAULT 'NORMAL',
                    position_size_multiplier REAL DEFAULT 1.0,
                    blacklist_tickers_json TEXT DEFAULT '[]',
                    reason TEXT DEFAULT '초기 정상 가동 상태',
                    kr_market_regime VARCHAR(32) DEFAULT 'SIDEWAYS',
                    kr_recommended_action VARCHAR(32) DEFAULT 'NORMAL',
                    kr_position_size_multiplier NUMERIC DEFAULT 1.0,
                    kr_risk_alert INTEGER DEFAULT 0,
                    kr_reason TEXT DEFAULT '한국 초기 정상 상태',
                    kr_blacklist_tickers_json TEXT DEFAULT '[]',
                    us_market_regime VARCHAR(32) DEFAULT 'SIDEWAYS',
                    us_recommended_action VARCHAR(32) DEFAULT 'NORMAL',
                    us_position_size_multiplier NUMERIC DEFAULT 1.0,
                    us_risk_alert INTEGER DEFAULT 0,
                    us_reason TEXT DEFAULT '미국 초기 정상 상태',
                    us_blacklist_tickers_json TEXT DEFAULT '[]',
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                );
                """
            )
            # [Antigravity-Comment] 멱등성 보장: id=1 행이 없을 때만 초기 정상(NORMAL, 배수 1.0) 상태 레코드를 삽입
            cur.execute(
                """
                INSERT INTO market_regime_filter (
                    id, sentiment_score, market_regime, risk_alert, recommended_action,
                    position_size_multiplier, blacklist_tickers_json, reason, updated_at
                )
                VALUES (1, 0.0, 'SIDEWAYS', 0, 'NORMAL', 1.0, '[]', '초기 정상 가동 상태', CURRENT_TIMESTAMP)
                ON CONFLICT (id) DO NOTHING;
                """
            )
        logger.info("market_regime_filter 테이블 초기화 완료")
    except Exception as exc:
        logger.error("DB 초기화 실패: %s", exc)
        raise
    finally:
        # [Antigravity-Comment] 성공/실패 여부와 관계없이 DB 연결 누수를 방지하기 위해 반드시 close 호출
        conn.close()


# [Antigravity-Comment] CLI 직접 실행 시 기본 데이터베이스 스키마 초기화를 즉시 수행
if __name__ == "__main__":
    init_database()
