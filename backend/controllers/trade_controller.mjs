/**
 * [Antigravity-Comment]
 * 파일 역할: 매매 체결 내역, 보유 포지션, 수익률 통계, 리더보드, 백테스트(리플레이/워크포워드) 및 킬스위치 조회/리셋 컨트롤러.
 * 아키텍처 위치: backend/controllers/trade_controller.mjs — `/api/trades`, `/api/positions`, `/api/stats/*`,
 *                `/api/performance/*`, `/api/risk/kill-switch*` 엔드포인트를 처리한다.
 * 주요 의존 모듈:
 * - ../services/trade_service.mjs (체결·포지션·통계·리더보드 조회 및 백테스트 실행)
 * - ../db/index.mjs (DB 커넥션)
 * - ../common/risk_guard.mjs (일일 손실 한도 킬스위치 조회/초기화)
 * - ../common/pre_trade_guard.mjs (연속 주문 실패 카운터 초기화)
 * - ../common/event_bus.mjs (킬스위치 상태 변경 SSE 브로드캐스트)
 * - ../routes/router_helpers.mjs (JSON 파싱/응답)
 */
import { TradeService } from '../services/trade_service.mjs';
import { getDb } from '../db/index.mjs';
import { getKillSwitchStatus, resetKillSwitch } from '../common/risk_guard.mjs';
import { resetConsecutiveOrderErrors } from '../common/pre_trade_guard.mjs';
import { dashboardEventBus } from '../common/event_bus.mjs';
import { sendJson, sendError, parseJsonBody } from '../routes/router_helpers.mjs';

/**
 * [Antigravity-Comment]
 * 역할: 거래 내역, 포지션, 성과 분석 및 킬스위치 제어 API 핸들러 클래스.
 */
export class TradeController {
  /**
   * [Antigravity-Comment]
   * 역할: 필터 조건(모드, 봇ID, 체결상태, 손익유형, 검색어, 페이지네이션)에 따른 매매 체결 이력을 조회한다.
   * (`GET /api/trades`)
   * 참고: `profitType`과 레거시 파라미터명 `profitFilter`를 모두 수용한다.
   */
  static getTrades(req, res, urlObj) {
    const mode = urlObj.searchParams.get('mode');
    const botId = urlObj.searchParams.get('botId');
    const page = parseInt(urlObj.searchParams.get('page') || '1', 10);
    const limit = parseInt(urlObj.searchParams.get('limit') || '20', 10);
    const status = urlObj.searchParams.get('status');
    const profitType = urlObj.searchParams.get('profitType') || urlObj.searchParams.get('profitFilter');
    const search = urlObj.searchParams.get('search');
    const result = TradeService.getTrades({ mode, botId, page, limit, status, search, profitType });
    return sendJson(res, 200, result);
  }

  /**
   * [Antigravity-Comment]
   * 역할: 현재 보유 중인 오픈 포지션 목록(실전/가상 모드 및 봇별 필터링)을 조회한다. (`GET /api/positions`)
   */
  static async getPositions(req, res, urlObj) {
    const mode = urlObj.searchParams.get('mode');
    const botId = urlObj.searchParams.get('botId');
    const positions = await TradeService.getPositions({ mode, botId });
    return sendJson(res, 200, { positions });
  }

  /**
   * [Antigravity-Comment]
   * 역할: 거래 모드(`REAL`/`VIRTUAL`, 기본 `REAL`) 및 기간(`daily` 등) 기준 손익 통계를 집계 반환한다.
   * (`GET /api/stats`)
   */
  static async getStats(req, res, urlObj) {
    const mode = (urlObj.searchParams.get('mode') || 'REAL').toUpperCase();
    const period = urlObj.searchParams.get('period') || 'daily';
    const stats = await TradeService.getStats({ mode, period });
    return sendJson(res, 200, stats);
  }

  /**
   * [Antigravity-Comment]
   * 역할: 월별 자산 추이 및 누적 수익률 시계열 데이터를 조회한다. (`GET /api/stats/monthly-assets`)
   */
  static async getMonthlyAssets(req, res) {
    const data = await TradeService.getMonthlyAssets();
    return sendJson(res, 200, data);
  }

  /**
   * [Antigravity-Comment]
   * 역할: 가상/실전 아레나 봇들의 수익률 순위 리더보드를 반환한다. (`GET /api/performance/leaderboard`)
   */
  static getLeaderboard(req, res) {
    const leaderboard = TradeService.getLeaderboard();
    return sendJson(res, 200, { leaderboard });
  }

  /**
   * [Antigravity-Comment]
   * 역할: 지정된 초기 시드 자본금(기본 10,000,000원)으로 고속 과거 시세 리플레이 백테스트를 실행한다.
   * (`POST /api/performance/fast-replay`)
   */
  static async postFastReplay(req, res) {
    try {
      const body = await parseJsonBody(req);
      const seedCapital = body.seedCapital || 10000000;
      const result = await TradeService.runFastReplayTest(seedCapital);
      return sendJson(res, 200, { success: true, result });
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 역할: 학습 구간(`trainDays`, 기본 40일)과 검증 구간(`testDays`, 기본 20일)을 롤링하는 Walk-Forward 백테스트를 실행한다.
   * (`POST /api/performance/walk-forward`)
   * 매개변수: req (`{ botId, configOverride, trainDays, testDays, seedCapital }`, 기본 시드 1,000,000원), res.
   */
  static async postWalkForward(req, res) {
    try {
      const body = await parseJsonBody(req);
      const result = await TradeService.runWalkForwardBacktest({
        botId: body?.botId || null,
        configOverride: body?.configOverride || null,
        market: body?.market ?? 'KR',
        trainDays: body?.trainDays ?? 40,
        testDays: body?.testDays ?? 20,
        seedCapital: body?.seedCapital ?? 1000000,
      });
      return sendJson(res, 200, { success: true, result });
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 역할: 일일 손실 한도 기반 Kill-Switch의 현재 발동 여부 및 상세 상태를 조회한다. (`GET /api/risk/kill-switch`)
   */
  static getKillSwitch(req, res) {
    try {
      const status = getKillSwitchStatus(getDb());
      return sendJson(res, 200, { success: true, killSwitch: status });
    } catch (err) {
      return sendError(res, 500, err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 역할: 발동된 일일 손실 Kill-Switch와 연속 주문 오류 카운터를 초기화하고 SSE로 대시보드에 전파한다.
   * (`POST /api/risk/kill-switch/reset`)
   * 매개변수: req (선택적 `{ dailyLossLimitPct }` — 초기화와 동시에 일일 손실 한도(%) 재설정 가능), res.
   * 부수효과: DB 킬스위치 상태 초기화, 메모리 내 연속 오류 카운터 리셋, `kill_switch_updated` SSE 이벤트 발행.
   */
  static async postResetKillSwitch(req, res) {
    try {
      let body = {};
      try {
        body = await parseJsonBody(req);
      } catch (_) {}
      resetConsecutiveOrderErrors();
      const status = resetKillSwitch(getDb(), {
        dailyLossLimitPct: body?.dailyLossLimitPct ?? null,
      });
      dashboardEventBus.publish('kill_switch_updated', { killSwitch: status });
      return sendJson(res, 200, {
        success: true,
        message: '일일 손실 한도 Kill-Switch 상태가 초기화되었습니다.',
        killSwitch: status,
      });
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }
}
