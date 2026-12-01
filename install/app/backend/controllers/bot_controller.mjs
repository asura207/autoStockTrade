/**
 * [Antigravity-Comment]
 * 파일 역할: 자동매매 봇(가상/실전) 상태 조회, 주간 전략군 로테이션, 수동 주문, 실전 봇 지정 및 전략 설정 변경을 담당하는 컨트롤러.
 * 아키텍처 위치: backend/controllers/bot_controller.mjs — `/api/bots/*` 엔드포인트 요청을 처리한다.
 * 주요 의존 모듈:
 * - ../services/bot_service.mjs (봇 조회, 상태 전이, 주간 로테이션, 전략 설정 CRUD)
 * - ../services/trade_service.mjs (수동 가상/실전 주문 및 실전 승격)
 * - ../services/scheduler_service.mjs (최근 스캔된 후보 종목 시세 캐시 `lastCandidateQuotes` 참조)
 * - ../routes/router_helpers.mjs (JSON 파싱/응답)
 */
import { BotService } from '../services/bot_service.mjs';
import { TradeService } from '../services/trade_service.mjs';
import { schedulerService } from '../services/scheduler_service.mjs';
import { sendJson, sendError, parseJsonBody } from '../routes/router_helpers.mjs';

/**
 * [Antigravity-Comment]
 * 역할: 봇 제어 및 아레나 지표 조회 API 핸들러 클래스.
 */
export class BotController {
  /**
   * [Antigravity-Comment]
   * 역할: 전체 봇 목록과 아레나(수익률/승률/미실현손익) 메트릭을 반환한다. (`GET /api/bots`)
   * 매개변수: req, res.
   * 참고: 미실현 평가손익 실시간 계산을 위해 스케줄러가 보유한 최신 후보 시세 캐시를 전달한다.
   */
  static getBots(req, res) {
    const bots = BotService.getAllBotsWithArenaMetrics(schedulerService.lastCandidateQuotes || []);
    return sendJson(res, 200, { bots });
  }

  /**
   * [Antigravity-Comment]
   * 역할: 매주 월요일 08:30 자동 전략군 로테이션 활성화 여부 및 최근 로테이션 이력/후보 상태를 조회한다.
   * (`GET /api/bots/weekly-rotation-status`)
   */
  static getWeeklyRotationStatus(req, res) {
    try {
      const status = BotService.getWeeklyRotationStatus();
      return sendJson(res, 200, status);
    } catch (err) {
      return sendError(res, 500, err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 역할: 3대 전략군(돌파·추세·회귀)별 주간 1위 봇 3대를 즉시 선출하여 실전 담당 봇으로 무중단 로테이션한다.
   * (`POST /api/bots/rotate-weekly-top`)
   * 매개변수: req (선택적 JSON body `{ trigger }`, 기본값 `'MANUAL'`), res.
   * 부수효과: 실전 봇 지정 변경, 포지션/거래 승계 및 로테이션 메타데이터 DB 갱신.
   */
  static async postRotateWeeklyTop(req, res) {
    try {
      let body = {};
      try {
        body = await parseJsonBody(req);
      } catch (_) {}
      const trigger = body?.trigger || 'MANUAL';
      const result = await BotService.rotateWeeklyTopBotsByFamily(
        schedulerService.lastCandidateQuotes || [],
        { trigger }
      );
      const status = BotService.getWeeklyRotationStatus();
      return sendJson(res, 200, {
        ...result,
        status,
        message: '3대 전략군(돌파·추세·회귀) 주간 1위 봇 3대로 실전 담당 무중단 로테이션이 완료되었습니다.',
      });
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 역할: 주간 자동 전략군 로테이션 스케줄의 ON/OFF 토글 상태를 저장한다. (`POST /api/bots/weekly-rotation-toggle`)
   * 매개변수: req (`{ enabled: boolean }`), res.
   */
  static async postWeeklyRotationToggle(req, res) {
    try {
      const { enabled } = await parseJsonBody(req);
      const status = BotService.setWeeklyRotationEnabled(enabled);
      return sendJson(res, 200, {
        success: true,
        ...status,
        message: status.enabled
          ? '매주 월요일 08:30 자동 전략군 로테이션이 활성화(ON)되었습니다.'
          : '매주 월요일 08:30 자동 전략군 로테이션이 비활성화(OFF)되었습니다.',
      });
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 역할: 개별 봇 또는 전체 가상 봇(`botId === 'all'`)에 대해 시작/중지/초기화 액션을 실행한다.
   * (`POST /api/bots/:botId/action`, `POST /api/bots/reset-virtual-all`)
   * 매개변수: req (`{ action, seedCapital }`), res, botId.
   */
  static async postAction(req, res, botId) {
    try {
      const { action, seedCapital } = await parseJsonBody(req);
      const result = await BotService.handleAction(botId, action, seedCapital);
      return sendJson(res, 200, result);
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 역할: 특정 봇 계좌에서 수동 매수/매도 주문을 즉시 실행한다. (`POST /api/bots/:botId/virtual-trade`)
   * 매개변수: req (`{ side, positionId, stockCode | symbol }`), res, botId.
   * 참고: 프론트엔드 호환성을 위해 `stockCode`와 `symbol` 필드명을 모두 수용한다.
   */
  static async postTrade(req, res, botId) {
    try {
      const body = await parseJsonBody(req);
      const { side, positionId } = body;
      const stockCode = body.stockCode || body.symbol;
      const result = await TradeService.executeManualTrade({ botId, side, stockCode, positionId });
      return sendJson(res, 200, result);
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 역할: 특정 봇의 이름/별칭/할당 비율 등 기본 속성을 수정한다. (`POST /api/bots/:botId/update`)
   */
  static async postUpdate(req, res, botId) {
    try {
      const body = await parseJsonBody(req);
      const result = BotService.updateBot(botId, body);
      return sendJson(res, 200, result);
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 역할: 가상 아레나 봇을 실전 거래 모드로 승격시킨다. (`POST /api/bots/:botId/promote`)
   */
  static postPromote(req, res, botId) {
    try {
      const result = TradeService.promoteToReal(botId);
      return sendJson(res, 200, { success: true, result });
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 역할: 사용자가 선택한 봇 목록(`selectedBotIds`)을 실전 거래 담당 봇으로 일괄 지정한다.
   * (`POST /api/bots/select-real`)
   * 부수효과: 기존 실전 봇에서 신규 실전 봇으로 미매도 포지션·거래 내역 승계(inheritance)를 수행하고 요약 메시지를 조립한다.
   */
  static async postSelectReal(req, res) {
    try {
      const { selectedBotIds } = await parseJsonBody(req);
      const { bots, inheritance, retained } = await BotService.selectRealTradingBots(selectedBotIds);
      // [Antigravity-Comment] 승계 요약 문구에 봇 ID 대신 사람이 읽기 쉬운 별칭/이름을 표시하기 위한 헬퍼
      const nameOf = (id) => {
        const b = bots.find((x) => x.bot_id === id);
        return b ? (b.nickname || b.name || id) : id;
      };
      const inheritMsg = inheritance.length > 0
        ? '\n\n[거래정보 승계]\n' + inheritance
            .map((i) => `• ${nameOf(i.from)} → ${nameOf(i.to)} (미매도 ${i.open_positions}건, 거래내역 ${i.trades}건)`)
            .join('\n')
        : '';
      return sendJson(res, 200, {
        success: true,
        message: `실전 거래 담당 봇 ${Array.isArray(selectedBotIds) ? selectedBotIds.length : 3}개가 성공적으로 선택 및 지정되었습니다.${inheritMsg}`,
        bots,
        inheritance,
        retained,
      });
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 역할: 실전 담당 봇의 실시간 자동매매 실행 여부(`is_real_running`)를 개별 토글한다. (`POST /api/bots/:botId/real-toggle`)
   */
  static async postRealToggle(req, res, botId) {
    try {
      const { is_real_running } = await parseJsonBody(req);
      const result = BotService.toggleRealRunning(botId, is_real_running);
      return sendJson(res, 200, result);
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 역할: 특정 봇의 전략 세부 파라미터(손절/익절/RSI/ATR 등)를 업데이트한다. (`POST /api/bots/:botId/config`)
   */
  static async postConfig(req, res, botId) {
    try {
      const body = await parseJsonBody(req);
      const bots = BotService.updateStrategyConfig(botId, body);
      return sendJson(res, 200, { ok: true, bots });
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 역할: 특정 봇 또는 전체(`'ALL'`) 봇의 전략 파라미터를 초기 기본값으로 리셋한다. (`POST /api/bots/reset-config`)
   */
  static async postResetConfig(req, res) {
    try {
      const body = await parseJsonBody(req);
      const bots = BotService.resetStrategyConfig(body?.botId || 'ALL');
      return sendJson(res, 200, { ok: true, bots });
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }
}
