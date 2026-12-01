/**
 * [Antigravity-Comment]
 * 파일 역할: 수집된 주식 뉴스 목록(검색/태그/날짜 필터·페이지네이션·감성별 집계) 조회 및 수동 뉴스 크롤링 갱신 컨트롤러.
 * 아키텍처 위치: backend/controllers/news_controller.mjs — `/api/news` 및 `/api/news/refresh` 엔드포인트를 처리한다.
 * 주요 의존 모듈:
 * - ../db/index.mjs (`stock_news` 테이블 SQLite/PostgreSQL 호환 쿼리 실행)
 * - ../routes/router_helpers.mjs (JSON/에러 응답 전송)
 */
import { getDb } from '../db/index.mjs';
import { sendJson, sendError } from '../routes/router_helpers.mjs';

/**
 * [Antigravity-Comment]
 * 역할: 뉴스 데이터 조회 및 갱신 트리거 핸들러 클래스.
 */
export class NewsController {
  /**
   * [Antigravity-Comment]
   * 역할: 검색어(`q`), 키워드 태그(`tag`), 기간(`startDate`~`endDate`), 페이지네이션(`page`, `limit`) 조건으로
   *       `stock_news` 테이블을 조회하고 전체 감성(BULLISH/BEARISH/NEUTRAL) 건수를 함께 반환한다. (`GET /api/news`)
   * 매개변수: req, res, urlObj(쿼리 파라미터 추출용 URL 객체).
   * 반환값: JSON 200 `{ news, pagination, counts }`.
   */
  static getNews(req, res, urlObj) {
    const db = getDb();
    const rawPage = parseInt(urlObj.searchParams.get('page') || '1', 10);
    const rawLimit = parseInt(urlObj.searchParams.get('limit') || '50', 10);
    // [Antigravity-Comment] 페이지 번호는 최소 1, 페이지당 건수는 1~200 범위로 클램프하여 과도한 조회 방지
    const page = Math.max(1, Number.isFinite(rawPage) ? rawPage : 1);
    const limit = Math.max(1, Math.min(200, Number.isFinite(rawLimit) ? rawLimit : 50));
    const offset = (page - 1) * limit;
    const q = urlObj.searchParams.get('q') || '';
    const tag = urlObj.searchParams.get('tag') || '';
    const startDate = urlObj.searchParams.get('startDate');
    const endDate = urlObj.searchParams.get('endDate');

    // [Antigravity-Comment] 모든 필터 파라미터는 Prepared Statement 바인딩(?)으로 주입하여 SQL 인젝션 방지
    let whereClause = '1=1';
    const params = [];

    if (q) {
      whereClause += ' AND (LOWER(title) LIKE LOWER(?) OR LOWER(summary) LIKE LOWER(?) OR LOWER(source) LIKE LOWER(?) OR LOWER(keywords) LIKE LOWER(?))';
      const queryTerm = `%${q}%`;
      params.push(queryTerm, queryTerm, queryTerm, queryTerm);
    }
    if (tag) {
      whereClause += ' AND LOWER(keywords) LIKE LOWER(?)';
      params.push(`%${tag}%`);
    }
    if (startDate) {
      whereClause += ' AND published_at >= ?';
      params.push(startDate);
    }
    if (endDate) {
      // [Antigravity-Comment] 종료일(YYYY-MM-DD) 당일 23:59:59.999 UTC까지 포함되도록 상한 시각 보정
      whereClause += ' AND published_at <= ?';
      params.push(endDate + 'T23:59:59.999Z');
    }

    const countSql = `SELECT COUNT(*) AS total FROM stock_news WHERE ${whereClause}`;
    const total = Number(db.prepare(countSql).get(...params)?.total || 0);

    const listSql = `SELECT * FROM stock_news WHERE ${whereClause} ORDER BY published_at DESC LIMIT ? OFFSET ?`;
    const news = db.prepare(listSql).all(...params, limit, offset);

    // [Antigravity-Comment] 필터와 무관하게 전체 뉴스 풀의 감성 분포 카운트 산출 (상단 요약 뱃지용)
    const counts = db.prepare(`
      SELECT
        COUNT(*) AS total_news,
        SUM(CASE WHEN sentiment = 'BULLISH' THEN 1 ELSE 0 END) AS bullish_count,
        SUM(CASE WHEN sentiment = 'BEARISH' THEN 1 ELSE 0 END) AS bearish_count,
        SUM(CASE WHEN sentiment = 'NEUTRAL' THEN 1 ELSE 0 END) AS neutral_count
      FROM stock_news
    `).get();

    return sendJson(res, 200, {
      news,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
      counts: {
        total: Number(counts?.total_news || 0),
        bullish: Number(counts?.bullish_count || 0),
        bearish: Number(counts?.bearish_count || 0),
        neutral: Number(counts?.neutral_count || 0),
      },
    });
  }

  /**
   * [Antigravity-Comment]
   * 역할: 뉴스 수집 워커(`newsService.fetchAndSaveNews()`)를 즉시 수동 실행하여 최신 뉴스를 수집·저장한다.
   * (`POST /api/news/refresh`)
   * 매개변수: req, res, newsService (Router 생성 시 주입받은 NewsService 인스턴스).
   */
  static async postRefresh(req, res, newsService) {
    try {
      const result = await newsService.fetchAndSaveNews();
      return sendJson(res, 200, { success: true, result });
    } catch (err) {
      return sendError(res, 500, err.message);
    }
  }
}
