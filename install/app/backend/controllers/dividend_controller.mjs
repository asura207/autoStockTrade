/**
 * [Antigravity-Comment]
 * @file dividend_controller.mjs
 * @description
 * 해외주식 배당 이력 50건 페이징 게시판 조회(`GET /api/dividends`),
 * 1월~12월 월별 배당 추이 조회(`GET /api/dividends/monthly`),
 * 수동 증분 동기화(`POST /api/dividends/sync`)를 처리하는 컨트롤러입니다.
 */
import {
  getOverseasDividendsBoard,
  getMonthlyDividendSeries,
  syncOverseasDividends,
} from '../services/dividend_service.mjs';
import { parseJsonBody, sendJson, sendError } from '../routes/router_helpers.mjs';

export class DividendController {
  /**
   * [Antigravity-Comment]
   * `GET /api/dividends` — DB 전용 배당 게시판 페이징 목록 + 요약 KPI + 동기화 상태 조회
   */
  static getDividends(req, res, urlObj) {
    try {
      const year = urlObj.searchParams.get('year') || '';
      const page = urlObj.searchParams.get('page') || '1';
      const pageSize = urlObj.searchParams.get('pageSize') || '50';
      const search = urlObj.searchParams.get('search') || '';
      const ticker = urlObj.searchParams.get('ticker') || '';

      const data = getOverseasDividendsBoard({ year, page, pageSize, search, ticker });
      return sendJson(res, 200, data);
    } catch (err) {
      return sendError(res, 500, err.message || '해외 주식 배당 목록 조회 중 오류가 발생했습니다.');
    }
  }

  /**
   * [Antigravity-Comment]
   * `GET /api/dividends/monthly` — DB 전용 1월~12월 월별 배당금 시계열 조회 (선택적 ticker 필터 지원)
   */
  static getMonthly(req, res, urlObj) {
    try {
      const year = urlObj.searchParams.get('year') || '';
      const ticker = urlObj.searchParams.get('ticker') || '';
      const data = getMonthlyDividendSeries({ year, ticker });
      return sendJson(res, 200, data);
    } catch (err) {
      return sendError(res, 500, err.message || '월별 배당 추이 조회 중 오류가 발생했습니다.');
    }
  }

  /**
   * [Antigravity-Comment]
   * `POST /api/dividends/sync` — 키움 REST API 수동 동기화 실행 (최초 2025-01-01~오늘, 이후 lastSyncDate~오늘, 선택적 startDate/endDate 지원)
   */
  static async postSync(req, res) {
    try {
      const body = await parseJsonBody(req);
      const customStartDate = body?.startDate ? String(body.startDate).trim() : null;
      const customEndDate = body?.endDate ? String(body.endDate).trim() : null;
      const result = await syncOverseasDividends({ customStartDate, customEndDate });
      return sendJson(res, 200, {
        success: true,
        ...result,
      });
    } catch (err) {
      const statusCode = Number(err.statusCode) >= 400 && Number(err.statusCode) < 600
        ? Number(err.statusCode)
        : 500;
      return sendError(res, statusCode, err.message || '해외 주식 배당 동기화에 실패했습니다.');
    }
  }
}
