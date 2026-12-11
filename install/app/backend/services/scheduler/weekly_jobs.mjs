/**
 * 주간 자동 봇 로테이션(월 08:30~17:59) 및 주간 해외 배당 자동 동기화(금 19:00~23:59) 배치
 */
import { getDb } from "../../db/index.mjs";
import { rotateWeeklyTopBotsByFamily } from "../bot_service.mjs";
import { syncOverseasDividends, isDividendSyncInProgress } from "../dividend_service.mjs";

export async function checkAndRunWeeklyAutoRotation(
  liveQuotes = [],
  notifyCallback = null,
  options = {}
) {
  const db = options.db || getDb();
  if (!db) return { executed: false, reason: 'NO_DB' };

  const nowDate = options.nowDate instanceof Date ? options.nowDate : new Date();
  const kstParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Seoul',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
  }).formatToParts(nowDate);

  const partMap = Object.fromEntries(kstParts.map((p) => [p.type, p.value]));
  const weekday = partMap.weekday;
  const rawHour = Number(partMap.hour);
  // [Antigravity-Comment] 일부 Node/ICU 로케일에서 자정을 '24'로 표기하는 경우를 0으로 정규화
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(partMap.minute);
  const todayKst = `${partMap.year}-${partMap.month}-${partMap.day}`;

  // 매주 월요일 08:30 ~ 17:59 KST (정규 창 08:30~08:59 놓친 경우 당일 장 마감 전까지 지연 보정 실행 허용)
  const inMondayWindow = weekday === 'Mon' && ((hour === 8 && minute >= 30) || (hour >= 9 && hour < 18));
  if (!inMondayWindow) {
    return {
      executed: false,
      reason: 'OUTSIDE_WINDOW',
      weekday,
      hour,
      minute,
      date: todayKst,
    };
  }
  const isCatchUp = !(hour === 8 && minute >= 30);

  const enabledRow = db.prepare("SELECT value FROM system_settings WHERE key = 'weekly_auto_rotation_enabled'").get();
  if (enabledRow && enabledRow.value !== 'true') {
    return { executed: false, reason: 'DISABLED', date: todayKst };
  }

  const lastRow = db.prepare("SELECT value FROM system_settings WHERE key = 'last_weekly_rotation_date'").get();
  if (lastRow && lastRow.value === todayKst) {
    return { executed: false, reason: 'ALREADY_ROTATED_TODAY', date: todayKst };
  }

  const result = await rotateWeeklyTopBotsByFamily(liveQuotes, {
    trigger: 'AUTO_MONDAY_0830',
    db,
    nowDate,
    skipTossSync: options.skipTossSync,
    tossBal: options.tossBal,
  });

  if (typeof notifyCallback === 'function') {
    try {
      await notifyCallback(result);
    } catch (_) {}
  }

  return {
    executed: true,
    date: todayKst,
    result,
  };
}

/**
 * [Antigravity-Comment]
 * 매주 금요일 19:00 KST(19:00~19:59) 해외 주식 배당 이력 및 티커별 매수원가·회수율 자동 동기화 배치 실행기입니다.
 * - `Asia/Seoul` 타임존 기준으로 요일(`Fri`), 시각(`19:00~19:59`) 창을 판정합니다.
 * - `weekly_dividend_sync_enabled`가 `'false'`가 아닌 한 활성화되며, 당일(`last_weekly_dividend_sync_date === YYYY-MM-DD`) 중복 실행을 차단합니다.
 * - 실행 완료 시 `system_settings.last_weekly_dividend_sync_date`에 당일 KST 날짜를 기록합니다.
 * @param {Function|null} [notifyCallback=null] - 동기화 완료 후 알림 전송 콜백
 * @param {object} [options={}] - `{ db, nowDate, syncFn }`
 * @returns {Promise<{ executed: boolean, reason?: string, date?: string, result?: object }>}
 */
export async function checkAndRunWeeklyDividendSync(
  notifyCallback = null,
  options = {}
) {
  const db = options.db || getDb();
  if (!db) return { executed: false, reason: 'NO_DB' };

  const nowDate = options.nowDate instanceof Date ? options.nowDate : new Date();
  const kstParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Seoul',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
  }).formatToParts(nowDate);

  const partMap = Object.fromEntries(kstParts.map((p) => [p.type, p.value]));
  const weekday = partMap.weekday;
  const rawHour = Number(partMap.hour);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(partMap.minute);
  const todayKst = `${partMap.year}-${partMap.month}-${partMap.day}`;

  // 매주 금요일 19:00 ~ 23:59 KST (정규 창 19:00~19:59 놓친 경우 당일 자정 전까지 지연 보정 실행 허용)
  if (weekday !== 'Fri' || hour < 19) {
    return {
      executed: false,
      reason: 'OUTSIDE_WINDOW',
      weekday,
      hour,
      minute,
      date: todayKst,
    };
  }

  const enabledRow = db.prepare("SELECT value FROM system_settings WHERE key = 'weekly_dividend_sync_enabled'").get();
  if (enabledRow && String(enabledRow.value).toLowerCase() === 'false') {
    return { executed: false, reason: 'DISABLED', date: todayKst };
  }

  const lastRow = db.prepare("SELECT value FROM system_settings WHERE key = 'last_weekly_dividend_sync_date'").get();
  if (lastRow && lastRow.value === todayKst) {
    return { executed: false, reason: 'ALREADY_SYNCED_TODAY', date: todayKst };
  }

  if (!options.syncFn && isDividendSyncInProgress()) {
    return { executed: false, reason: 'SYNC_IN_PROGRESS', date: todayKst };
  }

  const runSync = typeof options.syncFn === 'function' ? options.syncFn : syncOverseasDividends;
  const result = await runSync();

  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO system_settings (key, value, updated_at)
    VALUES ('last_weekly_dividend_sync_date', ?, ?)
    ON CONFLICT (key) DO UPDATE SET
      value = EXCLUDED.value,
      updated_at = EXCLUDED.updated_at
  `).run(todayKst, nowIso);

  if (typeof notifyCallback === 'function') {
    try {
      await notifyCallback(result);
    } catch (_) {}
  }

  return {
    executed: true,
    date: todayKst,
    result,
  };
}

// [Antigravity-Comment] 애플리케이션 전역에서 공유되는 싱글턴 스케줄러 인스턴스 및 단위 테스트용 내부 매수 실행기 노출
