/**
 * [Antigravity-Comment] 11대 퀀트 봇 3대 전략군(Strategy Family) 분류 및 UI 배지 유틸리티
 *
 * - 아키텍처 위치: 백엔드 퀀트 전략 레짐(Regime) 분류 체계와 프론트엔드 UI(봇 카드, 아레나 리더보드, 실전 봇 선택 확인 모달 등)를 일치시키는 공통 모듈.
 * - 전략군 구성:
 *   1. `BREAKOUT` (돌파·모멘텀군): 강세장 주도, 횡보장 가짜돌파 억제.
 *   2. `TREND` (추세·수급군): 강세장/횡보장 추세 추종, 급락장 현금 보호.
 *   3. `REVERSION` (평균회귀·스캘핑군): 횡보장 최적, 급락장 과매도 스나이핑.
 */
import React from 'react';

/** [Antigravity-Comment] UI 표기 및 주간 로테이션 선출 시 표준 정렬 순서 */
export const STRATEGY_FAMILY_ORDER = ['BREAKOUT', 'TREND', 'REVERSION'];

/**
 * [Antigravity-Comment] 전략군별 표시 메타데이터 테이블
 * - 각 항목은 코드, 아이콘, 3단계 길이 라벨(label/shortLabel/tinyLabel), 테마 컬러, 장세(Regime) 적합성 툴팁(`regimeHint`)을 포함합니다.
 */
export const STRATEGY_FAMILY_META = {
  BREAKOUT: {
    code: 'BREAKOUT',
    icon: '🚀',
    label: '돌파·모멘텀군',
    shortLabel: '돌파·모멘텀',
    tinyLabel: '돌파',
    color: '#fbbf24',
    bg: 'rgba(245, 158, 11, 0.14)',
    border: 'rgba(245, 158, 11, 0.45)',
    regimeHint: '강세장(BULLISH) 주도(100~120%) · 횡보장 가짜돌파 차단/고득점 제한 · 악재뉴스 즉시취소',
  },
  TREND: {
    code: 'TREND',
    icon: '📈',
    label: '추세·수급군',
    shortLabel: '추세·수급',
    tinyLabel: '추세',
    color: '#38bdf8',
    bg: 'rgba(56, 189, 248, 0.14)',
    border: 'rgba(56, 189, 248, 0.45)',
    regimeHint: '강세장 적극(100~115%) · 횡보장 눌림목/추세(80~100%) · 급락장 현금보호 차단',
  },
  REVERSION: {
    code: 'REVERSION',
    icon: '🎯',
    label: '평균회귀·스캘핑군',
    shortLabel: '평균회귀·스캘핑',
    tinyLabel: '회귀',
    color: '#34d399',
    bg: 'rgba(16, 185, 129, 0.14)',
    border: 'rgba(16, 185, 129, 0.45)',
    regimeHint: '횡보장 최적(100%) · 강세장 보수적 축소(50%) · 급락장 92점+ 극단과매도 30% 스나이핑',
  },
};

/**
 * [Antigravity-Comment] 봇 객체 또는 전략 타입 문자열로부터 3대 전략군 코드('BREAKOUT' | 'TREND' | 'REVERSION') 판별
 *
 * - 판별 우선순위:
 *   1. 입력이 없거나 falsy면 안전 기본값 `'REVERSION'` 반환.
 *   2. 문자열 자체가 전략군 코드(`BREAKOUT` 등)이면 즉시 반환.
 *   3. 봇 객체의 명시적 `strategy_family` 필드가 유효한 전략군 코드이면 우선 채택.
 *   4. 그 외에는 `strategy_type`(예: `VOLATILITY_BREAKOUT`, `SUPERTREND`, `MEAN_REVERSION`)을 switch 매핑하여 분류.
 *
 * @param {object|string} botOrType - 봇 객체 또는 전략군/전략타입 문자열
 * @returns {'BREAKOUT' | 'TREND' | 'REVERSION'} 정규화된 전략군 코드
 */
export function getBotStrategyFamily(botOrType) {
  if (!botOrType) return 'REVERSION';
  if (typeof botOrType === 'string') {
    const upper = botOrType.toUpperCase();
    if (STRATEGY_FAMILY_META[upper]) return upper;
  } else {
    const explicit = String(botOrType.strategy_family || '').toUpperCase();
    if (STRATEGY_FAMILY_META[explicit]) return explicit;
  }

  const type = String(typeof botOrType === 'string' ? botOrType : (botOrType?.strategy_type || '')).toUpperCase();
  switch (type) {
    // [Antigravity-Comment] 돌파·모멘텀 계열 (4종)
    case 'VOLATILITY_BREAKOUT':
    case 'MACD_VOLUME':
    case 'KELTNER_SQUEEZE':
    case 'JACK_KELLOGG_VWAP':
      return 'BREAKOUT';

    // [Antigravity-Comment] 추세·수급 계열 (4종)
    case 'DUAL_MOMENTUM':
    case 'SUPERTREND':
    case 'ICHIMOKU_BREAKOUT':
    case 'MA_PULLBACK':
      return 'TREND';

    // [Antigravity-Comment] 평균회귀·스캘핑 계열 (3종) 및 미분류 기본 폴백
    case 'MEAN_REVERSION':
    case 'ENVELOPE_REVERSAL':
    case 'VWAP_STOCH_SCALP':
    default:
      return 'REVERSION';
  }
}

/**
 * [Antigravity-Comment] 봇 객체 또는 전략군 코드에 해당하는 스타일/라벨 메타데이터 객체 반환
 * @param {object|string} botOrFamily - 봇 객체 또는 전략군/전략타입 문자열
 * @returns {object} `STRATEGY_FAMILY_META` 항목
 */
export function getStrategyFamilyMeta(botOrFamily) {
  const family = getBotStrategyFamily(botOrFamily);
  return STRATEGY_FAMILY_META[family] || STRATEGY_FAMILY_META.REVERSION;
}

/**
 * [Antigravity-Comment] 봇 배열을 순회하여 전략군별 개수를 집계
 * - 사용처: `App.jsx`의 실전 봇 확정 모달에서 선택 조합의 전략군 균형을 표시할 때 활용.
 * @param {Array<object>} [botList=[]] - 봇 객체 목록
 * @returns {{ BREAKOUT: number, TREND: number, REVERSION: number }} 전략군별 봇 수
 */
export function summarizeFamilyCounts(botList = []) {
  const counts = { BREAKOUT: 0, TREND: 0, REVERSION: 0 };
  for (const bot of botList || []) {
    const f = getBotStrategyFamily(bot);
    counts[f] = (counts[f] || 0) + 1;
  }
  return counts;
}

/**
 * [Antigravity-Comment] 전략군 배지(Pill) UI 컴포넌트
 *
 * @param {object} props
 * @param {object} [props.bot] - 전략군을 추론할 봇 객체 (`family` prop 미지정 시 사용)
 * @param {string} [props.family] - 명시적 전략군 코드 또는 전략 타입 문자열
 * @param {boolean} [props.compact=false] - true면 좁은 공간용 축약 라벨(`tinyLabel`)과 작은 패딩 사용
 * @param {boolean} [props.showCode=false] - true면 영문 전략군 코드(`BREAKOUT` 등)를 배지 우측에 함께 표시
 */
export function StrategyFamilyBadge({ bot, family, compact = false, showCode = false }) {
  const meta = getStrategyFamilyMeta(family || bot);
  return (
    <span
      title={`${meta.label} (${meta.code}) — ${meta.regimeHint}`}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        padding: compact ? '2px 7px' : '3px 9px',
        borderRadius: '999px',
        fontSize: compact ? '10.5px' : '11.5px',
        fontWeight: 700,
        lineHeight: 1.2,
        whiteSpace: 'nowrap',
        color: meta.color,
        background: meta.bg,
        border: `1px solid ${meta.border}`,
      }}
    >
      <span>{meta.icon}</span>
      <span>{compact ? meta.tinyLabel : meta.shortLabel}</span>
      {showCode && (
        <span style={{ fontSize: '9.5px', opacity: 0.78, fontWeight: 600 }}>
          {meta.code}
        </span>
      )}
    </span>
  );
}
