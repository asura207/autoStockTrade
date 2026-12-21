import { EntryConditionStats } from './EntryConditionStats';
import React, { useState } from "react";
import { StrategyFamilyBadge } from "../../utils/strategyFamilies";
import { api } from "../../services/api";

export const PARAM_META = {
  loss_exit_pct: { label: '추세 이탈 청산 손실률', unit: '%', step: 0.1, min: 0, max: 20, desc: '세전 손실이 이 값 이상이고 전략별 추세 이탈 조건도 충족하면 청산' },
  reentry_min: { label: '동일 종목 재진입 최소 대기', unit: '분', step: 1, min: 0, max: 1440, desc: '자동매수 시 청산 후 대기합니다. 기존 위험관리 대기가 더 길면 그 시간을 유지합니다. 일봉 시뮬레이션에는 적용되지 않습니다.' },
  downtrend_bars: { label: '연속 하락 차단', unit: '회', step: 1, min: 0, max: 20, desc: '연속 하락한 종가 횟수가 기준에 도달하면 역추세 매수 보류' },
  max_hold_min: { label: '최대 보유시간', unit: '분', step: 1, min: 0, max: 10080, desc: '휴장 시간을 포함한 경과 시간 기준으로 다음 거래 가능 시점에 청산 평가' },
  daily_entry_limit: { label: '종목별 일일 진입 한도', unit: '회', step: 1, min: 0, max: 100, desc: '현지 거래일 기준 봇별 동일 종목 매수 횟수 제한' },
  loss_streak_limit: { label: '종목별 연속 손실 한도', unit: '회', step: 1, min: 0, max: 50, desc: '당일 매수한 동일 종목의 연속 손실 후 재진입 보류' },
  k_factor: { label: '변동성 돌파 K 계수', unit: '배', step: 0.05, min: 0.2, max: 0.9, desc: '전일 변동폭(고가-저가) 대비 당일 돌파 목표가 가중치 (래리 윌리엄스 표준 0.5)' },
  vol_surge_ratio: { label: '최소 거래량 급증 배수', unit: '배', step: 0.1, min: 1.1, max: 5.0, desc: '평균 거래량 대비 최소 유입 거래량 배수 (2.0 = 200%)' },
  lookback_days: { label: '모멘텀 산출 기간', unit: '일', step: 1, min: 5, max: 60, desc: '상대 모멘텀 수익률을 계산할 과거 영업일 수' },
  min_inst_streak: { label: '외인·기관 연속 순매수', unit: '일', step: 1, min: 1, max: 10, desc: '외국인 및 기관 수급 연속 유입 최소 일수' },
  bb_period: { label: '볼린저 밴드 중심선 기간', unit: '일', step: 1, min: 10, max: 50, desc: '볼린저 밴드 이동평균 산출 기간 (표준 20일)' },
  bb_std: { label: '볼린저 밴드 표준편차(σ)', unit: 'σ', step: 0.1, min: 1.2, max: 3.0, desc: '하단 밴드 과매도 이탈 판정 표준편차 배수 (표준 2.0σ)' },
  rsi_low: { label: 'RSI 과매도 진입 기준선', unit: 'pt', step: 1, min: 15, max: 45, desc: '평균회귀 매수를 트리거할 RSI(14) 상한선' },
  fast: { label: 'MACD 단기 EMA', unit: '일', step: 1, min: 5, max: 20, desc: 'MACD 단기 지수이동평균 기간 (표준 12)' },
  slow: { label: 'MACD 장기 EMA', unit: '일', step: 1, min: 15, max: 40, desc: 'MACD 장기 지수이동평균 기간 (표준 26)' },
  signal: { label: 'MACD 시그널 기간', unit: '일', step: 1, min: 5, max: 15, desc: 'MACD 시그널선 산출 기간 (표준 9)' },
  vol_mult: { label: '거래량 폭발 배수', unit: '배', step: 0.2, min: 1.5, max: 6.0, desc: '골든크로스 동반 거래량 폭발 기준 (3.0 = 300%)' },
  atr_period: { label: 'ATR 변동성 산출 기간', unit: '일', step: 1, min: 5, max: 30, desc: '평균진폭(ATR) 계산 캔들 수' },
  multiplier: { label: 'SuperTrend ATR 배수', unit: '배', step: 0.2, min: 1.5, max: 5.0, desc: '상단 추세선 돌파 채널 폭 배수' },
  min_adx: { label: '최소 ADX 추세강도', unit: 'pt', step: 1, min: 15, max: 45, desc: '추세장 진입을 허용할 최소 ADX(14) 수치 (25 이상 강세장)' },
  ma_period: { label: '엔벨로프 중심 이평선', unit: '일', step: 1, min: 10, max: 60, desc: '이격도 산출 기준 이동평균선 기간' },
  envelope_pct: { label: '엔벨로프 하단 이격률', unit: '%', step: 0.5, min: -15.0, max: -2.0, desc: '중심선 대비 낙폭과대 매수 진입 이격도 (%)' },
  tenkan: { label: '일목 전환선 기간', unit: '일', step: 1, min: 5, max: 15, desc: '일목균형표 단기 전환선 주기 (표준 9)' },
  kijun: { label: '일목 기준선 기간', unit: '일', step: 1, min: 15, max: 40, desc: '일목균형표 중기 기준선 주기 (표준 26)' },
  senkou: { label: '일목 선행스팬B 기간', unit: '일', step: 1, min: 30, max: 80, desc: '구름대(양운) 산출 장기 주기 (표준 52)' },
  stoch_k: { label: 'Stoch-RSI %K 기간', unit: '일', step: 1, min: 5, max: 25, desc: '스토캐스틱 RSI %K 산출 기간' },
  stoch_d: { label: 'Stoch-RSI %D 스무딩', unit: '일', step: 1, min: 2, max: 10, desc: '스토캐스틱 RSI 시그널 %D 이동평균 기간' },
  vwap_margin: { label: 'VWAP 상단 지지 마진', unit: '비율', step: 0.001, min: 0.0, max: 0.02, desc: '당일 거래량가중평균가(VWAP) 대비 최소 상회 비율 (0.002 = +0.2%)' },
  ema_period: { label: '켈트너 중심 EMA 기간', unit: '일', step: 1, min: 10, max: 40, desc: '켈트너 채널 중심 지수이평선 기간' },
  atr_mult: { label: '켈트너 채널 ATR 배수', unit: '배', step: 0.1, min: 1.0, max: 3.0, desc: '스퀴즈 돌파 상단선 ATR 배수' },
  fast_ma: { label: '단기 정배열 이평선', unit: '일', step: 1, min: 10, max: 30, desc: '눌림목 지지 기준 단기 이동평균선 (표준 20일)' },
  slow_ma: { label: '장기 정배열 이평선', unit: '일', step: 1, min: 40, max: 120, desc: '추세 필터용 장기 이동평균선 (표준 60일)' },
  pullback_tolerance: { label: '20일선 눌림목 허용폭', unit: '±%', step: 0.1, min: 0.2, max: 2.5, desc: '단기 이평선 부근 지지 판정 허용 오차 (%)' },
  min_vol_ratio: { label: '잭 켈로그 최소 거래량 배수', unit: '배', step: 0.1, min: 1.5, max: 5.0, desc: '대장주 유동성 확인을 위한 평소 대비 거래량 배수 (2.0 = 200%)' },
  max_dist_from_high_pct: { label: '당일 고가 대비 최대 이격', unit: '%', step: 0.5, min: 1.0, max: 8.0, desc: '전고점 돌파 직전 눌림 허용 범위 (고가 대비 -3.5% 이내)' },
  vwap_stop_buffer: { label: 'VWAP 칼손절 버퍼 비율', unit: '배', step: 0.001, min: 0.98, max: 1.0, desc: 'VWAP 하향 이탈 칼손절 기준 (0.995 = VWAP -0.5% 이탈 시 즉시 손절)' },
  max_rsi: { label: '과열 추격 방지 최대 RSI', unit: 'pt', step: 1, min: 65, max: 88, desc: '극단적 고점(Euphoria) 추격 매수를 차단할 RSI 상한선' }
};

/**
 * [Antigravity-Comment]
 * 11대 퀀트 봇 알고리즘 파라미터 정밀 튜닝 및 저장 전 Walk-Forward Dry-Run 시뮬레이션 섹션 컴포넌트.
 *
 * 주요 역할:
 * - 전체 봇 또는 실전 담당 봇(`is_real_selected === 1`) 필터링 및 봇 선택 탭 전환
 * - 공통 리스크 파라미터(목표 익절률 %, 원칙 손절선 %, 최소 거래대금 억원) 및 전략별 `config_json` 세부 파라미터 편집
 * - 저장 전 DB 무변경 Walk-Forward 백테스트(`api.runWalkForward`) 실행 및 과최적화 경고(stabilityScore, WFE) 미리보기
 * - 개별 봇 / 전체 봇(`'ALL'`) 기본값 복원 확인 모달 및 즉시 저장 반영
 *
 * @param {object} props
 * @param {Array<object>} [props.bots=[]] - 전체 퀀트 봇 배열
 * @param {Function} [props.onSaveBotConfig] - 특정 봇의 수정 파라미터 저장 콜백 (`(botId, payload) => Promise<void>`)
 * @param {Function} [props.onResetBotConfig] - 특정 봇 또는 전체(`'ALL'`) 기본값 복원 콜백
 * @param {Function} [props.onShowModal] - 확인 모달 표시 콜백 (미전달 시 `window.confirm` 폴백 사용)
 * @returns {JSX.Element|null} 선택 가능한 봇이 없으면 `null` 반환
 */
export function BotStrategyTunerSection({ bots = [], onSaveBotConfig, onResetBotConfig, onShowModal }) {
  // [Antigravity-Comment] 봇 목록 필터 모드 ('ALL': 전체 봇 표시 | 'REAL_ONLY': 실전 담당 봇만 표시)
  const [filterMode, setFilterMode] = useState('ALL'); // 'ALL' | 'REAL_ONLY'
  // [Antigravity-Comment] 현재 튜닝 폼에 선택된 봇 ID
  const [activeBotId, setActiveBotId] = useState('');
  // [Antigravity-Comment] 목표 익절률 (단위: %, 기본값 4.0%)
  const [takeProfit, setTakeProfit] = useState(4.0);
  // [Antigravity-Comment] 원칙 손절선 (단위: % 음수, 기본값 -2.0%)
  const [stopLoss, setStopLoss] = useState(-2.0);
  // [Antigravity-Comment] 최소 거래대금 필터 (UI 입력 편의를 위해 '억 원' 단위 사용, 저장 시 * 100,000,000 변환, 기본값 50억원)
  const [minVolumeEok, setMinVolumeEok] = useState(50); // 억 단위 표시
  // [Antigravity-Comment] 현재 봇의 전략 고유 `config_json` 파싱 객체 (키-값 쌍)
  const [configObj, setConfigObj] = useState({});
  const [scope, setScope] = useState('ALL');
  const [stats, setStats] = useState(null);
  const [statsError, setStatsError] = useState('');
  // [Antigravity-Comment] 파라미터 저장 요청 진행 중 여부 (중복 클릭 방지)
  const [saving, setSaving] = useState(false);
  // [Antigravity-Comment] Walk-Forward Dry-Run 시뮬레이션 실행 중 여부
  const [dryRunning, setDryRunning] = useState(false);
  // [Antigravity-Comment] Walk-Forward Dry-Run 시뮬레이션 결과 객체 (train/test 수익률·승률·MDD·WFE·과최적화 경고)
  const [dryRunResult, setDryRunResult] = useState(null);
  // [Antigravity-Comment] Dry-Run 시뮬레이션 실패 시 표시할 에러 메시지
  const [dryRunError, setDryRunError] = useState('');

  // [Antigravity-Comment] 필터 모드에 따라 탭에 노출할 봇 목록 계산
  const visibleBots = filterMode === 'REAL_ONLY'
    ? bots.filter((b) => Number(b.is_real_selected) === 1)
    : bots;

  // [Antigravity-Comment] 활성 봇 객체 조회 (activeBotId가 없거나 목록에서 사라졌으면 필터 목록 첫 번째 -> 전체 첫 번째 순 폴백)
  const currentBot = bots.find((b) => b.bot_id === activeBotId) || visibleBots[0] || bots[0];

  // [Antigravity-Comment] 선택된 봇이나 봇의 DB 설정값이 바뀌면 폼 입력 상태 및 이전 Dry-Run 결과를 초기화/동기화
  React.useEffect(() => {
    if (!currentBot) return;
    if (activeBotId !== currentBot.bot_id) {
      setActiveBotId(currentBot.bot_id);
    }
    setTakeProfit(Number(currentBot.take_profit_pct ?? 4.0));
    // [Antigravity-Comment] 손절률은 항상 음수로 정규화하며, 0 입력/저장을 방지하기 위해 0이면 기본값 -2.0%로 폴백
    const rawSl = Number(currentBot.stop_loss_pct ?? -2.0);
    setStopLoss(rawSl === 0 ? -2.0 : -Math.abs(rawSl));
    // [Antigravity-Comment] 원(KRW) 단위의 최소 거래대금을 UI 표기 단위인 억 원(1e8)으로 반올림 변환
    setMinVolumeEok(Math.round(Number(currentBot.min_volume_krw ?? 5000000000) / 100000000));
    setDryRunResult(null);
    setDryRunError('');
    try {
      const parsed = typeof currentBot.config_json === 'string'
        ? JSON.parse(currentBot.config_json || '{}')
        : (currentBot.config_json || {});
      setConfigObj(parsed);
    } catch (_) {
      // [Antigravity-Comment] 손상된 JSON 문자열인 경우 크래시를 방지하고 빈 설정 객체로 폴백
      setConfigObj({});
    }
  }, [currentBot?.bot_id, currentBot?.take_profit_pct, currentBot?.stop_loss_pct, currentBot?.min_volume_krw, currentBot?.config_json]);

  if (!currentBot) return null;

  /**
   * [Antigravity-Comment]
   * 전략 고유 `config_json` 내 특정 파라미터 값을 갱신한다.
   *
   * @param {string} key - 변경할 파라미터 키 (예: `'k_factor'`)
   * @param {string|number} rawVal - 입력 컨트롤에서 전달된 원시 값 (숫자 변환 가능 시 number로 저장)
   * @returns {void}
   */
  const common = { daily_entry_limit: 0, loss_streak_limit: 0, max_hold_min: 0, ...configObj };
  delete common.markets;
  const strategy = currentBot?.strategy_type;
  if (['MEAN_REVERSION', 'ENVELOPE_REVERSAL'].includes(strategy)) common.downtrend_bars ??= 0;
  if (['DUAL_MOMENTUM','MACD_VOLUME','SUPERTREND','ICHIMOKU_BREAKOUT','KELTNER_SQUEEZE','MA_PULLBACK'].includes(strategy)) common.loss_exit_pct ??= 0;
  const visibleParams = scope === 'ALL' ? common : { ...common, ...configObj.markets?.[scope] };
  if (currentBot?.bot_id === 'bot_06_envelope_sniper' && scope !== 'ALL') {
    visibleParams.reentry_min ??= scope === 'US' ? 30 : 0;
  }
  const handleParamChange = (key, rawVal) => {
    setDryRunResult(null);
    if (scope !== 'ALL') {
      setConfigObj(prev => ({ ...prev, markets: { ...prev.markets,
        [scope]: { ...prev.markets?.[scope], [key]: Number(rawVal) } } }));
      return;
    }
    const num = Number(rawVal);
    setConfigObj((prev) => ({ ...prev, [key]: Number.isNaN(num) ? rawVal : num }));
  };

  /**
   * [Antigravity-Comment]
   * 현재 편집 중인 봇의 익절/손절/거래대금/전략 파라미터를 상위 저장 핸들러를 통해 DB에 반영한다.
   * 손절률은 음수로 강제 정규화하고, 최소 거래대금은 억 원 단위에서 원 단위(`* 100,000,000`)로 환산한다.
   *
   * @returns {Promise<void>}
   */
  const handleSave = async () => {
    if (!onSaveBotConfig) return;
    setSaving(true);
    try {
      const normalizedSl = Number(stopLoss) === 0 ? -2.0 : -Math.abs(Number(stopLoss));
      await onSaveBotConfig(currentBot.bot_id, {
        take_profit_pct: Number(takeProfit),
        stop_loss_pct: normalizedSl,
        min_volume_krw: Math.round(Number(minVolumeEok) * 100000000),
        config_json: configObj,
      });
    } finally {
      setSaving(false);
    }
  };

  /**
   * [Antigravity-Comment]
   * 현재 편집 중인 파라미터(`configOverride`)를 DB에 저장하지 않고 Walk-Forward 시뮬레이션으로 사전 검증한다.
   * 학습 40일 / 검증 20일 / 시드 100만원 기준으로 백엔드 `api.runWalkForward`를 호출한다.
   *
   * @returns {Promise<void>}
   */
  const handleDryRunBacktest = async () => {
    setDryRunning(true);
    setDryRunError('');
    try {
      const normalizedSl = Number(stopLoss) === 0 ? -2.0 : -Math.abs(Number(stopLoss));
      const res = await api.runWalkForward({
        botId: currentBot.bot_id,
        configOverride: {
          take_profit_pct: Number(takeProfit),
          stop_loss_pct: normalizedSl,
          min_volume_krw: Math.round(Number(minVolumeEok) * 100000000),
          config_json: configObj,
        },
        market: scope === 'US' ? 'US' : 'KR',
        trainDays: 20,
        testDays: 10,
        seedCapital: 10000000,
      });
      setDryRunResult(res?.result || null);
    } catch (err) {
      setDryRunError(err?.message || 'Dry-Run 시뮬레이션 실행 실패');
    } finally {
      setDryRunning(false);
    }
  };

  /**
   * [Antigravity-Comment]
   * 개별 봇 또는 전체 봇의 파라미터 기본값 복원 전 사용자 확인 다이얼로그를 띄운다.
   * `onShowModal` prop이 제공되면 커스텀 모달을, 없으면 브라우저 기본 `window.confirm`을 사용한다.
   *
   * @param {string} targetBotId - 초기화 대상 봇 ID 또는 `'ALL'`
   * @param {string} title - 확인 모달 제목
   * @param {string} message - 확인 모달 본문 메시지
   * @returns {void}
   */
  const requestResetConfirm = (targetBotId, title, message) => {
    if (typeof onShowModal === 'function') {
      onShowModal({
        type: 'confirm',
        confirmColor: 'danger',
        confirmText: '🔄 기본값 복원',
        title,
        message,
        onConfirm: () => {
          if (onResetBotConfig) onResetBotConfig(targetBotId);
        },
      });
    } else if (typeof window !== 'undefined' && window.confirm(message)) {
      if (onResetBotConfig) onResetBotConfig(targetBotId);
    }
  };

  return (
    <div className="board-card" style={{ borderColor: 'rgba(59, 130, 246, 0.4)', marginBottom: '24px' }}>
      <div className="card-title-row">
        <div>
          <div className="card-title">🎛️ 11대 퀀트 봇 알고리즘 파라미터 정밀 튜닝</div>
          <p style={{ fontSize: '13px', color: '#94a3b8', margin: '4px 0 0 0', lineHeight: 1.5 }}>
            • 각 봇의 익절/손절 기준과 고유 기술적 지표 수식(<code>config_json</code>)을 실시간으로 조정합니다.<br />
            • 저장 즉시 다음 스케줄러 주기(7초)부터 가상 경쟁 아레나와 실전 매매 양쪽에 무중단 반영됩니다.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
          <button
            type="button"
            className={`btn-action ${filterMode === 'ALL' ? 'primary' : 'secondary'}`}
            style={{ padding: '6px 12px', fontSize: '12px' }}
            onClick={() => setFilterMode('ALL')}
          >
            전체 봇 ({bots.length}개)
          </button>
          <button
            type="button"
            className={`btn-action ${filterMode === 'REAL_ONLY' ? 'primary' : 'secondary'}`}
            style={{ padding: '6px 12px', fontSize: '12px', borderColor: '#f59e0b', color: filterMode === 'REAL_ONLY' ? '#fff' : '#f59e0b' }}
            onClick={() => setFilterMode('REAL_ONLY')}
          >
            ★ 실전 담당 봇만 보기
          </button>
          <button
            type="button"
            className="btn-action danger"
            style={{ padding: '6px 12px', fontSize: '12px' }}
            onClick={() =>
              requestResetConfirm(
                'ALL',
                '🔄 전체 봇 알고리즘 기본값 복원',
                `${bots.length || 11}개 모든 봇의 익절/손절 및 전략 파라미터(config_json)를 초기 권장 기본값으로 되돌리시겠습니까?`
              )
            }
          >
            🔄 전체 봇 기본값 복원
          </button>
        </div>
      </div>

      {/* 봇 선택 탭 리스트 */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', margin: '16px 0' }}>
        {visibleBots.map((b) => {
          const isSelected = b.bot_id === currentBot.bot_id;
          const isReal = Number(b.is_real_selected) === 1;
          return (
            <button
              key={b.bot_id}
              type="button"
              onClick={() => setActiveBotId(b.bot_id)}
              className={`btn-action ${isSelected ? 'primary' : 'secondary'}`}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                border: isReal ? (isSelected ? '2px solid #f59e0b' : '1px solid #f59e0b') : undefined,
                padding: '8px 12px',
                fontSize: '13px',
                fontWeight: isSelected ? 700 : 500,
                backgroundColor: isSelected ? undefined : (isReal ? 'rgba(245, 158, 11, 0.08)' : undefined),
              }}
            >
              {isReal && <span style={{ color: '#f59e0b' }}>★</span>}
              <span>{b.nickname || b.name}</span>
              <StrategyFamilyBadge bot={b} compact />
            </button>
          );
        })}
      </div>

      {/* 선택된 봇 상세 튜닝 폼 */}
      <div style={{ background: '#111827', padding: '18px', borderRadius: '10px', border: '1px solid rgba(255, 255, 255, 0.08)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', flexWrap: 'wrap', gap: '8px' }}>
          <div>
            <h4 style={{ margin: 0, fontSize: '16px', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              {currentBot.name}
              <small style={{ color: '#94a3b8', fontSize: '12px', fontWeight: 400 }}>
                ({currentBot.nickname} · {currentBot.strategy_type})
              </small>
              <StrategyFamilyBadge bot={currentBot} showCode />
              {Number(currentBot.is_real_selected) === 1 && (
                <span className="badge-mode real" style={{ fontSize: '11px', padding: '2px 8px' }}>★ 실전 담당</span>
              )}
            </h4>
            <p style={{ margin: '4px 0 0 0', fontSize: '12px', color: '#94a3b8' }}>{currentBot.description}</p>
          </div>
          <span style={{ fontSize: '13px', color: '#cbd5e1', background: 'rgba(255,255,255,0.06)', padding: '6px 12px', borderRadius: '6px' }}>
            가상 수익률: <strong style={{ color: (currentBot.virtual_return_pct ?? 0) >= 0 ? '#10b981' : '#ef4444' }}>
              {(currentBot.virtual_return_pct ?? 0) >= 0 ? `+${currentBot.virtual_return_pct}%` : `${currentBot.virtual_return_pct}%`}
            </strong>
          </span>
        </div>

        {/* 공통 리스크 관리 파라미터 (익절 / 손절 / 최소 거래대금) */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '14px', marginBottom: '18px' }}>
          <div style={{ background: 'rgba(0,0,0,0.3)', padding: '12px 14px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.06)' }}>
            <label style={{ fontSize: '12px', color: '#cbd5e1' }}><strong>📈 목표 익절률 (Take Profit %)</strong></label>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '6px' }}>
              <input
                type="number"
                step="0.1"
                min="0.5"
                max="50"
                className="input-field"
                style={{ flex: 1, padding: '6px 10px' }}
                value={takeProfit}
                onChange={(e) => setTakeProfit(e.target.value)}
              />
              <span style={{ fontSize: '13px', color: '#94a3b8' }}>%</span>
            </div>
          </div>

          <div style={{ background: 'rgba(0,0,0,0.3)', padding: '12px 14px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.06)' }}>
            <label style={{ fontSize: '12px', color: '#cbd5e1' }}><strong>🛡️ 원칙 손절선 (Stop Loss %)</strong></label>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '6px' }}>
              <input
                type="number"
                step="0.1"
                min="-30"
                max="-0.3"
                className="input-field"
                style={{ flex: 1, padding: '6px 10px' }}
                value={stopLoss}
                onChange={(e) => setStopLoss(e.target.value)}
              />
              <span style={{ fontSize: '13px', color: '#94a3b8' }}>%</span>
            </div>
          </div>

          <div style={{ background: 'rgba(0,0,0,0.3)', padding: '12px 14px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.06)' }}>
            <label style={{ fontSize: '12px', color: '#cbd5e1' }}><strong>💰 최소 거래대금 필터 (억 원)</strong></label>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '6px' }}>
              <input
                type="number"
                step="10"
                min="5"
                max="5000"
                className="input-field"
                style={{ flex: 1, padding: '6px 10px' }}
                value={minVolumeEok}
                onChange={(e) => setMinVolumeEok(e.target.value)}
              />
              <span style={{ fontSize: '13px', color: '#94a3b8', whiteSpace: 'nowrap' }}>억 원 이상</span>
            </div>
          </div>
        </div>

        {/* 전략 고유 config_json 세부 파라미터 동적 폼 */}
        <h5 style={{ margin: '0 0 10px 0', fontSize: '13px', color: '#cbd5e1' }}>
          전략 설정 범위{' '}
          <select aria-label="전략 설정 범위" className="input-field" style={{width: 'auto'}} value={scope}
            onChange={e => { setScope(e.target.value); setDryRunResult(null); }}>
            <option value="ALL">공통</option><option value="KR">국내</option><option value="US">미국</option>
          </select>
          {scope !== 'ALL' && <button type="button" onClick={() => {
            setConfigObj(prev => ({ ...prev, markets: { ...prev.markets, [scope]: {} } }));
            setDryRunResult(null);
          }}>이 시장의 설정 초기화</button>}
          {currentBot?.bot_id === 'bot_06_envelope_sniper' && <p>재진입 최소 대기는 시장별로 설정합니다. 기본값은 미국 30분, 국내 0분입니다.</p>}
          <p>시장별 수정값이 공통값보다 우선합니다. 추가 청산·진입 제한은 0이면 꺼집니다.</p>
        </h5>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '14px' }}>
          {Object.entries(visibleParams).map(([key, val]) => {
            const meta = PARAM_META[key] || {
              label: key,
              unit: '',
              step: 0.1,
              min: -100,
              max: 1000,
              desc: `${key} 파라미터 설정값`,
            };
            return (
              <div
                key={key}
                style={{
                  background: 'rgba(0,0,0,0.25)',
                  padding: '12px 14px',
                  borderRadius: '8px',
                  border: '1px solid rgba(255,255,255,0.05)',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ fontSize: '13px', color: '#e2e8f0' }}>{meta.label}</strong>
                  <code style={{ fontSize: '11px', color: '#94a3b8', background: 'rgba(255,255,255,0.06)', padding: '2px 5px', borderRadius: '4px' }}>{key}</code>
                </div>
                <p style={{ margin: '4px 0 8px 0', fontSize: '11px', color: '#94a3b8', minHeight: '32px' }}>
                  {meta.desc}
                </p>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <input
                    type="range"
                    min={meta.min}
                    max={meta.max}
                    step={meta.step}
                    value={val}
                    onChange={(e) => handleParamChange(key, e.target.value)}
                    style={{ flex: 1, accentColor: '#3b82f6' }}
                  />
                  <input
                    type="number"
                    min={meta.min}
                    max={meta.max}
                    step={meta.step}
                    value={val}
                    onChange={(e) => handleParamChange(key, e.target.value)}
                    className="input-field"
                    style={{ width: '85px', padding: '4px 6px', fontSize: '12px', textAlign: 'center' }}
                  />
                  <span style={{ fontSize: '12px', color: '#94a3b8', width: '30px' }}>{meta.unit}</span>
                </div>
              </div>
            );
          })}
        </div>

        <div style={{marginTop: 16, fontSize: 13}}>
          <button type="button" onClick={async () => {
            setStatsError('');
            try { setStats(await api.getStrategyStats()); }
            catch (err) { setStatsError(err.message); }
          }}>진입 조건별 탈락률 · 청산 성적 · 신호 통계 조회</button>
          {statsError && <p role="alert">통계를 불러오지 못했습니다. {statsError}</p>}
          {stats && <EntryConditionStats rows={stats.conditions} botId={currentBot.bot_id} scope={scope} />}
          {stats && <div style={{maxHeight: 180, overflowY: 'auto'}}>
            <p>청산 손익 · 기록 시작 전 거래는 legacy로 표시됩니다.</p>
            {stats.performance.filter(r => r.bot_id === currentBot.bot_id).map(r =>
              <div key={r.version + r.trade_mode}>{r.version} · {r.trade_mode} · {r.trades}건 중 {r.wins}승 · {Number(r.net_krw).toLocaleString()}원</div>)}
            <p>신호 및 차단 횟수 · BUY는 매수 신호이며 체결 수와 다를 수 있습니다.</p>
            {stats.signals.filter(r => r.bot_id === currentBot.bot_id).map(r =>
              <div key={[r.trade_day,r.algo_version,r.trade_mode,r.market,r.reason].join('/')}>
                {r.trade_day} · {r.algo_version} · {r.trade_mode} · {r.market} · {r.reason} · {r.hits}회
              </div>)}
          </div>}
          <p>저장 일봉 기준 · {scope === 'US' ? '미국' : '국내'} · 초기 자금 1천만 원 · 장중 VWAP 및 분 단위 제한은 일봉으로 검증할 수 없습니다.</p>
        </div>
        {/* 저장 전 Walk-Forward Dry-Run 시뮬레이션 미리보기 결과 카드 */}
        {dryRunError && (
          <div style={{ marginTop: '14px', padding: '10px 14px', borderRadius: '8px', background: 'rgba(239, 68, 68, 0.12)', border: '1px solid rgba(239, 68, 68, 0.35)', color: '#fca5a5', fontSize: '12.5px' }}>
            ⚠️ Dry-Run 시뮬레이션 오류: {dryRunError}
          </div>
        )}
        {dryRunResult && (
          <div style={{ marginTop: '14px', padding: '14px 16px', borderRadius: '8px', background: 'rgba(15, 23, 42, 0.85)', border: '1px solid rgba(56, 189, 248, 0.35)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
              <strong style={{ fontSize: '13px', color: '#38bdf8' }}>
                🔍 Walk-Forward Dry-Run 시뮬레이션 미리보기 (학습 {dryRunResult.trainDays}일 / 검증 {dryRunResult.testDays}일 · {dryRunResult.market} · 검증 비용 {dryRunResult.test.executionCostsKrw.toLocaleString()}원)
              </strong>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <span
                  style={{
                    fontSize: '11.5px',
                    fontWeight: 700,
                    padding: '3px 8px',
                    borderRadius: '999px',
                    background: (dryRunResult.insufficient || dryRunResult.overfitWarning) ? 'rgba(245, 158, 11, 0.16)' : 'rgba(16, 185, 129, 0.14)',
                    border: (dryRunResult.insufficient || dryRunResult.overfitWarning) ? '1px solid rgba(245, 158, 11, 0.45)' : '1px solid rgba(16, 185, 129, 0.4)',
                    color: (dryRunResult.insufficient || dryRunResult.overfitWarning) ? '#fbbf24' : '#34d399',
                  }}
                  title={dryRunResult.overfitReason || ''}
                >
                  {dryRunResult.insufficient ? '표본 부족 · 안정도 판정 보류' : dryRunResult.overfitWarning
                    ? `⚠️ 과최적화 위험 (안정도 ${dryRunResult.stabilityScore ?? 0}점 · WFE ${dryRunResult.wfePct ?? 0}%)`
                    : `✅ 검증 안정성 양호 (안정도 ${dryRunResult.stabilityScore ?? 100}점 · WFE ${dryRunResult.wfePct ?? 100}%)`}
                </span>
                {dryRunResult.delta && (
                  <span style={{
                    fontSize: '12px',
                    fontWeight: 700,
                    color: dryRunResult.delta.returnPctDiff >= 0 ? '#ef4444' : '#3b82f6',
                  }}>
                    현재 저장 설정 대비 검증 수익률: {dryRunResult.delta.returnPctDiff >= 0 ? `+${dryRunResult.delta.returnPctDiff}%p` : `${dryRunResult.delta.returnPctDiff}%p`}
                  </span>
                )}
              </div>
            </div>
            {dryRunResult.overfitReason && (
              <div style={{
                marginBottom: '10px',
                fontSize: '11.5px',
                color: (dryRunResult.insufficient || dryRunResult.overfitWarning) ? '#fcd34d' : '#94a3b8',
              }}>
                • 진단: {dryRunResult.overfitReason}
              </div>
            )}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '10px', fontSize: '12px' }}>
              <div style={{ background: 'rgba(0,0,0,0.3)', padding: '10px', borderRadius: '6px' }}>
                <div style={{ color: '#94a3b8' }}>검증(OOS) 예상 수익률</div>
                <div style={{ fontSize: '15px', fontWeight: 700, color: (dryRunResult.test?.returnPct || 0) >= 0 ? '#ef4444' : '#3b82f6', marginTop: '2px' }}>
                  {(dryRunResult.test?.returnPct || 0) >= 0 ? `+${dryRunResult.test?.returnPct}%` : `${dryRunResult.test?.returnPct}%`}
                </div>
              </div>
              <div style={{ background: 'rgba(0,0,0,0.3)', padding: '10px', borderRadius: '6px' }}>
                <div style={{ color: '#94a3b8' }}>검증 승률 / 거래수</div>
                <div style={{ fontSize: '14px', fontWeight: 700, color: '#f8fafc', marginTop: '2px' }}>
                  {dryRunResult.test?.winRate ?? 0}% ({dryRunResult.test?.totalTrades ?? 0}건)
                </div>
              </div>
              <div style={{ background: 'rgba(0,0,0,0.3)', padding: '10px', borderRadius: '6px' }}>
                <div style={{ color: '#94a3b8' }}>검증 최대 낙폭 (MDD)</div>
                <div style={{ fontSize: '14px', fontWeight: 700, color: '#3b82f6', marginTop: '2px' }}>
                  -{dryRunResult.test?.mddPct ?? 0}%
                </div>
              </div>
              <div style={{ background: 'rgba(0,0,0,0.3)', padding: '10px', borderRadius: '6px' }}>
                <div style={{ color: '#94a3b8' }}>검증 샤프 / 학습 수익률</div>
                <div style={{ fontSize: '13.5px', fontWeight: 700, color: '#cbd5e1', marginTop: '2px' }}>
                  SR {dryRunResult.test?.sharpeRatio ?? 0} · 학습 {(dryRunResult.train?.returnPct || 0) >= 0 ? `+${dryRunResult.train?.returnPct}%` : `${dryRunResult.train?.returnPct}%`}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* 하단 저장 및 개별 초기화 버튼 */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '18px', flexWrap: 'wrap', gap: '10px' }}>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn-action secondary"
              onClick={() =>
                requestResetConfirm(
                  currentBot.bot_id,
                  `↩️ [${currentBot.nickname || currentBot.name}] 기본값 복원`,
                  `[${currentBot.nickname || currentBot.name}]의 알고리즘 파라미터를 초기 기본값으로 되돌리시겠습니까?`
                )
              }
            >
              ↩️ 이 봇({currentBot.nickname || currentBot.name})만 기본값 복원
            </button>
            <button
              type="button"
              className="btn-action primary"
              disabled={dryRunning}
              onClick={handleDryRunBacktest}
              style={{ borderColor: 'rgba(56, 189, 248, 0.5)' }}
            >
              {dryRunning ? '⏳ 시뮬레이션 중...' : '🔍 저장 전 30일 시뮬레이션 미리보기'}
            </button>
          </div>
          <button
            type="button"
            className="btn-action success"
            disabled={saving}
            onClick={handleSave}
            style={{ fontWeight: 700 }}
          >
            {saving ? '저장 중...' : `💾 ${currentBot.nickname || currentBot.name} 파라미터 저장 및 즉시 적용`}
          </button>
        </div>
      </div>
    </div>
  );
}

