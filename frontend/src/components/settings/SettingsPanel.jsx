/**
 * [Antigravity-Comment]
 * @fileoverview autoStockTrader 시스템 설정 탭(SettingsPanel) 및 하위 설정 섹션 컴포넌트 모듈.
 *
 * 아키텍처 내 위치:
 * - `frontend/src/components/settings/SettingsPanel.jsx`
 * - 최상위 `App.jsx`의 '설정(Settings)' 탭에서 렌더링되며, 계좌 연동·자금 배분·봇 알고리즘 튜닝·
 *   매수 우선순위·보안 인증·주문 안전 방화벽(Risk Guard)·데이터 백업/복원 UI를 총괄한다.
 *
 * 주요 의존 모듈 및 외부 연동:
 * - `react` (`useState`, `useEffect`, `useRef`, `useCallback`): 로컬 폼 상태 및 상위 props 동기화 관리
 * - `StrategyFamilyBadge` (`../../utils/strategyFamilies`): 퀀트 봇의 전략군(돌파·추세·회귀) 배지 표시
 * - `api` (`../../services/api`): Walk-Forward Dry-Run 백테스트, Risk Guard 상태 조회/저장/대사/잠금 해제 API 호출
 *
 * 주요 Export:
 * - `default SettingsPanel`: 전체 설정 패널 메인 컴포넌트
 * - `PARAM_META`: 11대 퀀트 봇 `config_json` 세부 파라미터 메타데이터 사전
 * - `BotStrategyTunerSection`: 11대 퀀트 봇 알고리즘 파라미터 정밀 튜닝 섹션
 * - `RiskGuardSettingsSection`: 실전 주문 안전 방화벽 및 일일 킬스위치 제어 섹션
 */
import React, { useState } from 'react';
import { StrategyFamilyBadge } from '../../utils/strategyFamilies';
import { api } from "../../services/api";
import { PARAM_META, BotStrategyTunerSection } from "./BotStrategyTunerSection";
import { RiskGuardSettingsSection } from "./RiskGuardSettingsSection";

export { PARAM_META, BotStrategyTunerSection, RiskGuardSettingsSection };

/**
 * [Antigravity-Comment]
 * 시스템 전반 설정 및 실전/가상 매매 운영 제어 패널 컴포넌트.
 *
 * @param {object} props - 상위 앱(App)에서 전달되는 상태 및 핸들러 객체
 * @param {string} [props.appVersion] - 현재 애플리케이션 버전 문자열 (예: '0.0.7')
 * @param {object} [props.healthData] - 백엔드 헬스체크 응답 (로컬 Ollama 연결 상태 `ollama.reachable`, `ollama.model` 포함)
 * @param {object} [props.accountBalance] - 실시간 증권사 계좌 잔고 정보 (`real` 하위 또는 루트에 원화/달러 예수금·평가액 포함)
 * @param {object} props.budgetSettings - 실전/가상 예산 설정 상태 (`realTotalBudget`, `virtualTotalBudget`, `tossAvailableCash` 등)
 * @param {Function} props.setBudgetSettings - `budgetSettings` 상태 업데이트 setter
 * @param {object} [props.botRatios] - 봇별 비율 상태 (상위 전달 prop)
 * @param {Function} [props.setBotRatios] - `botRatios` 상태 업데이트 setter
 * @param {Array<object>} [props.bots=[]] - 전체 퀀트 봇 목록 (`bot_id`, `is_real_selected`, `real_allocation_ratio`, `config_json` 등 포함)
 * @param {object} [props.brokerConfig] - 증권사/AI 연동 설정 및 키 등록 여부 (`has_kiwoom_keys`, `has_toss_keys`, `has_gemini_key`, Ollama 설정)
 * @param {Array<string>} [props.purchasePriority] - 매수 우선순위 배열 (`['KR_UNIT', 'US_UNIT', 'US_FRACTIONAL']` 순서)
 * @param {Function} [props.setPurchasePriority] - 상위 매수 우선순위 상태 setter
 * @param {object} [props.gatePasscodeMeta] - 보안 게이트 패스코드 메타 정보 (`configured`, `isDefault`)
 * @param {string} [props.tunnelUrl] - 현재 활성화된 Cloudflare 보안 터널 HTTPS URL
 * @param {object} [props.weeklyRotation] - 주간 전략군 1위 자동 로테이션 설정 및 최근 실행 요약
 * @param {boolean} [props.isRotatingWeekly=false] - 주간 1위 선출/교체 API 실행 중 로딩 플래그
 * @param {Function} [props.onRotateWeeklyTopBots] - 즉시 주간 1위 선출 및 실전 봇 교체 실행 핸들러
 * @param {Function} [props.onToggleWeeklyAuto] - 주간 자동 로테이션 ON/OFF 토글 핸들러
 * @param {Function} [props.onSavePasscode] - 보안 게이트 패스코드 저장 핸들러
 * @param {Function} [props.onSavePriority] - 매수 우선순위 저장 핸들러
 * @param {Function} [props.onSaveBudget] - 가상 매매 총 운용 예산 저장 핸들러
 * @param {Function} [props.onSaveRealAllocation] - 실전 운영원금 및 선택 봇별 배분 비율 저장 핸들러 (`(effectiveBudget, allocations) => void`)
 * @param {Function} [props.onSaveBotConfig] - 개별 봇 전략 파라미터 저장 핸들러
 * @param {Function} [props.onResetBotConfig] - 개별 또는 전체(`'ALL'`) 봇 파라미터 기본값 복원 핸들러
 * @param {Function} [props.onSaveKeys] - 증권사/Gemini/Ollama 설정 저장 핸들러
 * @param {Function} [props.onExportBackup] - PostgreSQL 전체 데이터 JSON Export 핸들러
 * @param {Function} [props.onImportBackup] - JSON 백업 파일 Import(`onChange` 이벤트) 핸들러
 * @param {Function} [props.onGoToArena] - 가상 경쟁 아레나 탭으로 화면 전환하는 콜백
 * @param {Function} [props.onShowModal] - 공통 알림/확인 모달 표시 콜백
 * @param {object|null} [props.riskGuardStatus=null] - 사전 주문 안전 방화벽(Risk Guard) 실시간 상태 객체
 * @param {Function} [props.onRefreshRiskGuard] - Risk Guard 상태 재조회 콜백
 * @param {Function} [props.onEmergencyKillSwitch] - 긴급 실전 매매 정지(킬스위치 발동) 핸들러
 * @param {Function} [props.onReleaseKillSwitch] - 킬스위치 해제 핸들러
 * @returns {JSX.Element} 설정 탭 전체 UI
 */
export default function SettingsPanel({
  appVersion,
  healthData,
  accountBalance,
  budgetSettings,
  setBudgetSettings,
  botRatios,
  setBotRatios,
  bots = [],
  brokerConfig,
  purchasePriority,
  setPurchasePriority,
  gatePasscodeMeta = { configured: true, isDefault: false },
  tunnelUrl,
  weeklyRotation = { enabled: true, lastRotationDate: '', lastSummary: null, nextScheduledKst: '매주 월요일 08:30 KST' },
  isRotatingWeekly = false,
  onRotateWeeklyTopBots,
  onToggleWeeklyAuto,
  onSavePasscode,
  onSavePriority,
  onSaveBudget,
  onSaveRealAllocation,
  onSaveBotConfig,
  onResetBotConfig,
  onSaveKeys,
  onExportBackup,
  onImportBackup,
  onGoToArena,
  onShowModal,
  riskGuardStatus = null,
  onRefreshRiskGuard,
  onEmergencyKillSwitch,
  onReleaseKillSwitch,
}) {
  // [Antigravity-Comment] 신규 API 키 입력 아코디언 패널 열림 여부 (보안상 기본 닫힘)
  const [showNewKeyInputs, setShowNewKeyInputs] = useState(false);
  // [Antigravity-Comment] 변경할 게이트 입장 코드(Passcode) 입력값 (저장 후 빈 문자열로 초기화)
  const [newPasscode, setNewPasscode] = useState('');
  // [Antigravity-Comment] 전체 봇 중 실전 매매 담당으로 선발된 봇(is_real_selected === 1)만 필터링
  const selectedRealBots = bots.filter((b) => Number(b.is_real_selected) === 1);
  // [Antigravity-Comment] 실전 총 운영 예산 폴백 값 (단위: 원, 계좌 예수금이 0 이하일 때 기본값 1천만원 사용)
  const [realTotalBudget, setRealTotalBudget] = useState(budgetSettings?.realTotalBudget || 10000000);
  // [Antigravity-Comment] 실전 담당 봇별 투자금 배분 비율 배열 [{ bot_id, name, nickname, ratio(%) }]
  const [allocations, setAllocations] = useState(() => {
    if (selectedRealBots.length > 0) {
      return selectedRealBots.map((b) => ({
        bot_id: b.bot_id,
        name: b.name,
        nickname: b.nickname,
        // [Antigravity-Comment] 기존 저장 비율이 없으면 선택된 봇 수로 균등 분할(소수 첫째 자리)로 초기 표기
        ratio: Number(b.real_allocation_ratio || (100 / selectedRealBots.length).toFixed(1)),
      }));
    }
    return [];
  });

  // [Antigravity-Comment] 상위 budgetSettings의 실전 예산 값이 비동기 로딩 등으로 갱신되면 로컬 상태 동기화
  React.useEffect(() => {
    if (budgetSettings?.realTotalBudget) {
      setRealTotalBudget(budgetSettings.realTotalBudget);
    }
  }, [budgetSettings?.realTotalBudget]);

  // [Antigravity-Comment] 선발된 실전 봇 조합 변경 여부를 감지하기 위한 정렬된 ID 문자열 키 (순서 무관 비교)
  const selectedBotIdsKey = selectedRealBots.map((b) => b.bot_id).sort().join(',');
  // [Antigravity-Comment] 직전 렌더링 시점의 선발 봇 조합 키를 보관해 봇 교체 시에만 비율 재초기화 수행
  const prevBotIdsKeyRef = React.useRef(selectedBotIdsKey);

  // [Antigravity-Comment] 실전 담당 봇 목록이 처음 채워지거나 선발 조합이 바뀌었을 때 배분 비율을 합계 100% 정수로 보정
  React.useEffect(() => {
    if (selectedRealBots.length > 0) {
      if (allocations.length === 0 || prevBotIdsKeyRef.current !== selectedBotIdsKey) {
        prevBotIdsKeyRef.current = selectedBotIdsKey;
        const count = selectedRealBots.length;
        const base = Math.floor(100 / count);
        let rem = 100;
        const initialRatios = selectedRealBots.map((b, idx) => {
          // [Antigravity-Comment] 정수 나눗셈의 나머지(예: 100/3 -> 33, 33, 34)를 마지막 봇에 할당해 합계 100% 보장
          const defaultRatio = idx === count - 1 ? rem : base;
          rem -= base;
          const userRatio = Math.round(Number(b.real_allocation_ratio));
          return userRatio > 0 ? userRatio : defaultRatio;
        });

        // [Antigravity-Comment] DB에 저장된 비율들의 합이 반올림/봇 교체 등으로 100%가 아닐 경우 마지막 봇 비율에서 차이를 흡수
        const curSum = initialRatios.reduce((s, r) => s + r, 0);
        if (curSum !== 100 && initialRatios.length > 0) {
          initialRatios[initialRatios.length - 1] += (100 - curSum);
        }

        setAllocations(
          selectedRealBots.map((b, idx) => ({
            bot_id: b.bot_id,
            name: b.name,
            nickname: b.nickname,
            ratio: initialRatios[idx],
          }))
        );
      }
    }
  }, [selectedBotIdsKey, selectedRealBots, allocations.length]);

  /**
   * [Antigravity-Comment]
   * 특정 실전 봇의 배분 비율(%) 슬라이더/숫자 입력 변경 시 전체 합계 100%를 자동 유지하도록 재계산한다.
   *
   * @param {string} targetBotId - 사용자가 비율을 조작한 봇 ID
   * @param {string|number} val - 입력된 새 비율 값 (0~100 범위로 반올림·클램핑됨)
   * @returns {void} `allocations` 상태를 갱신한다.
   */
  const handleRatioChange = (targetBotId, val) => {
    const rawVal = parseFloat(val);
    const targetVal = isNaN(rawVal) ? 0 : Math.max(0, Math.min(100, Math.round(rawVal)));

    // [Antigravity-Comment] 단일 봇 운영 시에는 항상 100% 고정
    if (allocations.length <= 1) {
      setAllocations(allocations.map((a) => ({ ...a, ratio: 100 })));
      return;
    }

    // [Antigravity-Comment] 2개 봇 운영 시에는 반대편 봇 비율을 (100 - targetVal)로 즉시 상보 배분
    if (allocations.length === 2) {
      setAllocations(
        allocations.map((a) =>
          a.bot_id === targetBotId
            ? { ...a, ratio: targetVal }
            : { ...a, ratio: 100 - targetVal }
        )
      );
      return;
    }

    // 3개 봇 대상: 조작하지 않은 나머지 두 봇의 비율을 자동 조절하여 항상 합계 100% 엄격 유지
    const otherBots = allocations.filter((a) => a.bot_id !== targetBotId);
    const remaining = 100 - targetVal;
    const otherSum = otherBots.reduce((sum, b) => sum + (Number(b.ratio) || 0), 0);

    let updatedOthers;
    if (otherSum <= 0) {
      // [Antigravity-Comment] 나머지 봇들의 기존 비율 합이 0 이하(가중치 계산 불가)면 잔여 비율을 균등 분배
      const split = Math.floor(remaining / otherBots.length);
      let remAcc = remaining;
      updatedOthers = otherBots.map((b, idx) => {
        const r = idx === otherBots.length - 1 ? remAcc : split;
        remAcc -= r;
        return { ...b, ratio: Math.max(0, r) };
      });
    } else {
      // [Antigravity-Comment] 나머지 봇들의 기존 비율 비중(weight)에 비례해 잔여 비율을 분배하고 반올림 오차는 마지막 봇에 반영
      let remAcc = remaining;
      updatedOthers = otherBots.map((b, idx) => {
        if (idx === otherBots.length - 1) {
          return { ...b, ratio: Math.max(0, remAcc) };
        }
        const weight = (Number(b.ratio) || 0) / otherSum;
        const r = Math.max(0, Math.min(remAcc, Math.round(remaining * weight)));
        remAcc -= r;
        return { ...b, ratio: r };
      });
    }

    setAllocations(
      allocations.map((a) => {
        if (a.bot_id === targetBotId) {
          return { ...a, ratio: targetVal };
        }
        const found = updatedOthers.find((o) => o.bot_id === a.bot_id);
        return found ? found : a;
      })
    );
  };

  /**
   * [Antigravity-Comment]
   * 현재 선발된 모든 실전 봇의 배분 비율을 N등분(합계 100% 보장)으로 초기화한다.
   *
   * @returns {void}
   */
  const handleEqualSplit = () => {
    const n = allocations.length;
    if (!n) return;
    const base = Math.floor(100 / n);
    let rem = 100;
    setAllocations(
      allocations.map((a, idx) => {
        const r = idx === n - 1 ? rem : base;
        rem -= base;
        return { ...a, ratio: r };
      })
    );
  };

  // [Antigravity-Comment] 현재 배분 비율 총합(%) 및 저장 가능 유효성 검증 (소수 오차 ±0.5% 허용)
  const totalAllocRatio = allocations.reduce((s, a) => s + Number(a.ratio || 0), 0);
  const isAllocValid = totalAllocRatio === 100 || Math.abs(totalAllocRatio - 100) <= 0.5;
  // [Antigravity-Comment] 로컬 편집용 매수 우선순위 목록 (3개 항목이 아니면 기본 순서로 폴백)
  const [localPriority, setLocalPriority] = useState(
    purchasePriority && purchasePriority.length === 3
      ? purchasePriority
      : ['KR_UNIT', 'US_UNIT', 'US_FRACTIONAL']
  );

  // [Antigravity-Comment] 상위에서 전달된 purchasePriority가 유효한 3개 배열로 변경되면 로컬 편집 상태에 반영
  React.useEffect(() => {
    if (purchasePriority && purchasePriority.length === 3) {
      setLocalPriority(purchasePriority);
    }
  }, [purchasePriority]);

  /**
   * [Antigravity-Comment]
   * 매수 우선순위 리스트에서 특정 항목의 순서를 위(-1) 또는 아래(+1)로 한 칸 이동한다.
   *
   * @param {number} index - 이동 대상 항목의 현재 인덱스
   * @param {number} direction - 이동 방향 (`-1`: 상위 순위, `1`: 하위 순위)
   * @returns {void}
   */
  const movePriority = (index, direction) => {
    const targetIdx = index + direction;
    if (targetIdx < 0 || targetIdx >= localPriority.length) return;
    const nextList = [...localPriority];
    const temp = nextList[index];
    nextList[index] = nextList[targetIdx];
    nextList[targetIdx] = temp;
    setLocalPriority(nextList);
  };

  /**
   * [Antigravity-Comment]
   * 매수 우선순위를 시스템 기본값(국내 1주 -> 미국 1주 -> 미국 소수점)으로 되돌린다.
   *
   * @returns {void}
   */
  const resetPriorityToDefault = () => {
    setLocalPriority(['KR_UNIT', 'US_UNIT', 'US_FRACTIONAL']);
  };

  // [Antigravity-Comment] 매수 우선순위 코드별 UI 표시용 제목·설명·아이콘 메타데이터 사전
  const PRIORITY_META = {
    KR_UNIT: {
      title: '국내 주식 1주 구매 (온주)',
      desc: '키움증권 호가 기반 삼성전자, SK하이닉스 등 KRX 대표 우량주 1주 정수 단위 매수',
      icon: '🇰🇷',
    },
    US_UNIT: {
      title: '미국 주식 1주 구매 (온주)',
      desc: '토스증권 실시간 시세 기반 애플, 엔비디아, 테슬라 등 1주 정수 단위 매수',
      icon: '🇺🇸',
    },
    US_FRACTIONAL: {
      title: '미국 주식 소수점 구매 (금액 단위)',
      desc: '토스증권 공식 소수점 매매(orderAmount)를 통해 소액($1 / 약 1,300원~) 분할 적립 매수',
      icon: '🪙',
    },
  };
  // [Antigravity-Comment] 증권사/Gemini 신규 키 변경 입력 폼 상태 (보안상 기존 키는 마스킹만 표시하고 입력 필드는 빈 값 유지)
  const [newBrokerConfig, setNewBrokerConfig] = useState({
    account_mode: brokerConfig?.account_mode || 'REAL',
    kiwoom_app_key: '',
    kiwoom_app_secret: '',
    toss_api_key: '',
    toss_api_secret: '',
    toss_account_no: '',
    gemini_api_key: '',
  });
  // [Antigravity-Comment] 로컬 Ollama 30분 뉴스 분석기 연동 설정 상태 (기본 활성화 및 qwen3-news 모델 기본값)
  const [ollamaConfig, setOllamaConfig] = useState({
    use_local_ollama_news: brokerConfig?.use_local_ollama_news !== undefined ? Boolean(brokerConfig.use_local_ollama_news) : true,
    ollama_base_url: brokerConfig?.ollama_base_url || 'http://127.0.0.1:11434',
    ollama_news_model: brokerConfig?.ollama_news_model || 'qwen3-news',
  });

  // [Antigravity-Comment] 서버에서 조회된 brokerConfig가 변경되면 매매 모드 및 Ollama 설정 폼 값을 동기화
  React.useEffect(() => {
    if (brokerConfig?.account_mode) {
      setNewBrokerConfig((prev) => ({ ...prev, account_mode: brokerConfig.account_mode }));
    }
    setOllamaConfig((prev) => ({
      use_local_ollama_news: brokerConfig?.use_local_ollama_news !== undefined
        ? Boolean(brokerConfig.use_local_ollama_news)
        : prev.use_local_ollama_news,
      ollama_base_url: brokerConfig?.ollama_base_url || prev.ollama_base_url,
      ollama_news_model: brokerConfig?.ollama_news_model || prev.ollama_news_model,
    }));
  }, [brokerConfig?.account_mode, brokerConfig?.use_local_ollama_news, brokerConfig?.ollama_base_url, brokerConfig?.ollama_news_model]);

  // [Antigravity-Comment] 토스증권 실전 계좌 예수금 파싱: 실시간 잔고(real) -> 단일 구조 -> budgetSettings 캐시 -> 0 순으로 폴백
  const tossAvailableKrw = accountBalance?.real?.availableCash ?? accountBalance?.availableCash ?? budgetSettings.tossAvailableCash ?? 0;
  const tossAvailableUsd = Number(accountBalance?.real?.availableUsd ?? accountBalance?.availableUsd ?? budgetSettings.tossAvailableUsd ?? 0);
  // [Antigravity-Comment] 원화 예수금 + 달러 환산 예수금을 합산한 통합 주문가능 금액 (단위: 원)
  const tossAvailable = accountBalance?.real?.totalCashKrw ?? accountBalance?.totalCashKrw ?? budgetSettings.tossTotalCashKrw ?? tossAvailableKrw;

  return (
    <div>
      {/* [Antigravity-Comment] 1. 토스증권 실전 계좌 실시간 잔고·예수금·평가손익 요약 카드 */}
      {/* 1. Broker Account Assets Status Card */}
      <div className="board-card" style={{ marginBottom: '24px' }}>
        <div className="card-title-row">
          <div className="card-title">💼 토스증권 실전 계좌 잔고 & 예수금 현황 (실시간 연동)</div>
          <span className="badge-mode real">토스증권 공식 Open API 연동</span>
        </div>
        <div className="metrics-grid">
          <div className="metric-card">
            <div className="metric-title">주문 가능 예수금 (원화 / 달러)</div>
            <div className="metric-value">
              {tossAvailableKrw.toLocaleString()}원
              <span style={{ fontSize: '12px', color: '#10b981', marginLeft: '6px', fontWeight: 700 }}>
                · ${tossAvailableUsd.toFixed(2)}
              </span>
            </div>
            <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '2px' }}>
              통합 환산: 약 {tossAvailable.toLocaleString()}원
            </div>
          </div>
          <div className="metric-card">
            <div className="metric-title">주식 매입/평가 금액</div>
            <div className="metric-value">{(accountBalance?.real?.stockEvalAmount ?? accountBalance?.stockEvalAmount ?? 0).toLocaleString()}원</div>
          </div>
          <div className="metric-card">
            <div className="metric-title">총 평가 자산</div>
            <div className="metric-value">{(accountBalance?.real?.totalAssetAmount ?? accountBalance?.totalAssetAmount ?? 0).toLocaleString()}원</div>
          </div>
          <div className="metric-card">
            <div className="metric-title">평가 손익률</div>
            <div className={`metric-value ${(accountBalance?.real?.profitRate ?? accountBalance?.profitRate ?? 0) >= 0 ? 'up' : 'down'}`}>
              {(accountBalance?.real?.profitRate ?? accountBalance?.profitRate ?? 0) >= 0 ? '+' : ''}
              {accountBalance?.real?.profitRate ?? accountBalance?.profitRate ?? 0}%
            </div>
          </div>
        </div>
      </div>

      {/* [Antigravity-Comment] 2. 실전 담당 봇(1~3개) 동적 투자금 비율 배분 및 주간 자동 로테이션 제어 카드 */}
      {/* 2. Dynamic Real Budget Allocation for Selected 1~3 Bots */}
      <div className="board-card" style={{ borderColor: 'rgba(59, 130, 246, 0.4)', marginBottom: '24px' }}>
        <div className="card-title-row">
          <div className="card-title">🎯 선택된 실전 담당 봇 ({allocations.length || 3}개) 동적 투자금 비율 설정</div>
          <span className="badge-mode real">
            실전 배분 엔진
          </span>
        </div>
        <p style={{ fontSize: '13px', color: '#94a3b8', marginBottom: '18px', lineHeight: 1.5 }}>
          가상 아레나에서 선발된 <strong>1~3개의 실전 담당 봇</strong>의 투자금 비율(합계 100%)을 설정합니다. 하단의 <strong>[확인 및 실전 매매 적용]</strong>을 누르면 설정이 저장되고 즉시 <strong>실전 매매 화면으로 이동</strong>하여 매매에 적용됩니다.
        </p>

        {/* 주간 전략군 1위 자동 로테이션 ON/OFF 및 즉시 교체 설정 바 */}
        <div
          style={{
            background: 'rgba(15, 23, 42, 0.65)',
            border: weeklyRotation?.enabled !== false ? '1px solid rgba(16, 185, 129, 0.45)' : '1px solid rgba(148, 163, 184, 0.3)',
            borderRadius: '8px',
            padding: '12px 16px',
            marginBottom: '18px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '10px',
          }}
        >
          <div>
            <div style={{ fontSize: '13px', fontWeight: 700, color: '#f8fafc', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span>🔄 주간 전략군 1위 자동 로테이션 (매주 월요일 08:30 KST)</span>
              <span
                style={{
                  fontSize: '11px',
                  padding: '2px 8px',
                  borderRadius: '999px',
                  background: weeklyRotation?.enabled !== false ? 'rgba(16, 185, 129, 0.2)' : 'rgba(100, 116, 139, 0.3)',
                  color: weeklyRotation?.enabled !== false ? '#34d399' : '#94a3b8',
                  border: weeklyRotation?.enabled !== false ? '1px solid rgba(52, 211, 153, 0.5)' : '1px solid rgba(148, 163, 184, 0.3)',
                }}
              >
                {weeklyRotation?.enabled !== false ? '자동 교체 ON' : '자동 교체 OFF'}
              </span>
            </div>
            <div style={{ fontSize: '11.5px', color: '#94a3b8', marginTop: '4px' }}>
              매주 월요일 정규장 개장 30분 전(08:30 KST)에 3대 전략군(돌파·추세·회귀) 주간 1위 봇 3개로 실전 담당을 자동 교체합니다. (미청산 포지션은 원 소유 봇이 끝까지 책임 청산)
            </div>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            {onToggleWeeklyAuto && (
              <button
                type="button"
                className="btn-action"
                style={{
                  fontWeight: 700,
                  background: weeklyRotation?.enabled !== false ? 'rgba(16, 185, 129, 0.18)' : 'rgba(51, 65, 85, 0.75)',
                  color: weeklyRotation?.enabled !== false ? '#34d399' : '#cbd5e1',
                  border: weeklyRotation?.enabled !== false ? '1px solid rgba(52, 211, 153, 0.55)' : '1px solid rgba(148, 163, 184, 0.4)',
                }}
                onClick={onToggleWeeklyAuto}
              >
                🔄 자동 로테이션: {weeklyRotation?.enabled !== false ? 'ON (클릭 시 OFF)' : 'OFF (클릭 시 ON)'}
              </button>
            )}
            {onRotateWeeklyTopBots && (
              <button
                type="button"
                className="btn-action"
                style={{
                  fontWeight: 700,
                  background: 'linear-gradient(135deg, #f59e0b, #d97706)',
                  color: '#0f172a',
                  border: '1px solid #fbbf24',
                }}
                disabled={isRotatingWeekly}
                onClick={onRotateWeeklyTopBots}
              >
                {isRotatingWeekly ? '🏆 선출 및 교체 중...' : '🏆 지금 즉시 주간 1위 선출'}
              </button>
            )}
          </div>
        </div>

        {allocations.length === 0 ? (
          <div style={{ padding: '20px', background: 'rgba(239, 68, 68, 0.1)', border: '1px solid rgba(239, 68, 68, 0.3)', borderRadius: '8px', color: '#fca5a5', fontSize: '13px' }}>
            <div style={{ marginBottom: '12px' }}>
              ⚠️ 현재 선택된 실전 담당 봇이 없습니다. 상단 메뉴의 <strong>[⚡ 가상 경쟁 아레나]</strong>에서 실전을 담당할 1~3개의 봇을 먼저 체크 후 확정해주세요.
            </div>
            {onGoToArena && (
              <button
                type="button"
                className="btn-action success"
                style={{ fontWeight: 700, padding: '7px 16px' }}
                onClick={onGoToArena}
              >
                ⚡ 가상 경쟁 아레나로 이동하여 실전 봇 선택하기
              </button>
            )}
          </div>
        ) : (
          <>
            {/* [Antigravity-Comment] 실전 운영원금 자동 산출: 토스 통합 주문가능 예수금의 90%(10% 안전 버퍼 유보)를 기본 사용하며, 예수금 조회 불가(0 이하) 시 설정된 realTotalBudget 또는 1천만원 폴백 */}
            {/* Real Total Budget Setup - 토스 주문가능 예수금 90% 자동 계산 */}
            {(() => {
              const dynamicOperatingBudget = Math.floor(tossAvailable * 0.90);
              const effectiveBudget = dynamicOperatingBudget > 0 ? dynamicOperatingBudget : (Number(realTotalBudget) > 0 ? Number(realTotalBudget) : 0);

              return (
                <div className="form-group" style={{ marginBottom: '20px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', flexWrap: 'wrap', gap: '8px' }}>
                    <label className="form-label" style={{ marginBottom: 0 }}>🚨 총 실전 투자 예산 (운영원금)</label>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span style={{ fontSize: '12px', color: '#34d399', fontWeight: 600 }}>
                        토스 통합 주문가능 예수금: {tossAvailable.toLocaleString()}원 ({tossAvailableKrw.toLocaleString()}원 + ${tossAvailableUsd.toFixed(2)})
                      </span>
                      <button
                        type="button"
                        className="btn-action"
                        style={{ fontSize: '11px', padding: '3px 8px' }}
                        onClick={handleEqualSplit}
                      >
                        ⚖️ 균등 배분 ({allocations.length}등분)
                      </button>
                    </div>
                  </div>

                  {/* 자동 계산된 운영원금 카드 */}
                  <div
                    style={{
                      background: 'rgba(56, 189, 248, 0.08)',
                      border: '1px solid rgba(56, 189, 248, 0.4)',
                      borderRadius: '8px',
                      padding: '14px 18px',
                      marginBottom: '10px',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                      <div>
                        <div style={{ fontSize: '12px', color: '#94a3b8' }}>토스증권 통합 예수금(원화+달러) 기반 자동 운영원금 (90%)</div>
                        <div style={{ fontSize: '20px', fontWeight: 700, color: '#38bdf8', marginTop: '2px' }}>
                          {effectiveBudget.toLocaleString()}원
                        </div>
                      </div>
                      <span
                        style={{
                          fontSize: '11px',
                          padding: '3px 9px',
                          borderRadius: '4px',
                          background: 'rgba(56, 189, 248, 0.2)',
                          color: '#38bdf8',
                          border: '1px solid rgba(56, 189, 248, 0.45)',
                          fontWeight: 600,
                        }}
                      >
                        ⚡ 예수금 90% 자동 연동
                      </span>
                    </div>
                    <div style={{ fontSize: '11.5px', color: '#cbd5e1', marginTop: '8px', lineHeight: 1.5 }}>
                      💡 토스증권 계좌 통합 주문가능 예수금({tossAvailable.toLocaleString()}원 = 원화 {tossAvailableKrw.toLocaleString()}원 + 달러 ${tossAvailableUsd.toFixed(2)})의 <strong>90%</strong>를 자동 계산하거나, 아래 입력란에서 실전 총 예산(원)을 직접 지정할 수 있습니다.
                    </div>
                    <div style={{ marginTop: '10px', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <label style={{ fontSize: '12px', color: '#94a3b8' }}>수동 기준 예산(원):</label>
                      <input
                        type="number"
                        min="0"
                        step="100000"
                        className="input-field"
                        style={{ width: '180px', padding: '5px 8px', fontSize: '13px' }}
                        value={realTotalBudget || ''}
                        placeholder="예수금 조회 실패 시 직접 입력"
                        onChange={(e) => setRealTotalBudget(Math.max(0, Number(e.target.value) || 0))}
                      />
                    </div>
                  </div>
                </div>
              );
            })()}

            {/* [Antigravity-Comment] 봇별 배분 비율 슬라이더/숫자 입력 리스트: 100% 합계 제약 하에서 배정금(원)을 실시간 산출 */}
            {/* Dynamic Allocation List */}
            {(() => {
              const dynamicOperatingBudget = Math.floor(tossAvailable * 0.90);
              const effectiveBudget = dynamicOperatingBudget > 0 ? dynamicOperatingBudget : (Number(realTotalBudget) > 0 ? Number(realTotalBudget) : 0);

              return (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '18px' }}>
                  {allocations.map((item) => {
                    const allocatedKrw = Math.floor(effectiveBudget * (item.ratio / 100));
                    const fullBot = bots.find((b) => b.bot_id === item.bot_id) || item;
                    return (
                      <div
                        key={item.bot_id}
                        style={{
                          padding: '14px 18px',
                          background: 'rgba(0, 0, 0, 0.3)',
                          border: '1px solid rgba(59, 130, 246, 0.25)',
                          borderRadius: '8px',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', flexWrap: 'wrap', gap: '8px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                            <strong style={{ fontSize: '14px', color: '#f8fafc' }}>{item.name}</strong>
                            <span style={{ color: '#818cf8', fontSize: '12px' }}>({item.nickname})</span>
                            <StrategyFamilyBadge bot={fullBot} showCode />
                          </div>
                          <span className="badge-mode real" style={{ fontSize: '12px', padding: '3px 8px' }}>
                            실전 배정금: <strong>{allocatedKrw.toLocaleString()}원</strong> ({item.ratio}%)
                          </span>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                          <input
                            type="range"
                            min="0"
                            max="100"
                            step="1"
                            style={{ flex: 1, accentColor: '#3b82f6' }}
                            value={item.ratio}
                            onChange={(e) => handleRatioChange(item.bot_id, e.target.value)}
                          />
                          <div style={{ width: '75px', display: 'flex', alignItems: 'center' }}>
                            <input
                              type="number"
                              min="0"
                              max="100"
                              className="input-field"
                              style={{ padding: '5px 8px', fontSize: '13px', textAlign: 'center' }}
                              value={item.ratio}
                              onChange={(e) => handleRatioChange(item.bot_id, e.target.value)}
                            />
                            <span style={{ fontSize: '13px', color: '#cbd5e1', marginLeft: '4px' }}>%</span>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })()}

            {/* Ratio Validation & Save Bar */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
              <span className={isAllocValid ? 'num-up' : 'num-down'} style={{ fontWeight: 700, fontSize: '13px' }}>
                비율 합계: <strong>{totalAllocRatio}%</strong> / 100% {isAllocValid ? '✓ (자동 100% 균형 유지)' : '(비율 조정 필요)'}
              </span>
              <button
                className="btn-primary"
                disabled={!isAllocValid || (Math.floor(tossAvailable * 0.90) <= 0 && !(Number(realTotalBudget) > 0))}
                onClick={() => {
                  const dynamicOperatingBudget = Math.floor(tossAvailable * 0.90);
                  const effectiveBudget = dynamicOperatingBudget > 0 ? dynamicOperatingBudget : Number(realTotalBudget || 0);
                  if (effectiveBudget <= 0) return;
                  if (onSaveRealAllocation) onSaveRealAllocation(effectiveBudget, allocations);
                }}
              >
                💾 실전 투자금 비율 저장 및 실전 매매 적용 (확인)
              </button>
            </div>
          </>
        )}
      </div>

      {/* [Antigravity-Comment] 2-0. 11대 퀀트 봇 알고리즘 파라미터 정밀 튜닝 하위 섹션 */}
      {/* 2-0. 11대 퀀트 봇 알고리즘 파라미터 정밀 튜닝 */}
      <BotStrategyTunerSection
        bots={bots}
        onSaveBotConfig={onSaveBotConfig}
        onResetBotConfig={onResetBotConfig}
        onShowModal={onShowModal}
      />

      {/* [Antigravity-Comment] 2-1a. 가상 매매 아레나 총 운용 자본금 설정 카드 */}
      {/* 2-1. Virtual Budget Configuration */}
      <div className="board-card" style={{ borderColor: 'rgba(16, 185, 129, 0.4)', marginBottom: '24px' }}>
        <div className="card-title-row">
          <div className="card-title">🧪 가상 매매 총 운용 예산 설정 ({bots?.length || 11}대 퀀트 봇 아레나)</div>
          <span className="badge-mode virtual">가상 아레나</span>
        </div>
        <div className="form-group">
          <label className="form-label">가상 매매 총 운용 자본금 (KRW)</label>
          <input
            type="number"
            className="input-field"
            value={budgetSettings.virtualTotalBudget}
            onChange={(e) => setBudgetSettings({ ...budgetSettings, virtualTotalBudget: parseInt(e.target.value, 10) || 0 })}
          />
          <div className="budget-quick-btns">
            <button type="button" className="budget-quick-btn" onClick={() => setBudgetSettings({ ...budgetSettings, virtualTotalBudget: 10000000 })}>1천만</button>
            <button type="button" className="budget-quick-btn" onClick={() => setBudgetSettings({ ...budgetSettings, virtualTotalBudget: 30000000 })}>3천만</button>
            <button type="button" className="budget-quick-btn" onClick={() => setBudgetSettings({ ...budgetSettings, virtualTotalBudget: 50000000 })}>5천만</button>
            <button type="button" className="budget-quick-btn" onClick={() => setBudgetSettings({ ...budgetSettings, virtualTotalBudget: 100000000 })}>1억</button>
          </div>
        </div>
        <button
          className="btn-action success"
          style={{ marginTop: '14px' }}
          onClick={onSaveBudget}
        >
          💾 가상 예산 저장
        </button>
      </div>

      {/* [Antigravity-Comment] 2-1b. 매수 집행 자산군 우선순위(국내 1주 / 미국 1주 / 미국 소수점) 정렬 설정 카드 */}
      {/* 2-1. Purchase Priority Configuration Card */}
      <div className="board-card" style={{ borderColor: 'rgba(168, 85, 247, 0.4)', marginBottom: '24px' }}>
        <div className="card-title-row">
          <div className="card-title">🎯 주식 구매 우선순위 설정 (자동 & 전략 매매)</div>
          <span className="badge-mode" style={{ background: 'rgba(168, 85, 247, 0.15)', color: '#c084fc', borderColor: 'rgba(168, 85, 247, 0.35)' }}>
            매수 체결 알고리즘
          </span>
        </div>
        <p style={{ fontSize: '13px', color: '#94a3b8', marginBottom: '16px', lineHeight: 1.5 }}>
          매수 발생 시 아래의 <strong>우선순위(1순위 ➔ 2순위 ➔ 3순위)</strong>에 따라 잔여 가용 예산을 확인하고 순차적으로 매수를 집행합니다.<br />
          예를 들어 1순위(국내 1주) 매수 예산이 부족하거나 조건 미충족 시 다음 순위(미국 1주 ➔ 미국 소수점)로 자동 전환됩니다.
        </p>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '18px' }}>
          {localPriority.map((key, idx) => {
            const meta = PRIORITY_META[key] || { title: key, desc: '', icon: '📌' };
            const rankColor = idx === 0 ? '#10b981' : idx === 1 ? '#3b82f6' : '#a855f7';
            return (
              <div
                key={key}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '14px 18px',
                  backgroundColor: 'rgba(0, 0, 0, 0.35)',
                  border: `1px solid ${idx === 0 ? 'rgba(16, 185, 129, 0.4)' : idx === 1 ? 'rgba(59, 130, 246, 0.4)' : 'rgba(168, 85, 247, 0.4)'}`,
                  borderRadius: '10px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
                  <div
                    style={{
                      width: '32px',
                      height: '32px',
                      borderRadius: '50%',
                      background: rankColor,
                      color: '#fff',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontWeight: 800,
                      fontSize: '14px',
                      boxShadow: `0 0 10px ${rankColor}44`,
                    }}
                  >
                    {idx + 1}
                  </div>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span style={{ fontWeight: 700, fontSize: '14.5px', color: '#f8fafc' }}>
                        {meta.icon} {meta.title}
                      </span>
                      <span
                        style={{
                          fontSize: '10.5px',
                          padding: '2px 8px',
                          borderRadius: '10px',
                          background: `${rankColor}22`,
                          color: rankColor,
                          border: `1px solid ${rankColor}44`,
                          fontWeight: 600,
                        }}
                      >
                        {idx + 1}순위
                      </span>
                    </div>
                    <div style={{ fontSize: '12px', color: '#94a3b8', marginTop: '3px' }}>
                      {meta.desc}
                    </div>
                  </div>
                </div>

                <div style={{ display: 'flex', gap: '6px' }}>
                  <button
                    type="button"
                    className="btn-action"
                    disabled={idx === 0}
                    style={{ padding: '6px 12px', fontSize: '11.5px', opacity: idx === 0 ? 0.35 : 1 }}
                    onClick={() => movePriority(idx, -1)}
                  >
                    ▲ 위로
                  </button>
                  <button
                    type="button"
                    className="btn-action"
                    disabled={idx === localPriority.length - 1}
                    style={{ padding: '6px 12px', fontSize: '11.5px', opacity: idx === localPriority.length - 1 ? 0.35 : 1 }}
                    onClick={() => movePriority(idx, 1)}
                  >
                    ▼ 아래로
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn-primary"
            style={{ flex: 1, minWidth: '180px' }}
            onClick={() => onSavePriority && onSavePriority(localPriority)}
          >
            💾 구매 우선순위 설정 저장
          </button>
          <button
            type="button"
            className="btn-action"
            style={{ fontSize: '12px', padding: '8px 14px' }}
            onClick={resetPriorityToDefault}
          >
            🔄 기본 순위로 복원 (1.국내1주 ➔ 2.미국1주 ➔ 3.미국소수점)
          </button>
        </div>
      </div>

      {/* [Antigravity-Comment] 2-2. 웹 대시보드 접속 보안 게이트 입장 코드(Passcode) 변경 카드 */}
      {/* Security Gate Passcode Configuration */}
      <div className="board-card" style={{ marginBottom: '24px' }}>
        <div className="card-title-row">
          <div className="card-title">🔑 시스템 보안 입장 코드 (Gate Passcode) 설정</div>
          <span className="badge-mode real" style={{ background: 'rgba(239, 68, 68, 0.15)', color: '#f87171', borderColor: 'rgba(239, 68, 68, 0.35)' }}>
            접속 인증 보안
          </span>
        </div>
        <p style={{ fontSize: '13px', color: '#94a3b8', marginBottom: '18px', lineHeight: 1.5 }}>
          웹 브라우저 접속 시 인증에 사용되는 보안 입장 코드(Passcode)를 설정합니다. 기본값은 <code>coin</code>이며, 언제든지 원하는 코드로 안전하게 변경하실 수 있습니다.
        </p>

        <div style={{ display: 'flex', gap: '16px', alignItems: 'flex-end', flexWrap: 'wrap', maxWidth: '640px' }}>
          <div style={{ flex: 1, minWidth: '220px' }}>
            <label style={{ display: 'block', fontSize: '12px', color: '#cbd5e1', marginBottom: '6px', fontWeight: 600 }}>
              새로운 입장 코드 입력
            </label>
            <input
              type="password"
              className="input-field"
              style={{ width: '100%', padding: '10px 14px', fontSize: '14px', fontFamily: 'monospace' }}
              value={newPasscode}
              onChange={(e) => setNewPasscode(e.target.value)}
              placeholder="새 입장 코드를 입력하세요"
            />
          </div>
          <button
            type="button"
            className="btn-primary"
            style={{ padding: '10px 20px', fontSize: '13px', fontWeight: 700 }}
            onClick={() => {
              if (onSavePasscode) onSavePasscode(newPasscode);
              setNewPasscode('');
            }}
          >
            💾 입장 코드 변경 저장
          </button>
        </div>

        <div style={{ marginTop: '14px', fontSize: '12.5px', color: '#94a3b8' }}>
          💡 입장 코드 상태:{' '}
          <strong style={{ color: gatePasscodeMeta?.isDefault ? '#f59e0b' : '#34d399', fontSize: '13px' }}>
            {gatePasscodeMeta?.isDefault
              ? '⚠️ 기본값(coin) 사용 중 — 보안을 위해 변경을 권장합니다'
              : '🔒 사용자 지정 코드 설정됨 (보안상 비공개)'}
          </strong>
        </div>
      </div>

      {/* [Antigravity-Comment] 3. 증권사(키움/토스)·AI(Gemini/로컬 Ollama) 연동 상태 마스킹 카드 및 키 변경 아코디언 */}
      {/* 3. Broker API Keys Security (Hidden & Masked Protected View) */}
      <div className="board-card" style={{ marginBottom: '24px' }}>
        <div className="card-title-row">
          <div className="card-title">🔒 키움증권(시세) ⨉ 토스증권(매매) ⨉ Gemini API 보안 보호</div>
          <span className="badge-mode" style={{ background: 'rgba(16, 185, 129, 0.15)', color: '#34d399', borderColor: 'rgba(16, 185, 129, 0.35)' }}>
            안전 마스킹 암호화 보관
          </span>
        </div>
        <p style={{ fontSize: '13px', color: '#94a3b8', marginBottom: '18px', lineHeight: 1.5 }}>
          보안 강화를 위해 증권사 및 AI 연동 API Key는 설정 화면에서 평문으로 노출되지 않으며, 암호화 마스킹 보호 상태로 관리됩니다.
        </p>

        {/* Security Status Cards */}
        <div className="security-card-grid">
          {/* Kiwoom Card */}
          <div className="security-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
              <span style={{ fontWeight: 700, color: '#60a5fa', fontSize: '14px' }}>🔍 키움증권 Open API (시세/호가)</span>
              <span
                className={`security-status-badge ${brokerConfig?.has_kiwoom_keys ? 'ok' : ''}`}
                style={brokerConfig?.has_kiwoom_keys ? undefined : { background: '#334155', color: '#94a3b8' }}
              >
                {brokerConfig?.has_kiwoom_keys ? '✅ 키 등록 완료' : '⚪ 키 미등록'}
              </span>
            </div>
            <div style={{ fontSize: '12px', color: '#94a3b8', marginBottom: '8px' }}>
              • App Key: <span className="masked-value">{brokerConfig?.has_kiwoom_keys ? '••••••••••••••••' : '미설정'}</span>
            </div>
            <div style={{ fontSize: '12px', color: '#94a3b8' }}>
              • Secret Key: <span className="masked-value">{brokerConfig?.has_kiwoom_keys ? '••••••••••••••••' : '미설정'}</span>
            </div>
          </div>

          {/* Toss Card */}
          <div className="security-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
              <span style={{ fontWeight: 700, color: '#34d399', fontSize: '14px' }}>⚡ 토스증권 Open API (주문/잔고)</span>
              <span
                className={`security-status-badge ${brokerConfig?.has_toss_keys ? 'ok' : ''}`}
                style={brokerConfig?.has_toss_keys ? undefined : { background: '#334155', color: '#94a3b8' }}
              >
                {brokerConfig?.has_toss_keys ? '✅ 실계좌 연동 완료' : '⚪ 키 미등록'}
              </span>
            </div>
            <div style={{ fontSize: '12px', color: '#94a3b8', marginBottom: '6px' }}>
              • API Key: <span className="masked-value">{brokerConfig?.has_toss_keys ? '••••••••••••••••' : '미설정'}</span>
            </div>
            <div style={{ fontSize: '12px', color: '#94a3b8', marginBottom: '6px' }}>
              • Secret Key: <span className="masked-value">{brokerConfig?.has_toss_keys ? '••••••••••••••••' : '미설정'}</span>
            </div>
            <div style={{ fontSize: '12px', color: '#94a3b8' }}>
              • 연동 계좌: <span className="masked-value">{brokerConfig?.has_toss_keys ? '••••••••' : '미설정'}</span>
            </div>
          </div>

          {/* Gemini Card */}
          <div className="security-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
              <span style={{ fontWeight: 700, color: '#c084fc', fontSize: '14px' }}>🤖 Google Gemini AI (시황 인텔리전스)</span>
              <span
                className={`security-status-badge ${brokerConfig?.has_gemini_key ? 'ok' : ''}`}
                style={brokerConfig?.has_gemini_key ? undefined : { background: '#334155', color: '#94a3b8' }}
              >
                {brokerConfig?.has_gemini_key ? '✅ API 연동 완료' : '⚪ 키 미등록'}
              </span>
            </div>
            <div style={{ fontSize: '12px', color: '#94a3b8', marginBottom: '8px' }}>
              • Gemini Key: <span className="masked-value">{brokerConfig?.has_gemini_key ? '••••••••••••••••' : '미설정'}</span>
            </div>
            <div style={{ fontSize: '12px', color: '#94a3b8' }}>
              • Model: <span>Gemini Flash/Pro 하이브리드 체인 (1시간 Pro + 30분 백업)</span>
            </div>
          </div>

          {/* Local MacBook Pro Ollama Card */}
          <div className="security-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
              <span style={{ fontWeight: 700, color: '#38bdf8', fontSize: '14px' }}>🍎 맥북 프로 로컬 Ollama AI (30분 뉴스)</span>
              <span
                className={`security-status-badge ${
                  !ollamaConfig.use_local_ollama_news
                    ? ''
                    : healthData?.ollama?.reachable
                    ? 'ok'
                    : ''
                }`}
                style={
                  !ollamaConfig.use_local_ollama_news
                    ? { background: '#334155', color: '#94a3b8' }
                    : !healthData?.ollama?.reachable
                    ? { background: 'rgba(245, 158, 11, 0.2)', color: '#fbbf24', border: '1px solid rgba(245, 158, 11, 0.4)' }
                    : undefined
                }
              >
                {!ollamaConfig.use_local_ollama_news
                  ? '⚪ 비활성 (Gemini 사용)'
                  : healthData?.ollama?.reachable
                  ? '🟢 실시간 연결됨'
                  : '🟡 오프라인 (Gemini 백업)'}
              </span>
            </div>
            <div style={{ fontSize: '12px', color: '#94a3b8', marginBottom: '6px', wordBreak: 'break-all' }}>
              • Endpoint: <span style={{ color: '#e2e8f0' }}>{ollamaConfig.ollama_base_url}</span>
            </div>
            <div style={{ fontSize: '12px', color: '#94a3b8' }}>
              • Model: <span>{healthData?.ollama?.model || brokerConfig?.ollama_news_model || 'qwen3-news'}</span>
            </div>
          </div>
        </div>

        {/* Local Ollama 30m News Engine Quick Config */}
        <div
          style={{
            marginTop: '16px',
            padding: '16px 18px',
            backgroundColor: 'rgba(15, 23, 42, 0.65)',
            borderRadius: '10px',
            border: ollamaConfig.use_local_ollama_news
              ? '1px solid rgba(56, 189, 248, 0.4)'
              : '1px solid rgba(148, 163, 184, 0.3)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', flexWrap: 'wrap', gap: '8px' }}>
            <div>
              <strong style={{ fontSize: '13.5px', color: '#f8fafc' }}>
                🍎 맥북 프로 로컬 Ollama(qwen3-news) 30분 뉴스 분석기 연동 설정
              </strong>
              <div style={{ fontSize: '11.5px', color: '#94a3b8', marginTop: '3px' }}>
                활성화 시 30분 주기 뉴스 분석은 로컬 Ollama를 1순위로 호출하고(오프라인 시 Gemini Flash 전환), 1시간 Pro 분석에서 Gemini 429 한도 초과 시에도 로컬 Ollama로 즉시 백업 전환됩니다.
              </div>
            </div>
            <button
              type="button"
              className="btn-action"
              style={{
                fontWeight: 700,
                background: ollamaConfig.use_local_ollama_news ? 'rgba(16, 185, 129, 0.18)' : 'rgba(51, 65, 85, 0.75)',
                color: ollamaConfig.use_local_ollama_news ? '#34d399' : '#cbd5e1',
                border: ollamaConfig.use_local_ollama_news ? '1px solid rgba(52, 211, 153, 0.55)' : '1px solid rgba(148, 163, 184, 0.4)',
              }}
              onClick={() =>
                setOllamaConfig((prev) => ({
                  ...prev,
                  use_local_ollama_news: !prev.use_local_ollama_news,
                }))
              }
            >
              {ollamaConfig.use_local_ollama_news ? '🟢 로컬 Ollama 우선: ON (클릭 시 OFF)' : '⚪ 로컬 Ollama 우선: OFF (클릭 시 ON)'}
            </button>
          </div>
          <div style={{ display: 'flex', gap: '12px', alignItems: 'flex-end', flexWrap: 'wrap' }}>
            <div style={{ flex: 2, minWidth: '220px' }}>
              <label className="form-label" style={{ marginBottom: '6px' }}>
                Ollama 서버 주소 (<code>ollama_base_url</code>)
              </label>
              <input
                type="text"
                className="input-field"
                placeholder="http://127.0.0.1:11434 또는 http://host.docker.internal:11434"
                value={ollamaConfig.ollama_base_url}
                onChange={(e) =>
                  setOllamaConfig((prev) => ({
                    ...prev,
                    ollama_base_url: e.target.value,
                  }))
                }
              />
            </div>
            <div style={{ flex: 1, minWidth: '160px' }}>
              <label className="form-label" style={{ marginBottom: '6px' }}>
                Ollama 모델명 (<code>ollama_news_model</code>)
              </label>
              <input
                type="text"
                className="input-field"
                placeholder="qwen3-news"
                value={ollamaConfig.ollama_news_model}
                onChange={(e) =>
                  setOllamaConfig((prev) => ({
                    ...prev,
                    ollama_news_model: e.target.value,
                  }))
                }
              />
            </div>
            <button
              type="button"
              className="btn-primary"
              style={{ padding: '10px 18px', fontSize: '12.5px', fontWeight: 700 }}
              onClick={() => {
                if (onSaveKeys) {
                  onSaveKeys({
                    use_local_ollama_news: ollamaConfig.use_local_ollama_news,
                    ollama_base_url: ollamaConfig.ollama_base_url,
                    ollama_news_model: ollamaConfig.ollama_news_model,
                  });
                }
              }}
            >
              💾 로컬 Ollama 설정 저장
            </button>
          </div>
        </div>

        {/* Change Keys Toggle Button */}
        <div style={{ marginTop: '16px', display: 'flex', justifyContent: 'flex-end' }}>
          <button
            className="btn-action"
            style={{ fontSize: '12px' }}
            onClick={() => setShowNewKeyInputs(!showNewKeyInputs)}
          >
            {showNewKeyInputs ? '▲ 새로운 API 키 입력창 닫기' : '🔑 새로운 증권사 / AI 키로 변경하기'}
          </button>
        </div>

        {/* New Keys Input Accordion */}
        {showNewKeyInputs && (
          <div style={{ marginTop: '16px', padding: '20px', backgroundColor: 'rgba(0,0,0,0.4)', borderRadius: '10px', border: '1px solid var(--border-color)' }}>
            <div style={{ fontSize: '13px', fontWeight: 700, color: '#f1f5f9', marginBottom: '14px' }}>
              새로운 API 키 등록 (변경할 항목만 입력하세요. 저장 시 실전매매·가상매매 양쪽에 동일하게 동시 적용됩니다)
            </div>
            <div className="form-row">
              <div className="form-group">
                <label className="form-label">매매 기본 모드 (실전·가상 키 공통 적용)</label>
                <select
                  className="input-field"
                  value={newBrokerConfig.account_mode}
                  onChange={(e) => setNewBrokerConfig({ ...newBrokerConfig, account_mode: e.target.value })}
                >
                  <option value="REAL">💰 실전매매 + 🧪 가상매매 (동시 적용)</option>
                  <option value="VIRTUAL">🧪 가상매매 (키움 모의 체결)</option>
                </select>
              </div>
              <div className="form-group">
                <label className="form-label">새로운 Gemini API 키</label>
                <input
                  type="password"
                  className="input-field"
                  placeholder="새로 변경할 경우에만 입력"
                  value={newBrokerConfig.gemini_api_key}
                  onChange={(e) => setNewBrokerConfig({ ...newBrokerConfig, gemini_api_key: e.target.value })}
                />
              </div>
            </div>
            <div className="form-row">
              <div className="form-group">
                <label className="form-label">새로운 키움증권 App Key</label>
                <input
                  type="password"
                  className="input-field"
                  placeholder="새로 변경할 경우에만 입력"
                  value={newBrokerConfig.kiwoom_app_key}
                  onChange={(e) => setNewBrokerConfig({ ...newBrokerConfig, kiwoom_app_key: e.target.value })}
                />
              </div>
              <div className="form-group">
                <label className="form-label">새로운 키움증권 Secret Key</label>
                <input
                  type="password"
                  className="input-field"
                  placeholder="새로 변경할 경우에만 입력"
                  value={newBrokerConfig.kiwoom_app_secret}
                  onChange={(e) => setNewBrokerConfig({ ...newBrokerConfig, kiwoom_app_secret: e.target.value })}
                />
              </div>
            </div>
            <div className="form-row">
              <div className="form-group">
                <label className="form-label">새로운 토스증권 API Key</label>
                <input
                  type="password"
                  className="input-field"
                  placeholder="새로 변경할 경우에만 입력"
                  value={newBrokerConfig.toss_api_key}
                  onChange={(e) => setNewBrokerConfig({ ...newBrokerConfig, toss_api_key: e.target.value })}
                />
              </div>
              <div className="form-group">
                <label className="form-label">새로운 토스증권 Secret Key</label>
                <input
                  type="password"
                  className="input-field"
                  placeholder="새로 변경할 경우에만 입력"
                  value={newBrokerConfig.toss_api_secret}
                  onChange={(e) => setNewBrokerConfig({ ...newBrokerConfig, toss_api_secret: e.target.value })}
                />
              </div>
            </div>
            <div className="form-row">
              <div className="form-group">
                <label className="form-label">새로운 토스증권 계좌번호</label>
                <input
                  type="password"
                  className="input-field"
                  placeholder="새로 변경할 경우에만 입력"
                  value={newBrokerConfig.toss_account_no}
                  onChange={(e) => setNewBrokerConfig({ ...newBrokerConfig, toss_account_no: e.target.value })}
                />
              </div>
            </div>
            <button
              className="btn-primary"
              onClick={() => onSaveKeys(newBrokerConfig, () => setShowNewKeyInputs(false))}
            >
              💾 신규 API 키 저장
            </button>
          </div>
        )}
      </div>

      {/* [Antigravity-Comment] 4. Cloudflare 보안 터널 상태 및 외부 HTTPS 접속 주소 안내 카드 (현재 브라우저 origin이 trycloudflare.com이면 자동 인식) */}
      {/* 4. External Web Access Cloudflare Security Tunnel */}
      {(() => {
        const currentOrigin = typeof window !== 'undefined' ? window.location.origin : '';
        const isTunnelOrigin = currentOrigin.includes('trycloudflare.com');
        const activeTunnelUrl = tunnelUrl || (isTunnelOrigin ? currentOrigin : null);

        return (
          <div className="board-card" style={{ marginBottom: '24px' }}>
            <div className="card-title-row">
              <div className="card-title">🌐 외부 인터넷 모바일/PC 보안 접속 (Cloudflare Tunnel)</div>
              {activeTunnelUrl ? (
                <span className="security-status-badge ok">🟢 HTTPS 정상 연결됨</span>
              ) : (
                <span className="security-status-badge" style={{ background: '#334155', color: '#94a3b8' }}>⚪ 터널 미가동</span>
              )}
            </div>
            <p style={{ fontSize: '13px', color: '#94a3b8', marginBottom: '14px', lineHeight: 1.5 }}>
              포트포워딩 없이 Cloudflare 보안 터널을 통해 외부 모바일/태블릿에서도 암호화된 HTTPS로 안전하게 접속할 수 있습니다.
            </p>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', background: 'rgba(0,0,0,0.3)', padding: '12px 16px', borderRadius: '8px' }}>
              <span style={{ fontSize: '13px', color: '#60a5fa', fontWeight: 600 }}>공개 주소:</span>
              {activeTunnelUrl ? (
                <a
                  href={activeTunnelUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ color: '#38bdf8', textDecoration: 'underline', fontWeight: 600, fontSize: '13px' }}
                >
                  {activeTunnelUrl}
                </a>
              ) : (
                <span style={{ color: '#94a3b8', fontSize: '13px' }}>
                  터널 미실행 상태입니다 (외부 접속 필요 시: <code>bash start_tunnel.sh</code> 실행)
                </span>
              )}
              <span style={{ fontSize: '12px', color: '#94a3b8', marginLeft: 'auto' }}>
                게이트 보안: <strong>{gatePasscodeMeta?.isDefault ? '⚠️ 기본값 사용 중' : '🔒 설정됨 (비공개)'}</strong>
              </span>
            </div>
          </div>
        );
      })()}

      {/* [Antigravity-Comment] 5. PostgreSQL 전체 테이블 JSON Export/Import 백업 및 복원 카드 */}
      {/* 5. JSON Data Backup & Restore */}
      <div className="board-card">
        <div className="card-title-row">
          <div className="card-title">💾 JSON 데이터 백업 및 복원</div>
        </div>
        <p style={{ fontSize: '13px', color: '#94a3b8', marginBottom: '16px', lineHeight: 1.5 }}>
          PostgreSQL 내 모든 테이블(봇 설정, 실전/가상 거래 내역, 포지션, 알고리즘 리포트)을 단일 JSON으로 Export하거나 복원합니다.
        </p>
        <div style={{ display: 'flex', gap: '12px' }}>
          <button className="btn-action" onClick={onExportBackup}>
            📥 JSON 백업 파일 다운로드 (Export)
          </button>
          <label className="btn-action" style={{ cursor: 'pointer' }}>
            📤 JSON 백업 파일 복원 (Import)
            <input type="file" accept=".json" style={{ display: 'none' }} onChange={onImportBackup} />
          </label>
        </div>
      </div>

      {/* [Antigravity-Comment] 5-2. 사전 주문 안전 방화벽(Pre-Trade Risk Guard) 및 일일 킬스위치 제어 하위 섹션 */}
      {/* 5-2. Pre-Trade Risk Guard & Daily Kill-Switch Control */}
      <RiskGuardSettingsSection
        riskGuardStatus={riskGuardStatus}
        onRefreshRiskGuard={onRefreshRiskGuard}
        onEmergencyKillSwitch={onEmergencyKillSwitch}
        onReleaseKillSwitch={onReleaseKillSwitch}
        onShowModal={onShowModal}
      />

      {/* [Antigravity-Comment] 6. 애플리케이션 현재 버전(0.0.X) 및 릴리즈 규약 안내 카드 */}
      {/* 6. System Version & History Info */}
      <div className="board-card">
        <div className="card-title-row">
          <div className="card-title">🏷️ 시스템 버전 및 릴리즈 정보</div>
          <span className="app-footer-badge" style={{ borderColor: 'rgba(56, 189, 248, 0.4)', color: '#38bdf8', padding: '4px 10px', fontSize: '12px' }}>
            v{appVersion || '0.0.7'}
          </span>
        </div>
        <p style={{ fontSize: '13px', color: '#94a3b8', marginBottom: '14px', lineHeight: 1.5 }}>
          autoStockTrader는 Git 커밋 1건당 버전이 0.0.X 형태로 1씩 증가하는 체계를 엄격히 유지합니다.
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px', background: 'rgba(0,0,0,0.25)', padding: '14px', borderRadius: '8px' }}>
          <div>
            <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 600 }}>CURRENT VERSION</div>
            <div style={{ fontSize: '15px', color: '#38bdf8', fontWeight: 700, marginTop: '2px' }}>v{appVersion || '0.0.7'}</div>
          </div>
          <div>
            <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 600 }}>VERSION RULE</div>
            <div style={{ fontSize: '13px', color: '#e2e8f0', fontWeight: 600, marginTop: '2px' }}>0.0.X (Git Commit +1)</div>
          </div>
          <div>
            <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 600 }}>CHANGELOG FILE</div>
            <div style={{ fontSize: '13px', color: '#a78bfa', fontWeight: 600, marginTop: '2px' }}>history.md</div>
          </div>
          <div>
            <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 600 }}>LICENSE</div>
            <div style={{ fontSize: '13px', color: '#34d399', fontWeight: 600, marginTop: '2px' }}>Apache-2.0</div>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * [Antigravity-Comment]
 * 11대 퀀트 봇 `config_json` 세부 파라미터 한글 메타데이터 사전.
 *
 * 각 키는 DB `bots.config_json` 내부 필드명과 1:1 대응하며,
 * `BotStrategyTunerSection`이 동적 슬라이더(`range`) 및 숫자 입력(`number`) 폼을 렌더링할 때
 * 표시 라벨(`label`), 단위(`unit`), 증감 간격(`step`), 허용 범위(`min`/`max`), 설명(`desc`)을 제공한다.
 * 사전에 정의되지 않은 신규 키가 있을 경우 컴포넌트 내부에서 기본 메타데이터로 폴백 렌더링된다.
 */
// 11대 봇 config_json 세부 파라미터 한글 메타데이터 사전
