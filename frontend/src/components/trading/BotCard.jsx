/**
 * [Antigravity-Comment]
 * 파일명: BotCard.jsx
 * 역할: 자동매매 대시보드의 상단 봇 선택 탭, 선택된 봇의 실전/가상 매매 제어 액션 바,
 *       주간 자동 로테이션 제어 버튼 및 선택 봇의 핵심 운용 지표 카드(투자금·포지션·익절/손절·상태)를 렌더링한다.
 * 아키텍처 위치: frontend/src/components/trading/BotCard.jsx
 *   - 상위 트레이딩 보드에서 내려주는 봇 목록(bots) 및 선택 상태(selectedBot)를 시각화하고,
 *     사용자 제어 이벤트를 상위 핸들러(onBotAction, onRealToggle 등)로 위임하는 프레젠테이션·컨트롤 컴포넌트.
 * 주요 의존성:
 *   - react: UI 컴포넌트 렌더링
 *   - ../../utils/strategyFamilies: 봇 전략군(돌파·추세·회귀) 메타 정보 조회 및 배지 컴포넌트(StrategyFamilyBadge)
 */
import React from 'react';
import { StrategyFamilyBadge, getStrategyFamilyMeta } from '../../utils/strategyFamilies';

/**
 * [Antigravity-Comment]
 * ISO 타임스탬프 또는 날짜 문자열을 한국 표준시(KST, Asia/Seoul) 형식의 가독성 있는 문자열로 변환한다.
 * @param {string|number|Date} isoOrStr - 변환할 원본 일시 데이터
 * @returns {string} KST 기준 'YYYY. MM. DD. 오전/오후 HH:MM:SS' 형식 문자열 (빈 값이면 '', 파싱 실패 시 원본 문자열 반환)
 */
function formatKstTimestamp(isoOrStr) {
  if (!isoOrStr) return '';
  const d = new Date(isoOrStr);
  // [Antigravity-Comment] Date 파싱이 실패(Invalid Date)한 경우 화면 크래시 방지를 위해 원본 문자열을 그대로 반환
  if (isNaN(d.getTime())) return String(isoOrStr);
  return new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  }).format(d);
}

/**
 * [Antigravity-Comment]
 * 개별 자동매매 봇 선택 탭과 제어 패널, 요약 메트릭 카드를 출력하는 컴포넌트.
 * @param {Object} props
 * @param {Array<Object>} props.bots - 전체 봇 객체 배열 (실전 선정 여부, 가동 상태, 전략군, 자본금 정보 포함)
 * @param {string|number} props.selectedBotId - 현재 UI에서 선택된 봇의 고유 ID
 * @param {Function} props.setSelectedBotId - 봇 탭 클릭 시 선택 봇 ID를 변경하는 상태 setter
 * @param {Object|null} props.selectedBot - 현재 선택된 봇의 상세 객체
 * @param {Function} props.onBotAction - 가상/공통 봇 제어('START' | 'STOP' | 'RESET_VIRTUAL')를 수행하는 콜백
 * @param {Function} [props.onRealToggle] - 실전 투입 봇의 가동/중지를 전용 API로 전환하는 콜백 (botId, nextRunning)
 * @param {Object} [props.weeklyRotation] - 주간 1위 봇 자동 로테이션 설정 상태 (기본값: 매주 월요일 08:30 KST 활성화)
 * @param {boolean} [props.isRotatingWeekly=false] - 주간 1위 즉시 교체 API 요청 진행 중 여부 (중복 클릭 방지용)
 * @param {Function} [props.onRotateWeeklyTopBots] - 전략군별 주간 1위 봇 3대로 실전 담당을 즉시 교체하는 콜백
 * @param {Function} [props.onToggleWeeklyAuto] - 주간 자동 로테이션 ON/OFF 토글 콜백
 * @param {number} props.positionsCount - 현재 화면/모드 기준으로 보유 중인 포지션 건수
 * @param {string} props.activeTradeMode - 현재 활성화된 거래 모드 필터 ('REAL' | 'VIRTUAL' | 'ALL')
 * @returns {JSX.Element} 봇 탭 바, 제어 버튼 바, 4열 메트릭 카드 그리드
 */
export default function BotCard({
  bots,
  selectedBotId,
  setSelectedBotId,
  selectedBot,
  onBotAction,
  onRealToggle,
  weeklyRotation = { enabled: true, lastRotationDate: '', lastSummary: null, nextScheduledKst: '매주 월요일 08:30 KST' },
  isRotatingWeekly = false,
  onRotateWeeklyTopBots,
  onToggleWeeklyAuto,
  positionsCount,
  activeTradeMode,
}) {
  // [Antigravity-Comment] 선택된 봇의 실전 모드 판별 플래그 (문자열 'REAL' 또는 DB 정수 플래그 1 모두 허용)
  const isReal = selectedBot?.trade_mode === 'REAL' || selectedBot?.is_real_selected === 1;
  // [Antigravity-Comment] enabled 값이 명시적으로 false가 아닌 한(undefined 포함) 자동 로테이션 활성 상태로 간주
  const autoRotationEnabled = weeklyRotation?.enabled !== false;

  return (
    <>
      {/* [Antigravity-Comment] 상단 봇 선택 탭 영역: 각 봇의 전략군, 실전/가상 배지, 가동 상태를 한눈에 비교·선택 */}
      {/* Bot Selection Tabs */}
      <div className="bot-tabs-container">
        {bots.map((b) => {
          // [Antigravity-Comment] 현재 탭 선택 여부 및 실전/가상 구분에 따른 가동 상태(isActive) 계산
          // DB/API 응답에서 0/1 숫자 또는 boolean이 혼용될 수 있어 Number()로 정규화해 판정한다.
          const isSelected = selectedBotId === b.bot_id;
          const isRealRunning = Number(b.is_real_running) === 1;
          const isActive = Number(b.is_real_selected) === 1 ? isRealRunning : Boolean(b.is_running);
          const familyMeta = getStrategyFamilyMeta(b);
          return (
            <button
              key={b.bot_id}
              className={`bot-tab-btn ${b.is_real_selected === 1 ? 'real-mode' : 'virtual-mode'} ${isSelected ? 'active' : ''}`}
              onClick={() => setSelectedBotId(b.bot_id)}
              title={`${b.name} · ${familyMeta.label} (${familyMeta.code})`}
            >
              <span>{b.nickname || b.name}</span>
              <StrategyFamilyBadge bot={b} compact />
              {b.is_real_selected === 1 ? (
                <span className="badge-mode real">
                  💰 실전 {b.real_allocation_ratio || 0}%
                </span>
              ) : (
                <span className="badge-mode virtual">
                  🧪 가상
                </span>
              )}
              <span style={{ fontSize: '11px', color: isActive ? '#34d399' : '#94a3b8' }}>
                {isActive ? '🟢 가동' : '⚪ 정지'}
              </span>
            </button>
          );
        })}
      </div>

      {/* [Antigravity-Comment] 선택된 봇 제어 액션 바: 실전 봇과 가상 봇의 시작/중지 API 경로 및 리셋/주간 로테이션 버튼을 분기 표시 */}
      {/* Selected Bot Control Actions Bar */}
      {selectedBot && (
        <div className="bot-action-bar" style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center' }}>
          {/* [Antigravity-Comment] 실전 투입 봇은 onRealToggle 우선 호출(미전달 시 onBotAction 폴백), 가상 봇은 onBotAction('START'|'STOP') 호출 */}
          {selectedBot.is_real_selected === 1 ? (
            selectedBot.is_real_running ? (
              <button
                className="btn-action danger"
                onClick={() => onRealToggle ? onRealToggle(selectedBot.bot_id, false) : onBotAction('STOP')}
              >
                ⏹ 실전 거래 중지
              </button>
            ) : (
              <button
                className="btn-action success"
                onClick={() => onRealToggle ? onRealToggle(selectedBot.bot_id, true) : onBotAction('START')}
              >
                ▶ 실전 거래 시작
              </button>
            )
          ) : (
            selectedBot.is_running ? (
              <button className="btn-action danger" onClick={() => onBotAction('STOP')}>
                ⏹ 거래 중지
              </button>
            ) : (
              <button className="btn-action success" onClick={() => onBotAction('START')}>
                ▶ 거래 시작
              </button>
            )
          )}

          {/* [Antigravity-Comment] 안전장치: 실전 투입되지 않은 순수 가상 아레나 봇에 한해서만 가상 예수금·이력 리셋 허용 */}
          {selectedBot.trade_mode === 'VIRTUAL' && selectedBot.is_real_selected !== 1 && (
            <button className="btn-action danger" onClick={() => onBotAction('RESET_VIRTUAL')}>
              ⚠️ 가상 리셋
            </button>
          )}

          {/* [Antigravity-Comment] 매주 월요일 08:30 KST 자동 로테이션 토글 버튼 (콜백 전달 시에만 노출) */}
          {onToggleWeeklyAuto && (
            <button
              type="button"
              className="btn-action"
              style={{
                fontWeight: 700,
                background: autoRotationEnabled ? 'rgba(16, 185, 129, 0.18)' : 'rgba(51, 65, 85, 0.75)',
                color: autoRotationEnabled ? '#34d399' : '#94a3b8',
                border: autoRotationEnabled ? '1px solid rgba(52, 211, 153, 0.55)' : '1px solid rgba(148, 163, 184, 0.35)',
                cursor: 'pointer',
              }}
              onClick={onToggleWeeklyAuto}
              title="매주 월요일 오전 08:30 KST(개장 30분 전) 3대 전략군 주간 1위 봇 자동 교체 ON/OFF 전환"
            >
              🔄 자동 로테이션: {autoRotationEnabled ? 'ON (매주 월 08:30)' : 'OFF (수동 고정)'}
            </button>
          )}

          {/* [Antigravity-Comment] 최근 7일 가상 아레나 복합점수 기준 전략군별 1위 봇 즉시 교체 버튼 (중복 실행 방지를 위해 disabled 및 클릭 가드 적용) */}
          {onRotateWeeklyTopBots && (
            <button
              type="button"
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
              title="최근 7일 가상 경쟁 복합점수 기준 3대 전략군(돌파·추세·회귀) 1위 봇 3대로 실전 담당 즉시 교체"
            >
              {isRotatingWeekly ? '🏆 주간 1위 교체 중...' : '🏆 전략군별 주간 1위 즉시 교체'}
            </button>
          )}

          {/* [Antigravity-Comment] 우측 정렬 자율 매매 시스템 가동 상태 펄스 배지 */}
          <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span
              className="badge-live-pulse"
              style={{
                background: 'rgba(16, 185, 129, 0.12)',
                borderColor: 'rgba(16, 185, 129, 0.35)',
                color: '#34d399',
                fontSize: '12px',
                padding: '5px 12px',
              }}
            >
              <span className="mode-pulse-dot" style={{ background: '#10b981', width: '7px', height: '7px' }}></span>
              🤖 100% 전자동 알고리즘 자율 매매 시스템 가동 중
            </span>
          </div>
        </div>
      )}

      {/* [Antigravity-Comment] 선택된 봇 요약 지표 4열 그리드: 자본금(실전/가상 분기), 보유 포지션 수, 익절/손절 비율, 상태 메시지 및 갱신 시각 */}
      {/* Bot Metrics Summary */}
      {selectedBot && (
        <div className="metrics-grid">
          <div className="metric-card">
            <div className="metric-title">
              {selectedBot.is_real_selected === 1 ? '배정된 실전 투자금 (KRW)' : '가상 예수금 (KRW)'}
            </div>
            <div className="metric-value">
              {/* [Antigravity-Comment] 실전 봇은 real_allocated_capital -> allocated_capital -> 0 순으로 폴백, 원화 정수 반올림 후 천단위 콤마 표시 */}
              {selectedBot.is_real_selected === 1
                ? Math.round(Number(selectedBot.real_allocated_capital || selectedBot.allocated_capital || 0)).toLocaleString() + '원'
                : Math.round(Number(selectedBot.virtual_krw || 0)).toLocaleString() + '원'}
            </div>
            {selectedBot.is_real_selected === 1 && (
              <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '4px' }}>
                가용 잔고: {Math.round(Number(selectedBot.real_available_krw || 0)).toLocaleString()}원 ({selectedBot.real_allocation_ratio || 0}%)
              </div>
            )}
          </div>
          <div className="metric-card">
            <div className="metric-title">보유 중인 포지션 수</div>
            <div className="metric-value">
              {positionsCount}건
            </div>
          </div>
          <div className="metric-card">
            <div className="metric-title">목표 익절 / 손절 설정</div>
            <div className="metric-value">
              {/* [Antigravity-Comment] DB에 stop_loss_pct가 음수(-3) 또는 양수(3)로 저장되더라도 '-3%' 형태로 일관되게 표시하기 위해 Math.abs 적용 */}
              <span className="num-up">+{selectedBot.take_profit_pct}%</span> / <span className="num-down">-{Math.abs(selectedBot.stop_loss_pct)}%</span>
            </div>
          </div>
          <div className="metric-card">
            <div className="metric-title">현재 봇 상태 & 실행시간</div>
            <div style={{ fontSize: '13px', color: '#cbd5e1', marginTop: '6px', lineHeight: 1.4 }}>
              {/* [Antigravity-Comment] 실전/가상 모드별 전용 상태 메시지를 우선 표시하고 없으면 last_status_msg 및 기본 안내 문구로 폴백 */}
              {selectedBot.is_real_selected === 1 ? (selectedBot.real_status_msg || selectedBot.last_status_msg || '실전 대기 중') : (selectedBot.virtual_status_msg || selectedBot.last_status_msg || '상시 가상 경쟁 중')}
            </div>
            {selectedBot.updated_at && (
              <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '4px' }}>
                ({formatKstTimestamp(selectedBot.updated_at)} · ⚡자율엔진 실행)
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
