/**
 * [Antigravity-Comment]
 * @file LabPanel.jsx
 * @description
 * 퀀트 알고리즘 가상 경쟁 아레나(Lab / Virtual Arena) 대시보드 패널 컴포넌트입니다.
 *
 * [아키텍처 내 위치]
 * - 상위 컴포넌트(App 또는 탭 컨테이너)로부터 봇 목록, 가상 포지션, 가상 거래 내역, 주간 로테이션 상태 및
 *   제어 콜백(실전 봇 확정, 주간 1위 선출, 백테스팅, 초기화 등)을 props로 전달받아 렌더링합니다.
 * - 하단 상세 영역에 `PositionsTable`과 `TradesTable`을 재사용하여 선택된 가상 봇의 보유 포지션과 체결 내역을 표시합니다.
 *
 * [주요 의존 모듈 / 외부 연동]
 * - `../trading/PositionsTable`: 선택된 봇의 실시간 가상 보유 포지션 테이블 렌더링
 * - `../trading/TradesTable`: 선택된 봇의 완료된 가상 매매 체결 내역 렌더링
 * - `../../utils/strategyFamilies`: 3대 전략군(BREAKOUT, TREND, REVERSION) 분류 메타데이터, 집계 유틸, 배지 컴포넌트
 */
import React, { useState, useEffect } from 'react';
import PositionsTable from '../trading/PositionsTable';
import TradesTable from '../trading/TradesTable';
import {
  STRATEGY_FAMILY_ORDER,
  STRATEGY_FAMILY_META,
  getBotStrategyFamily,
  getStrategyFamilyMeta,
  summarizeFamilyCounts,
  StrategyFamilyBadge,
} from '../../utils/strategyFamilies';

/**
 * [Antigravity-Comment]
 * 퀀트 봇 가상 경쟁 아레나 및 실전 봇 선출 UI를 제공하는 React 컴포넌트.
 *
 * @param {Object} props
 * @param {Array<Object>} [props.bots=[]] - 가상 경쟁에 참여 중인 전체 퀀트 봇 데이터 배열
 * @param {Array<string>} [props.selectedIds] - 부모에서 제어(controlled)하는 실전 담당 봇 ID 목록 (미전달 시 내부 state 사용)
 * @param {Function} [props.setSelectedIds] - 부모에서 전달하는 선택 봇 ID 목록 setter
 * @param {boolean} [props.isSelecting=false] - 실전 담당 봇 확정 API 요청 진행 중 여부
 * @param {Array<Object>} [props.virtualPositions=[]] - 전체 봇의 실시간 가상 보유 포지션 목록
 * @param {Array<Object>} [props.virtualTrades=[]] - 전체 봇의 완료된 가상 거래 내역 목록
 * @param {Function} [props.onSelectRealBots] - 실전 담당 봇(1~3개) 선택 확정 또는 3개 초과 선택 경고 트리거 콜백
 * @param {Object} [props.weeklyRotation] - 주간 전략군별 1위 자동 로테이션 설정 및 최근 실행 요약 객체
 * @param {boolean} [props.isRotatingWeekly=false] - 주간 1위 선출 및 실전 교체 요청 진행 중 여부
 * @param {Function} [props.onRotateWeeklyTopBots] - 전략군별 주간 1위 봇 3대 즉시 선출·교체 핸들러
 * @param {Function} [props.onToggleWeeklyAuto] - 주간 자동 로테이션(매주 월 08:30 KST) ON/OFF 토글 핸들러
 * @param {Function} [props.onFastReplay] - 과거 30영업일 실데이터 백테스팅 실행 핸들러
 * @param {Function} [props.onResetVirtualAll] - 가상 아레나 원장 전체 초기화 핸들러
 * @param {boolean} [props.isReplaying=false] - 백테스팅 실행 중 여부
 * @param {Object|null} [props.replayResult=null] - 백테스팅 완료 후 수신된 성과 요약 리포트 (`evaluatedAt`, `recommendation`)
 * @param {Function} [props.onRefreshLeaderboard] - 리더보드 데이터 수동 새로고침 핸들러
 * @returns {JSX.Element} 가상 경쟁 아레나 전체 UI
 */
export default function LabPanel({
  bots = [],
  selectedIds: parentSelectedIds,
  setSelectedIds: parentSetSelectedIds,
  isSelecting = false,
  virtualPositions = [],
  virtualTrades = [],
  onSelectRealBots,
  weeklyRotation = { enabled: true, lastRotationDate: '', lastSummary: null, nextScheduledKst: '매주 월요일 08:30 KST' },
  isRotatingWeekly = false,
  onRotateWeeklyTopBots,
  onToggleWeeklyAuto,
  onFastReplay,
  onResetVirtualAll,
  isReplaying = false,
  replayResult = null,
  onRefreshLeaderboard,
}) {
  // [Antigravity-Comment] 부모가 selectedIds를 내려주지 않는 독립 실행(uncontrolled) 모드용 선택 봇 ID 배열 (기본값: 빈 배열)
  const [internalSelectedIds, setInternalSelectedIds] = useState([]);
  // [Antigravity-Comment] 제어(controlled) 모드와 비제어(uncontrolled) 모드를 모두 지원하기 위해 부모 props가 있으면 우선 사용
  const selectedIds = parentSelectedIds ?? internalSelectedIds;
  const setSelectedIds = parentSetSelectedIds ?? setInternalSelectedIds;

  // [Antigravity-Comment] 하단 포지션/거래 내역 테이블에 상세 조회할 단일 가상 봇 ID (기본값: '' -> 최초 로드 시 1번 봇 자동 지정)
  const [selectedArenaBotId, setSelectedArenaBotId] = useState('');
  // [Antigravity-Comment] 리더보드 전략군 필터 ('ALL' | 'BREAKOUT' | 'TREND' | 'REVERSION', 기본값: 전체 보기 'ALL')
  const [familyFilter, setFamilyFilter] = useState('ALL');
  // [Antigravity-Comment] 리더보드 정렬 기준 ('WEEKLY': 최근 7일 복합점수·수익률 우선 | 'TOTAL': 누적 수익률 기준)
  const [sortBy, setSortBy] = useState('WEEKLY'); // 'WEEKLY' | 'TOTAL'

  // [Antigravity-Comment] 독립 실행 시 봇 목록 최초 1회 로드 시점에만 초기 선택값을 복원하고, 이후 재렌더링 시 사용자 선택을 덮어쓰지 않도록 방지하는 플래그
  // parentSelectedIds가 주어지지 않은 독립 실행 시에만 1회 초기화
  const isInternalInitRef = React.useRef(false);
  useEffect(() => {
    // [Antigravity-Comment] 상세 보기 대상 봇이 미지정 상태이고 봇 목록이 존재하면 첫 번째 봇을 기본 선택
    if (bots.length > 0 && !selectedArenaBotId) {
      setSelectedArenaBotId(bots[0].bot_id);
    }
    // [Antigravity-Comment] 부모 컴포넌트가 선택 상태를 직접 관리하면 내부 초기화를 수행하지 않음
    if (parentSelectedIds !== undefined) return;
    if (!isInternalInitRef.current && bots.length > 0) {
      // [Antigravity-Comment] 백엔드 DB에 실전 담당으로 저장된 봇(`is_real_selected === 1`) 우선 추출
      const initSelected = bots
        .filter((b) => Number(b.is_real_selected) === 1)
        .map((b) => b.bot_id);
      if (initSelected.length >= 1 && initSelected.length <= 3) {
        // [Antigravity-Comment] 기존 실전 선택이 유효 범위(1~3개)라면 그대로 복원
        setInternalSelectedIds(initSelected);
        isInternalInitRef.current = true;
      } else if (bots.length >= 3) {
        // [Antigravity-Comment] 기존 선택이 없거나 3개 초과 등 비정상 상태면 상위 3개 봇을 기본값으로 선택
        setInternalSelectedIds([bots[0].bot_id, bots[1].bot_id, bots[2].bot_id]);
        isInternalInitRef.current = true;
      }
    }
  }, [bots, parentSelectedIds, selectedArenaBotId]);

  /**
   * [Antigravity-Comment]
   * 특정 봇의 실전 담당 선택 체크박스를 토글합니다. (최대 3개 선택 제한)
   *
   * @param {string} botId - 토글할 봇의 고유 식별자
   * @returns {void}
   * @sideEffects `selectedIds` 상태를 갱신하거나, 3개 초과 선택 시 `onSelectRealBots([])`를 호출해 부모에게 상한 초과 안내를 위임합니다.
   */
  const toggleBotSelection = (botId) => {
    if (selectedIds.includes(botId)) {
      setSelectedIds(selectedIds.filter((id) => id !== botId));
    } else {
      if (selectedIds.length >= 3) {
        // [Antigravity-Comment] 이미 3개가 선택된 상태에서 추가 선택 시 빈 배열 전달로 부모 측 제한 알림/검증 로직을 트리거하고 추가를 차단
        onSelectRealBots && onSelectRealBots([]);
        return;
      }
      setSelectedIds([...selectedIds, botId]);
    }
  };

  // [Antigravity-Comment] 정렬 기준에 따라 전체 봇 순위를 산출 (WEEKLY: 1차 주간 복합점수 -> 2차 주간 수익률 -> 3차 누적 수익률 내림차순)
  const rankedBots = [...bots].sort((a, b) => {
    if (sortBy === 'WEEKLY') {
      return (
        Number(b.weekly_composite_score || 0) - Number(a.weekly_composite_score || 0) ||
        Number(b.weekly_return_pct || 0) - Number(a.weekly_return_pct || 0) ||
        Number(b.virtual_return_pct || 0) - Number(a.virtual_return_pct || 0)
      );
    }
    return Number(b.virtual_return_pct || 0) - Number(a.virtual_return_pct || 0);
  });
  // [Antigravity-Comment] 전략군 필터를 적용해도 각 봇의 전체 리그 순위(#1~#N)를 유지해 표시하기 위한 lookup Map (1-based)
  const overallRankMap = new Map(rankedBots.map((b, i) => [b.bot_id, i + 1]));
  // [Antigravity-Comment] 전체 봇 기준 3대 전략군(BREAKOUT/TREND/REVERSION)별 마릿수 집계
  const totalFamilyCounts = summarizeFamilyCounts(bots);
  // [Antigravity-Comment] 현재 실전 담당으로 체크된 봇 객체 목록 및 전략군 분포 계산 (전략 다각화 배지 표시용)
  const selectedBotObjs = bots.filter((b) => selectedIds.includes(b.bot_id));
  const selectedFamilyCounts = summarizeFamilyCounts(selectedBotObjs);
  // [Antigravity-Comment] 선택된 봇들이 3대 전략군 중 몇 개 전략군을 커버하는지 계산 (3: 균형 조합, 2: 2전략, 1: 단일 전략 편중)
  const coveredFamiliesCount = STRATEGY_FAMILY_ORDER.filter((f) => (selectedFamilyCounts[f] || 0) > 0).length;
  // [Antigravity-Comment] 전략군 필터('ALL' 또는 특정 전략군 코드)에 따라 테이블에 실제로 렌더링할 봇 목록
  const filteredRankedBots = familyFilter === 'ALL'
    ? rankedBots
    : rankedBots.filter((b) => getBotStrategyFamily(b) === familyFilter);
  // [Antigravity-Comment] 주간 자동 로테이션은 명시적으로 false가 아닌 한 활성(true)으로 간주
  const autoEnabled = weeklyRotation?.enabled !== false;
  const lastSummary = weeklyRotation?.lastSummary;

  return (
    <div className="virtual-arena-wrap">
      {/* [Antigravity-Comment] 상단 배너 카드: 아레나 개요, 주요 액션 버튼(주간 1위 선출/자동 로테이션/수동 확정/백테스팅/새로고침/초기화), 최근 로테이션 이력 */}
      {/* Top Banner Card */}
      <div className="board-card" style={{ borderColor: '#8b5cf6', background: 'linear-gradient(135deg, #101526, #1e1b4b)', marginBottom: '20px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '14px' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <h2 style={{ fontSize: '18px', fontWeight: 800, margin: 0, color: '#f8fafc' }}>
                ⚡ {bots?.length || 11}대 퀀트 봇 상시 가상 경쟁 아레나 (Pure Algorithm Only)
              </h2>
              <span className="badge-live-pulse">
                <span className="mode-pulse-dot virtual" style={{ width: '7px', height: '7px' }}></span>
                24시간 상시 가상 경쟁
              </span>
            </div>
            <p style={{ fontSize: '12.5px', color: '#cbd5e1', marginTop: '6px', lineHeight: 1.6, marginBottom: 0 }}>
              • {bots?.length || 11}개 봇 모두 <strong>Gemini LLM 호출 없이 100% 순수 퀀트 수식 지표</strong>로 24시간 자율 가상 매매를 수행합니다.<br />
              • <strong>전략군별 주간 1위 자동 선출</strong>을 실행하면 최근 7일 시가평가 수익률·승률 기반 3대 전략군 1위 봇을 실전 담당으로 무중단 교체합니다. (보유 포지션 끝까지 책임 청산)
            </p>
          </div>

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            {onRotateWeeklyTopBots && (
              <button
                className="btn-action"
                style={{
                  fontWeight: 700,
                  background: 'linear-gradient(135deg, #f59e0b, #d97706)',
                  color: '#0f172a',
                  border: '1px solid #fbbf24',
                  opacity: isRotatingWeekly ? 0.7 : 1,
                  cursor: isRotatingWeekly ? 'not-allowed' : 'pointer',
                }}
                disabled={isRotatingWeekly}
                onClick={() => !isRotatingWeekly && onRotateWeeklyTopBots()}
                title="최근 7일 시가 평가 복합점수 기준 3대 전략군(BREAKOUT·TREND·REVERSION) 1위 봇 3대로 실전 담당 즉시 교체"
              >
                {isRotatingWeekly ? '🏆 주간 1위 선출 및 교체 중...' : '🏆 전략군별 주간 1위 자동 선출'}
              </button>
            )}
            {onToggleWeeklyAuto && (
              <button
                className="btn-action"
                style={{
                  fontWeight: 700,
                  background: autoEnabled ? 'rgba(16, 185, 129, 0.18)' : 'rgba(51, 65, 85, 0.7)',
                  color: autoEnabled ? '#34d399' : '#94a3b8',
                  border: autoEnabled ? '1px solid rgba(52, 211, 153, 0.5)' : '1px solid rgba(148, 163, 184, 0.3)',
                }}
                onClick={onToggleWeeklyAuto}
                title="매주 월요일 오전 08:30 KST(개장 30분 전) 전략군별 주간 1위 자동 로테이션 활성 여부"
              >
                🔄 자동 로테이션 ON/OFF: {autoEnabled ? '🟢 ON (월 08:30)' : '⚪ OFF'}
              </button>
            )}
            <button
              className="btn-action success"
              style={{
                fontWeight: 700,
                background: selectedIds.length >= 1 && selectedIds.length <= 3 ? 'linear-gradient(135deg, #10b981, #059669)' : undefined,
                border: selectedIds.length >= 1 && selectedIds.length <= 3 ? '1px solid #34d399' : undefined,
                opacity: isSelecting ? 0.7 : 1,
                cursor: isSelecting ? 'not-allowed' : 'pointer',
              }}
              disabled={isSelecting}
              onClick={() => {
                if (isSelecting) return;
                onSelectRealBots && onSelectRealBots(selectedIds);
              }}
            >
              {isSelecting
                ? `⚡ ${selectedIds.length}개 봇 실전 확정 및 설정 이동 중...`
                : `✅ 수동 선택 확정 (${selectedIds.length}/3)`}
            </button>
            <button
              className="btn-action"
              onClick={onFastReplay}
              disabled={isReplaying}
              title="실제 과거 30영업일 KRX 일봉 OHLCV 차트(사전 65봉 지표 워밍업 포함)로 11대 알고리즘 백테스팅 수행 및 가상 원장 반영"
            >
              {isReplaying ? '📊 백테스팅 중...' : '📊 과거 30영업일 실데이터 백테스팅'}
            </button>
            {onRefreshLeaderboard && (
              <button className="btn-action" onClick={onRefreshLeaderboard}>
                🔄 새로고침
              </button>
            )}
            <button className="btn-action danger" onClick={onResetVirtualAll}>
              ⚠️ 가상 전체 초기화
            </button>
          </div>
        </div>

        {/* [Antigravity-Comment] 최근 주간 로테이션 실행 결과(선출 날짜, 트리거 방식, 전략군별 1위 봇 및 자본 배분 비중) 및 다음 스케줄 안내 스트립 */}
        {/* 최근 주간 로테이션 요약 스트립 */}
        <div style={{ marginTop: '12px', padding: '9px 12px', borderRadius: '8px', background: 'rgba(15, 23, 42, 0.55)', border: '1px solid rgba(148, 163, 184, 0.2)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', fontSize: '11.5px', color: '#cbd5e1' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <strong style={{ color: '#fbbf24' }}>🏆 최근 주간 로테이션:</strong>
            {lastSummary?.winners?.length > 0 ? (
              <>
                <span style={{ color: '#94a3b8' }}>
                  {weeklyRotation.lastRotationDate || lastSummary.rotatedDateKst} ({lastSummary.trigger === 'AUTO_MONDAY_0830' ? '자동 월 08:30' : '수동 선출'})
                </span>
                {lastSummary.winners.map((w) => (
                  <span
                    key={w.bot_id}
                    style={{
                      background: 'rgba(99, 102, 241, 0.16)',
                      border: '1px solid rgba(129, 140, 248, 0.35)',
                      borderRadius: '6px',
                      padding: '2px 7px',
                      color: '#e0e7ff',
                      fontWeight: 600,
                    }}
                  >
                    {w.strategy_family}: {w.nickname || w.name} ({Number(w.weekly_return_pct) >= 0 ? '+' : ''}{w.weekly_return_pct}% · 비중 {w.ratio}%)
                  </span>
                ))}
              </>
            ) : (
              <span style={{ color: '#94a3b8' }}>아직 주간 로테이션 이력이 없습니다. 상단 버튼으로 즉시 1위 3대 봇을 선출할 수 있습니다.</span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <span style={{ color: autoEnabled ? '#34d399' : '#94a3b8', fontWeight: 600 }}>
              ⏰ 다음 자동 스케줄: {autoEnabled ? (weeklyRotation?.nextScheduledKst || '매주 월요일 08:30 KST') : '일시 중지(OFF)'}
            </span>
            {onToggleWeeklyAuto && (
              <button
                type="button"
                onClick={onToggleWeeklyAuto}
                style={{
                  cursor: 'pointer',
                  padding: '3px 10px',
                  borderRadius: '999px',
                  fontSize: '11px',
                  fontWeight: 700,
                  background: autoEnabled ? 'rgba(16, 185, 129, 0.22)' : 'rgba(71, 85, 105, 0.6)',
                  color: autoEnabled ? '#34d399' : '#cbd5e1',
                  border: autoEnabled ? '1px solid rgba(52, 211, 153, 0.55)' : '1px solid rgba(148, 163, 184, 0.4)',
                }}
              >
                자동 로테이션 {autoEnabled ? 'ON 🟢' : 'OFF ⚪'}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* [Antigravity-Comment] 11대 퀀트 봇 실시간 수익률 리그 리더보드 카드 */}
      {/* 11 Bots Arena Table */}
      <div className="board-card" style={{ marginBottom: '24px' }}>
        <div className="card-title-row" style={{ flexWrap: 'wrap', gap: '10px' }}>
          <div className="card-title">🏆 {bots?.length || 11}대 퀀트 알고리즘 실시간 수익률 리그 리더보드</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            {/* [Antigravity-Comment] 현재 선택된 봇들의 전략군(돌파/추세/회귀) 분포 및 다각화 균형 상태 표시 */}
            <span style={{ fontSize: '12px', color: '#cbd5e1', background: 'rgba(15, 23, 42, 0.7)', padding: '4px 10px', borderRadius: '6px', border: '1px solid rgba(148, 163, 184, 0.25)' }}>
              선택 조합: <strong style={{ color: '#fbbf24' }}>🚀 돌파 {selectedFamilyCounts.BREAKOUT}</strong> · <strong style={{ color: '#38bdf8' }}>📈 추세 {selectedFamilyCounts.TREND}</strong> · <strong style={{ color: '#34d399' }}>🎯 회귀 {selectedFamilyCounts.REVERSION}</strong>
              {selectedIds.length > 0 && (
                <span style={{ marginLeft: '6px', color: coveredFamiliesCount >= 3 ? '#34d399' : coveredFamiliesCount >= 2 ? '#93c5fd' : '#fbbf24', fontWeight: 600 }}>
                  ({coveredFamiliesCount >= 3 ? '3대 전략 균형' : coveredFamiliesCount === 2 ? '2전략 조합' : '단일 전략 편중'})
                </span>
              )}
            </span>
            <span style={{ fontSize: '12px', color: selectedIds.length >= 1 && selectedIds.length <= 3 ? '#34d399' : '#f59e0b', fontWeight: 600 }}>
              실전 지정 봇: {selectedIds.length} / 3개 선택됨 {selectedIds.length >= 1 && selectedIds.length <= 3 ? '✓ 선택 가능 (최대 3개)' : '(1~3개 선택 필요)'}
            </span>
          </div>
        </div>

        {/* [Antigravity-Comment] 3대 전략군 필터 버튼 바 및 순위 정렬 기준(최근 7일 / 누적) 전환 토글 */}
        {/* 3대 전략군 식별 필터 & Soft Regime Routing 안내 */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '14px', padding: '10px 12px', background: 'rgba(15, 23, 42, 0.55)', borderRadius: '8px', border: '1px solid rgba(148, 163, 184, 0.16)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
            <span style={{ fontSize: '11.5px', color: '#94a3b8', fontWeight: 600, marginRight: '4px' }}>3대 전략군 구분:</span>
            <button
              type="button"
              onClick={() => setFamilyFilter('ALL')}
              style={{
                cursor: 'pointer',
                padding: '4px 10px',
                borderRadius: '999px',
                fontSize: '11.5px',
                fontWeight: 700,
                background: familyFilter === 'ALL' ? 'rgba(99, 102, 241, 0.25)' : 'rgba(30, 41, 59, 0.8)',
                color: familyFilter === 'ALL' ? '#e0e7ff' : '#94a3b8',
                border: familyFilter === 'ALL' ? '1px solid #818cf8' : '1px solid rgba(148, 163, 184, 0.25)',
              }}
            >
              전체 ({bots.length})
            </button>
            {STRATEGY_FAMILY_ORDER.map((famCode) => {
              // [Antigravity-Comment] 전략군 코드별 메타데이터(아이콘, 라벨, 색상, 레짐 힌트) 조회
              const meta = STRATEGY_FAMILY_META[famCode];
              const isActive = familyFilter === famCode;
              return (
                <button
                  key={famCode}
                  type="button"
                  title={meta.regimeHint}
                  onClick={() => setFamilyFilter(famCode)}
                  style={{
                    cursor: 'pointer',
                    padding: '4px 10px',
                    borderRadius: '999px',
                    fontSize: '11.5px',
                    fontWeight: 700,
                    background: isActive ? meta.bg : 'rgba(30, 41, 59, 0.8)',
                    color: isActive ? meta.color : '#cbd5e1',
                    border: isActive ? `1px solid ${meta.color}` : '1px solid rgba(148, 163, 184, 0.25)',
                  }}
                >
                  {meta.icon} {meta.shortLabel} · {meta.code} ({totalFamilyCounts[famCode] || 0})
                </button>
              );
            })}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <div style={{ display: 'inline-flex', background: 'rgba(15, 23, 42, 0.7)', borderRadius: '6px', border: '1px solid rgba(148, 163, 184, 0.25)', padding: '2px' }}>
              <button
                type="button"
                onClick={() => setSortBy('WEEKLY')}
                style={{
                  cursor: 'pointer',
                  padding: '3px 8px',
                  borderRadius: '4px',
                  fontSize: '11px',
                  fontWeight: 700,
                  border: 'none',
                  background: sortBy === 'WEEKLY' ? 'rgba(245, 158, 11, 0.25)' : 'transparent',
                  color: sortBy === 'WEEKLY' ? '#fbbf24' : '#94a3b8',
                }}
              >
                🏆 최근 7일 순위
              </button>
              <button
                type="button"
                onClick={() => setSortBy('TOTAL')}
                style={{
                  cursor: 'pointer',
                  padding: '3px 8px',
                  borderRadius: '4px',
                  fontSize: '11px',
                  fontWeight: 700,
                  border: 'none',
                  background: sortBy === 'TOTAL' ? 'rgba(99, 102, 241, 0.25)' : 'transparent',
                  color: sortBy === 'TOTAL' ? '#a5b4fc' : '#94a3b8',
                }}
              >
                📈 누적 순위
              </button>
            </div>
            <div style={{ fontSize: '11px', color: '#94a3b8' }}>
              💡 전략군별 1위를 고르게 조합하면 강세/횡보/급락장 전환에 자동 대응합니다.
            </div>
          </div>
        </div>

        {/* [Antigravity-Comment] 봇별 순위·선택·전략군·자산·수익률·승률 테이블 (행 클릭 시 하단 상세 테이블 대상 봇 전환) */}
        <div className="table-wrapper">
          <table className="custom-table">
            <thead>
              <tr>
                <th style={{ width: '50px' }}>순위</th>
                <th style={{ width: '145px' }}>실전 담당 선택 (1~3개)</th>
                <th style={{ width: '175px' }}>전략군 / 주간 1위</th>
                <th style={{ width: '110px' }}>가상 거래 상태</th>
                <th>봇 이름 / 퀀트 알고리즘</th>
                <th>가상 평가자산</th>
                <th>최근 7일 수익률</th>
                <th>누적 수익률</th>
                <th>실현 손익금</th>
                <th>승률 (거래수)</th>
                <th>익절 / 손절</th>
              </tr>
            </thead>
            <tbody>
              {filteredRankedBots.map((bot, idx) => {
                // [Antigravity-Comment] 필터와 무관하게 전체 순위 Map에서 해당 봇의 종합 순위 조회 (미매핑 시 목록 인덱스+1 폴백)
                const overallRank = overallRankMap.get(bot.bot_id) || idx + 1;
                const isChecked = selectedIds.includes(bot.bot_id);
                const isSelectedForDetail = bot.bot_id === selectedArenaBotId;
                const ret = Number(bot.virtual_return_pct || 0);
                const wRet = Number(bot.weekly_return_pct || 0);
                const wProfit = Number(bot.weekly_profit_krw || 0);
                const pKrw = Number(bot.virtual_profit_krw || 0);
                const isTop1 = overallRank === 1;
                const isWeeklyTop = Boolean(bot.is_family_weekly_top);
                const familyMeta = getStrategyFamilyMeta(bot);
                // [Antigravity-Comment] 실전 선출에서는 해제되었으나 과거에 진입한 실전 미청산 포지션을 끝까지 책임 청산 중인 상태(Position Stickiness)
                const isStickinessWaiting = Number(bot.is_real_selected) === 0 && Number(bot.real_open_count || 0) > 0;

                return (
                  <tr
                    key={bot.bot_id}
                    onClick={() => setSelectedArenaBotId(bot.bot_id)}
                    style={{
                      cursor: 'pointer',
                      background: isSelectedForDetail
                        ? 'rgba(99, 102, 241, 0.16)'
                        : isWeeklyTop
                        ? 'rgba(245, 158, 11, 0.06)'
                        : isChecked
                        ? 'rgba(59, 130, 246, 0.08)'
                        : undefined,
                      borderLeft: isSelectedForDetail
                        ? '4px solid #818cf8'
                        : isWeeklyTop
                        ? '3px solid #f59e0b'
                        : isChecked
                        ? '3px solid #3b82f6'
                        : '3px solid transparent',
                    }}
                    title="클릭하여 하단에서 이 봇의 상세 체결 및 실현 손익 내역 확인"
                  >
                    <td>
                      <strong style={{ color: isTop1 ? '#fbbf24' : '#94a3b8' }}>
                        {isTop1 ? '👑 1' : `#${overallRank}`}
                      </strong>
                    </td>
                    <td>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontSize: '12px' }}>
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={() => toggleBotSelection(bot.bot_id)}
                          style={{ cursor: 'pointer', accentColor: '#3b82f6' }}
                        />
                        <span style={{ color: isChecked ? '#60a5fa' : '#94a3b8', fontWeight: isChecked ? 700 : 400 }}>
                          {isChecked ? '★ 실전 담당' : '선택'}
                        </span>
                      </label>
                      {isStickinessWaiting && (
                        <div
                          title="실전 선택 해제되었으나 기존 보유 포지션을 원 소유 봇 수식으로 끝까지 책임 청산 중"
                          style={{
                            marginTop: '4px',
                            fontSize: '10px',
                            color: '#fcd34d',
                            background: 'rgba(245, 158, 11, 0.12)',
                            border: '1px solid rgba(245, 158, 11, 0.3)',
                            borderRadius: '4px',
                            padding: '1px 5px',
                            display: 'inline-block',
                          }}
                        >
                          🛡️ 청산 대기({bot.real_open_count}건)
                        </div>
                      )}
                    </td>
                    <td>
                      <StrategyFamilyBadge bot={bot} showCode />
                      {isWeeklyTop && (
                        <div
                          style={{
                            marginTop: '4px',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '3px',
                            padding: '1px 6px',
                            borderRadius: '4px',
                            fontSize: '10.5px',
                            fontWeight: 700,
                            color: '#fbbf24',
                            background: 'rgba(245, 158, 11, 0.16)',
                            border: '1px solid rgba(251, 191, 36, 0.45)',
                          }}
                        >
                          👑 주간 전략군 1위
                        </div>
                      )}
                      <div style={{ fontSize: '10px', color: '#94a3b8', marginTop: '4px', lineHeight: 1.3 }}>
                        {familyMeta.code === 'BREAKOUT' && '강세 돌파 · 횡보 차단'}
                        {familyMeta.code === 'TREND' && '추세/눌림목 유연 대응'}
                        {familyMeta.code === 'REVERSION' && '횡보 최적 · 급락 92점+ 스나이프'}
                      </div>
                    </td>
                    <td>
                      <span className="status-pill green" style={{ fontSize: '11px', padding: '2px 7px' }}>
                        ● 상시 거래중
                      </span>
                    </td>
                    <td>
                      <div style={{ fontWeight: 700, color: '#f8fafc' }}>
                        {bot.name} <small style={{ color: '#818cf8' }}>({bot.nickname})</small>
                      </div>
                      <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                        {bot.description}
                      </div>
                    </td>
                    <td style={{ fontWeight: 600 }}>
                      <div>{Number(bot.virtual_total_assets || 1000000).toLocaleString()}원</div>
                      {(() => {
                        // [Antigravity-Comment] 시가평가(MTM) 총 손익 = 현재 가상 평가자산 - 가상 초기 자본금 (기본 100만 원)
                        const mtmPnl = Math.round(
                          Number(bot.virtual_total_assets || 1000000) - Number(bot.virtual_initial_capital || 1000000)
                        );
                        return (
                          <div style={{ fontSize: '11px', color: mtmPnl >= 0 ? '#34d399' : '#f87171' }}>
                            총 평가손익: {mtmPnl >= 0 ? `+${mtmPnl.toLocaleString()}원` : `${mtmPnl.toLocaleString()}원`}
                          </div>
                        );
                      })()}
                    </td>
                    <td className={wRet >= 0 ? 'num-up' : 'num-down'} style={{ fontWeight: 700, fontSize: '13px' }}>
                      <div>{wRet >= 0 ? `+${wRet.toFixed(2)}%` : `${wRet.toFixed(2)}%`}</div>
                      <div style={{ fontSize: '10.5px', color: '#94a3b8', fontWeight: 500 }}>
                        {wProfit >= 0 ? `+${wProfit.toLocaleString()}원` : `${wProfit.toLocaleString()}원`} · {bot.weekly_trade_count || 0}건
                      </div>
                    </td>
                    <td className={ret >= 0 ? 'num-up' : 'num-down'} style={{ fontWeight: 700, fontSize: '13px' }}>
                      {ret >= 0 ? `+${ret.toFixed(2)}%` : `${ret.toFixed(2)}%`}
                    </td>
                    <td className={pKrw >= 0 ? 'num-up' : 'num-down'}>
                      {pKrw >= 0 ? `+${pKrw.toLocaleString()}원` : `${pKrw.toLocaleString()}원`}
                    </td>
                    <td>
                      <span style={{ fontWeight: 600 }}>{bot.virtual_win_rate || 0}%</span>
                      <small style={{ color: '#94a3b8', marginLeft: '4px' }}>({bot.virtual_trade_count || 0}건)</small>
                    </td>
                    <td>
                      <span className="num-up">{bot.virtual_win_trades || 0}건</span> / <span className="num-down">{bot.virtual_loss_trades || 0}건</span>
                      <div style={{ fontSize: '10.5px', color: '#64748b', marginTop: '2px' }}>
                        목표: +{bot.take_profit_pct}% / -{Math.abs(bot.stop_loss_pct)}%
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* [Antigravity-Comment] 과거 30영업일 백테스팅 실행 결과(`replayResult`)가 존재할 때만 표시되는 성과 요약 리포트 카드 */}
      {/* Fast Replay Result Box */}
      {replayResult && (
        <div className="board-card" style={{ borderColor: '#3b82f6', background: 'linear-gradient(135deg, #131b2e, #1e293b)', marginBottom: '24px' }}>
          <div className="card-title-row">
            <div className="card-title">⚡ 30영업일 고속 시뮬레이션 성과 리포트</div>
            <span style={{ fontSize: '12px', color: '#60a5fa' }}>평가시각: {new Date(replayResult.evaluatedAt).toLocaleTimeString()}</span>
          </div>
          <div style={{ padding: '14px', backgroundColor: 'rgba(59, 130, 246, 0.1)', borderRadius: '8px', marginBottom: '16px', fontWeight: 600, color: '#93c5fd' }}>
            {replayResult.recommendation}
          </div>
        </div>
      )}

      {/* [Antigravity-Comment] 선택된 가상 봇(`selectedArenaBotId`)의 실시간 보유 포지션 테이블 (미선택 시 전체 가상 포지션 표시) */}
      {/* Real-time Virtual Positions Table - 선택된 가상 봇 포지션 */}
      <PositionsTable
        portfolio={virtualPositions}
        positions={virtualPositions.filter(
          (p) => !selectedArenaBotId || p.bot_id === selectedArenaBotId
        )}
        activeTradeMode="VIRTUAL"
      />

      {/* [Antigravity-Comment] 선택된 가상 봇(`selectedArenaBotId`)의 완료된 가상 매매 체결 내역 테이블 */}
      {/* Completed Virtual Trades Table - 각 봇의 거래 내역만 표시 */}
      <TradesTable
        trades={virtualTrades.filter(
          (t) => t.trade_mode === 'VIRTUAL' && t.bot_id === selectedArenaBotId
        )}
        activeTradeMode="VIRTUAL"
        selectedBot={bots.find((b) => b.bot_id === selectedArenaBotId)}
        bots={rankedBots}
        onSelectBot={(botId) => setSelectedArenaBotId(botId)}
      />
    </div>
  );
}
