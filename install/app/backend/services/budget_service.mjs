/**
 * [Antigravity-Comment]
 * budget_service.mjs - 가상/실전 총 운용 예산 및 봇별 자본 배분 설정 서비스
 *
 * [아키텍처 위치 및 역할]
 * - 백엔드 서비스 레이어에서 설정 화면(Budget Settings)의 예산 조회 및 저장 요청을 처리합니다.
 * - 가상 매매 총 원금(`virtual_total_budget`)과 토스증권 실계좌 기반 실전 운영원금(`real_total_budget`)을
 *   관리하고, 각 봇의 배분 비율·할당 원금·가용 현금(`real_available_krw`)을 정합성 있게 갱신합니다.
 *
 * [주요 의존 모듈 및 외부 연동]
 * - `../db/index.mjs` (`getDb`): `system_settings`, `bots`, `bot_positions`, `trades` 테이블 조회/갱신
 * - `./market_service.mjs` (`tossClient`): 토스증권 실계좌 잔고 및 현금 검증 상태 조회
 * - `./bot_service.mjs` (`BotService`): 동적 실전 운영원금(예수금·총자산 90%) 산출 및 봇별 분배 동기화 위임
 */

import { getDb } from '../db/index.mjs';
import { tossClient } from './market_service.mjs';
import { BotService } from './bot_service.mjs';

/**
 * [Antigravity-Comment]
 * 가상/실전 총 예산과 개별 봇 자본 배분 조회·저장을 담당하는 정적 서비스 클래스입니다.
 */
export class BudgetService {
  /**
   * [Antigravity-Comment]
   * 현재 시스템의 가상/실전 예산 설정과 봇별 배분 현황을 조회합니다.
   * - 조회 시점에 토스증권 실계좌 잔고를 확인하여 `BotService.syncDynamicRealBudget`로
   *   실전 총 운영원금(90% 기준)과 실전 선택 봇들의 가용 현금을 최신화하는 부수효과가 있습니다.
   *
   * @returns {Promise<Object>} 가상 총 예산, 동적 실전 운영원금, 토스 현금/총자산 요약 및 봇 목록
   */
  static async getBudgetSettings() {
    const db = getDb();
    const tossBal = await tossClient.getAccountBalance();

    // 토스 실시간 주문가능 예수금의 90%를 운영원금으로 동적 산출 및 실전 봇 실시간 분배
    const dynamicRealBudget = BotService.syncDynamicRealBudget(db, tossBal);

    // [Antigravity-Comment] 가상 아레나 총 예산 설정 조회 (미설정 시 기본값 10,000,000원 사용)
    const vRow = db.prepare("SELECT value FROM system_settings WHERE key = 'virtual_total_budget'").get();
    const bots = db.prepare('SELECT bot_id, name, nickname, trade_mode, allocation_ratio, allocated_capital, real_allocation_ratio, real_allocated_capital, real_available_krw, virtual_krw, is_running FROM bots ORDER BY bot_id ASC').all();

    return {
      virtualTotalBudget: vRow ? parseInt(vRow.value, 10) : 10000000,
      realTotalBudget: dynamicRealBudget,
      operatingBudget: dynamicRealBudget,
      tossAvailableCash: tossBal.availableCash || 0,
      tossAvailableUsd: tossBal.availableUsd || 0,
      tossTotalCashKrw: tossBal.totalCashKrw || tossBal.availableCash || 0,
      tossTotalAssetAmount: tossBal.totalAssetAmount || 0,
      bots,
    };
  }

  /**
   * [Antigravity-Comment]
   * 사용자가 입력한 가상/실전 예산 및 봇별 투자 비율(%)을 DB에 저장하고 가용 현금을 재계산합니다.
   * - 실전 총 운영원금은 토스 실계좌 기반 `dynamicReal`이 유효(>0)하면 이를 우선 적용하고,
   *   그렇지 않을 때만 요청으로 전달된 `realTotalBudget`을 폴백으로 사용합니다.
   * - 실전 미선택 봇(`is_real_selected = 0`)이라도 미청산 실전 포지션이 남아 있으면
   *   Position Stickiness 원칙에 따라 해당 매수 원금을 `real_allocated_capital`에 보존합니다.
   * - 실계좌 현금 검증 실패(`cashVerified === false`) 시에는 기존 실전 할당금·가용금을 보존해 0원 덮어쓰기를 막습니다.
   *
   * @param {Object} params 예산 저장 요청 페이로드
   * @param {number|string} params.virtualTotalBudget 가상 매매 총 원금 (원)
   * @param {number|string} params.realTotalBudget 수동/폴백 실전 총 원금 (원)
   * @param {Array<{bot_id?: string, botId?: string, ratio: number|string}>} [params.botAllocations] 봇별 배분 비율(%) 목록
   * @returns {Promise<{virtualTotalBudget: number, realTotalBudget: number, operatingBudget: number}>} 저장된 예산 요약
   */
  static async saveBudgetSettings({ virtualTotalBudget, realTotalBudget, botAllocations }) {
    const db = getDb();
    const tossBal = await tossClient.getAccountBalance();

    // 토스 실시간 주문가능 예수금(원화 + 달러 환산)의 90% 자동 계산
    const dynamicReal = BotService.syncDynamicRealBudget(db, tossBal);
    const numReal = dynamicReal > 0 ? dynamicReal : (parseInt(realTotalBudget, 10) || 0);
    const numVirtual = parseInt(virtualTotalBudget, 10) || 0;

    // [Antigravity-Comment] system_settings 테이블에 가상/실전 총 예산 업서트
    const nowIso = new Date().toISOString();
    const stmtSet = db.prepare(`
      INSERT INTO system_settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
    `);
    stmtSet.run('virtual_total_budget', String(numVirtual), nowIso);
    stmtSet.run('real_total_budget', String(numReal), nowIso);

    if (Array.isArray(botAllocations)) {
      // [Antigravity-Comment] 실계좌이며 현금 조회가 검증된 경우에만 가용 현금(원화+달러 환산) 상한 캡핑 활성화
      const isCashVerified = Boolean(tossBal && !tossBal.isMock && tossBal.cashVerified !== false);
      const usdRate = Number(tossBal?.usdRate || 1350);
      const actualTotalCash = isCashVerified
        ? Math.max(
            0,
            Number(tossBal?.totalCashKrw || 0) ||
              (Number(tossBal?.availableCash || 0) + Math.floor(Number(tossBal?.availableUsd || 0) * usdRate))
          )
        : 0;

      // [Antigravity-Comment] 실전 선택 여부에 따라 allocated_capital에 실전 할당액 또는 가상 할당액을 기록하는 공통 UPDATE 문
      const stmtBotUpdate = db.prepare(`
        UPDATE bots
        SET allocation_ratio = ?,
            allocated_capital = CASE WHEN is_real_selected = 1 THEN CAST(? AS NUMERIC) ELSE CAST(? AS NUMERIC) END,
            real_allocation_ratio = ?,
            real_allocated_capital = ?,
            real_available_krw = ?,
            updated_at = ?
        WHERE bot_id = ?
      `);
      for (const b of botAllocations) {
        const botId = String(b?.bot_id || b?.botId || '').trim();
        if (!botId) continue;
        const botRow = db.prepare('SELECT is_real_selected, real_allocation_ratio, real_allocated_capital, real_available_krw FROM bots WHERE bot_id = ?').get(botId);
        if (!botRow) continue;

        const isRealSelected = Number(botRow.is_real_selected) === 1;
        // [Antigravity-Comment] 입력 비율(%)을 0~100 범위로 클램핑하고 소수 비율(0~1) 및 가상 할당 원금 산출
        const ratioPercent = Math.max(0, Math.min(100, parseFloat(b.ratio) || 0));
        const ratioFrac = ratioPercent / 100;
        const allocatedCap = Math.floor(numVirtual * ratioFrac);

        if (!isRealSelected) {
          // Position Stickiness: 선택 해제되었더라도 OPEN 실전 포지션이 남아 있으면 해당 매수원금은 보존
          const openStickyAmt = db.prepare(`
            SELECT COALESCE(SUM(buy_amount), 0) AS amt
            FROM bot_positions
            WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN'
          `).get(botId)?.amt || 0;
          const lockedStickinessCap = Math.round(Number(openStickyAmt || 0));
          stmtBotUpdate.run(
            ratioFrac,
            0,
            allocatedCap,
            0,
            lockedStickinessCap,
            0,
            nowIso,
            botId
          );
          continue;
        }

        // [Antigravity-Comment] 토스 API 현금 조회가 미검증 상태인 실계좌에서는 기존 실전 원금/가용금을 덮어쓰지 않고 보존
        if (tossBal && !tossBal.isMock && tossBal.cashVerified === false) {
          const preservedCap = Number(botRow.real_allocated_capital || 0);
          const preservedAvail = Number(botRow.real_available_krw || 0);
          stmtBotUpdate.run(
            ratioFrac,
            preservedCap,
            allocatedCap,
            ratioPercent,
            preservedCap,
            preservedAvail,
            nowIso,
            botId
          );
          continue;
        }

        // [Antigravity-Comment] 실전 선택 봇의 할당 원금 및 가용 현금 산출
        // - TOSS_SYNC_ 동기화 잔고 포지션은 봇 배분 예산 차감에서 제외
        // - VORD_ 가상 주문은 실전 실현손익 합산에서 제외
        const realAllocatedCap = Math.floor(numReal * ratioFrac);
        const openReal = db.prepare(`
          SELECT COALESCE(SUM(buy_amount), 0) as amt
          FROM bot_positions
          WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'OPEN'
            AND (order_no NOT LIKE 'TOSS_SYNC_%' OR order_no IS NULL)
        `).get(botId)?.amt || 0;
        const rProfit = db.prepare(`
          SELECT COALESCE(SUM(profit_krw), 0) as profit
          FROM trades
          WHERE bot_id = ? AND trade_mode = 'REAL' AND status = 'CLOSED'
            AND (buy_order_no NOT LIKE 'VORD_%' OR buy_order_no IS NULL)
        `).get(botId)?.profit || 0;
        // [Antigravity-Comment] 실계좌 동적 예산(dynamicReal > 0)에는 이미 누적 실현손익이 반영되어 있으므로 rProfit 이중 합산 방지
        const rawAvailKrw = dynamicReal > 0 && !tossBal?.isMock
          ? Math.max(0, realAllocatedCap - Number(openReal))
          : Math.max(0, realAllocatedCap + Number(rProfit) - Number(openReal));
        // [Antigravity-Comment] 검증된 실계좌 가용 현금 비율 몫(totalCashShare)으로 최종 상한 캡핑하여 현금 초과 주문 방지
        const totalCashShare = isCashVerified ? Math.floor((actualTotalCash * ratioPercent) / 100) : rawAvailKrw;
        const availKrw = isCashVerified ? Math.min(rawAvailKrw, totalCashShare) : rawAvailKrw;

        stmtBotUpdate.run(
          ratioFrac,
          realAllocatedCap,
          allocatedCap,
          ratioPercent,
          realAllocatedCap,
          availKrw,
          nowIso,
          botId
        );
      }
    }

    return {
      virtualTotalBudget: numVirtual,
      realTotalBudget: numReal,
      operatingBudget: numReal,
    };
  }
}

