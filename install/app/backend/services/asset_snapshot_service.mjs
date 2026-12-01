/**
 * [Antigravity-Comment]
 * asset_snapshot_service.mjs - 월별 보유 평가자산 스냅샷 및 증감 추적 서비스
 *
 * [아키텍처 위치 및 역할]
 * - 백엔드 서비스 레이어에서 실전 계좌의 월초(매달 1일) 평가자산 대비 현재 평가자산 변화를 추적합니다.
 * - 대시보드 상단 자산 요약 카드 및 월별 자산 비교 그래프에 필요한 시계열 데이터를 생성·제공합니다.
 *
 * [주요 의존 모듈 및 외부 연동]
 * - `../db/index.mjs` (`getDb`): SQLite `monthly_asset_snapshots`, `trades` 테이블 조회 및 스냅샷 저장
 * - `./market_service.mjs` (`tossClient`): 토스증권 실계좌 잔고(총평가자산, 원화/환산 현금, 주식평가액) 조회
 */

import { getDb } from '../db/index.mjs';
import { tossClient } from './market_service.mjs';

/**
 * [Antigravity-Comment]
 * 주어진 Date 객체를 한국 표준시(KST, Asia/Seoul) 기준 날짜 정보로 변환합니다.
 * - 서버 OS/런타임 타임존이 UTC이더라도 월 경계(1일 판정)와 일자 키(`YYYY-MM-DD`)가 어긋나지 않도록
 *   `Intl.DateTimeFormat('en-CA')`를 사용해 ISO 형식(`YYYY-MM-DD`)의 각 파트를 추출합니다.
 *
 * @param {Date} [date=new Date()] 변환할 기준 시각
 * @returns {{ yearMonth: string, todayYmd: string, day: number, monthStartDate: string }}
 *   - `yearMonth`: `'YYYY-MM'` 형식의 연월 키 (DB PK 역할)
 *   - `todayYmd`: `'YYYY-MM-DD'` 형식의 KST 오늘 날짜
 *   - `day`: KST 기준 일(1~31) 정수
 *   - `monthStartDate`: 해당 월 1일 날짜 (`'YYYY-MM-01'`)
 */
function getKstDateInfo(date = new Date()) {
  const parts = {};
  for (const p of new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour12: false,
  }).formatToParts(date)) {
    parts[p.type] = p.value;
  }
  const yyyy = parts.year;
  const mm = parts.month;
  const dd = parts.day;
  return {
    yearMonth: `${yyyy}-${mm}`,
    todayYmd: `${yyyy}-${mm}-${dd}`,
    day: parseInt(dd, 10),
    monthStartDate: `${yyyy}-${mm}-01`,
  };
}

/**
 * [Antigravity-Comment]
 * 월별 평가자산 스냅샷 기록, 시드 초기화 및 대시보드 분석 데이터 집계를 담당하는 정적 서비스 클래스입니다.
 */
export class AssetSnapshotService {
  /**
   * [Antigravity-Comment]
   * 1. 과거 월별 기준 시드 데이터 보장 (9월, 10월 등 비교 기반)
   * - 초기 구동 시 비교 그래프가 비어 보이지 않도록 기준 과거 월 레코드를 멱등성 있게 삽입합니다.
   * - 이미 해당 `year_month` 행이 존재하면 건너뛰고(`ON CONFLICT DO NOTHING`), 실패 시에도 치명적 예외를 전파하지 않습니다.
   *
   * @param {Object} [db=getDb()] SQLite DB 인스턴스
   * @returns {void}
   */
  static ensureSeedHistory(db = getDb()) {
    if (!db) return;
    try {
      const existing = db.prepare('SELECT year_month FROM monthly_asset_snapshots').all();
      const existingMonths = new Set(existing.map((r) => r.year_month));

      // [Antigravity-Comment] 대시보드 월별 비교 차트의 초기 기준선 역할을 하는 과거 월별 스냅샷 시드 목록 (단위: 원 / %)
      const seedRows = [
        {
          year_month: '2026-09',
          month_start_date: '2026-09-01',
          month_start_asset: 13500,
          current_asset: 13800,
          cash_krw: 4800,
          stock_eval_krw: 9000,
          change_krw: 300,
          change_pct: 2.22,
          snapshot_date: '2026-09-30',
        },
        {
          year_month: '2026-10',
          month_start_date: '2026-10-01',
          month_start_asset: 13800,
          current_asset: 14112,
          cash_krw: 5100,
          stock_eval_krw: 9012,
          change_krw: 312,
          change_pct: 2.26,
          snapshot_date: '2026-10-31',
        },
      ];

      for (const row of seedRows) {
        if (!existingMonths.has(row.year_month)) {
          db.prepare(`
            INSERT INTO monthly_asset_snapshots (
              year_month, month_start_date, month_start_asset, current_asset,
              cash_krw, stock_eval_krw, change_krw, change_pct, snapshot_date,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            ON CONFLICT(year_month) DO NOTHING
          `).run(
            row.year_month,
            row.month_start_date,
            row.month_start_asset,
            row.current_asset,
            row.cash_krw,
            row.stock_eval_krw,
            row.change_krw,
            row.change_pct,
            row.snapshot_date
          );
        }
      }
    } catch (err) {
      console.warn('[AssetSnapshotService] 시드 데이터 초기화 경고:', err.message);
    }
  }

  /**
   * [Antigravity-Comment]
   * 2. 이번 달 평가자산 스냅샷 자동 기록 및 최신화
   * - 외부에서 전달받은 잔고(`tossBalance`)가 없거나 불완전하면 `tossClient.getAccountBalance()`로 실시간 조회합니다.
   * - 토스 API 점검·부분 장애·Mock 폴백 상태일 때는 기존 스냅샷을 0원 등으로 덮어쓰지 않고 기존 분석 결과만 반환합니다.
   * - 해당 월 첫 스냅샷 생성 시 월초 자산(`month_start_asset`)을 `현재총자산 - 월초이후실현손익`으로 역산하며,
   *   이미 스냅샷이 존재하는 경우 기존 `month_start_asset`(> 0)을 유지해 월중 기준점이 흔들리지 않게 합니다.
   *
   * @param {Object|null} [tossBalance=null] 이미 조회된 토스 계좌 잔고 객체 (생략 시 직접 API 조회)
   * @returns {Promise<Object|null>} `getMonthlyAssetAnalysis` 결과 객체 또는 DB 미준비/오류 시 `null`
   */
  static async recordOrUpdateCurrentSnapshot(tossBalance = null) {
    const db = getDb();
    if (!db) return null;

    try {
      this.ensureSeedHistory(db);

      // [Antigravity-Comment] 호출자가 잔고를 넘기지 않았거나 totalAssetAmount가 누락된 경우 직접 실계좌 잔고 조회
      let balance = tossBalance;
      if (!balance || typeof balance.totalAssetAmount === 'undefined') {
        balance = await tossClient.getAccountBalance();
      }

      // 토스 API 점검(500) / 부분 장애 / Mock 폴백 시 월별 자산 스냅샷 오염(0원 또는 KRW 누락 덮어쓰기) 차단
      if (
        !balance ||
        balance.isMock === true ||
        balance.isPartialError === true ||
        balance.cashVerified === false ||
        balance.holdingsVerified === false
      ) {
        return this.getMonthlyAssetAnalysis(db);
      }

      // [Antigravity-Comment] 잔고 응답 구조 차이(최상위 또는 real 하위 객체)를 모두 수용하고 원 단위 정수로 반올림
      const rawTotalAsset = balance?.totalAssetAmount ?? balance?.real?.totalAssetAmount;
      const rawCash = balance?.totalCashKrw ?? balance?.real?.totalCashKrw;
      const rawStockEval = balance?.stockEvalAmount ?? balance?.real?.stockEvalAmount;
      const totalAsset = Math.round(Number(rawTotalAsset ?? 0));
      const cash = Math.round(Number(rawCash ?? 0));
      const stockEval = Math.round(Number(rawStockEval ?? 0));

      const { yearMonth, todayYmd, day, monthStartDate } = getKstDateInfo();

      const existingRow = db.prepare(
        'SELECT * FROM monthly_asset_snapshots WHERE year_month = ?'
      ).get(yearMonth);

      if (!existingRow) {
        // 11월 1일 이후 실현손익을 역산하여 1일 시점 평가자산 추정 (자산 정합성 보장)
        const profitRow = db.prepare(`
          SELECT COALESCE(SUM(profit_krw), 0) as profit
          FROM trades
          WHERE trade_mode = 'REAL' AND status = 'CLOSED' AND sell_date >= ?
        `).get(monthStartDate);

        const recentProfit = Number(profitRow?.profit || 0);
        let startAsset = totalAsset - recentProfit;
        // [Antigravity-Comment] 매달 1일 당일 최초 기록이거나 역산된 월초 자산이 0 이하인 예외 상황에서는 현재 자산을 월초 기준값으로 사용
        if (day === 1 || startAsset <= 0) {
          startAsset = totalAsset;
        }

        // [Antigravity-Comment] 월초 대비 증감액(원) 및 증감률(%, 소수점 둘째 자리 반올림) 계산
        const changeKrw = totalAsset - startAsset;
        const changePct = startAsset > 0 ? parseFloat(((changeKrw / startAsset) * 100).toFixed(2)) : 0;

        db.prepare(`
          INSERT INTO monthly_asset_snapshots (
            year_month, month_start_date, month_start_asset, current_asset,
            cash_krw, stock_eval_krw, change_krw, change_pct, snapshot_date,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
        `).run(
          yearMonth,
          monthStartDate,
          startAsset,
          totalAsset,
          cash,
          stockEval,
          changeKrw,
          changePct,
          todayYmd
        );
      } else {
        // 기존 행 갱신: 월초 기준 자산(month_start_asset)이 이미 유효(>0)하면 1일 장중 변동 보존
        let startAsset = Number(existingRow.month_start_asset || 0);
        if (startAsset <= 0 && totalAsset > 0) {
          startAsset = totalAsset;
        }

        const changeKrw = totalAsset - startAsset;
        const changePct = startAsset > 0 ? parseFloat(((changeKrw / startAsset) * 100).toFixed(2)) : 0;

        db.prepare(`
          UPDATE monthly_asset_snapshots
          SET current_asset = ?,
              month_start_asset = ?,
              cash_krw = ?,
              stock_eval_krw = ?,
              change_krw = ?,
              change_pct = ?,
              snapshot_date = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE year_month = ?
        `).run(
          totalAsset,
          startAsset,
          cash,
          stockEval,
          changeKrw,
          changePct,
          todayYmd,
          yearMonth
        );
      }

      return this.getMonthlyAssetAnalysis(db);
    } catch (err) {
      console.error('[AssetSnapshotService] 스냅샷 기록 실패:', err.message);
      return null;
    }
  }

  /**
   * [Antigravity-Comment]
   * 3. 통계 대시보드용 월별 자산 분석 및 히스토리 반환
   * - `monthly_asset_snapshots` 테이블을 연월 오름차순으로 조회해 차트용 `history` 배열과
   *   이번 달(또는 가장 최근 월) 요약 정보 `currentMonth`를 조립합니다.
   *
   * @param {Object} [db=getDb()] SQLite DB 인스턴스
   * @returns {{ currentMonth: Object, history: Array<Object> }|null} 월별 자산 분석 DTO 또는 실패 시 `null`
   */
  static getMonthlyAssetAnalysis(db = getDb()) {
    if (!db) return null;
    try {
      this.ensureSeedHistory(db);

      const rows = db.prepare(
        'SELECT * FROM monthly_asset_snapshots ORDER BY year_month ASC'
      ).all();

      const { yearMonth, todayYmd } = getKstDateInfo();
      // [Antigravity-Comment] 이번 달 행이 아직 생성되지 않았을 경우 저장된 마지막 월 행을 현재 요약 기준 폴백으로 사용
      const current = rows.find((r) => r.year_month === yearMonth) || rows[rows.length - 1];

      // [Antigravity-Comment] 그래프 렌더링에 바로 쓸 수 있도록 월별 라벨, 증감액/증감률, 증가/감소 여부 플래그 정규화
      const history = rows.map((r) => {
        const start = Math.round(Number(r.month_start_asset || 0));
        const end = Math.round(Number(r.current_asset || 0));
        const change = Math.round(Number(r.change_krw || (end - start)));
        const pct = start > 0 ? parseFloat(((change / start) * 100).toFixed(2)) : 0;
        const isCurrent = r.year_month === yearMonth;

        return {
          yearMonth: r.year_month,
          monthLabel: `${r.year_month.slice(0, 4)}년 ${parseInt(r.year_month.slice(5), 10)}월`,
          shortLabel: `${parseInt(r.year_month.slice(5), 10)}월`,
          startDate: r.month_start_date,
          snapshotDate: r.snapshot_date,
          startAsset: start,
          endAsset: end,
          currentAsset: end,
          cashKrw: Math.round(Number(r.cash_krw || 0)),
          stockEvalKrw: Math.round(Number(r.stock_eval_krw || 0)),
          changeKrw: change,
          changePct: pct,
          isIncreased: change > 0,
          isDecreased: change < 0,
          isZero: change === 0,
          isCurrent,
        };
      });

      const startAsset = current ? Math.round(Number(current.month_start_asset)) : 0;
      const currentAsset = current ? Math.round(Number(current.current_asset)) : 0;
      const changeKrw = current ? Math.round(Number(current.change_krw)) : 0;
      const changePct = current ? parseFloat(Number(current.change_pct).toFixed(2)) : 0;
      // [Antigravity-Comment] 프론트엔드 배지 색상/아이콘 분기를 위한 상태 코드 결정
      const status = changeKrw > 0 ? 'INCREASED' : changeKrw < 0 ? 'DECREASED' : 'UNCHANGED';

      return {
        currentMonth: {
          yearMonth: current?.year_month || yearMonth,
          monthLabel: `${(current?.year_month || yearMonth).slice(0, 4)}년 ${parseInt((current?.year_month || yearMonth).slice(5), 10)}월`,
          startDate: current?.month_start_date || `${yearMonth}-01`,
          currentDate: current?.snapshot_date || todayYmd,
          monthStartAsset: startAsset,
          currentAsset,
          cashKrw: current ? Math.round(Number(current.cash_krw || 0)) : 0,
          stockEvalKrw: current ? Math.round(Number(current.stock_eval_krw || 0)) : 0,
          changeKrw,
          changePct,
          status,
          statusText: changeKrw > 0
            ? `1일 대비 +${changeKrw.toLocaleString()}원 늘어남 (+${changePct}%)`
            : changeKrw < 0
            ? `1일 대비 ${changeKrw.toLocaleString()}원 줄어듬 (${changePct}%)`
            : '1일 대비 변동 없음 (0원)',
        },
        history,
      };
    } catch (err) {
      console.error('[AssetSnapshotService] getMonthlyAssetAnalysis 에러:', err.message);
      return null;
    }
  }
}
