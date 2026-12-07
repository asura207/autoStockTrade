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
  getTickerDividendBoard,
  getTickerPurchases,
  addManualTickerPurchase,
  deleteTickerPurchase,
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

  /**
   * [Antigravity-Comment]
   * `GET /api/dividends/tickers` — 티커별 구매가·세전/세후 배당·회수율 게시판 + 종합 KPI 조회 (DB 전용)
   */
  static getTickerBoard(req, res, urlObj) {
    try {
      const year = urlObj.searchParams.get('year') || 'ALL';
      const search = urlObj.searchParams.get('search') || '';
      const sortBy = urlObj.searchParams.get('sortBy') || 'netDividendUsd';
      const sortDir = urlObj.searchParams.get('sortDir') || 'desc';
      const page = urlObj.searchParams.get('page') || '1';
      const pageSize = urlObj.searchParams.get('pageSize') || '50';

      const data = getTickerDividendBoard({ year, search, sortBy, sortDir, page, pageSize });
      return sendJson(res, 200, data);
    } catch (err) {
      return sendError(res, 500, err.message || '티커별 배당·회수율 현황 조회 중 오류가 발생했습니다.');
    }
  }

  /**
   * [Antigravity-Comment]
   * `GET /api/dividends/tickers/:ticker/purchases` — 특정 티커의 개별 매수 이력 목록 조회
   */
  static getTickerPurchases(req, res, ticker) {
    try {
      const data = getTickerPurchases(ticker);
      return sendJson(res, 200, data);
    } catch (err) {
      const statusCode = Number(err.statusCode) >= 400 && Number(err.statusCode) < 600 ? Number(err.statusCode) : 500;
      return sendError(res, statusCode, err.message || '티커 매수 이력 조회 중 오류가 발생했습니다.');
    }
  }

  /**
   * [Antigravity-Comment]
   * `POST /api/dividends/tickers/:ticker/purchases` — 특정 티커의 수동 매수 이력 추가
   */
  static async postTickerPurchase(req, res, ticker) {
    try {
      const body = await parseJsonBody(req);
      const result = await addManualTickerPurchase({
        ticker,
        stockName: body?.stockName || body?.stock_name || '',
        buyDate: body?.buyDate || body?.buy_date || '',
        qty: body?.qty,
        buyPriceUsd: body?.buyPriceUsd ?? body?.buy_price_usd ?? 0,
        fxRate: body?.fxRate ?? body?.fx_rate ?? 0,
        buyPriceKrw: body?.buyPriceKrw ?? body?.buy_price_krw ?? 0,
        memo: body?.memo || '',
      });
      return sendJson(res, 201, {
        success: true,
        ...result,
      });
    } catch (err) {
      const statusCode = Number(err.statusCode) >= 400 && Number(err.statusCode) < 600 ? Number(err.statusCode) : 500;
      return sendError(res, statusCode, err.message || '매수 이력 저장에 실패했습니다.');
    }
  }

  /**
   * [Antigravity-Comment]
   * `DELETE /api/dividends/purchases/:id` — 특정 매수 이력 삭제
   */
  static async deletePurchase(req, res, id) {
    try {
      const result = await deleteTickerPurchase(id);
      return sendJson(res, 200, {
        success: true,
        ...result,
      });
    } catch (err) {
      const statusCode = Number(err.statusCode) >= 400 && Number(err.statusCode) < 600 ? Number(err.statusCode) : 500;
      return sendError(res, statusCode, err.message || '매수 이력 삭제에 실패했습니다.');
    }
  }
}
