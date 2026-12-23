import { qualifiedBots, controlKeys, validateControls } from '../common/strategy_controls.mjs';
/**
 * [Antigravity-Comment]
 * bot_service.mjs - 11대 자동매매 봇 생명주기, 성과 집계, 실전 배분 및 주간 로테이션 핵심 서비스
 *
 * [아키텍처 위치 및 역할]
 * - 백엔드 서비스 레이어의 중심 모듈로서 11개 전략 봇의 가상 아레나 경쟁과 실전 매매 투입을 총괄합니다.
 * - 주요 책임:
 *   1) 가상/실전 성과(수익률, 승률, 최근 7일 시가평가 MTM·MDD 기반 복합점수) 산출 (`getAllBotsWithArenaMetrics`)
 *   2) 개별 봇 전략 파라미터(익절/손절/최소거래대금/알고리즘 JSON) 검증·수정·초기화
 *   3) 토스증권 실계좌 예수금(원화+달러) 기반 동적 실전 운영원금(90%) 산출 및 봇별 가용 현금 분배
 *   4) Position Stickiness(선택 해제된 봇의 미청산 실전 포지션을 타 봇으로 이관하지 않고 원 소유 봇이 끝까지 책임 청산)
 *   5) 3대 전략군(BREAKOUT, TREND, REVERSION)별 주간 1위 봇 무중단 자동 로테이션
 *
 * [주요 의존 모듈 및 외부 연동]
 * - `../db/index.mjs` (`getDb`, `runTransaction`): SQLite `bots`, `bot_positions`, `trades`, `system_settings` 트랜잭션 처리
 * - `./market_service.mjs` (`kiwoomClient`, `tossClient`): 실시간 시세 캐시 및 토스 실계좌 잔고 조회
 * - `../common/virtual_engine.mjs`: 가상 아레나 전체/개별 계좌 및 거래내역 초기화
 * - `../common/quant_algorithms.mjs`: 봇 ID/전략명 기준 3대 전략군(`BREAKOUT`/`TREND`/`REVERSION`) 분류
 * - `../common/event_bus.mjs`: 대시보드 실시간 갱신을 위한 `bots_updated` SSE/이벤트 브로드캐스트
 */

import { getDb, runTransaction } from '../db/index.mjs';
import { kiwoomClient, tossClient } from './market_service.mjs';
import { VirtualPaperTradingEngine } from '../common/virtual_engine.mjs';
import { getBotStrategyFamily } from '../common/quant_algorithms.mjs';
import { dashboardEventBus } from '../common/event_bus.mjs';

// [Antigravity-Comment] 주간 로테이션 및 전략군별 1위 선출에 사용하는 3대 퀀트 전략군 식별자
const STRATEGY_FAMILIES = ['BREAKOUT', 'TREND', 'REVERSION'];

/**
 * [Antigravity-Comment]
 * 실계좌 통합 예수금(원화 + 달러 환산 또는 총 평가자산) 기준으로 매주 월요일 실전 배정할 봇 개수를 산출합니다.
 * - 20만원 미만: 1개 (미국 소수점 집중)
 * - 20만원 이상 ~ 150만원 미만: 2개 (장세 보완 분산)
 * - 150만원 이상: 3개 (추세·돌파·회귀 3전략 풀 분산)
 * @param {number} balanceKrw - 기준 자산(원)
 * @returns {1|2|3} 권장 실전 봇 수
 */
export function resolveWeeklyBotCountByBalance(balanceKrw) {
  const amount = Math.max(0, Number(balanceKrw) || 0);
  if (amount < 200000) return 1;
  if (amount < 1500000) return 2;
  return 3;
}

/**
 * [Antigravity-Comment]
 * Date 객체를 KST(`Asia/Seoul`) 기준 `'YYYY-MM-DD'` 문자열로 포맷팅합니다.
 * @param {Date} [date=new Date()] 변환할 시각
 * @returns {string} `'YYYY-MM-DD'` 형식의 KST 날짜
 */
function formatKstDate(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/**
 * [Antigravity-Comment]
 * 주입된 `db` 인스턴스 형태(better-sqlite3 래퍼 vs raw SQLite 커넥션)에 무관하게 트랜잭션을 실행하는 헬퍼입니다.
 * - 테스트에서 mock/인메모리 DB를 직접 주입할 때 `db.transaction` 메서드가 없을 수 있어
 *   `BEGIN / COMMIT / ROLLBACK` 폴백 경로를 함께 지원합니다.
 *
 * @param {Object} db DB 인스턴스
 * @param {Function} fn 트랜잭션 내부에서 동기 실행할 콜백
 * @returns {*} 콜백 반환값
 */
function execInTx(db, fn) {
  if (typeof db.transaction === 'function') {
    return db.transaction(fn)();
  }
  db.exec('BEGIN');
  try {
    const res = fn();
    db.exec('COMMIT');
    return res;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw err;
  }
}

/**
 * [Antigravity-Comment]
 * 토스 잔고 객체(`tossBal`)가 모의 응답이 아니고 원화/달러 현금 검증을 모두 통과한 실계좌 응답인지 판별합니다.
 * - 부분 장애나 미검증 상태에서 가용 현금을 0원으로 잘못 캡핑(capping)하는 사고를 막기 위한 가드 함수입니다.
 *
 * @param {Object|null} tossBal 토스 계좌 잔고 객체
 * @returns {boolean} 검증된 실계좌 현금 잔고 여부
 */
function isLiveVerifiedCashBalance(tossBal) {
  if (!tossBal || tossBal.isMock) return false;
  if (
    tossBal.cashVerified === false ||
    tossBal.krwCashVerified === false ||
    tossBal.usdCashVerified === false
  ) {
    return false;
  }
  return true;
}

/**
 * [Antigravity-Comment]
 * 실시간 시세 배열(`liveQuotes`)을 `{ stockCode -> currentPrice }` Map으로 색인화합니다.
 * - 시세 객체의 필드명 변형(`stock_code`/`code`/`symbol`, `current_price`/`currentPrice`/`price`)을 모두 흡수합니다.
 *
 * @param {Array<Object>} [liveQuotes=[]] 실시간 시세 객체 배열
 * @returns {Map<string, number>} 종목 코드별 유효 현재가(>0) 매핑
 */
function buildQuotePriceMap(liveQuotes = []) {
  const quoteMap = new Map();
  if (!Array.isArray(liveQuotes)) return quoteMap;
  for (const q of liveQuotes) {
    if (!q) continue;
    const code = q.stock_code || q.code || q.symbol;
    const price = Number(q.current_price || q.currentPrice || q.price || 0);
    if (code && Number.isFinite(price) && price > 0) {
      quoteMap.set(code, price);
    }
  }
  return quoteMap;
}

/**
 * [Antigravity-Comment]
 * 미청산 포지션의 시가평가(MTM)를 위해 우선순위에 따라 종목의 현재가를 결정합니다.
 * - 우선순위: 1) 전달받은 `quoteMap` 실시간가 -> 2) 키움/토스 `priceCache` 캐시 -> 3) 포지션 평균매입가(`fallbackPrice`)
 *
 * @param {string} stockCode 종목 코드
 * @param {number} [fallbackPrice=0] 시세 부재 시 사용할 폴백 가격
 * @param {Map<string, number>|null} [quoteMap=null] 사전 색인화된 실시간 시세 맵
 * @returns {number} 결정된 현재가 (원)
 */
function resolveCurrentPrice(stockCode, fallbackPrice = 0, quoteMap = null) {
  if (quoteMap && quoteMap.has(stockCode)) {
    const p = Number(quoteMap.get(stockCode));
    if (Number.isFinite(p) && p > 0) return p;
  }
  const cached = kiwoomClient.priceCache.get(stockCode)?.data || tossClient.priceCache.get(stockCode)?.data;
  const cachedPrice = Number(cached?.currentPrice || 0);
  if (Number.isFinite(cachedPrice) && cachedPrice > 0) return cachedPrice;
  return Number(fallbackPrice || 0);
}

/**
 * [Antigravity-Comment]
 * 미청산 포지션 목록의 총 시가평가액(`openEvalSum`)과 미실현 평가손익(`openUnrealizedSum`)을 계산합니다.
 * - 미실현 손익은 `평가금액 - 매수원금(buy_amount) - 매수수수료(buy_fee)`로 산출합니다.
 *
 * @param {Array<Object>} [positions=[]] OPEN 상태 포지션 행 배열
 * @param {Map<string, number>|null} [quoteMap=null] 실시간 시세 맵
 * @returns {{ openEvalSum: number, openUnrealizedSum: number }} 평가액 합계 및 미실현 손익 합계 (원)
 */
function computeOpenPositionMetrics(positions = [], quoteMap = null) {
  let openEvalSum = 0;
  let openUnrealizedSum = 0;
  for (const pos of positions) {
    const curPrice = resolveCurrentPrice(pos.stock_code, Number(pos.avg_buy_price || 0), quoteMap);
    const qty = Number(pos.qty || 0);
    const buyAmt = Number(pos.buy_amount || 0);
    const buyFee = Number(pos.buy_fee || 0);
    const evalAmt = Math.round(curPrice * qty);
    openEvalSum += evalAmt;
    openUnrealizedSum += (evalAmt - buyAmt - buyFee);
  }
  return { openEvalSum, openUnrealizedSum };
}

/**
 * [Antigravity-Comment]
 * 정적/복리 예산 모델에서 개별 실전 봇의 사용 가능 현금(`availKrw`)을 계산합니다.
 * - `availKrw = max(0, allocatedCap + rProfit - openAmt)`
 * - 단, 토스 잔고 동기화로 유입된 기존 보유분(`TOSS_SYNC_%`)과 가상 주문(`VORD_%`)은 봇 예산 계산에서 제외합니다.
 *
 * @param {Object} db DB 인스턴스
 * @param {string} botId 봇 ID
 * @param {number} allocatedCap 봇에 배정된 실전 목표 원금 (원)
 * @returns {{ allocatedCap: number, openAmt: number, rProfit: number, availKrw: number }}
 */
function computeRealBotCompoundAvailable(db, botId, allocatedCap) {
  const openAmt = db.prepare(`
    SELECT COALESCE(SUM(buy_amount), 0) as amt
    FROM bot_positions
    WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN'
      AND (order_no NOT LIKE 'TOSS_SYNC_%' OR order_no IS NULL)
  `).get(botId)?.amt || 0;

  const rProfitRow = db.prepare(`
    SELECT COALESCE(SUM(profit_krw), 0) as profit
    FROM trades
    WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'CLOSED'
      AND (buy_order_no NOT LIKE 'VORD_%' OR buy_order_no IS NULL)
  `).get(botId);
  const rProfit = Number(rProfitRow?.profit || 0);

  return {
    allocatedCap,
    openAmt: Number(openAmt),
    rProfit,
    availKrw: Math.max(0, allocatedCap + rProfit - Number(openAmt)),
  };
}

/**
 * [Antigravity-Comment]
 * 실전 선택 해제(`is_real_selected = 0`)된 봇들의 Position Stickiness(포지션 고수) 정합성을 보정합니다.
 * - 미청산 실전 포지션(`openCnt > 0`)이 남아 있으면 `is_real_running = 0`, `real_available_krw = 0`으로 신규 매수만 막고,
 *   `real_allocated_capital`에 묶여 있는 원금(`totalLockedAmt`)과 청산 대기 상태 메시지를 보존합니다.
 * - 모든 포지션이 청산 완료(`openCnt === 0`)된 봇 중 아직 실전 잔재(할당금/모드/상태메시지)가 남아 있으면
 *   가상 아레나 전용(`VIRTUAL`) 상태로 깔끔히 복원합니다.
 *
 * @param {Object} db DB 인스턴스
 * @param {string} [nowIso=new Date().toISOString()] 갱신 시각 ISO 문자열
 * @param {boolean} [preferWeeklyMsg=false] 주간 로테이션에 의한 탈락 시 전용 안내 문구 우선 사용 여부
 * @returns {{ deselectedLockedBudget: number, stickinessBots: Array<Object> }} 탈락 봇 점유 총예산 및 보호 대상 목록
 */
function reconcileDeselectedStickiness(db, nowIso = new Date().toISOString(), preferWeeklyMsg = false) {
  const deselectedBots = db.prepare(`
    SELECT bot_id, nickname, trade_mode, real_allocated_capital, real_available_krw, real_status_msg, last_status_msg
    FROM bots WHERE is_real_selected = 0
  `).all();

  let deselectedLockedBudget = 0;
  const stickinessBots = [];

  for (const dbBot of deselectedBots) {
    const posStats = db.prepare(`
      SELECT COUNT(*) AS cnt,
             COALESCE(SUM(buy_amount), 0) AS total_amt,
             COALESCE(SUM(CASE WHEN order_no NOT LIKE 'TOSS_SYNC_%' OR order_no IS NULL THEN buy_amount ELSE 0 END), 0) AS budget_amt
      FROM bot_positions
      WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN'
    `).get(dbBot.bot_id);

    const openCnt = Number(posStats?.cnt || 0);
    const totalLockedAmt = Math.round(Number(posStats?.total_amt || 0));
    const budgetLockedAmt = Math.round(Number(posStats?.budget_amt || 0));
    deselectedLockedBudget += budgetLockedAmt;

    if (openCnt > 0) {
      stickinessBots.push({
        bot_id: dbBot.bot_id,
        nickname: dbBot.nickname,
        open_positions: openCnt,
        locked_capital: totalLockedAmt,
      });
      const existingRealMsg = String(dbBot.real_status_msg || '');
      // [Antigravity-Comment] 주간 로테이션 또는 기존 청산대기 문구가 이미 있으면 유지하여 UI 맥락 손실 방지
      const keepWeeklyMsg = preferWeeklyMsg
        ? '주간 로테이션 교체됨 (보유 포지션 책임 청산 감시 중)'
        : ((existingRealMsg.includes('주간 로테이션') || existingRealMsg.includes('청산대기:'))
            ? existingRealMsg
            : '청산 대기 중 (보유 포지션 자동 관리)');
      db.prepare(`
        UPDATE bots
        SET is_real_running = 0,
            real_allocation_ratio = 0,
            real_allocated_capital = ?,
            real_available_krw = 0,
            allocated_capital = ?,
            allocation_ratio = 0,
            real_status_msg = ?,
            updated_at = ?
        WHERE bot_id = ?
      `).run(totalLockedAmt, totalLockedAmt, keepWeeklyMsg, nowIso, dbBot.bot_id);
    } else if (
      Number(dbBot.real_allocated_capital || 0) > 0 ||
      Number(dbBot.real_available_krw || 0) > 0 ||
      dbBot.trade_mode === 'REAL' ||
      String(dbBot.real_status_msg || '').includes('청산 대기') ||
      String(dbBot.real_status_msg || '').includes('주간 로테이션') ||
      String(dbBot.last_status_msg || '').startsWith('[🐍 Python 실전') ||
      String(dbBot.last_status_msg || '').includes('청산 대기') ||
      String(dbBot.last_status_msg || '').includes('주간 로테이션')
    ) {
      // [Antigravity-Comment] 미청산 포지션이 모두 정리된 탈락 봇의 실전 플래그·잔여 예산·상태 메시지를 가상 전용으로 초기화
      db.prepare(`
        UPDATE bots
        SET trade_mode = 'VIRTUAL',
            is_real_running = 0,
            real_allocation_ratio = 0,
            real_allocated_capital = 0,
            real_available_krw = 0,
            allocated_capital = 0,
            allocation_ratio = 0,
            real_status_msg = '가상 아레나 전용 (실전 미선택)',
            last_status_msg = CASE
              WHEN last_status_msg LIKE '[🐍 Python 실전%'
                OR last_status_msg LIKE '%청산 대기%'
                OR last_status_msg LIKE '%주간 로테이션%'
              THEN '가상 아레나 전용 (실전 미선택)'
              ELSE last_status_msg
            END,
            updated_at = ?
        WHERE bot_id = ?
      `).run(nowIso, dbBot.bot_id);
    }
  }

  return { deselectedLockedBudget, stickinessBots };
}

/**
 * [Antigravity-Comment]
 * 11개 전략 봇의 공장 초기화(Factory Default) 파라미터 프리셋입니다.
 * - `stop_loss_pct`: 손절 기준선(%, 음수)
 * - `take_profit_pct`: 목표 익절률(%, 양수)
 * - `min_volume_krw`: 진입 최소 일일 거래대금 필터(원, 기본 50억 원)
 * - `config_json`: 각 봇 전략 알고리즘별 고유 하이퍼파라미터
 */
export const DEFAULT_BOT_PRESETS = {
  bot_01_volatility_breakout: {
    stop_loss_pct: -2.0,
    take_profit_pct: 4.0,
    min_volume_krw: 5000000000,
    config_json: { k_factor: 0.5, vol_surge_ratio: 2.0 }
  },
  bot_02_inst_dual_momentum: {
    stop_loss_pct: -3.0,
    take_profit_pct: 7.0,
    min_volume_krw: 5000000000,
    config_json: { lookback_days: 20, min_inst_streak: 3 }
  },
  bot_03_bb_rsi_reversion: {
    stop_loss_pct: -2.5,
    take_profit_pct: 3.5,
    min_volume_krw: 5000000000,
    config_json: { bb_period: 20, bb_std: 2.0, rsi_low: 30 }
  },
  bot_04_macd_volume_surge: {
    stop_loss_pct: -2.5,
    take_profit_pct: 5.5,
    min_volume_krw: 5000000000,
    config_json: { fast: 12, slow: 26, signal: 9, vol_mult: 3.0 }
  },
  bot_05_supertrend_atr: {
    stop_loss_pct: -3.0,
    take_profit_pct: 8.0,
    min_volume_krw: 5000000000,
    config_json: { atr_period: 10, multiplier: 3.0, min_adx: 25 }
  },
  bot_06_envelope_sniper: {
    stop_loss_pct: -2.0,
    take_profit_pct: 3.0,
    min_volume_krw: 5000000000,
    config_json: { ma_period: 20, envelope_pct: -7.0, rsi_max: 40 }
  },
  bot_07_ichimoku_cloud: {
    stop_loss_pct: -2.8,
    take_profit_pct: 6.5,
    min_volume_krw: 5000000000,
    config_json: { tenkan: 9, kijun: 26, senkou: 52 }
  },
  bot_08_stoch_vwap_scalp: {
    stop_loss_pct: -1.2,
    take_profit_pct: 2.5,
    min_volume_krw: 5000000000,
    config_json: { stoch_k: 14, stoch_d: 3, vwap_margin: 0.002 }
  },
  bot_09_keltner_squeeze: {
    stop_loss_pct: -2.5,
    take_profit_pct: 6.0,
    min_volume_krw: 5000000000,
    config_json: { ema_period: 20, atr_mult: 1.5, min_vol_ratio: 1.15 }
  },
  bot_10_ma_pullback_swing: {
    stop_loss_pct: -2.2,
    take_profit_pct: 5.0,
    min_volume_krw: 5000000000,
    config_json: { fast_ma: 20, slow_ma: 60, pullback_tolerance: 0.8 }
  },
  bot_11_jack_kellogg_vwap: {
    stop_loss_pct: -2.0,
    take_profit_pct: 6.0,
    min_volume_krw: 5000000000,
    config_json: { min_vol_ratio: 2.0, max_dist_from_high_pct: 3.5, vwap_stop_buffer: 0.995, max_rsi: 78 }
  }
};

/**
 * [Antigravity-Comment]
 * 개별 봇 알고리즘 파라미터(익절/손절/거래대금/config_json)를 검증 후 업데이트합니다.
 * - `take_profit_pct`는 +0.3% ~ +50.0%, `stop_loss_pct`는 -0.2% ~ -30.0% 범위만 허용하며
 *   사용자가 손절률을 양수로 입력한 경우 자동으로 음수 부호로 보정합니다.
 * - 기존 `config_json`과 부분 병합(merge)하며 숫자 변환 가능한 값은 숫자로 정규화해 저장합니다.
 * - 저장 직후 `dashboardEventBus`에 `bots_updated` 이벤트를 발행해 프론트엔드에 즉시 반영합니다.
 *
 * @param {string} botId 대상 봇 ID
 * @param {Object} [payload={}] 수정할 파라미터 (`take_profit_pct`, `stop_loss_pct`, `min_volume_krw`, `config_json`)
 * @returns {Array<Object>} 갱신된 전체 봇 목록 및 성과 지표
 */
export function updateBotStrategyConfig(botId, payload = {}) {
  const db = getDb();
  if (!db) throw new Error('데이터베이스가 준비되지 않았습니다.');
  const existing = db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(botId);
  if (!existing) throw new Error(`존재하지 않는 봇입니다: ${botId}`);

  const takeProfitPct = Number(payload.take_profit_pct ?? existing.take_profit_pct);
  const rawStopLossPct = Number(payload.stop_loss_pct ?? existing.stop_loss_pct);
  // 사용자가 양수(예: 2.5)로 입력하더라도 자동으로 음수(-2.5)로 보정
  const stopLossPct = rawStopLossPct > 0 ? -Math.abs(rawStopLossPct) : rawStopLossPct;
  const minVolumeKrw = Math.max(0, Number(payload.min_volume_krw ?? existing.min_volume_krw ?? 5000000000));

  if (takeProfitPct <= 0.3 || takeProfitPct > 50) {
    throw new Error('목표 익절률(take_profit_pct)은 +0.3% ~ +50.0% 사이여야 합니다.');
  }
  if (stopLossPct >= -0.2 || stopLossPct < -30) {
    throw new Error('손절 제한선(stop_loss_pct)은 -0.2% ~ -30.0% 사이여야 합니다.');
  }

  let currentConfig = {};
  try {
    currentConfig = JSON.parse(existing.config_json || '{}');
  } catch (_) {}

  let incomingConfig = {};
  if (typeof payload.config_json === 'string') {
    try {
      incomingConfig = JSON.parse(payload.config_json);
    } catch (_) {
      throw new Error('config_json은 올바른 JSON 형식이어야 합니다.');
    }
  } else if (payload.config_json && typeof payload.config_json === 'object') {
    incomingConfig = payload.config_json;
  }

  // 봇별 허용 키 화이트리스트 적용 (DEFAULT_BOT_PRESETS 기반)
  const preset = DEFAULT_BOT_PRESETS[botId];
  const allowedKeys = preset?.config_json ? new Set([...Object.keys(preset.config_json), ...controlKeys, 'markets', 'min_volume_krw', 'min_entry_score']) : null;
  if (allowedKeys) validateControls(incomingConfig, allowedKeys);
  const mergedConfig = { ...currentConfig };
  for (const [k, v] of Object.entries(incomingConfig)) {
    if (allowedKeys && !allowedKeys.has(k)) {
      throw new Error(`봇(${botId})에서 허용되지 않은 config_json 키입니다: ${k}`);
    }
    const numVal = Number(v);
    mergedConfig[k] = Number.isNaN(numVal) ? v : numVal;
  }

  const nowIso = new Date().toISOString();
  db.prepare(`
    UPDATE bots
    SET take_profit_pct = ?,
        stop_loss_pct = ?,
        min_volume_krw = ?,
        config_json = ?,
        updated_at = ?
    WHERE bot_id = ?
  `).run(
    Number(takeProfitPct.toFixed(2)),
    Number(stopLossPct.toFixed(2)),
    Math.floor(minVolumeKrw),
    JSON.stringify(mergedConfig),
    nowIso,
    botId
  );

  dashboardEventBus.publish('bots_updated', { action: 'update_strategy_config', botId });
  return BotService.getAllBotsWithMetrics();
}

/**
 * [Antigravity-Comment]
 * 개별 봇 또는 전체 11대 봇 파라미터를 초기 시드값(Factory Default, `DEFAULT_BOT_PRESETS`)으로 복원합니다.
 * - 단일 트랜잭션(`runTransaction`)으로 묶어 부분 복원 상태를 방지합니다.
 *
 * @param {string} [targetBotId='ALL'] `'ALL'`이면 전체 11대 복원, 특정 ID면 해당 봇만 복원
 * @returns {Array<Object>} 복원된 전체 봇 목록 및 성과 지표
 */
export function resetBotStrategyConfig(targetBotId = 'ALL') {
  const db = getDb();
  if (!db) throw new Error('데이터베이스가 준비되지 않았습니다.');
  const nowIso = new Date().toISOString();
  const stmt = db.prepare(`
    UPDATE bots
    SET stop_loss_pct = ?,
        take_profit_pct = ?,
        min_volume_krw = ?,
        config_json = ?,
        updated_at = ?
    WHERE bot_id = ?
  `);

  runTransaction(() => {
    if (targetBotId === 'ALL') {
      for (const [id, preset] of Object.entries(DEFAULT_BOT_PRESETS)) {
        stmt.run(
          preset.stop_loss_pct,
          preset.take_profit_pct,
          preset.min_volume_krw,
          JSON.stringify(preset.config_json),
          nowIso,
          id
        );
      }
    } else {
      const preset = DEFAULT_BOT_PRESETS[targetBotId];
      if (!preset) throw new Error(`기본 프리셋을 찾을 수 없는 봇입니다: ${targetBotId}`);
      stmt.run(
        preset.stop_loss_pct,
        preset.take_profit_pct,
        preset.min_volume_krw,
        JSON.stringify(preset.config_json),
        nowIso,
        targetBotId
      );
    }
  });

  dashboardEventBus.publish('bots_updated', { action: 'reset_strategy_config', targetBotId });
  return BotService.getAllBotsWithMetrics();
}

// [Antigravity-Comment] 레거시 라우터/서비스 호환용 별칭 export
export const getAllBotsWithMetrics = () => BotService.getAllBotsWithMetrics();

// [Antigravity-Comment] 가상 아레나 계좌 및 포지션 초기화를 담당하는 가상 매매 엔진 인스턴스
export const virtualEngine = new VirtualPaperTradingEngine(getDb, kiwoomClient);

/**
 * [Antigravity-Comment]
 * 11개 봇의 성과 집계, 실전 봇 선택/예산 배분, 가동 제어 및 주간 로테이션을 제공하는 정적 서비스 클래스입니다.
 */
export class BotService {
  /**
   * [Antigravity-Comment]
   * 실전 선택 해제(is_real_selected = 0)된 봇의 미청산 포지션 책임 청산 상태 보호 및 청산 완료 잔재 정리를 수행합니다.
   *
   * @param {Object} [db=getDb()] SQLite DB 인스턴스
   * @param {string} [nowIso=new Date().toISOString()] 갱신 시각 ISO 문자열
   * @param {boolean} [preferWeeklyMsg=false] 주간 로테이션 안내 메시지 우선 여부
   * @returns {{ deselectedLockedBudget: number, stickinessBots: Array<Object> }}
   */
  static reconcileDeselectedStickiness(db = getDb(), nowIso = new Date().toISOString(), preferWeeklyMsg = false) {
    if (!db) return { deselectedLockedBudget: 0, stickinessBots: [] };
    return reconcileDeselectedStickiness(db, nowIso, preferWeeklyMsg);
  }

  /**
   * [Antigravity-Comment]
   * 토스증권 실제 주문가능 예수금(원화 availableCash + 달러 availableUsd 원화 환산액) 및 총평가자산의 90%를 계산하여
   * 총 실전 운영원금(real_total_budget)으로 자동 설정하고,
   * 실전 선택된 봇들에게 설정된 비율(real_allocation_ratio)대로 실시간 분배합니다.
   * - 현금 조회 검증 실패(`cashVerified === false`이면서 원화/달러 미검증 또는 총액<=0) 시
   *   기존 DB `real_total_budget` 값을 유지하고 즉시 반환해 장애 시 0원 오염을 막습니다.
   *
   * @param {Object} [db=getDb()] DB 인스턴스 (선택)
   * @param {Object|null} [tossBal=null] 토스 잔고 객체 ({ availableCash, availableUsd, totalAssetAmount, ... })
   * @returns {number} 동적 산출된 총 실전 운영원금 (원)
   */
  static syncDynamicRealBudget(db = getDb(), tossBal = null) {
    if (!db || !tossBal) return 0;
    const availableCash = Number(tossBal.availableCash || 0);
    const availableUsd = Number(tossBal.availableUsd || 0);
    const usdRate = Number(tossBal.usdRate || 1345);
    // 매수/매도 직후 메모리상 availableUsd만 갱신되고 availableUsdKrw가 stale해지는 문제 방지: availableUsd 기준 항상 재계산
    const availableUsdKrw = tossBal.availableUsd !== undefined && tossBal.availableUsd !== null
      ? Math.floor(availableUsd * usdRate)
      : Number(tossBal.availableUsdKrw || 0);
    const totalCash = Math.max(0, availableCash + availableUsdKrw);
    const totalAssetAmount = Number(tossBal.totalAssetAmount || 0);
    if (
      tossBal.cashVerified === false &&
      (
        tossBal.krwCashVerified === false ||
        tossBal.usdCashVerified === false ||
        (totalCash <= 0 && totalAssetAmount <= 0)
      )
    ) {
      const existingRow = db.prepare("SELECT value FROM system_settings WHERE key = 'real_total_budget'").get();
      return existingRow ? parseInt(existingRow.value, 10) || 0 : 0;
    }
    // 총평가자산(현금 + 보유 평가액) 기준 90%로 운용원금을 산출하여 보유 포지션 이중 차감 방지
    const baseAssetForBudget = totalAssetAmount > 0 ? Math.max(totalAssetAmount, totalCash) : totalCash;
    const dynamicBudget = Math.floor(baseAssetForBudget * 0.90);
    const nowIso = new Date().toISOString();

    try {
      db.prepare(`
        INSERT INTO system_settings (key, value, updated_at)
        VALUES ('real_total_budget', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
      `).run(String(dynamicBudget), nowIso);

      const selectedBots = db.prepare(`
        SELECT bot_id, real_allocation_ratio FROM bots WHERE is_real_selected = 1 ORDER BY bot_id ASC
      `).all();

      if (selectedBots.length > 0) {
        const isLiveBrokerBalance = !tossBal.isMock;
        for (const b of selectedBots) {
          const ratio = Number(b.real_allocation_ratio || 0);
          const allocatedCap = Math.floor(dynamicBudget * (ratio / 100));
          const { openAmt, availKrw: compoundAvail } = computeRealBotCompoundAvailable(db, b.bot_id, allocatedCap);
          // 실계좌 동적 잔고(tossBal)는 이미 과거 실현손익이 반영된 현재 자산이므로 rProfit 이중 가감을 방지
          const baseAvail = isLiveBrokerBalance ? Math.max(0, allocatedCap - openAmt) : compoundAvail;
          // 실제 가용 현금(원화+달러 환산) 배분 한도(totalCashShare)로 캡핑하여 현금 초과 매수 원천 차단
          const totalCashShare = Math.floor(totalCash * (ratio / 100));
          const availKrw = Math.max(0, Math.min(baseAvail, totalCashShare));

          db.prepare(`
            UPDATE bots
            SET real_allocated_capital = ?,
                real_available_krw = ?,
                allocated_capital = ?,
                updated_at = ?
            WHERE bot_id = ?
          `).run(allocatedCap, availKrw, allocatedCap, nowIso, b.bot_id);
        }
      }

      // Position Stickiness: 선택 해제되었지만 미청산 실전 포지션을 보유한 봇의 잔고/상태 보호 및 청산 완료 후 정리
      reconcileDeselectedStickiness(db, nowIso, false);
    } catch (e) {
      console.warn('[BotService] 동적 실전 운영원금 동기화 오류:', e.message);
    }

    return dynamicBudget;
  }

  /**
   * [Antigravity-Comment]
   * 전체 봇 목록과 아레나/실전 성과 지표를 조회하는 편의 메서드입니다.
   * @returns {Array<Object>} 성과 지표가 결합된 봇 목록
   */
  static getBots() {
    return this.getAllBotsWithArenaMetrics();
  }

  /**
   * [Antigravity-Comment]
   * `getAllBotsWithArenaMetrics()`의 호환 별칭 메서드입니다.
   * @returns {Array<Object>} 성과 지표가 결합된 봇 목록
   */
  static getAllBotsWithMetrics() {
    return this.getAllBotsWithArenaMetrics();
  }

  /**
   * [Antigravity-Comment]
   * 11대 봇 각각의 누적 가상 성과, 최근 7일(또는 `BT_` 백테스트) 시가평가 복합점수·MDD, 실전 성과를 집계하고
   * 3대 전략군(`BREAKOUT`, `TREND`, `REVERSION`)별 주간 1위 봇(`is_family_weekly_top`)을 마킹합니다.
   * - 첫 번째 인자로 실시간 시세 배열(`liveQuotes`) 또는 DB 오버라이드 인스턴스를 모두 받을 수 있는 오버로드 시그니처를 지원합니다.
   *
   * @param {Array<Object>|Object|null} [dbOverrideOrQuotes=null] 실시간 시세 배열 또는 DB 인스턴스
   * @param {Object|null} [maybeDb=null] 첫 번째 인자가 시세 배열일 때 사용할 DB 인스턴스
   * @returns {Array<Object>} 가상/주간/실전 지표가 풍부화된 봇 객체 배열
   */
  static getAllBotsWithArenaMetrics(dbOverrideOrQuotes = null, maybeDb = null) {
    // [Antigravity-Comment] 인자 타입에 따라 liveQuotes와 db 인스턴스를 유연하게 분리
    const liveQuotes = Array.isArray(dbOverrideOrQuotes) ? dbOverrideOrQuotes : [];
    const db = (!Array.isArray(dbOverrideOrQuotes) && dbOverrideOrQuotes)
      ? dbOverrideOrQuotes
      : (maybeDb || getDb());
    if (!db) return [];

    const quoteMap = buildQuotePriceMap(liveQuotes);
    const sevenDaysAgoIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

    const realBudgetRow = db.prepare("SELECT value FROM system_settings WHERE key = 'real_total_budget'").get();
    const realTotal = realBudgetRow ? parseInt(realBudgetRow.value, 10) : 10000000;

    const rawBots = db.prepare('SELECT * FROM bots ORDER BY bot_id ASC').all();

    const enrichedBots = rawBots.map((bot) => {
      // 1. 누적 가상 매매 거래 통계 집계
      const vStats = db.prepare(`
        SELECT COUNT(*) as total_trades,
               SUM(CASE WHEN profit_krw > 0 THEN 1 ELSE 0 END) as wins,
               COALESCE(SUM(profit_krw), 0) as realized_profit
        FROM trades
        WHERE bot_id = ? AND trade_mode = 'VIRTUAL' AND status = 'CLOSED'
      `).get(bot.bot_id);

      const vOpen = db.prepare(`
        SELECT COALESCE(SUM(buy_amount), 0) as open_amount,
               COUNT(*) as open_count
        FROM bot_positions
        WHERE bot_id = ? AND trade_mode = 'VIRTUAL' AND status = 'OPEN'
      `).get(bot.bot_id);

      // 1-2. 실시간 시가 평가(Mark-to-Market) 반영
      const vOpenPositions = db.prepare(`
        SELECT stock_code, qty, avg_buy_price, buy_amount, buy_fee
        FROM bot_positions
        WHERE bot_id = ? AND trade_mode = 'VIRTUAL' AND status = 'OPEN'
      `).all(bot.bot_id);

      const { openEvalSum: vOpenEvalSum, openUnrealizedSum: vOpenUnrealizedSum } =
        computeOpenPositionMetrics(vOpenPositions, quoteMap);

      const initCap = Number(bot.virtual_initial_capital || 1000000);
      const totalEval = Number(bot.virtual_krw || 0) + vOpenEvalSum;
      const returnPct = initCap > 0 ? ((totalEval - initCap) / initCap) * 100 : 0;
      const totalTrades = Number(vStats?.total_trades || 0);
      const winTrades = Number(vStats?.wins || 0);
      const lossTrades = totalTrades - winTrades;
      const winRate = totalTrades > 0 ? (winTrades / totalTrades) * 100 : 0;

      // 1-3. 최근 7일(Rolling 7-Day) 가상 매매 성과(또는 30일 실데이터 백테스팅 BT_ 원장) + 미실현 MTM + MDD 결합 점수 산출
      const wStats = db.prepare(`
        SELECT COUNT(*) as weekly_trades,
               SUM(CASE WHEN profit_krw > 0 THEN 1 ELSE 0 END) as weekly_wins,
               COALESCE(SUM(profit_krw), 0) as weekly_realized_profit
        FROM trades
        WHERE bot_id = ? AND trade_mode = 'VIRTUAL' AND status = 'CLOSED'
          AND (COALESCE(sell_date, buy_date) >= ? OR buy_order_no LIKE 'BT_%')
      `).get(bot.bot_id, sevenDaysAgoIso);

      const wTrades = db.prepare(`
        SELECT COALESCE(profit_krw, 0) as profit_krw
        FROM trades
        WHERE bot_id = ? AND trade_mode = 'VIRTUAL' AND status = 'CLOSED'
          AND (COALESCE(sell_date, buy_date) >= ? OR buy_order_no LIKE 'BT_%')
        ORDER BY COALESCE(sell_date, buy_date) ASC, id ASC
      `).all(bot.bot_id, sevenDaysAgoIso);

      const weeklyTradeCnt = Number(wStats?.weekly_trades || 0);
      const weeklyWins = Number(wStats?.weekly_wins || 0);
      // [Antigravity-Comment] 주간 거래 표본이 0건일 때는 중립 승률 50.0%를 부여해 과도한 페널티 방지
      const weeklyWinRate = weeklyTradeCnt > 0
        ? Number(((weeklyWins / weeklyTradeCnt) * 100).toFixed(1))
        : 50.0;
      const weeklyRealized = Number(wStats?.weekly_realized_profit || 0);
      const weeklyUnrealized = Math.round(vOpenUnrealizedSum);
      const weeklyProfitKrw = Math.round(weeklyRealized + weeklyUnrealized);
      const weeklyReturnPct = initCap > 0 ? Number(((weeklyProfitKrw / initCap) * 100).toFixed(2)) : 0;

      // 최근 7일 Equity Curve 기반 주간 최대낙폭(MDD, %) 산출
      let runningEq = initCap > 0 ? initCap : 1000000;
      let peakEq = runningEq;
      let maxDdPct = 0;
      for (const tr of wTrades) {
        runningEq += Number(tr.profit_krw || 0);
        if (runningEq > peakEq) peakEq = runningEq;
        if (peakEq > 0) {
          const dd = ((peakEq - runningEq) / peakEq) * 100;
          if (dd > maxDdPct) maxDdPct = dd;
        }
      }
      // [Antigravity-Comment] 현재 미청산 포지션의 미실현 손익까지 자산곡선 마지막 점에 합산해 실시간 낙폭 반영
      runningEq += weeklyUnrealized;
      if (runningEq > peakEq) peakEq = runningEq;
      if (peakEq > 0) {
        const dd = ((peakEq - runningEq) / peakEq) * 100;
        if (dd > maxDdPct) maxDdPct = dd;
      }
      const weeklyMddPct = Number(maxDdPct.toFixed(2));

      // [Antigravity-Comment] 복합 점수 = (수익률*0.65 + 승률편차*0.25 - MDD*0.1) * 거래표본 신뢰도 계수(0.65/0.8/1.0)
      const sampleConfidence = weeklyTradeCnt >= 3 ? 1.0 : (weeklyTradeCnt >= 1 ? 0.8 : 0.65);
      const weeklyCompositeScore = Number(
        ((weeklyReturnPct * 0.65 + ((weeklyWinRate - 50) / 10) * 0.25 - (weeklyMddPct * 0.1)) * sampleConfidence).toFixed(4)
      );

      // 2. 실전 매매 거래 통계 집계 (실제 집행된 실전 거래만 엄격 반영, TOSS_SYNC 정합성 보정/중복 정리 0원 합성 행 제외)
      const rStats = db.prepare(`
        SELECT COUNT(*) as total_trades,
               COALESCE(SUM(profit_krw), 0) as realized_profit
        FROM trades
        WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'CLOSED'
          AND (buy_order_no NOT LIKE 'VORD_%' OR buy_order_no IS NULL)
          AND (sell_order_no NOT LIKE 'DUP_CLEANUP_%' OR sell_order_no IS NULL)
          AND COALESCE(sell_reason, '') NOT IN ('DUPLICATE_TOSS_SYNC_CLEANUP', '[토스잔고동기화] 기존 포지션 종료 정합성 보정')
      `).get(bot.bot_id);

      const rOpen = db.prepare(`
        SELECT COALESCE(SUM(buy_amount), 0) as open_amount,
               COUNT(*) as open_count
        FROM bot_positions
        WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN' AND (order_no NOT LIKE 'VORD_%' OR order_no IS NULL)
      `).get(bot.bot_id);

      const realAllocated = Math.round(Number(bot.real_allocated_capital || Math.floor(realTotal * (Number(bot.real_allocation_ratio || 33.3) / 100))));
      const virtualAllocated = Math.round(Number(bot.virtual_initial_capital || 1000000));

      return {
        ...bot,
        strategy_family: getBotStrategyFamily(bot),
        is_virtual_running: 1, // 상시 가상 거래 상태 보장
        virtual_initial_capital: initCap,
        virtual_total_assets: totalEval,
        virtual_return_pct: Number(returnPct.toFixed(2)),
        virtual_profit_krw: Number(vStats?.realized_profit || 0),
        virtual_win_rate: Number(winRate.toFixed(1)),
        virtual_trade_count: totalTrades,
        virtual_win_trades: winTrades,
        virtual_loss_trades: lossTrades,
        virtual_open_count: Number(vOpen.open_count || 0),
        weekly_return_pct: weeklyReturnPct,
        weekly_profit_krw: weeklyProfitKrw,
        weekly_win_rate: weeklyWinRate,
        weekly_mdd_pct: weeklyMddPct,
        weekly_trade_count: weeklyTradeCnt,
        weekly_composite_score: weeklyCompositeScore,
        is_family_weekly_top: false,
        real_profit_krw: Number(rStats.realized_profit),
        real_trade_count: Number(rStats.total_trades),
        real_open_count: Number(rOpen.open_count || 0),
        real_allocated_capital: realAllocated,
        real_available_krw: Math.round(Number(bot.real_available_krw || 0)),
        virtual_allocated_capital: virtualAllocated,
        allocated_capital: bot.is_real_selected === 1 ? realAllocated : virtualAllocated,
      };
    });

    // 전략군별 주간 복합 점수 1위 봇 마킹
    for (const family of STRATEGY_FAMILIES) {
      const famBots = enrichedBots
        .filter((b) => b.strategy_family === family)
        .sort((a, b) => (
          Number(b.weekly_composite_score || 0) - Number(a.weekly_composite_score || 0) ||
          Number(b.weekly_return_pct || 0) - Number(a.weekly_return_pct || 0) ||
          Number(b.virtual_return_pct || 0) - Number(a.virtual_return_pct || 0) ||
          String(a.bot_id).localeCompare(String(b.bot_id))
        ));
      if (famBots.length > 0) {
        famBots[0].is_family_weekly_top = true;
      }
    }

    return enrichedBots;
  }

  /**
   * [Antigravity-Comment]
   * `bot_id`로 단일 봇의 원시 DB 레코드를 조회합니다.
   * @param {string} botId 봇 ID
   * @returns {Object|undefined} `bots` 테이블 행
   */
  static getBotById(botId) {
    const db = getDb();
    return db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(botId);
  }

  /**
   * [Antigravity-Comment]
   * 1~3개 실전 담당 봇 선택 확정 (Position Stickiness)
   * - 기존 봇이 선택 해제되더라도 보유 중인 실전 미청산 포지션(pos.bot_id)은 절대 타 봇으로 이관하지 않음
   * - 원 소유 봇의 고유 청산 조건 도달 시까지 끝까지 자동 관리(청산 대기 중) 및 투자 원금 보호
   * - 선택된 봇들의 투자 비율 합계가 100%가 되도록 기존 비율 승계 및 잔여 비율 균등 분배/정규화를 수행합니다.
   *
   * @param {Array<string>} selectedBotIds 실전에 투입할 1~3개의 고유 봇 ID 목록
   * @param {Object} [options={}] `{ db, tossBal, skipTossSync }` 옵션
   * @returns {Promise<{bots: Array<Object>, inheritance: Array, retained: Array<string>, stickinessBots: Array<Object>}>}
   */
  static async selectRealTradingBots(selectedBotIds, options = {}) {
    if (!Array.isArray(selectedBotIds) || selectedBotIds.length < 1 || selectedBotIds.length > 3) {
      throw new Error('실전 거래 담당 봇은 1개에서 최대 3개까지 선택해야 합니다.');
    }
    if (new Set(selectedBotIds).size !== selectedBotIds.length) {
      throw new Error('실전 거래 담당 봇은 서로 다른 봇을 선택해야 합니다.');
    }

    const db = options.db || getDb();

    // 토스 실시간 주문가능 예수금(원화 + 달러 환산)의 90%를 총 실전 운영원금으로 동적 산출
    let dynamicBudget = 0;
    let liveTossBal = options.tossBal || null;
    if (!options.skipTossSync) {
      try {
        const tossBal = liveTossBal || (await tossClient.getAccountBalance());
        if (tossBal && !tossBal.isMock) liveTossBal = tossBal;
        dynamicBudget = this.syncDynamicRealBudget(db, tossBal);
      } catch (e) {}
    } else if (liveTossBal && !liveTossBal.isMock) {
      dynamicBudget = this.syncDynamicRealBudget(db, liveTossBal);
    }

    const settingRow = db.prepare("SELECT value FROM system_settings WHERE key = 'real_total_budget'").get();
    const realTotalBudget = dynamicBudget > 0 ? dynamicBudget : Number(settingRow?.value || 10000000);

    const nowIso = new Date().toISOString();

    for (const botId of selectedBotIds) {
      if (!db.prepare('SELECT bot_id FROM bots WHERE bot_id = ?').get(botId)) {
        throw new Error(`존재하지 않는 봇입니다: ${botId}`);
      }
    }

    // 기존 실전 담당 봇 및 비율, 가동 상태 스냅샷
    const prevSelected = db.prepare(`
      SELECT bot_id, name, nickname, real_allocation_ratio, is_real_running
      FROM bots WHERE is_real_selected = 1 ORDER BY bot_id ASC
    `).all();
    const prevIds = prevSelected.map((b) => b.bot_id);
    const prevRatioMap = new Map(prevSelected.map((b) => [b.bot_id, Number(b.real_allocation_ratio || 0)]));
    const prevRunningMap = new Map(prevSelected.map((b) => [b.bot_id, Number(b.is_real_running || 0)]));

    const retainedIds = selectedBotIds.filter((id) => prevIds.includes(id));
    const addedIds = selectedBotIds.filter((id) => !prevIds.includes(id));
    const removedSelectedIds = prevIds.filter((id) => !selectedBotIds.includes(id));

    const inheritance = [];
    let deselectedLockedBudget = 0;
    const stickinessBots = [];

    execInTx(db, () => {
      // 1) Position Stickiness: 미청산 실전 포지션(bot_positions.bot_id)은 원 소유 봇에 그대로 귀속 유지

      // 2) 투자 비율 결정: 유지 봇은 기존 비율, 신규 봇은 해제된 봇의 목표 비율 순차 참고 후 100% 정규화
      const ratioMap = new Map();
      retainedIds.forEach((id) => ratioMap.set(id, prevRatioMap.get(id) || 0));
      addedIds.forEach((id, idx) => {
        const srcId = removedSelectedIds[idx];
        ratioMap.set(id, srcId && prevRatioMap.has(srcId) ? prevRatioMap.get(srcId) || 0 : 0);
      });
      const assignedSum = [...ratioMap.values()].reduce((a, b) => a + b, 0);
      const zeroIds = selectedBotIds.filter((id) => !(ratioMap.get(id) > 0));
      // [Antigravity-Comment] 비율 미배정 봇(0%)이 존재하면 잔여 비율을 균등 분배하고, 잔여분이 없으면 전체 봇을 균등 분할
      if (zeroIds.length > 0) {
        const remain = Math.max(0, 100 - assignedSum);
        if (remain <= 0) {
          const count = selectedBotIds.length;
          let acc = 0;
          selectedBotIds.forEach((id, idx) => {
            const r = idx === count - 1 ? Number((100 - acc).toFixed(1)) : Number((100 / count).toFixed(1));
            acc += r;
            ratioMap.set(id, r);
          });
        } else {
          let acc = 0;
          zeroIds.forEach((id, idx) => {
            const r = idx === zeroIds.length - 1
              ? Number((remain - acc).toFixed(1))
              : Number((remain / zeroIds.length).toFixed(1));
            acc += r;
            ratioMap.set(id, r);
          });
        }
      }
      // [Antigravity-Comment] 합계가 100%에서 ±0.5% 이상 벗어나면(예: 기존 1봇 100% -> 2봇 선택) 전체 균등 재정규화
      const totalRatio = [...ratioMap.values()].reduce((a, b) => a + b, 0);
      if (Math.abs(totalRatio - 100) > 0.5) {
        const count = selectedBotIds.length;
        let acc = 0;
        selectedBotIds.forEach((id, idx) => {
          const r = idx === count - 1 ? Number((100 - acc).toFixed(1)) : Number((100 / count).toFixed(1));
          acc += r;
          ratioMap.set(id, r);
        });
      }

      // 3) 미선택 봇 처리: 신규 매수 중지(is_real_selected = 0, is_real_running = 0)
      //    단, 미청산 포지션이 남은 봇은 상태 메시지와 점유 원금을 보존하여 끝까지 책임 청산
      const notInPlaceholders = selectedBotIds.map(() => '?').join(', ');
      const deselectedAll = db.prepare(`
        SELECT bot_id FROM bots WHERE bot_id NOT IN (${notInPlaceholders})
      `).all(...selectedBotIds);

      for (const row of deselectedAll) {
        const posStats = db.prepare(`
          SELECT COUNT(*) AS cnt,
                 COALESCE(SUM(buy_amount), 0) AS total_amt,
                 COALESCE(SUM(CASE WHEN order_no NOT LIKE 'TOSS_SYNC_%' OR order_no IS NULL THEN buy_amount ELSE 0 END), 0) AS budget_amt
          FROM bot_positions
          WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN'
        `).get(row.bot_id);

        const openCnt = Number(posStats?.cnt || 0);
        const totalLockedAmt = Math.round(Number(posStats?.total_amt || 0));
        const budgetLockedAmt = Math.round(Number(posStats?.budget_amt || 0));
        deselectedLockedBudget += budgetLockedAmt;

        if (openCnt > 0) {
          stickinessBots.push({ bot_id: row.bot_id, open_positions: openCnt, locked_capital: totalLockedAmt });
          db.prepare(`
            UPDATE bots
            SET is_real_selected = 0,
                is_real_running = 0,
                real_allocation_ratio = 0,
                real_allocated_capital = ?,
                real_available_krw = 0,
                allocated_capital = ?,
                allocation_ratio = 0,
                real_status_msg = '청산 대기 중 (보유 포지션 자동 관리)',
                last_status_msg = '청산 대기 중 (보유 포지션 자동 관리)',
                updated_at = ?
            WHERE bot_id = ?
          `).run(totalLockedAmt, totalLockedAmt, nowIso, row.bot_id);
        } else {
          db.prepare(`
            UPDATE bots
            SET is_real_selected = 0,
                is_real_running = 0,
                real_allocation_ratio = 0,
                real_allocated_capital = 0,
                real_available_krw = 0,
                allocated_capital = 0,
                allocation_ratio = 0,
                real_status_msg = '가상 아레나 전용 (실전 미선택)',
                last_status_msg = CASE
                  WHEN last_status_msg LIKE '[🐍 Python 실전%'
                    OR last_status_msg LIKE '%청산 대기%'
                    OR last_status_msg LIKE '%주간 로테이션%'
                    OR last_status_msg LIKE '%실전 담당%'
                    OR last_status_msg LIKE '[🌙 휴장 대기%'
                    OR last_status_msg LIKE '[🛡️%'
                    OR last_status_msg LIKE '[🔍%'
                    OR last_status_msg LIKE '[⏳%'
                  THEN '가상 아레나 전용 (실전 미선택)'
                  ELSE last_status_msg
                END,
                updated_at = ?
            WHERE bot_id = ?
          `).run(nowIso, row.bot_id);
        }
      }

      // 4) 선택 봇 실전 지정 (정적 총예산 사용 시 미선택 봇의 미청산 포지션 점유 원금을 보호한 잔여 예산 배분)
      const distributableBudget = dynamicBudget > 0
        ? realTotalBudget
        : Math.max(0, realTotalBudget - deselectedLockedBudget);

      for (const botId of selectedBotIds) {
        const ratio = ratioMap.get(botId);
        const allocated = Math.floor(distributableBudget * (ratio / 100));

        const openReal = db.prepare(`
          SELECT COALESCE(SUM(buy_amount), 0) as amt
          FROM bot_positions
          WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN'
            AND (order_no NOT LIKE 'TOSS_SYNC_%' OR order_no IS NULL)
        `).get(botId)?.amt || 0;

        const isLiveBroker = isLiveVerifiedCashBalance(liveTossBal);
        let available;
        if (isLiveBroker) {
          const availCash = Number(liveTossBal.availableCash || 0);
          const availUsd = Number(liveTossBal.availableUsd || 0);
          const usdRate = Number(liveTossBal.usdRate || 1345);
          const availUsdKrw = liveTossBal.availableUsd !== undefined && liveTossBal.availableUsd !== null
            ? Math.floor(availUsd * usdRate)
            : Number(liveTossBal.availableUsdKrw || 0);
          const totalCash = Math.max(0, availCash + availUsdKrw);
          const baseAvail = Math.max(0, allocated - Number(openReal));
          const totalCashShare = Math.floor(totalCash * (ratio / 100));
          available = Math.max(0, Math.min(baseAvail, totalCashShare));
        } else {
          // 정적/모의/부분장애 예산 시 기존 설정 실전예산 기반 산출 (미검증 0원 캡핑 방지)
          const rProfitRow = db.prepare(`
            SELECT COALESCE(SUM(profit_krw), 0) as profit
            FROM trades
            WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'CLOSED'
              AND (buy_order_no NOT LIKE 'VORD_%' OR buy_order_no IS NULL)
          `).get(botId);
          const rProfit = Number(rProfitRow?.profit || 0);
          const isUnverifiedLive = Boolean(liveTossBal && !liveTossBal.isMock);
          available = isUnverifiedLive
            ? Math.max(0, allocated - Number(openReal))
            : Math.max(0, allocated + rProfit - Number(openReal));
        }

        // 기존에 이미 실전 담당으로 가동 중이던(is_real_running = 1) 봇이 재선택된 경우 기존 가동 상태 그대로 유지
        const prevRun = prevRunningMap.get(botId);
        const targetRunning = prevRun !== undefined ? prevRun : 1;

        const statusMsg = retainedIds.includes(botId)
          ? (targetRunning === 1 ? '실전 담당 유지 및 가동 중' : '실전 담당 유지 (일시 정지 상태)')
          : '실전 담당 지정 및 가동 중';

        db.prepare(`
          UPDATE bots
          SET is_real_selected = 1,
              is_real_running = ?,
              trade_mode = 'REAL',
              real_allocation_ratio = ?,
              real_allocated_capital = ?,
              real_available_krw = ?,
              allocated_capital = ?,
              allocation_ratio = ?,
              real_status_msg = ?,
              last_status_msg = ?,
              updated_at = ?
          WHERE bot_id = ?
        `).run(targetRunning, ratio, allocated, available, allocated, ratio / 100, statusMsg, statusMsg, nowIso, botId);
      }
    });

    if (stickinessBots.length > 0) {
      console.log('[BotService] 🛡️ Position Stickiness 활성 (원 소유 봇 청산 대기 관리):', JSON.stringify(stickinessBots));
    }

    dashboardEventBus.publish('bots_updated', { action: 'select_real_bots', selectedBotIds });
    return {
      bots: this.getAllBotsWithArenaMetrics(db),
      inheritance,
      retained: retainedIds,
      stickinessBots,
    };
  }

  /**
   * [Antigravity-Comment]
   * 환경설정에서 선택된 1~3개 실전 봇의 동적 투자금 비율(%) 및 총 예산을 검증·저장합니다.
   * - 비율 합계가 100% (±0.5% 허용 오차)가 아니면 예외를 발생시킵니다.
   * - 토스 실계좌 동기화가 가능하면 동적 예산(90%)을 우선 적용하고, 불가능하면 전달된 `realTotalBudget`에서
   *   탈락 봇의 미청산 포지션 점유 원금(`deselectedLockedBudget`)을 차감한 뒤 배분합니다.
   *
   * @param {number} realTotalBudget 요청 실전 총 예산 (동적 예산 산출 실패 시 폴백)
   * @param {Array<{bot_id: string, ratio: number}>} allocations 봇별 배분 비율(%) 목록
   * @param {Object} [options={}] `{ db, tossBal, skipTossSync }` 옵션
   * @returns {Promise<Array<Object>>} 갱신된 전체 봇 목록 및 성과 지표
   */
  static async updateRealBudgetAllocations(realTotalBudget, allocations, options = {}) {
    if (!Array.isArray(allocations) || allocations.length < 1 || allocations.length > 3) {
      throw new Error('실전 거래 담당 봇(1~3개)의 비율을 설정해야 합니다.');
    }

    const sum = allocations.reduce((acc, cur) => acc + Number(cur.ratio || 0), 0);
    if (Math.abs(sum - 100) > 0.5) {
      throw new Error(`선택된 실전 봇들의 투자 비율 합계는 100%여야 합니다. (현재: ${sum.toFixed(1)}%)`);
    }

    const db = options.db || getDb();

    // 토스 실시간 주문가능 예수금(원화 + 달러 환산)의 90%를 총 실전 운영원금으로 동적 산출
    let dynamicBudget = 0;
    let liveTossBal = options.tossBal || null;
    if (!options.skipTossSync) {
      try {
        const tossBal = liveTossBal || (await tossClient.getAccountBalance());
        if (tossBal && !tossBal.isMock) liveTossBal = tossBal;
        dynamicBudget = this.syncDynamicRealBudget(db, tossBal);
      } catch (e) {}
    } else if (liveTossBal && !liveTossBal.isMock) {
      dynamicBudget = this.syncDynamicRealBudget(db, liveTossBal);
    }

    const targetBudget = dynamicBudget > 0 ? dynamicBudget : (Number(realTotalBudget) || 10000000);
    const nowIso = new Date().toISOString();

    execInTx(db, () => {
      db.prepare(`
        INSERT INTO system_settings (key, value, updated_at)
        VALUES ('real_total_budget', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
      `).run(String(targetBudget), nowIso);

      // 정적 총예산 사용 시 선택 해제되었으나 미청산 포지션을 보유 중인 봇의 점유 원금 보호
      let deselectedLockedBudget = 0;
      if (dynamicBudget <= 0) {
        const lockRow = db.prepare(`
          SELECT COALESCE(SUM(bp.buy_amount), 0) AS amt
          FROM bot_positions bp
          JOIN bots b ON b.bot_id = bp.bot_id
          WHERE b.is_real_selected = 0
            AND bp.trade_mode = 'REAL'
            AND bp.status = 'OPEN'
            AND (bp.order_no NOT LIKE 'TOSS_SYNC_%' OR bp.order_no IS NULL)
        `).get();
        deselectedLockedBudget = Math.round(Number(lockRow?.amt || 0));
      }

      const distributableBudget = dynamicBudget > 0
        ? targetBudget
        : Math.max(0, targetBudget - deselectedLockedBudget);

      for (const item of allocations) {
        const ratio = Number(item.ratio);
        const allocated = Math.floor(distributableBudget * (ratio / 100));

        const openReal = db.prepare(`
          SELECT COALESCE(SUM(buy_amount), 0) as amt
          FROM bot_positions
          WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN'
            AND (order_no NOT LIKE 'TOSS_SYNC_%' OR order_no IS NULL)
        `).get(item.bot_id)?.amt || 0;

        const isLiveBroker = isLiveVerifiedCashBalance(liveTossBal);
        let available;
        if (isLiveBroker) {
          const availCash = Number(liveTossBal.availableCash || 0);
          const availUsd = Number(liveTossBal.availableUsd || 0);
          const usdRate = Number(liveTossBal.usdRate || 1345);
          const availUsdKrw = liveTossBal.availableUsd !== undefined && liveTossBal.availableUsd !== null
            ? Math.floor(availUsd * usdRate)
            : Number(liveTossBal.availableUsdKrw || 0);
          const totalCash = Math.max(0, availCash + availUsdKrw);
          const baseAvail = Math.max(0, allocated - Number(openReal));
          const totalCashShare = Math.floor(totalCash * (ratio / 100));
          available = Math.max(0, Math.min(baseAvail, totalCashShare));
        } else {
          // 정적/모의/부분장애 예산 시 기존 설정 실전예산 기반 산출 (미검증 0원 캡핑 방지)
          const rProfitRow = db.prepare(`
            SELECT COALESCE(SUM(profit_krw), 0) as profit
            FROM trades
            WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'CLOSED'
              AND (buy_order_no NOT LIKE 'VORD_%' OR buy_order_no IS NULL)
          `).get(item.bot_id);
          const rProfit = Number(rProfitRow?.profit || 0);
          const isUnverifiedLive = Boolean(liveTossBal && !liveTossBal.isMock);
          available = isUnverifiedLive
            ? Math.max(0, allocated - Number(openReal))
            : Math.max(0, allocated + rProfit - Number(openReal));
        }

        db.prepare(`
          UPDATE bots
          SET real_allocation_ratio = ?,
              real_allocated_capital = ?,
              real_available_krw = ?,
              allocated_capital = ?,
              allocation_ratio = ?,
              updated_at = ?
          WHERE bot_id = ? AND is_real_selected = 1
        `).run(ratio, allocated, available, allocated, ratio / 100, nowIso, item.bot_id);
      }
    });

    dashboardEventBus.publish('bots_updated', { action: 'update_real_allocations', totalBudget: targetBudget });
    return this.getAllBotsWithArenaMetrics(db);
  }

  /**
   * [Antigravity-Comment]
   * 실전 담당으로 선택된(`is_real_selected = 1`) 개별 봇의 실전 매매 가동/일시정지 상태를 토글합니다.
   *
   * @param {string} botId 대상 봇 ID
   * @param {boolean} isRealRunning 가동 여부 (`true`: 가동, `false`: 일시 중지)
   * @returns {{ success: boolean, botId: string, is_real_running: number, message: string }}
   */
  static toggleRealRunning(botId, isRealRunning) {
    const db = getDb();
    const nowIso = new Date().toISOString();
    const val = isRealRunning ? 1 : 0;
    const msg = isRealRunning ? '실전 거래 가동 중' : '사용자 실전 일시 중지';

    db.prepare(`
      UPDATE bots
      SET is_real_running = ?,
          real_status_msg = ?,
          last_status_msg = ?,
          updated_at = ?
      WHERE bot_id = ? AND is_real_selected = 1
    `).run(val, msg, msg, nowIso, botId);

    dashboardEventBus.publish('bots_updated', { action: 'toggle_real_running', botId, is_real_running: val });
    return { success: true, botId, is_real_running: val, message: `[${botId}] ${msg}` };
  }

  /**
   * [Antigravity-Comment]
   * 대시보드에서 요청된 봇 제어 액션(`RESET_VIRTUAL_ALL`, `START`, `STOP`, `TOGGLE_MODE`, `RESET_VIRTUAL`)을 처리합니다.
   *
   * @param {string} botId 대상 봇 ID 또는 `'all'`
   * @param {string} action 실행할 제어 명령
   * @param {number|string} [seedCapital] 가상 계좌 초기화 시 적용할 초기 자본금 (원)
   * @returns {Promise<Object>} 처리 결과 및 사용자 안내 메시지
   */
  static async handleAction(botId, action, seedCapital) {
    const db = getDb();

    // 1. 전체 가상 봇 및 거래내역 일괄 초기화
    if (botId === 'all' || action === 'RESET_VIRTUAL_ALL') {
      const targetSeed = seedCapital ? Number(seedCapital) : 1000000;
      const res = virtualEngine.resetAllVirtual(targetSeed);
      return {
        success: true,
        message: `전체 ${res.count || 11}대 가상 봇의 보유 포지션 및 누적 거래내역이 완전히 삭제되었습니다. 각 봇 초기 자본금 100만 원, 모든 성과 지표(수익률, 손익, 승률, 익절/손절) 0으로 신규 경쟁을 시작합니다.`,
      };
    }

    const bot = db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(botId);
    if (!bot) throw new Error('해당 봇을 찾을 수 없습니다.');

    const nowIso = new Date().toISOString();

    if (action === 'START') {
      // [Antigravity-Comment] 실전 선택된 봇일 때만 is_real_running도 함께 1로 활성화
      db.prepare(`
        UPDATE bots
        SET is_running = 1,
            is_real_running = CASE WHEN is_real_selected = 1 THEN 1 ELSE 0 END,
            real_status_msg = CASE WHEN is_real_selected = 1 THEN '실전 거래 가동 중' ELSE real_status_msg END,
            last_status_msg = '가동 중 (실시간 전략 실행)',
            updated_at = ?
        WHERE bot_id = ?
      `).run(nowIso, botId);
      dashboardEventBus.publish('bots_updated', { action: 'start', botId });
      return { success: true, message: `[${bot.name}] 거래가 시작되었습니다.` };
    }

    if (action === 'STOP') {
      db.prepare(`
        UPDATE bots
        SET is_running = 0,
            is_real_running = 0,
            real_status_msg = CASE WHEN is_real_selected = 1 THEN '사용자 실전 일시 중지' ELSE real_status_msg END,
            last_status_msg = '사용자 수동 중지됨',
            updated_at = ?
        WHERE bot_id = ?
      `).run(nowIso, botId);
      dashboardEventBus.publish('bots_updated', { action: 'stop', botId });
      return { success: true, message: `[${bot.name}] 거래가 중지되었습니다.` };
    }

    if (action === 'TOGGLE_MODE') {
      const nextMode = bot.trade_mode === 'VIRTUAL' ? 'REAL' : 'VIRTUAL';
      const realBudgetRow = db.prepare("SELECT value FROM system_settings WHERE key = 'real_total_budget'").get();
      const virtBudgetRow = db.prepare("SELECT value FROM system_settings WHERE key = 'virtual_total_budget'").get();
      const realTotal = realBudgetRow ? parseInt(realBudgetRow.value, 10) : 0;
      const virtTotal = virtBudgetRow ? parseInt(virtBudgetRow.value, 10) : 30000000;
      const nextAllocatedCap = Math.floor((nextMode === 'REAL' ? realTotal : virtTotal) * (bot.allocation_ratio || 0.33));

      db.prepare('UPDATE bots SET trade_mode = ?, allocated_capital = ?, last_status_msg = ?, updated_at = ? WHERE bot_id = ?').run(
        nextMode,
        nextAllocatedCap,
        `모드 변경: ${nextMode === 'REAL' ? '💰 실전매매' : '🧪 가상매매'}`,
        nowIso,
        botId
      );
      return { success: true, newMode: nextMode, message: `[${bot.name}] 모드가 ${nextMode}로 전환되었습니다.` };
    }

    if (action === 'RESET_VIRTUAL') {
      const virtBudgetRow = db.prepare("SELECT value FROM system_settings WHERE key = 'virtual_total_budget'").get();
      const virtTotal = virtBudgetRow ? parseInt(virtBudgetRow.value, 10) : 30000000;
      const capital = seedCapital || Math.floor(virtTotal * (bot.allocation_ratio || 0.33)) || 10000000;
      virtualEngine.resetVirtualBalance(botId, capital);
      return {
        success: true,
        message: `[${bot.nickname || bot.name}] 가상 계좌 및 누적 거래내역이 완전히 삭제되었습니다. (초기 자본: ${capital.toLocaleString()}원)`,
      };
    }

    throw new Error('알 수 없는 액션입니다.');
  }

  /**
   * [Antigravity-Comment]
   * 봇 별명/배분/손익절/거래대금/설정 JSON 중 전달된 필드만 `COALESCE`로 선택적 갱신합니다.
   *
   * @param {string} botId 봇 ID
   * @param {Object} body 부분 업데이트 페이로드
   * @returns {{ success: boolean, message: string }}
   */
  static updateBot(botId, body = {}) {
    const db = getDb();
    const existing = db.prepare('SELECT * FROM bots WHERE bot_id = ?').get(botId);
    if (!existing) {
      throw new Error(`존재하지 않는 봇입니다: ${botId}`);
    }

    // TP/SL 범위 검증 (updateBotStrategyConfig와 동일 기준 적용)
    let nextTp = existing.take_profit_pct;
    if (body.take_profit_pct !== undefined && body.take_profit_pct !== null) {
      nextTp = Number(body.take_profit_pct);
      if (!Number.isFinite(nextTp) || nextTp <= 0.3 || nextTp > 50) {
        throw new Error('목표 익절률(take_profit_pct)은 +0.3% ~ +50.0% 사이여야 합니다.');
      }
      nextTp = Number(nextTp.toFixed(2));
    }

    let nextSl = existing.stop_loss_pct;
    if (body.stop_loss_pct !== undefined && body.stop_loss_pct !== null) {
      const rawSl = Number(body.stop_loss_pct);
      if (!Number.isFinite(rawSl)) {
        throw new Error('손절 제한선(stop_loss_pct)이 유효한 숫자가 아닙니다.');
      }
      nextSl = rawSl > 0 ? -Math.abs(rawSl) : rawSl;
      if (nextSl >= -0.2 || nextSl < -30) {
        throw new Error('손절 제한선(stop_loss_pct)은 -0.2% ~ -30.0% 사이여야 합니다.');
      }
      nextSl = Number(nextSl.toFixed(2));
    }

    let nextConfigJson = existing.config_json;
    if (body.config_json !== undefined && body.config_json !== null) {
      let currentCfg = {};
      try { currentCfg = JSON.parse(existing.config_json || '{}'); } catch (_) {}
      let incomingCfg = {};
      if (typeof body.config_json === 'string') {
        try { incomingCfg = JSON.parse(body.config_json); } catch (_) {
          throw new Error('config_json은 올바른 JSON 형식이어야 합니다.');
        }
      } else if (typeof body.config_json === 'object') {
        incomingCfg = body.config_json;
      }
      const preset = DEFAULT_BOT_PRESETS[botId];
      const allowedKeys = preset?.config_json ? new Set([...Object.keys(preset.config_json), ...controlKeys, 'markets', 'min_volume_krw', 'min_entry_score']) : null;
      if (allowedKeys) validateControls(incomingCfg, allowedKeys);
      const merged = { ...currentCfg };
      for (const [k, v] of Object.entries(incomingCfg)) {
        if (allowedKeys && !allowedKeys.has(k)) {
          throw new Error(`봇(${botId})에서 허용되지 않은 config_json 키입니다: ${k}`);
        }
        const numVal = Number(v);
        merged[k] = Number.isNaN(numVal) ? v : numVal;
      }
      nextConfigJson = JSON.stringify(merged);
    }

    const nowIso = new Date().toISOString();
    db.prepare(`
      UPDATE bots
      SET nickname = COALESCE(?, nickname),
          allocation_ratio = COALESCE(?, allocation_ratio),
          allocated_capital = COALESCE(?, allocated_capital),
          stop_loss_pct = ?,
          take_profit_pct = ?,
          min_volume_krw = COALESCE(?, min_volume_krw),
          config_json = ?,
          updated_at = ?
      WHERE bot_id = ?
    `).run(
      body.nickname ?? null,
      body.allocation_ratio ?? null,
      body.allocated_capital ?? null,
      nextSl,
      nextTp,
      body.min_volume_krw ?? null,
      nextConfigJson,
      nowIso,
      botId
    );

    return { success: true, message: '봇 파라미터가 갱신되었습니다.' };
  }

  /**
   * [Antigravity-Comment]
   * `updateBotStrategyConfig`를 호출하는 정적 래퍼 메서드입니다.
   * @param {string} botId 봇 ID
   * @param {Object} payload 전략 설정 페이로드
   * @returns {Array<Object>} 갱신된 전체 봇 목록
   */
  static updateStrategyConfig(botId, payload) {
    return updateBotStrategyConfig(botId, payload);
  }

  /**
   * [Antigravity-Comment]
   * `resetBotStrategyConfig`를 호출하는 정적 래퍼 메서드입니다.
   * @param {string} [targetBotId='ALL'] 복원 대상 봇 ID 또는 `'ALL'`
   * @returns {Array<Object>} 복원된 전체 봇 목록
   */
  static resetStrategyConfig(targetBotId = 'ALL') {
    return resetBotStrategyConfig(targetBotId);
  }

  /**
   * [Antigravity-Comment]
   * 실전 담당 봇(is_real_selected = 1)들의 가용 현금(real_available_krw) 및 미선택 봇 청산 상태를 최신화합니다.
   * 탈락 봇의 미청산 포지션이 Phase B-1에서 청산될 때마다 호출되어 회수된 원금을 활성 실전 봇에 즉시 편입합니다.
   * - 실계좌 현금 잔고(`tossBal`)가 있으면 `syncDynamicRealBudget`로 즉시 동적 재분배를 위임합니다.
   *
   * @param {Object} [db=getDb()] SQLite DB 인스턴스
   * @param {Object|null} [tossBal=null] 토스 잔고 객체 (선택)
   * @returns {{totalBudget: number, selectedCount: number, deselectedLockedBudget: number, stickinessBots?: Array<Object>}|null}
   */
  static syncActiveRealBotsAvailableKrw(db = getDb(), tossBal = null) {
    if (!db) return null;
    const nowIso = new Date().toISOString();

    if (tossBal && !tossBal.isMock && (tossBal.availableCash !== undefined || tossBal.availableUsd !== undefined)) {
      const dynamicBudget = this.syncDynamicRealBudget(db, tossBal);
      const selectedCount = db.prepare('SELECT COUNT(*) AS cnt FROM bots WHERE is_real_selected = 1').get()?.cnt || 0;
      return { totalBudget: dynamicBudget, selectedCount: Number(selectedCount), deselectedLockedBudget: 0 };
    }

    const { deselectedLockedBudget, stickinessBots } = reconcileDeselectedStickiness(db, nowIso, false);
    const budgetRow = db.prepare("SELECT value FROM system_settings WHERE key = 'real_total_budget'").get();
    const realTotalBudget = budgetRow ? Number(budgetRow.value) : 10000000;
    const distributableBudget = Math.max(0, realTotalBudget - deselectedLockedBudget);

    const selectedBots = db.prepare(`
      SELECT bot_id, real_allocation_ratio FROM bots WHERE is_real_selected = 1 ORDER BY bot_id ASC
    `).all();

    for (const b of selectedBots) {
      const ratio = Number(b.real_allocation_ratio || 0);
      const allocatedCap = Math.floor(distributableBudget * (ratio / 100));
      const { availKrw } = computeRealBotCompoundAvailable(db, b.bot_id, allocatedCap);

      db.prepare(`
        UPDATE bots
        SET real_allocated_capital = ?,
            real_available_krw = ?,
            allocated_capital = ?,
            allocation_ratio = ?,
            updated_at = ?
        WHERE bot_id = ?
      `).run(allocatedCap, availKrw, allocatedCap, ratio / 100, nowIso, b.bot_id);
    }

    return {
      totalBudget: distributableBudget,
      selectedCount: selectedBots.length,
      deselectedLockedBudget,
      stickinessBots,
    };
  }

  /**
   * [Antigravity-Comment]
   * 3대 전략군(BREAKOUT / TREND / REVERSION)별 최근 7일 시가평가 복합점수 1위 봇을 선출하여 실전 담당 봇으로 무중단 로테이션합니다.
   * - 기존 실전 담당 봇 중 1개라도 가동 중(is_real_running=1)이면 신규 3대 봇 모두 is_real_running=1 자동 승계
   * - 탈락 봇의 OPEN 실전 포지션은 강제 청산/이관하지 않고 원 소유 봇 책임 청산 상태 유지(Position Stickiness)
   * - 주간 수익률 <= -1.0% 또는 표본 부족 군은 비중 축소(15.0), >= +2.0% 군은 비중 상향(40.0), 나머지 33.3 -> 100.0% 정확 정규화
   * - 로테이션 이력과 상세 요약을 `system_settings`(`last_weekly_rotation_date`, `last_weekly_rotation_summary`)에 기록합니다.
   *
   * @param {Array<Object>|Object} [liveQuotes=[]] 실시간 시세 배열 또는 옵션 객체(오버로드 지원)
   * @param {Object|string} [options={}] 옵션 객체(`db`, `trigger`, `nowDate`, `tossBal`, `skipTossSync`, `forceRunning`) 또는 트리거 문자열
   * @returns {Promise<Object>} 로테이션 요약 정보 및 갱신된 `bots` 목록
   */
  static async rotateWeeklyTopBotsByFamily(liveQuotes = [], options = {}) {
    // [Antigravity-Comment] 첫 번째 인자에 옵션 객체만 전달된 호출 형태도 허용하도록 인자 정규화
    const opts = (!Array.isArray(liveQuotes) && liveQuotes && typeof liveQuotes === 'object')
      ? liveQuotes
      : (options || {});
    const quotes = Array.isArray(liveQuotes) ? liveQuotes : (opts.liveQuotes || []);
    const db = opts.db || getDb();
    if (!db) throw new Error('DB 인스턴스를 찾을 수 없습니다.');

    const trigger = typeof options === 'string' ? options : (opts.trigger || 'MANUAL');
    const nowDate = opts.nowDate instanceof Date ? opts.nowDate : new Date();
    const nowIso = nowDate.toISOString();
    const rotatedDateKst = formatKstDate(nowDate);

    let resolvedTossBal = opts.tossBal || null;
    if (!resolvedTossBal && !opts.skipTossSync) {
      try {
        const bal = await tossClient.getAccountBalance();
        if (bal && !bal.isMock) {
          resolvedTossBal = bal;
        }
      } catch (_) {}
    }

    // 0. 실계좌 예수금(또는 총예산) 기준 이번 주 선출 봇 개수 자동 산출 (20만 미만: 1개, 20만~150만 미만: 2개, 150만 이상: 3개)
    const isLiveBrokerBalPre = isLiveVerifiedCashBalance(resolvedTossBal);
    let balanceBasisKrw = 0;
    if (isLiveBrokerBalPre) {
      const availKrw = Number(resolvedTossBal.availableCash || 0);
      const availUsd = Number(resolvedTossBal.availableUsd || 0);
      const usdRate = Number(resolvedTossBal.usdRate || 1345);
      const availUsdKrw = resolvedTossBal.availableUsd !== undefined && resolvedTossBal.availableUsd !== null
        ? Math.floor(availUsd * usdRate)
        : Number(resolvedTossBal.availableUsdKrw || 0);
      const liveCashSum = Math.max(0, availKrw + availUsdKrw);
      const totalAssetAmt = Number(resolvedTossBal.totalAssetAmount || 0);
      balanceBasisKrw = totalAssetAmt > 0 ? Math.max(totalAssetAmt, liveCashSum) : liveCashSum;
    } else {
      const preBudgetRow = db.prepare("SELECT value FROM system_settings WHERE key = 'real_total_budget'").get();
      balanceBasisKrw = preBudgetRow ? Number(preBudgetRow.value) : 10000000;
    }
    const targetBotCount = Number.isFinite(Number(opts.targetBotCount))
      ? Math.max(1, Math.min(STRATEGY_FAMILIES.length, Math.round(Number(opts.targetBotCount))))
      : resolveWeeklyBotCountByBalance(balanceBasisKrw);

    // 1. 11대 봇 7일 시가 평가 성과 산출 및 전략군별 1위 선출
    const evaluatedBots = this.getAllBotsWithArenaMetrics(quotes, db);
    const qualified = trigger === 'AUTO_MONDAY_0830' ? qualifiedBots(db, nowDate.getTime()) : null;
    const winners = [];
    for (const family of STRATEGY_FAMILIES) {
      const candidates = evaluatedBots
        .filter((b) => b.strategy_family === family && (!qualified || (qualified.has(b.bot_id) && b.weekly_return_pct > 0)))
        .sort((a, b) => (
          (qualified ? qualified.get(b.bot_id) - qualified.get(a.bot_id) : 0) ||
          Number(b.weekly_composite_score || 0) - Number(a.weekly_composite_score || 0) ||
          Number(b.weekly_return_pct || 0) - Number(a.weekly_return_pct || 0) ||
          Number(b.virtual_return_pct || 0) - Number(a.virtual_return_pct || 0) ||
          String(a.bot_id).localeCompare(String(b.bot_id))
        ));
      if (candidates.length > 0) {
        winners.push(candidates[0]);
      }
    }

    // 목표 봇 수(targetBotCount)만큼 적격 전략군 후보를 확보하지 못한 경우 기존 실전 배정을 유지한다.
    if (qualified && winners.length < targetBotCount) {
      db.prepare(`INSERT INTO system_settings (key,value,updated_at) VALUES ('last_weekly_rotation_date',?,?)
        ON CONFLICT (key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`).run(rotatedDateKst, nowIso);
      return { success: true, skippedNoQualifiedWinner: true, reason: 'INSUFFICIENT_CURRENT_VERSION_RESULTS',
        targetBotCount, balanceBasisKrw,
        selectedBots: [], date: rotatedDateKst, message: `현 버전에서 목표 봇 수(${targetBotCount}개)만큼 적격 전략군 후보를 확보하지 못해 기존 실전 배정 유지` };
    }
    if (winners.length === 0) {
      throw new Error('전략군별 주간 1위 후보 봇이 존재하지 않습니다.');
    }

    // 전략군별 1위 후보 중 종합 성과 상위 targetBotCount개 선출
    const rankedWinners = [...winners].sort((a, b) => (
      (qualified ? qualified.get(b.bot_id) - qualified.get(a.bot_id) : 0) ||
      Number(b.weekly_composite_score || 0) - Number(a.weekly_composite_score || 0) ||
      Number(b.weekly_return_pct || 0) - Number(a.weekly_return_pct || 0) ||
      Number(b.virtual_return_pct || 0) - Number(a.virtual_return_pct || 0) ||
      String(a.bot_id).localeCompare(String(b.bot_id))
    ));
    const selectedWinners = rankedWinners.slice(0, targetBotCount);

    // 주간 로테이션 하한: 전원 주간수익률 음수이거나 (자동 로테이션 시) 전원 거래 0건·수익률<=0이면 선출 없음(현금 보유)
    const allNegative = selectedWinners.every((b) => Number(b.weekly_return_pct || 0) < 0);
    const allZeroTrades = opts.trigger === 'AUTO_MONDAY_0830' && selectedWinners.every(
      (b) => (Number(b.weekly_trade_count || 0) + Number(b.virtual_open_count || 0)) === 0 && Number(b.weekly_return_pct || 0) <= 0
    );
    if (allNegative || allZeroTrades) {
      execInTx(db, () => {
        db.prepare('UPDATE bots SET is_real_selected = 0, is_real_running = 0, updated_at = ?').run(nowIso);
        db.prepare(`
          INSERT INTO system_settings (key, value, updated_at)
          VALUES ('last_weekly_rotation_date', ?, ?)
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
        `).run(rotatedDateKst, nowIso);
      });
      return {
        success: true,
        skippedNoQualifiedWinner: true,
        reason: allNegative ? 'ALL_WINNERS_NEGATIVE_RETURN' : 'ALL_WINNERS_ZERO_TRADES',
        targetBotCount,
        balanceBasisKrw,
        date: rotatedDateKst,
        selectedBots: [],
        message: '전략군별 1위 봇 전원 성과 하한 미달로 이번 주 실전 선출 없음(현금 관망) 처리되었습니다.',
      };
    }

    // 2. 성과 기반 가중치 산정 (Floor 필터: 주간 수익률 <= -1.0% 또는 표본 부족 시 15.0 축소, 우수 >= +2.0%: 40.0, 기본: 33.3) -> 정확히 100.0% 정규화
    const weighted = selectedWinners.map((bot) => {
      const wRet = Number(bot.weekly_return_pct || 0);
      const wTrades = Number(bot.weekly_trade_count || 0) + Number(bot.virtual_open_count || 0);
      let rawWeight = 33.3;
      if (wRet <= -1.0) rawWeight = 15.0;
      else if (wRet >= 2.0) rawWeight = 40.0;
      else if (wTrades === 0 && wRet <= 0) rawWeight = 15.0;
      return { bot, rawWeight, finalRatio: 0 };
    });

    // [Antigravity-Comment] 소수 첫째 자리 반올림 오차(예: 99.9% 또는 100.1%)는 첫 번째 선출 봇 비율에 보정해 정확히 100.0% 유지
    const rawSum = weighted.reduce((sum, item) => sum + item.rawWeight, 0);
    weighted.forEach((item) => {
      item.finalRatio = rawSum > 0 ? Number(((item.rawWeight / rawSum) * 100).toFixed(1)) : 33.3;
    });
    const normSum = weighted.reduce((sum, item) => sum + item.finalRatio, 0);
    const diff = Number((100.0 - normSum).toFixed(1));
    if (weighted.length > 0 && Math.abs(diff) > 0) {
      weighted[0].finalRatio = Number((weighted[0].finalRatio + diff).toFixed(1));
    }

    // 3. 기존 실전 가동 상태(is_real_running) 스냅샷 및 승계 판정
    const prevSelectedRows = db.prepare(`
      SELECT bot_id, name, nickname, is_real_running
      FROM bots WHERE is_real_selected = 1 ORDER BY bot_id ASC
    `).all();
    const previousSelectedIds = prevSelectedRows.map((b) => b.bot_id);
    const hadAnyRunningRealBot = prevSelectedRows.some((b) => Number(b.is_real_running) === 1);
    const targetRunningFlag = opts.forceRunning !== undefined
      ? (opts.forceRunning ? 1 : 0)
      : (hadAnyRunningRealBot ? 1 : 0);

    const winnerIds = weighted.map((item) => item.bot.bot_id);
    const placeholders = winnerIds.map(() => '?').join(', ');

    let rotationResult = null;
    execInTx(db, () => {
      // 3-1. 선택 해제 / 선택 확정 마킹 (bot_positions는 Position Stickiness 원칙으로 절대 수정하지 않음)
      db.prepare(`UPDATE bots SET is_real_selected = 0, is_real_running = 0 WHERE bot_id NOT IN (${placeholders})`).run(...winnerIds);
      db.prepare(`UPDATE bots SET is_real_selected = 1 WHERE bot_id IN (${placeholders})`).run(...winnerIds);

      // 3-2. 탈락 봇 미청산 포지션 보호 상태 부여 & 청산 완료 봇 초기화
      const { deselectedLockedBudget, stickinessBots } = reconcileDeselectedStickiness(db, nowIso, true);

      // 3-3. 실전 배분 원금 산출 (실계좌 동적 예산 또는 정적 총예산 - 탈락 봇 점유 원금)
      let dynamicBudget = 0;
      let liveTotalCash = 0;
      const isLiveBrokerBal = isLiveVerifiedCashBalance(resolvedTossBal);
      if (isLiveBrokerBal) {
        const availableCash = Number(resolvedTossBal.availableCash || 0);
        const availableUsd = Number(resolvedTossBal.availableUsd || 0);
        const usdRate = Number(resolvedTossBal.usdRate || 1345);
        const availableUsdKrw = resolvedTossBal.availableUsd !== undefined && resolvedTossBal.availableUsd !== null
          ? Math.floor(availableUsd * usdRate)
          : Number(resolvedTossBal.availableUsdKrw || 0);
        liveTotalCash = Math.max(0, availableCash + availableUsdKrw);
        const totalAssetAmount = Number(resolvedTossBal.totalAssetAmount || 0);
        const baseAssetForBudget = totalAssetAmount > 0 ? Math.max(totalAssetAmount, liveTotalCash) : liveTotalCash;
        dynamicBudget = Math.floor(baseAssetForBudget * 0.90);
        db.prepare(`
          INSERT INTO system_settings (key, value, updated_at)
          VALUES ('real_total_budget', ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
        `).run(String(dynamicBudget), nowIso);
      }

      const settingRow = db.prepare("SELECT value FROM system_settings WHERE key = 'real_total_budget'").get();
      const realTotalBudget = dynamicBudget > 0 ? dynamicBudget : (settingRow ? Number(settingRow.value) : 10000000);
      const distributableBudget = dynamicBudget > 0
        ? realTotalBudget
        : Math.max(0, realTotalBudget - deselectedLockedBudget);

      // 3-4. 선출 3대 전략군 1위 봇 예산/복리 가용현금/가동 승계 반영
      const summaryWinners = [];
      for (const item of weighted) {
        const { bot, finalRatio } = item;
        const allocatedCap = Math.floor(distributableBudget * (finalRatio / 100));
        const { rProfit, openAmt, availKrw: compoundAvail } = computeRealBotCompoundAvailable(db, bot.bot_id, allocatedCap);
        const isUnverifiedLive = Boolean(resolvedTossBal && !resolvedTossBal.isMock && !isLiveBrokerBal);
        const availKrw = isLiveBrokerBal
          ? Math.max(0, Math.min(Math.max(0, allocatedCap - openAmt), Math.floor(liveTotalCash * (finalRatio / 100))))
          : (isUnverifiedLive ? Math.max(0, allocatedCap - openAmt) : compoundAvail);
        const statusMsg = targetRunningFlag === 1
          ? `주간 ${bot.strategy_family} 1위 선출 (가동 승계, 비중 ${finalRatio}%)`
          : `주간 ${bot.strategy_family} 1위 선출 (대기 중, 비중 ${finalRatio}%)`;

        db.prepare(`
          UPDATE bots
          SET is_real_selected = 1,
              is_real_running = ?,
              trade_mode = 'REAL',
              real_allocation_ratio = ?,
              real_allocated_capital = ?,
              real_available_krw = ?,
              allocated_capital = ?,
              allocation_ratio = ?,
              real_status_msg = ?,
              last_status_msg = ?,
              updated_at = ?
          WHERE bot_id = ?
        `).run(
          targetRunningFlag,
          finalRatio,
          allocatedCap,
          availKrw,
          allocatedCap,
          finalRatio / 100,
          statusMsg,
          statusMsg,
          nowIso,
          bot.bot_id
        );

        summaryWinners.push({
          bot_id: bot.bot_id,
          name: bot.name,
          nickname: bot.nickname,
          strategy_family: bot.strategy_family,
          weekly_return_pct: bot.weekly_return_pct,
          weekly_profit_krw: bot.weekly_profit_krw,
          weekly_win_rate: bot.weekly_win_rate,
          weekly_trade_count: bot.weekly_trade_count,
          weekly_composite_score: bot.weekly_composite_score,
          ratio: finalRatio,
          allocated_capital: allocatedCap,
          available_krw: availKrw,
          realized_profit_krw: rProfit,
          open_amount_krw: openAmt,
        });
      }

      const summaryObj = {
        rotatedAt: nowIso,
        rotatedDateKst,
        trigger,
        inheritedRunning: targetRunningFlag === 1,
        targetBotCount,
        balanceBasisKrw,
        totalBudget: distributableBudget,
        deselectedLockedBudget,
        stickinessCount: stickinessBots.length,
        stickinessBots,
        previousSelectedIds,
        winners: summaryWinners,
      };

      const upsertSetting = db.prepare(`
        INSERT INTO system_settings (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
      `);
      upsertSetting.run('last_weekly_rotation_date', rotatedDateKst, nowIso);
      upsertSetting.run('last_weekly_rotation_summary', JSON.stringify(summaryObj), nowIso);

      rotationResult = {
        success: true,
        ...summaryObj,
      };
    });

    const refreshedBots = this.getAllBotsWithArenaMetrics(quotes, db);
    dashboardEventBus.publish('bots_updated', { action: 'weekly_rotation', trigger: options?.trigger || 'MANUAL' });
    return {
      ...rotationResult,
      bots: refreshedBots,
    };
  }

  /**
   * [Antigravity-Comment]
   * 주간 자동 로테이션 활성화 여부, 마지막 로테이션 일자 및 요약 리포트를 조회합니다.
   *
   * @param {Object} [db=getDb()] SQLite DB 인스턴스
   * @returns {{ enabled: boolean, lastRotationDate: string, lastSummary: Object|null, nextScheduledKst: string }}
   */
  static getWeeklyRotationStatus(db = getDb()) {
    if (!db) {
      return {
        enabled: true,
        lastRotationDate: '',
        lastSummary: null,
        nextScheduledKst: '매주 월요일 08:30 KST',
      };
    }

    const rows = db.prepare(`
      SELECT key, value FROM system_settings
      WHERE key IN ('weekly_auto_rotation_enabled', 'last_weekly_rotation_date', 'last_weekly_rotation_summary')
    `).all();
    const map = new Map(rows.map((r) => [r.key, r.value]));

    let parsedSummary = null;
    const rawSummary = map.get('last_weekly_rotation_summary');
    if (rawSummary && rawSummary !== '{}') {
      try {
        const obj = JSON.parse(rawSummary);
        if (obj && Object.keys(obj).length > 0) parsedSummary = obj;
      } catch (_) {}
    }

    const enabledStr = map.get('weekly_auto_rotation_enabled');
    return {
      enabled: enabledStr === undefined ? true : enabledStr === 'true',
      lastRotationDate: map.get('last_weekly_rotation_date') || '',
      lastSummary: parsedSummary,
      nextScheduledKst: '매주 월요일 08:30 KST',
    };
  }

  /**
   * [Antigravity-Comment]
   * 매주 월요일 08:30 KST 주간 자동 로테이션의 ON/OFF 설정을 저장하고 최신 상태 객체를 반환합니다.
   *
   * @param {boolean|string|number} enabled 활성화 여부
   * @param {Object} [db=getDb()] SQLite DB 인스턴스
   * @returns {Object} 갱신된 `getWeeklyRotationStatus` 결과
   */
  static setWeeklyRotationEnabled(enabled, db = getDb()) {
    if (!db) throw new Error('DB 인스턴스를 찾을 수 없습니다.');
    const normalized = enabled === true || enabled === 'true' || enabled === 1 ? 'true' : 'false';
    const nowIso = new Date().toISOString();
    db.prepare(`
      INSERT INTO system_settings (key, value, updated_at)
      VALUES ('weekly_auto_rotation_enabled', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
    `).run(normalized, nowIso);
    return this.getWeeklyRotationStatus(db);
  }
}

// [Antigravity-Comment] 외부 스케줄러/컨트롤러에서 함수형 import로 직접 호출할 수 있도록 정적 메서드 래퍼 export
export const getAllBotsWithArenaMetrics = (dbOverrideOrQuotes = null, maybeDb = null) =>
  BotService.getAllBotsWithArenaMetrics(dbOverrideOrQuotes, maybeDb);

export const syncActiveRealBotsAvailableKrw = (db = getDb(), tossBal = null) =>
  BotService.syncActiveRealBotsAvailableKrw(db, tossBal);

export const rotateWeeklyTopBotsByFamily = (liveQuotes = [], options = {}) =>
  BotService.rotateWeeklyTopBotsByFamily(liveQuotes, options);

export const getWeeklyRotationStatus = (db = getDb()) =>
  BotService.getWeeklyRotationStatus(db);

export const setWeeklyRotationEnabled = (enabled, db = getDb()) =>
  BotService.setWeeklyRotationEnabled(enabled, db);
