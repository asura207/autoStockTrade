/**
 * [Antigravity-Comment]
 * 파일명: backend/common/notification_service.mjs
 *
 * [전체 역할]
 * - 실전 매매 체결, AI 서킷 브레이커 발동/복구, 글로벌 킬스위치, Pre-Trade Risk Guard 및
 *   운영 Watchdog 장애 경보를 텔레그램(Telegram Bot API)과 디스코드(Discord Webhook)로 실시간 전송하는 알림 서비스입니다.
 * - 모든 알림 발송은 Fire-and-Forget(`.catch(() => {})`)으로 처리되어 외부 웹훅 장애가 매매/주문 파이프라인을 절대 중단시키지 않습니다.
 *
 * [아키텍처 내 위치 및 외부 연동]
 * - `backend/db/index.mjs`의 `getDb()`를 통해 `system_settings` 테이블에서 동적 웹훅 설정을 폴백 조회합니다.
 * - 매매 엔진, 리스크 가드, LLM 서킷 브레이커, Watchdog 스크립트 등에서 정적 메서드(`NotificationService.notify*`)로 호출합니다.
 */

import { getDb } from '../db/index.mjs';

// [Antigravity-Comment] .env 템플릿 등에 남아있는 플레이스홀더 문자열(your_..., sample_..., <...>)을 미설정 값으로 걸러내기 위한 정규식
const PLACEHOLDER_VALUE_RE = /^(?:your[_-].+|sample[_-].+|example[_-].+|placeholder.*|<.+>)$/i;

/**
 * [Antigravity-Comment]
 * 웹훅 토큰/URL 문자열을 trim하고 플레이스홀더 패턴과 일치하면 빈 문자열로 치환합니다.
 * 잘못된 기본 템플릿 값으로 불필요한 외부 API 요청이 발생하는 것을 방지합니다.
 *
 * @param {*} val - 검사할 설정값
 * @returns {string} 정제된 설정값 또는 무효 시 빈 문자열
 */
function sanitizeWebhookValue(val) {
  const trimmed = String(val || '').trim();
  if (!trimmed || PLACEHOLDER_VALUE_RE.test(trimmed)) return '';
  return trimmed;
}

/**
 * [Antigravity-Comment]
 * 텔레그램 `parse_mode: 'HTML'` 전송 시 종목명·사유 등에 포함된 `&`, `<`, `>` 기호로 인해
 * HTML 파싱 에러(HTTP 400)가 발생하지 않도록 특수문자를 엔티티로 이스케이프합니다.
 *
 * @param {*} val - 이스케이프할 문자열
 * @returns {string} HTML-safe 문자열
 */
function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * [Antigravity-Comment]
 * 자동화 테스트 실행 중 실제 텔레그램/디스코드 채널로 테스트 알림이 오발송되는 것을 차단합니다.
 * 단, 테스트 목적으로 명시적으로 `ALLOW_TEST_WEBHOOKS=1`이 설정된 경우는 허용합니다.
 *
 * @returns {boolean} 테스트 환경 차단 대상이면 true
 */
function isTestEnvironmentBlocked() {
  if (process.env.ALLOW_TEST_WEBHOOKS === '1') return false;
  if (process.env.AUTOSTOCK_TEST_MODE === '1') return true;
  if (process.env.NODE_TEST_CONTEXT) return true;
  if (process.env.SQLITE_DB_PATH === ':memory:') return true;
  if (Array.isArray(process.execArgv) && process.execArgv.some((arg) => arg === '--test' || arg.startsWith('--test-'))) {
    return true;
  }
  return false;
}

/**
 * [Antigravity-Comment]
 * 텔레그램/디스코드 채널 설정 로드, 전송, 메시지 포맷팅 및 경보 디바운싱을 제공하는 정적 서비스 클래스입니다.
 */
export class NotificationService {
  /**
   * [Antigravity-Comment]
   * 텔레그램 봇 토큰/채팅 ID 및 디스코드 웹훅 URL을 조회합니다.
   * 1순위로 환경변수(`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `DISCORD_WEBHOOK_URL`)를 확인하고,
   * 비어 있는 항목에 한해 SQLite `system_settings` 테이블에서 보충 조회합니다.
   *
   * @param {object} [options] - 조회 대상 채널 플래그
   * @param {boolean} [options.includeTelegram=true] - 텔레그램 설정 조회 여부
   * @param {boolean} [options.includeDiscord=true] - 디스코드 설정 조회 여부
   * @returns {{ tgToken: string, tgChatId: string, discordUrl: string }} 정제된 웹훅 설정 객체
   */
  static getWebhookConfig({ includeTelegram = true, includeDiscord = true } = {}) {
    let tgToken = sanitizeWebhookValue(process.env.TELEGRAM_BOT_TOKEN);
    let tgChatId = sanitizeWebhookValue(process.env.TELEGRAM_CHAT_ID);
    let discordUrl = sanitizeWebhookValue(process.env.DISCORD_WEBHOOK_URL);

    const needDb = (includeTelegram && (!tgToken || !tgChatId)) || (includeDiscord && !discordUrl);
    if (needDb) {
      try {
        const db = getDb();
        if (db) {
          if (includeTelegram && !tgToken) {
            const row = db.prepare("SELECT value FROM system_settings WHERE key = 'telegram_bot_token'").get();
            if (row && row.value) tgToken = sanitizeWebhookValue(row.value);
          }
          if (includeTelegram && !tgChatId) {
            const row = db.prepare("SELECT value FROM system_settings WHERE key = 'telegram_chat_id'").get();
            if (row && row.value) tgChatId = sanitizeWebhookValue(row.value);
          }
          if (includeDiscord && !discordUrl) {
            const row = db.prepare("SELECT value FROM system_settings WHERE key = 'discord_webhook_url'").get();
            if (row && row.value) discordUrl = sanitizeWebhookValue(row.value);
          }
        }
      } catch (e) {}
    }

    return { tgToken, tgChatId, discordUrl };
  }

  /**
   * [Antigravity-Comment]
   * 텔레그램 Bot API(`sendMessage`)로 HTML 포맷 메시지를 전송합니다.
   * 네트워크 일시 장애에 대비해 8초 타임아웃으로 최대 2회 시도하며, HTTP 4xx/5xx 응답 시에는 재시도 없이 경고 로그만 남깁니다.
   *
   * @param {string} message - HTML 태그를 포함한 텔레그램 메시지 본문
   * @returns {Promise<boolean>} 발송 성공 시 true, 차단/미설정/실패 시 false
   */
  static async sendTelegram(message) {
    if (isTestEnvironmentBlocked()) {
      return false;
    }
    const { tgToken, tgChatId } = this.getWebhookConfig({ includeTelegram: true, includeDiscord: false });
    if (!tgToken || !tgChatId) return false;

    const url = `https://api.telegram.org/bot${tgToken}/sendMessage`;
    const payload = JSON.stringify({
      chat_id: tgChatId,
      text: message,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: payload,
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) {
          let detail = `HTTP ${res.status}`;
          try {
            const errJson = await res.json();
            if (errJson?.description) detail = `HTTP ${res.status}: ${errJson.description}`;
          } catch (_) {}
          console.warn('[NotificationService] 텔레그램 API 응답 오류:', detail);
          return false;
        }
        return true;
      } catch (err) {
        if (attempt < 2) continue;
        const causeCode = err?.cause?.code ? ` (${err.cause.code})` : '';
        console.warn('[NotificationService] 텔레그램 전송 실패:', `${err.message}${causeCode}`);
        return false;
      }
    }
    return false;
  }

  /**
   * [Antigravity-Comment]
   * 디스코드 웹훅 엔드포인트로 일반 텍스트/마크다운 메시지를 전송합니다(타임아웃 5초).
   *
   * @param {string} content - 디스코드 메시지 본문
   * @returns {Promise<boolean>} 발송 성공 시 true, 차단/미설정/실패 시 false
   */
  static async sendDiscord(content) {
    if (isTestEnvironmentBlocked()) {
      return false;
    }
    const { discordUrl } = this.getWebhookConfig({ includeTelegram: false, includeDiscord: true });
    if (!discordUrl) return false;

    try {
      const res = await fetch(discordUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content }),
        signal: AbortSignal.timeout(5000),
      });
      return res.ok;
    } catch (err) {
      console.warn('[NotificationService] 디스코드 전송 실패:', err.message);
      return false;
    }
  }

  /**
   * [Antigravity-Comment]
   * 설정된 모든 채널(텔레그램 + 디스코드)로 동시에 알림을 병렬 발송합니다.
   * 디스코드용 평문(`rawMarkdown`)이 생략되면 텔레그램 HTML 본문에서 태그를 제거해 자동 생성합니다.
   *
   * @param {string} messageText - 텔레그램용 HTML 메시지
   * @param {string|null} [rawMarkdown=null] - 디스코드용 평문/마크다운 메시지
   * @returns {Promise<PromiseSettledResult<boolean>[]>} 각 채널 발송 결과 배열
   */
  static async broadcast(messageText, rawMarkdown = null) {
    const promises = [];
    promises.push(this.sendTelegram(messageText));
    promises.push(this.sendDiscord(rawMarkdown || messageText.replace(/<[^>]*>/g, '')));
    return Promise.allSettled(promises);
  }

  /**
   * [Antigravity-Comment]
   * 4.3 실전 매매 체결 알림(매수/매도)을 비동기 Fire-and-Forget 방식으로 발송합니다.
   * 호출처별 필드명 차이(`side`/`action`, `stockName`/`name`, `stockCode`/`symbol`, `amount`/`totalAmount`)를 정규화합니다.
   * 매도 체결이며 실현손익(`profitKrw`)이 전달된 경우 손익 금액과 수익률(%) 라인을 추가로 포함합니다.
   *
   * @param {object} params - 체결 알림 페이로드
   */
  static notifyRealTrade({
    botName,
    botNickname,
    side, // 'BUY' | 'SELL'
    action,
    stockName,
    name,
    stockCode,
    symbol,
    price,
    qty,
    amount,
    totalAmount,
    currency = 'KRW',
    reason = '',
    orderId = '',
    profitKrw = null,
    profitPct = null,
  }) {
    const resolvedSide = String(side || action || 'BUY').toUpperCase();
    const isBuy = resolvedSide === 'BUY';
    const resolvedStockName = stockName || name || stockCode || symbol || '종목';
    const resolvedStockCode = stockCode || symbol || '-';
    const resolvedAmount = amount !== undefined ? amount : (totalAmount !== undefined ? totalAmount : (Number(price || 0) * Number(qty || 0)));
    const usd = currency === 'USD';
    const formatMoney = (value, digits) => value == null || !Number.isFinite(Number(value))
      ? '미확인' : Number(value).toLocaleString('ko-KR', { maximumFractionDigits: digits }) + (usd ? '달러' : '원');
    const priceText = formatMoney(price, usd ? 6 : 3);
    const amountText = formatMoney(resolvedAmount, usd ? 2 : 0);
    const sideEmoji = isBuy ? '🟢 [실전 매수 체결]' : '🔴 [실전 매도 청산]';
    const nowKst = new Intl.DateTimeFormat('ko-KR', {
      timeZone: 'Asia/Seoul',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date());

    let profitText = '';
    if (!isBuy && profitKrw !== null) {
      const sign = profitKrw >= 0 ? '+' : '';
      profitText = `\n💰 <b>실현손익:</b> ${sign}${Math.round(profitKrw).toLocaleString()}원 (${sign}${Number(profitPct).toFixed(2)}%)`;
    }

    const tgHtml = `
<b>${sideEmoji} autoStockTrader</b>
⏰ <b>시간:</b> ${nowKst}
🤖 <b>담당 봇:</b> ${escapeHtml(botNickname || botName || '실전 봇')}
📌 <b>종목:</b> ${escapeHtml(resolvedStockName)} (${escapeHtml(resolvedStockCode)})
📊 <b>체결단가:</b> ${priceText}
📦 <b>체결수량:</b> ${escapeHtml(qty)}주
💵 <b>주문금액:</b> ${amountText}${profitText}
📝 <b>사유:</b> ${escapeHtml(reason || '알고리즘 시그널')}
🔖 <b>주문번호:</b> <code>${escapeHtml(orderId || 'TOSS_AUTO')}</code>
    `.trim();

    const plainText = `
${sideEmoji} autoStockTrader
⏰ 시간: ${nowKst}
🤖 담당 봇: ${botNickname || botName || '실전 봇'}
📌 종목: ${resolvedStockName} (${resolvedStockCode})
📊 체결단가: ${priceText} | 수량: ${qty}주
💵 주문금액: ${amountText}${profitText ? profitText.replace(/<[^>]*>/g, '') : ''}
📝 사유: ${reason || '알고리즘 시그널'} (주문번호: ${orderId || 'TOSS_AUTO'})
    `.trim();

    const tag = `[NotificationService] ${new Date().toISOString()} ${resolvedSide} ${resolvedStockCode}`;
    this.broadcast(tgHtml, plainText).then(([telegram, discord]) => {
      const outcome = r => r?.status === 'fulfilled' && r.value === true ? 'API 수락' : '미전송 또는 실패';
      console.log(`${tag} Telegram=${outcome(telegram)} Discord=${outcome(discord)}`);
    }).catch(() => console.warn(`${tag} 알림 처리 실패`));
  }

  /**
   * [Antigravity-Comment]
   * 4.3 Gemini API 서킷 브레이커 발동 및 50% 순수 퀀트 Fallback 전환 긴급 알림을 발송합니다.
   *
   * @param {object} [params] - 서킷 브레이커 발동 정보
   * @param {string} [params.modelName='Gemini'] - 장애가 발생한 AI 모델명
   * @param {number} [params.failureCount=3] - 연속 실패 횟수
   * @param {number} [params.cooldownMin=15] - API 호출 차단(쿨다운) 시간(분)
   * @param {string} [params.reason=''] - 마지막 오류 원인
   */
  static notifyCircuitBreaker({
    modelName = 'Gemini',
    failureCount = 3,
    cooldownMin = 15,
    reason = '',
  }) {
    const nowKst = new Intl.DateTimeFormat('ko-KR', {
      timeZone: 'Asia/Seoul',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date());

    const tgHtml = `
🚨 <b>[Gemini API 서킷 브레이커 발동 경보]</b>
⏰ <b>일시:</b> ${nowKst}
⚠️ <b>상태:</b> ${escapeHtml(modelName)} API 호출 연속 ${failureCount}회 장애 감지
🛡️ <b>조치:</b> 향후 ${cooldownMin}분 동안 API 호출 자동 차단
⚡ <b>운용 모드:</b> <b>순수 퀀트 알고리즘 50% 분할 매매 Fallback 모드</b>로 자동 안전 전환
🔍 <b>오류 원인:</b> <code>${escapeHtml(reason || 'HTTP 429 Rate Limit / 할당량 초과')}</code>
    `.trim();

    const plainText = `
🚨 [Gemini API 서킷 브레이커 발동 경보]
⏰ 일시: ${nowKst}
⚠️ 상태: ${modelName} API 연속 ${failureCount}회 장애 감지
🛡️ 조치: 향후 ${cooldownMin}분 동안 API 호출 자동 차단
⚡ 운용 모드: 순수 퀀트 알고리즘 50% 분할 매매 Fallback 모드로 자동 안전 전환
🔍 오류 원인: ${reason || 'HTTP 429 Rate Limit / 할당량 초과'}
    `.trim();

    this.broadcast(tgHtml, plainText).catch(() => {});
  }

  /**
   * [Antigravity-Comment]
   * Gemini API 서킷 브레이커 정상 복구 알림을 발송합니다(연속 장애 해소 시 1회 호출).
   *
   * @param {object} [params] - 복구 정보
   * @param {string} [params.modelName='Gemini'] - 복구된 AI 모델명
   * @param {number} [params.previousFailures=0] - 직전까지 누적되었던 연속 장애 횟수
   */
  static notifyCircuitBreakerRecovered({
    modelName = 'Gemini',
    previousFailures = 0,
  } = {}) {
    const nowKst = new Intl.DateTimeFormat('ko-KR', {
      timeZone: 'Asia/Seoul',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date());

    const tgHtml = `
✅ <b>[Gemini API 서킷 브레이커 정상 복구]</b>
⏰ <b>일시:</b> ${nowKst}
🟢 <b>상태:</b> ${escapeHtml(modelName)} API 응답 정상화 확인 (이전 누적 장애 ${previousFailures}회 해소)
⚡ <b>운용 모드:</b> 정상 하이브리드 AI 매매 모드로 자동 복귀했습니다.
    `.trim();

    const plainText = tgHtml.replace(/<[^>]*>/g, '');
    this.broadcast(tgHtml, plainText).catch(() => {});
  }

  /**
   * [Antigravity-Comment]
   * 글로벌 일일 손실 한도 도달, 수동 정지, 또는 연속 주문 오류로 인한 Kill-Switch 발동 긴급 경보를 발송합니다.
   *
   * @param {object} [params] - 킬스위치 발동 상세 정보
   */
  static notifyKillSwitch({
    dailyPnlKrw = 0,
    dailyPnlPct = 0,
    limitPct = -3.0,
    baseCapitalKrw = 0,
    openPositionsCount = null,
    source = 'AUTO',
    reason = '',
  } = {}) {
    const nowKst = new Intl.DateTimeFormat('ko-KR', {
      timeZone: 'Asia/Seoul',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date());

    const openPosLine = openPositionsCount !== null
      ? `\n📦 <b>현재 실전 보유 포지션:</b> ${openPositionsCount}건 (기존 포지션 손절/익절 청산은 정상 유지)`
      : `\n🛡️ <b>자동 조치:</b> 금일 신규 실전 매수(Phase B-2) 전면 중단 · 기존 보유 포지션 책임 청산(Phase B-1)은 정상 유지`;

    const tgHtml = `
🛑 <b>[autoStockTrader 일일 킬스위치(Kill-Switch) 발동 — ${escapeHtml(source)}]</b>
⏰ <b>일시:</b> ${nowKst}
📉 <b>금일 실전 손익:</b> ${Math.round(dailyPnlKrw).toLocaleString()}원 (${Number(dailyPnlPct).toFixed(2)}% / 한도 ${Number(limitPct).toFixed(2)}%)
💼 <b>기준 원금:</b> ${Math.round(baseCapitalKrw).toLocaleString()}원${openPosLine}
📝 <b>발동 사유:</b> ${escapeHtml(reason || '일일 손실 한도 도달')}
    `.trim();

    const plainText = tgHtml.replace(/<[^>]*>/g, '');
    this.broadcast(tgHtml, plainText).catch(() => {});
  }

  /**
   * [Antigravity-Comment]
   * Pre-Trade Risk Guard 경보 키별 마지막 발송 시각(epoch ms)을 보관하는 디바운스 맵
   */
  static _riskGuardAlertTimestamps = new Map();

  /**
   * [Antigravity-Comment]
   * Pre-Trade Risk Guard 긴급 경보(타임아웃 대사 격리, 연속 주문 실패, 원장 불일치/수동 청산 동기화)를 발송합니다.
   * 동일 `eventType|ruleCode|stockCode|botId` 키에 대해 `debounceMs`(기본 10분) 이내 중복 발송을 억제하여
   * 반복 틱 루프에서의 알림 폭탄을 방지합니다.
   *
   * @param {object} [params] - Risk Guard 경보 상세 정보
   * @returns {{ sent: boolean, debounced: boolean }} 발송 여부 및 디바운스 차단 여부
   */
  static notifyRiskGuardAlert({
    eventType = 'RISK_GUARD_ALERT',
    title = '실전 주문 안전 방화벽 경보',
    stockCode = '',
    botId = '',
    ruleCode = '',
    reason = '',
    debounceMs = 10 * 60 * 1000,
    nowMs = Date.now(),
  } = {}) {
    const alertKey = `${eventType}|${ruleCode}|${stockCode}|${botId}`;
    if (debounceMs > 0) {
      const lastSent = this._riskGuardAlertTimestamps.get(alertKey) || 0;
      if (nowMs - lastSent < debounceMs) {
        return { sent: false, debounced: true };
      }
      this._riskGuardAlertTimestamps.set(alertKey, nowMs);
    }

    const nowKst = new Intl.DateTimeFormat('ko-KR', {
      timeZone: 'Asia/Seoul',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date(nowMs));

    const tgHtml = `
🛡️ <b>[autoStockTrader 안전 방화벽 경보] ${escapeHtml(title)}</b>
⏰ <b>일시:</b> ${nowKst}
🏷️ <b>유형/규칙:</b> ${escapeHtml(eventType)}${ruleCode ? ` (${escapeHtml(ruleCode)})` : ''}${stockCode ? `\n📌 <b>종목:</b> ${escapeHtml(stockCode)}` : ''}${botId ? `\n🤖 <b>봇:</b> ${escapeHtml(botId)}` : ''}
📝 <b>상세 사유:</b> ${escapeHtml(reason || '실전 주문 방화벽 차단/격리 발생')}
    `.trim();

    const plainText = tgHtml.replace(/<[^>]*>/g, '');
    this.broadcast(tgHtml, plainText).catch(() => {});
    return { sent: true, debounced: false };
  }

  /**
   * [Antigravity-Comment]
   * Watchdog 경보 키별 마지막 발송 시각(epoch ms)을 보관하는 디바운스 맵
   */
  static _watchdogAlertTimestamps = new Map();

  /**
   * [Antigravity-Comment]
   * 운영 Watchdog 장애 경보를 발송합니다(기본 30분 키별 디바운스 보호 적용).
   *
   * @param {object} [params] - Watchdog 경보 정보
   * @returns {{ sent: boolean, debounced: boolean }} 발송 여부 및 디바운스 차단 여부
   */
  static notifyWatchdogAlert({
    alertKey = 'watchdog',
    title = '시스템 장애 감지',
    detail = '',
    debounceMs = 30 * 60 * 1000,
    nowMs = Date.now(),
  } = {}) {
    const lastSent = this._watchdogAlertTimestamps.get(alertKey) || 0;
    if (nowMs - lastSent < debounceMs) {
      return { sent: false, debounced: true };
    }
    this._watchdogAlertTimestamps.set(alertKey, nowMs);

    const nowKst = new Intl.DateTimeFormat('ko-KR', {
      timeZone: 'Asia/Seoul',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date(nowMs));

    const tgHtml = `
🚨 <b>[autoStockTrader Watchdog 경보] ${escapeHtml(title)}</b>
⏰ <b>일시:</b> ${nowKst}
🔍 <b>상세:</b> ${escapeHtml(detail || '운영 프로세스 이상 감지')}
    `.trim();

    this.broadcast(tgHtml, tgHtml.replace(/<[^>]*>/g, '')).catch(() => {});
    return { sent: true, debounced: false };
  }
}

// [Antigravity-Comment] 기존 import 패턴 호환을 위한 NotificationService 클래스 별칭 export
export const notificationService = NotificationService;
