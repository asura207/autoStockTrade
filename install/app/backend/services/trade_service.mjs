/**
 * backend/services/trade_service.mjs — 거래 조회·포지션·수동매매·통계·하이브리드 평가 Facade
 */
import { getDb } from "../db/index.mjs";
import { kiwoomClient, tossClient, ALL_CANDIDATE_STOCKS } from "./market_service.mjs";
import { virtualEngine, BotService } from "./bot_service.mjs";
import { AssetSnapshotService } from "./asset_snapshot_service.mjs";
import { pythonBridge, executeProtectedRealOrder } from "./trade/protected_order_gateway.mjs";
import { executeManualTradeImpl } from "./trade/manual_trade_executor.mjs";
import { getStatsImpl } from "./trade/stats_aggregator.mjs";
import {
  evaluateWithHybridLLMImpl,
  evaluatePureQuantFallbackImpl,
} from "./trade/hybrid_evaluator.mjs";

export { pythonBridge, executeProtectedRealOrder };

export class TradeService {
  /**
   * [Antigravity-Comment]
   * 조건 필터링 및 페이지네이션을 적용하여 거래 원장(`trades`) 목록을 조회합니다.
   *
   * @param {Object} params - 조회 필터 및 페이징 옵션
   * @param {string} [params.mode] - 거래 모드 (`REAL`, `VIRTUAL`, `ALL`)
   * @param {string} [params.botId] - 특정 봇 ID 필터 (`ALL`이면 전체)
   * @param {number} [params.page=1] - 요청 페이지 번호 (최소 1)
   * @param {number} [params.limit=20] - 페이지당 건수 (1~200 범위로 제한)
   * @param {string} [params.status] - 체결 상태 (`OPEN`, `CLOSED`, `ALL`)
   * @param {string} [params.search] - 종목명 또는 종목코드 부분 일치 검색어
   * @param {string} [params.profitType] - 손익 구분 (`PROFIT`: 수익, `LOSS`: 손실)
   * @returns {{ trades: Array<Object>, pagination: { page: number, limit: number, totalCount: number, totalPages: number } }}
   */
  static getTrades({ mode, botId, page = 1, limit = 20, status, search, profitType }) {
    const db = getDb();
    let whereClause = ' WHERE 1=1';
    const params = [];

    if (mode === 'REAL') {
      // 실전 모드는 가상 모의 주문(VORD)이 아닌 실제 계좌에서 집행된 실전 거래 내역만 엄격하게 조회
      whereClause += " AND trades.trade_mode = 'REAL' AND (trades.buy_order_no NOT LIKE 'VORD_%' OR trades.buy_order_no IS NULL)";
    } else if (mode && mode !== 'ALL') {
      whereClause += ' AND trades.trade_mode = ?';
      params.push(mode);
    }
    if (botId && botId !== 'ALL') {
      whereClause += ' AND trades.bot_id = ?';
      params.push(botId);
    }
    if (status && status !== 'ALL') {
      whereClause += ' AND trades.status = ?';
      params.push(status);
    }
    if (profitType === 'PROFIT') {
      whereClause += ' AND trades.profit_krw > 0';
    } else if (profitType === 'LOSS') {
      whereClause += ' AND trades.profit_krw < 0';
    }
    if (search && search.trim()) {
      // SQLite ↔ PostgreSQL 공통 호환 (ILIKE는 SQLite 미지원)
      whereClause += ' AND (LOWER(trades.stock_name) LIKE LOWER(?) OR LOWER(trades.stock_code) LIKE LOWER(?))';
      const s = `%${search.trim()}%`;
      params.push(s, s);
    }

    // 1. 전체 건수 조회
    const countSql = `SELECT COUNT(*) as count FROM trades ${whereClause}`;
    const countRow = db.prepare(countSql).get(...params);
    const totalCount = Number(countRow?.count || 0);

    // 2. 페이징 데이터 조회 (봇 메타데이터 Left Join)
    // [Antigravity-Comment] 과도한 대량 조회 방지를 위해 페이지당 최대 200건으로 상한 제한
    const validLimit = Math.max(1, Math.min(200, Number(limit) || 20));
    const validPage = Math.max(1, Number(page) || 1);
    const offset = (validPage - 1) * validLimit;

    const dataSql = `
      SELECT trades.*, bots.name as bot_name, bots.nickname as bot_nickname
      FROM trades
      LEFT JOIN bots ON trades.bot_id = bots.bot_id
      ${whereClause}
      ORDER BY trades.id DESC
      LIMIT ? OFFSET ?
    `;
    const rows = db.prepare(dataSql).all(...params, validLimit, offset);
    const totalPages = Math.ceil(totalCount / validLimit) || 1;

    return {
      trades: rows,
      pagination: {
        page: validPage,
        limit: validLimit,
        totalCount,
        totalPages,
      },
    };
  }

  /**
   * [Antigravity-Comment]
   * 현재 보유 중인 미청산 포지션 목록과 실시간 평가 손익을 조회합니다.
   * - `REAL` 모드: 토스증권 실계좌 보유 종목(`tossClient.getAccountBalance`)을 우선 조회하고 로컬 `bot_positions` 메타데이터와 병합합니다.
   *   단, 토스 API 장애(`holdingsVerified === false` 또는 예외) 시에는 아래 로컬 DB + 실시간 시세 폴백으로 안전하게 전환됩니다.
   * - `VIRTUAL` / `ALL` 모드: 로컬 DB(`bot_positions`)의 `OPEN` 포지션에 국내(키움)/해외(토스) 실시간 현재가를 결합해 평가손익을 계산합니다.
   *
   * @param {Object} params - 조회 필터
   * @param {string} [params.mode] - 거래 모드 (`REAL`, `VIRTUAL`, `ALL`)
   * @param {string} [params.botId] - 특정 봇 ID 필터
   * @returns {Promise<Array<Object>>} 실시간 평가금액(`evalAmount`), 미실현 손익(`unrealizedProfitKrw`, `unrealizedProfitPct`)이 보강된 포지션 배열
   */
  static async getPositions({ mode, botId }) {
    const db = getDb();

    // 1. REAL 모드 요청 시: 토스증권 공식 실전 계좌의 실제 보유 종목(Holdings)을 100% 직접 연동하여 반환
    // 단, holdingsVerified === false (토스 /holdings 부분 장애/점검) 시에는 빈 배열 오반환을 차단하고 로컬 DB 폴백 수행
    if (mode === 'REAL') {
      try {
        const tossBal = await tossClient.getAccountBalance();
        if (tossBal && !tossBal.isMock && tossBal.holdingsVerified !== false && Array.isArray(tossBal.holdings)) {
          // DB에 기록된 실전 포지션 메타데이터(진입일시, bot_id 등) 매칭
          const realDbPositions = db.prepare("SELECT * FROM bot_positions WHERE status = 'OPEN' AND trade_mode = 'REAL'").all();
          const realPositions = tossBal.holdings.map((h) => {
            const matched = realDbPositions.find((p) => p.stock_code === h.stockCode);
            return {
              id: matched?.id || `toss_${h.stockCode}`,
              bot_id: matched?.bot_id || (botId || 'toss_real_account'),
              trade_mode: 'REAL',
              stock_code: h.stockCode,
              stock_name: h.stockName,
              order_no: matched?.order_no || `TOSS_HOLDING_${h.stockCode}`,
              qty: h.qty,
              avg_buy_price: h.avgBuyPrice,
              currentPrice: h.currentPrice,
              buy_amount: Number(matched?.buy_amount || Math.round(h.avgBuyPrice * h.qty)),
              buy_fee: Number(matched?.buy_fee || 0),
              trade_id: matched?.trade_id ?? null,
              highest_price: matched?.highest_price ?? h.currentPrice,
              trailing_active: matched?.trailing_active ?? 0,
              buy_reason: matched?.buy_reason ?? null,
              evalAmount: h.evalAmount,
              unrealizedProfitKrw: h.unrealizedProfitKrw,
              unrealizedProfitPct: h.unrealizedProfitPct,
              created_at: matched?.created_at || new Date().toISOString(),
              priceProvider: '토스증권(실전)',
            };
          });

          if (botId) {
            return realPositions.filter((p) => p.bot_id === botId);
          }
          return realPositions;
        }
      } catch (e) {
        console.warn('[TradeService] 실전 토스 보유 종목 조회 오류:', e.message);
      }
    }

    // 2. VIRTUAL 또는 ALL 모드 처리
    // [Antigravity-Comment] REAL 모드에서 토스 잔고 조회 실패 또는 holdingsVerified === false 인 경우에도 이 폴백 경로로 진입합니다.
    let query = "SELECT * FROM bot_positions WHERE status = 'OPEN'";
    const params = [];

    if (mode && mode !== 'ALL') {
      query += ' AND trade_mode = ?';
      params.push(mode);
    }
    if (botId) {
      query += ' AND bot_id = ?';
      params.push(botId);
    }
    query += ' ORDER BY id DESC';

    const openPositions = db.prepare(query).all(...params);

    // 국내(키움증권) 및 해외(토스증권) 실시간 호가/시세 기반 평가금액 산출
    const enriched = await Promise.all(
      openPositions.map(async (pos) => {
        // [Antigravity-Comment] 영문/점(.)으로만 구성된 심볼(예: AAPL, BRK.B)은 미국 주식으로 판별
        const isUs = /^[A-Za-z.]+$/.test(pos.stock_code);
        const priceInfo = isUs
          ? await tossClient.getCurrentPrice(pos.stock_code)
          : await kiwoomClient.getCurrentPrice(pos.stock_code);
        const currentPrice = Number(priceInfo?.currentPrice || pos.avg_buy_price || 0);
        const qty = Number(pos.qty || 0);
        const buyAmount = Number(pos.buy_amount || 0);
        const buyFee = Number(pos.buy_fee || 0);
        const evalAmount = Math.round(currentPrice * qty);
        // [Antigravity-Comment] 미실현 손익은 현재 평가액에서 원금(buyAmount)과 기지불 매수 수수료(buyFee)를 차감해 보수적으로 산출
        const unrealizedProfitKrw = evalAmount - buyAmount - buyFee;
        const unrealizedProfitPct = buyAmount > 0 ? parseFloat(((unrealizedProfitKrw / buyAmount) * 100).toFixed(2)) : 0;

        return {
          ...pos,
          qty,
          avg_buy_price: Number(pos.avg_buy_price || 0),
          buy_amount: buyAmount,
          buy_fee: buyFee,
          currentPrice,
          evalAmount,
          unrealizedProfitKrw,
          unrealizedProfitPct,
          priceProvider: isUs ? '토스증권' : '키움증권',
        };
      })
    );

    return enriched;
  }

  static async executeManualTrade(params) {
    return executeManualTradeImpl(params);
  }

  static async getStats(options = {}) {
    return getStatsImpl(options);
  }

  /**
   * [Antigravity-Comment]
   * 현재 월별 자산 스냅샷을 갱신하고 월간 자산 분석 데이터를 반환합니다 (`AssetSnapshotService` 위임).
   * @returns {Promise<Object>} 월별 자산 분석 결과
   */
  static async getMonthlyAssets() {
    return await AssetSnapshotService.recordOrUpdateCurrentSnapshot();
  }

  /**
   * [Antigravity-Comment]
   * 가상 매매 봇들의 수익률 리더보드 순위를 조회합니다 (`virtualEngine` 위임).
   * @returns {Array<Object>} 봇 리더보드 목록
   */
  static getLeaderboard() {
    return virtualEngine.getLeaderboard();
  }

  /**
   * [Antigravity-Comment]
   * 지정된 초기 자본으로 고속 리플레이 백테스트를 실행합니다 (`virtualEngine` 위임).
   * @param {number} seedCapital - 백테스트 초기 자본금 (KRW)
   * @returns {Promise<Object>} 리플레이 테스트 결과
   */
  static async runFastReplayTest(seedCapital) {
    return await virtualEngine.runFastReplayTest(seedCapital);
  }

  /**
   * [Antigravity-Comment]
   * 전진 분석(Walk-Forward) 백테스트를 실행합니다 (`virtualEngine` 위임).
   * @param {Object} [params={}] - 백테스트 파라미터
   * @returns {Promise<Object>} Walk-Forward 검증 결과
   */
  static async runWalkForwardBacktest(params = {}) {
    return await virtualEngine.runWalkForwardBacktest(params);
  }

  /**
   * [Antigravity-Comment]
   * 우수 가상 봇을 실전 매매 후보/운용 상태로 승격합니다 (`virtualEngine` 위임).
   * @param {string} botId - 승격할 봇 ID
   * @returns {Object} 승격 처리 결과
   */
  static promoteToReal(botId) {
    return virtualEngine.promoteToReal(botId);
  }

  static evaluateWithHybridLLM(candidates = ALL_CANDIDATE_STOCKS, options = {}) {
    return evaluateWithHybridLLMImpl(candidates, options);
  }

  static evaluatePureQuantFallback(params) {
    return evaluatePureQuantFallbackImpl(params);
  }
}
