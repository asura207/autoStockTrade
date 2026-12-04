/**
 * [Antigravity-Comment]
 * 파일 역할: 매매 후보 종목(국내/미국) 스캔 결과 및 실전(토스)·가상 계좌 잔고 통합 조회 컨트롤러.
 * 아키텍처 위치: backend/controllers/market_controller.mjs — `/api/stocks/candidates` 및 `/api/account/balance` 라우트를 담당한다.
 * 주요 의존 모듈:
 * - ../services/market_service.mjs (`MarketService`, `tossClient` 실전 계좌 잔고 조회)
 * - ../services/bot_service.mjs (`BotService.syncDynamicRealBudget`, `virtualEngine` 가상 계좌 요약)
 * - ../db/index.mjs (DB 커넥션)
 * - ../routes/router_helpers.mjs (JSON 응답 전송)
 */
import { MarketService, tossClient } from '../services/market_service.mjs';
import { BotService, virtualEngine } from '../services/bot_service.mjs';
import { getDb } from '../db/index.mjs';
import { sendJson } from '../routes/router_helpers.mjs';

/**
 * [Antigravity-Comment]
 * 역할: 시장 후보 종목 및 계좌 잔고 조회 엔드포인트 핸들러 클래스.
 */
export class MarketController {
  /**
   * [Antigravity-Comment]
   * 역할: 현재 감시/매매 대상 후보 종목 목록(국내+미국 실시간 시세/점수 포함)을 반환한다. (`GET /api/stocks/candidates`)
   */
  static getCandidates(req, res) {
    const candidates = MarketService.getCandidates();
    return sendJson(res, 200, { candidates });
  }

  /**
   * [Antigravity-Comment]
   * 역할: 토스증권 실전 계좌 잔고와 가상 봇 계좌 요약을 함께 조회하고,
   *       실전 예수금 기반으로 봇별 실전 투자 한도(운영원금)를 실시간 동기화한다. (`GET /api/account/balance`)
   * 부수효과: `BotService.syncDynamicRealBudget()` 호출을 통해 DB 내 실전 봇의 가용 예산/배분 금액을 갱신할 수 있다.
   */
  static async getAccountBalance(req, res) {
    const tossBalance = await tossClient.getAccountBalance();
    const virtualSummary = await virtualEngine.getVirtualAccountSummary();

    // 토스 실시간 주문가능 예수금의 90%를 총 실전 운영원금으로 동적 산출 및 봇 배분 실시간 동기화
    const db = getDb();
    const operatingBudget = BotService.syncDynamicRealBudget(db, tossBalance);

    // [Antigravity-Comment] 구버전 대시보드 호환을 위해 real/virtual 중첩 구조와 최상위 평탄 필드를 동시에 반환
    return sendJson(res, 200, {
      real: {
        ...tossBalance,
        operatingBudget,
      },
      virtual: virtualSummary,
      availableCash: tossBalance.availableCash,
      availableUsd: tossBalance.availableUsd,
      krw_cash: tossBalance.krw_cash ?? tossBalance.availableCash,
      usd_cash: tossBalance.usd_cash ?? tossBalance.availableUsd,
      usd_krw_rate: tossBalance.usd_krw_rate ?? tossBalance.usdRate,
      us_session: tossBalance.us_session,
      is_fx_prime_hours: tossBalance.is_fx_prime_hours,
      totalCashKrw: tossBalance.totalCashKrw,
      operatingBudget,
      stockEvalAmount: tossBalance.stockEvalAmount,
      totalAssetAmount: tossBalance.totalAssetAmount,
      totalProfitKrw: tossBalance.totalProfitKrw,
      profitRate: tossBalance.profitRate,
      daytimeExchange: tossBalance.daytimeExchange,
    });
  }
}
