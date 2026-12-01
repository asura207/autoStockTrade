/**
 * [Antigravity-Comment]
 * 파일 역할: AI(Gemini / Local Ollama) 시황 브리핑, 뉴스 분석, 매매 의사결정 평가 및 쿼터 관리 HTTP 컨트롤러.
 * 아키텍처 위치: backend/controllers/ai_controller.mjs — `/api/ai/*` 라우트 요청을 검증·파싱하여 `AiService`에 위임하고 JSON 또는 SSE 응답을 반환한다.
 * 주요 의존 모듈:
 * - ../services/ai_service.mjs (LLM 호출, 쿼터 관리, 브리핑/의사결정 DB 조회·저장 및 SSE 스트리밍)
 * - ../routes/router_helpers.mjs (JSON 바디 파싱 및 응답 전송)
 */
import { AiService } from '../services/ai_service.mjs';
import { sendJson, sendError, parseJsonBody } from '../routes/router_helpers.mjs';

/**
 * [Antigravity-Comment]
 * 역할: AI 분석 및 트레이딩 의사결정 관련 REST/SSE 엔드포인트 핸들러 모음.
 */
export class AiController {
  // 1. GET /api/ai/briefing : 최신 시황 브리핑, API 키 설정 여부, 잔여 쿼터 조회
  /**
   * [Antigravity-Comment]
   * 역할: 최신 AI 시황 브리핑 상태, Gemini API 키 설정 여부, 마스킹된 키, 잔여 쿼터를 반환한다.
   * 매개변수: req, res (Node HTTP 요청/응답 객체).
   * 반환값: JSON 200 (AiService.getBriefingState() 결과) 또는 500 에러.
   */
  static getBriefing(req, res) {
    try {
      const state = AiService.getBriefingState();
      return sendJson(res, 200, state);
    } catch (err) {
      return sendError(res, 500, err.message);
    }
  }

  // 2. GET /api/ai/quota : 무료 API 잔여 쿼터 및 자동 스케줄 상태 조회
  /**
   * [Antigravity-Comment]
   * 역할: 일일 LLM 호출 잔여 쿼터 및 자동 분석 스케줄 상태를 조회한다.
   * 매개변수: req, res.
   * 반환값: JSON 200 (쿼터 상태 객체) 또는 500 에러.
   */
  static getQuota(req, res) {
    try {
      const quota = AiService.getQuotaStatus();
      return sendJson(res, 200, quota);
    } catch (err) {
      return sendError(res, 500, err.message);
    }
  }

  // 3. POST /api/ai/save-key : Gemini API 키 저장 (config/stock_config.json)
  /**
   * [Antigravity-Comment]
   * 역할: 요청 본문의 `gemini_api_key`를 설정 파일에 저장하고 마스킹 상태 및 갱신된 쿼터 정보를 반환한다.
   * 매개변수: req (JSON body: `{ gemini_api_key }`), res.
   * 부수효과: `AiService.saveGeminiKey()`를 통해 디스크 설정 파일에 API 키 기록.
   */
  static async postSaveKey(req, res) {
    try {
      const body = await parseJsonBody(req);
      const { gemini_api_key } = body || {};
      const keyInfo = AiService.saveGeminiKey(gemini_api_key || '');
      const quota = AiService.getQuotaStatus();
      return sendJson(res, 200, {
        success: true,
        has_key: keyInfo.has_key,
        masked_key: keyInfo.masked_key,
        quota,
      });
    } catch (err) {
      return sendError(res, 500, err.message);
    }
  }

  // 4. POST /api/ai/analyze : 단건 비스트리밍 분석 실행 및 DB 저장
  /**
   * [Antigravity-Comment]
   * 역할: 수동(MANUAL) 트리거로 AI 시황 종합 분석을 실행하고 결과를 DB에 저장한 뒤 반환한다.
   * 예외 처리: 무료 API 일일 한도 초과(`QUOTA_EXCEEDED` 또는 HTTP 429) 시 `quotaExceeded: true` 플래그와 함께 429 상태 코드로 응답한다.
   */
  static async postAnalyze(req, res) {
    try {
      const result = await AiService.generateAiMarketAnalysis({ triggerType: 'MANUAL' });
      return sendJson(res, 200, {
        success: true,
        latest: result?.latest ?? result,
        quota: result?.quota,
      });
    } catch (err) {
      // [Antigravity-Comment] 429 쿼터 소진 시 프론트엔드 안내 배너 표시를 위해 별도 429 페이로드 구성
      if (err.code === 'QUOTA_EXCEEDED' || err.statusCode === 429) {
        return sendJson(res, 429, {
          error: true,
          quotaExceeded: true,
          message: err.message || '금일 무료 api 호출 한도에 도달했습니다. 내일 다시 시도해주세요',
          quota: err.quota || AiService.getQuotaStatus(),
        });
      }
      return sendError(res, 500, err.message);
    }
  }

  // 5. POST (및 GET) /api/ai/stream-analyze : SSE 실시간 스트리밍 분석 실행 및 DB 저장
  /**
   * [Antigravity-Comment]
   * 역할: SSE(Server-Sent Events) 방식으로 AI 시황 분석 생성 토큰을 실시간 스트리밍하고 완료 시 DB에 저장한다.
   * 매개변수: req, res (AiService 내부에서 SSE 헤더 및 스트림 생명주기를 직접 관리).
   */
  static async streamAnalyze(req, res) {
    return await AiService.generateAiMarketAnalysisStream(req, res, { triggerType: 'MANUAL' });
  }

  /**
   * [Antigravity-Comment]
   * 역할: 최근 AI 매매 의사결정 이력, 하이브리드 의사결정, 최신 시황 분석 및 API 키/쿼터 상태를 통합 조회한다.
   * 매개변수: req, res, urlObj (`limit` 기본 20, `model_type` 필터 쿼리 파라미터).
   */
  static getDecisions(req, res, urlObj) {
    const limit = parseInt(urlObj.searchParams.get('limit') || '20', 10);
    const modelType = urlObj.searchParams.get('model_type') || null;
    const decisions = AiService.getRecentDecisions(limit, modelType);
    const hybridDecisions = AiService.getHybridDecisions();
    const latestAnalysis = AiService.getLatestAnalysis();
    const quota = AiService.getQuotaStatus();
    const briefingState = AiService.getBriefingState();
    return sendJson(res, 200, {
      decisions,
      hybridDecisions,
      latestAnalysis,
      latest: briefingState.latest,
      has_key: briefingState.has_key,
      masked_key: briefingState.masked_key,
      last_trigger_type: briefingState.last_trigger_type,
      quota,
    });
  }

  /**
   * [Antigravity-Comment]
   * 역할: 특정 봇 및 후보 종목에 대해 AI 매수/매도 평가를 수행하고, `executeTrade`가 참이면 즉시 주문까지 연계 실행한다.
   * 매개변수: req (JSON body: `{ botId, executeTrade, candidateCode }`), res.
   * 예외 처리: API 쿼터 초과 시 429 응답, 그 외 오류 시 500 응답.
   */
  static async postEvaluateAndTrade(req, res) {
    try {
      const body = await parseJsonBody(req);
      const { botId, executeTrade, candidateCode } = body;
      const result = await AiService.evaluateAndTrade({ botId, candidateCode, executeTrade });
      return sendJson(res, 200, {
        success: true,
        decisions: result.decisions,
        latestAnalysis: result.latestAnalysis,
        executedResult: result.executedResult,
        quota: result.quota,
      });
    } catch (err) {
      if (err.code === 'QUOTA_EXCEEDED' || err.statusCode === 429) {
        return sendJson(res, 429, {
          error: true,
          quotaExceeded: true,
          message: err.message,
          quota: err.quota || AiService.getQuotaStatus(),
        });
      }
      return sendError(res, 500, err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 역할: 실시간 AI 시황 브리핑 생성을 SSE 스트림으로 전송한다. (`GET /api/ai/stream-briefing`)
   */
  static async streamBriefing(req, res) {
    return await AiService.streamMarketBriefing(res, req);
  }

  /**
   * [Antigravity-Comment]
   * 역할: 수집된 뉴스에 대한 AI 심층 감성·영향도 분석을 SSE 스트림으로 전송한다. (`GET /api/ai/stream-news-analyze`)
   */
  static async streamNewsAnalyze(req, res) {
    return await AiService.streamNewsAnalyze(res, req);
  }
}
