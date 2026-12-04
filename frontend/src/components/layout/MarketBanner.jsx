/**
 * [Antigravity-Comment]
 * @file MarketBanner.jsx
 * @description
 * 대시보드 상단에 표시되는 한·미 시장 체제(Market Regime) 요약 및 Gemini AI 실시간 시황·봇 진단 아코디언 배너입니다.
 *
 * [아키텍처 내 위치]
 * - `frontend/src/components/layout/`에 위치하며, `MarkdownViewer` 서브 컴포넌트와 `MarketBanner` 기본 컴포넌트를 제공합니다.
 * - 주요 기능:
 *   1. `/api/ai/briefing` 15초 주기 폴링 및 신규 분석 완료 시 Web Push 알림 발송
 *   2. `/api/ai/stream-analyze` SSE(Server-Sent Events) 기반 실시간 스트리밍 수신 및 18ms 적응형 타이프라이터 렌더링
 *   3. 커스텀 경량 마크다운 뷰어(`MarkdownViewer`)를 통한 구조화/비구조화 리포트 시각화
 *   4. Gemini API 키 인라인 등록/마스킹 조회 및 일일 무료 호출 쿼터 시각화
 *
 * [주요 의존 모듈 및 외부 연동]
 * - `../../services/api`: 브리핑 조회(`getAiBriefing`), API 키 저장(`saveAiKey`)
 * - `../../services/notificationService`: 브라우저 Notification 권한 조회/요청 및 분석 완료 푸시 발송
 * - `fetch('/api/ai/stream-analyze')`: 브라우저 `ReadableStream` 기반 SSE 스트리밍 직접 처리
 */
import React, { useState, useEffect, useRef, useCallback } from 'react';
import { api } from '../../services/api';
import {
  sendMarketAnalysisPushNotification,
  requestNotificationPermission,
  getNotificationPermission,
  testMarketAnalysisNotification,
} from '../../services/notificationService';

// ============================================================================
// [Antigravity-Comment]
// 5.4 커스텀 마크다운 렌더러 (MarkdownViewer)
// - #, ##, ### 헤더 스타일링 (하단 보더 및 포인트 컬러)
// - - 또는 * 불릿 리스트 렌더링 (좌측 파란색 포인트 불릿 • 배치)
// - **볼드 텍스트** 정규식(/\*\*(.*?)\*\*/g) 파싱 -> 하늘색(#38bdf8) 강조 및 fontWeight: 700
// - 스트리밍 진행 중(isStreaming === true)일 때 마지막 줄 끝에 깜빡이는 수직 커서 렌더링
// ============================================================================
/**
 * [Antigravity-Comment]
 * 단일 줄 텍스트 내 `**강조**` 마크다운 구문을 분리하여 하늘색 볼드 `<strong>` 엘리먼트로 변환합니다.
 * `String.prototype.split` 캡처 그룹을 사용하므로 홀수 인덱스(`idx % 2 === 1`)가 강조 대상 텍스트가 됩니다.
 *
 * @param {string} text - 변환할 한 줄 문자열
 * @returns {React.ReactNode[]|null}
 */
function renderInlineBold(text) {
  if (!text) return null;
  const parts = String(text).split(/\*\*(.*?)\*\*/g);
  return parts.map((part, idx) => {
    if (idx % 2 === 1) {
      return (
        <strong key={idx} style={{ color: '#38bdf8', fontWeight: 700 }}>
          {part}
        </strong>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

/**
 * [Antigravity-Comment]
 * AI 시황 브리핑 텍스트 또는 구조화 JSON 객체를 마크다운 스타일의 리포트로 렌더링합니다.
 *
 * @param {Object} props
 * @param {string|Object} props.content - 마크다운 원문 문자열 또는 `{ krMarket, usMarket, botDiagnostic }` 구조화 객체
 * @param {boolean} props.isStreaming - 현재 타이프라이터 스트리밍 진행 중 여부 (`true`면 마지막 줄 끝에 깜빡이는 커서 표시)
 */
export function MarkdownViewer({ content, isStreaming }) {
  // [Antigravity-Comment] 입력 형태(문자열 / 한·미·봇 진단 객체 / 일반 키-값 객체)에 따라 마크다운 문자열(raw)로 정규화
  let raw = '';
  if (typeof content === 'string') {
    raw = content;
  } else if (content && typeof content === 'object') {
    const parts = [];
    if (content.krMarket || content.kr) parts.push(`### 🇰🇷 [한국 주식 시장 (KRX)]\n- ${content.krMarket || content.kr}`);
    if (content.usMarket || content.us) parts.push(`### 🇺🇸 [미국 주식 시장 (US)]\n- ${content.usMarket || content.us}`);
    if (content.botDiagnostic || content.bot) parts.push(`### 🤖 [실전 봇 진단]\n- ${content.botDiagnostic || content.bot}`);
    if (parts.length > 0) {
      raw = parts.join('\n\n');
    } else {
      // [Antigravity-Comment] 정의된 요약 키가 없는 객체는 문자열 값 항목만 불릿 리스트로 변환하고, 모두 비면 pretty JSON 폴백
      raw = Object.entries(content)
        .map(([k, v]) => (typeof v === 'string' ? `- **${k}**: ${v}` : ''))
        .filter(Boolean)
        .join('\n\n') || JSON.stringify(content, null, 2);
    }
  } else {
    raw = String(content || '');
  }
  const lines = raw.split('\n');

  return (
    <div className="ai-markdown-viewer" style={{ fontSize: '13.5px', lineHeight: 1.75, color: '#e2e8f0' }}>
      {lines.map((line, index) => {
        const isLastLine = index === lines.length - 1;
        const trimmed = line.trim();
        // [Antigravity-Comment] 스트리밍 중일 때만 마지막 줄 끝에 2px 수직 깜빡임 커서를 부착
        const cursorNode = isStreaming && isLastLine ? (
          <span
            style={{
              display: 'inline-block',
              width: '2px',
              height: '15px',
              backgroundColor: '#38bdf8',
              marginLeft: '4px',
              verticalAlign: 'middle',
              animation: 'cursorBlink 0.8s infinite',
            }}
          />
        ) : null;

        // [Antigravity-Comment] 빈 줄은 8px 여백 블록으로 변환해 문단 간 가독성 확보
        if (!trimmed) {
          return (
            <div key={index} style={{ height: '8px' }}>
              {cursorNode}
            </div>
          );
        }

        // [Antigravity-Comment] H3 ('### ') 소제목 렌더링
        if (trimmed.startsWith('### ')) {
          return (
            <h4
              key={index}
              style={{
                fontSize: '14.5px',
                fontWeight: 700,
                color: '#7dd3fc',
                marginTop: '14px',
                marginBottom: '6px',
                paddingBottom: '4px',
                borderBottom: '1px solid rgba(56, 189, 248, 0.2)',
              }}
            >
              {renderInlineBold(trimmed.slice(4))}
              {cursorNode}
            </h4>
          );
        }

        // [Antigravity-Comment] H2 ('## ') 섹션 제목 렌더링 (첫 줄이면 상단 마진 축소)
        if (trimmed.startsWith('## ')) {
          return (
            <h3
              key={index}
              style={{
                fontSize: '15.5px',
                fontWeight: 800,
                color: '#c084fc',
                marginTop: index === 0 ? '4px' : '18px',
                marginBottom: '8px',
                paddingBottom: '6px',
                borderBottom: '1px solid rgba(192, 132, 252, 0.3)',
              }}
            >
              {renderInlineBold(trimmed.slice(3))}
              {cursorNode}
            </h3>
          );
        }

        // [Antigravity-Comment] H1 ('# ') 최상위 대제목 렌더링
        if (trimmed.startsWith('# ')) {
          return (
            <h2
              key={index}
              style={{
                fontSize: '16.5px',
                fontWeight: 800,
                color: '#f8fafc',
                marginTop: '16px',
                marginBottom: '10px',
                paddingBottom: '6px',
                borderBottom: '1px solid rgba(148, 163, 184, 0.35)',
              }}
            >
              {renderInlineBold(trimmed.slice(2))}
              {cursorNode}
            </h2>
          );
        }

        // [Antigravity-Comment] '- ' 또는 '* ' 불릿 리스트 렌더링
        if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
          const bulletBody = trimmed.slice(2);
          return (
            <div
              key={index}
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: '8px',
                paddingLeft: '6px',
                marginBottom: '5px',
              }}
            >
              <span style={{ color: '#38bdf8', fontWeight: 800, flexShrink: 0, marginTop: '1px' }}>•</span>
              <div style={{ flex: 1 }}>
                {renderInlineBold(bulletBody)}
                {cursorNode}
              </div>
            </div>
          );
        }

        // [Antigravity-Comment] 일반 문단 텍스트 렌더링
        return (
          <p key={index} style={{ marginBottom: '6px' }}>
            {renderInlineBold(line)}
            {cursorNode}
          </p>
        );
      })}
    </div>
  );
}

/**
 * [Antigravity-Comment]
 * ISO 타임스탬프 또는 날짜 문자열을 한국 표준시(Asia/Seoul) `ko-KR` 포맷으로 변환합니다.
 * 파싱 불가능한 입력이 들어오면 예외 없이 원본 문자열을 그대로 반환합니다.
 *
 * @param {string} isoOrStr - 서버에서 내려온 생성 시각 문자열
 * @returns {string} 포맷팅된 KST 일시 문자열
 */
function formatKstTimestamp(isoOrStr) {
  if (!isoOrStr) return '';
  const d = new Date(isoOrStr);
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
 * 한·미 시장 체제 및 Gemini AI 실시간 시황·봇 진단 아코디언 배너 컴포넌트입니다.
 *
 * @param {Object} props
 * @param {Object|null} props.aiQuota - 일일 무료 Gemini API 호출 한도/잔여 횟수 및 다음 자동 실행 시각 정보
 * @param {Function} props.onQuotaUpdate - 스트리밍/폴링/키 저장 후 최신 쿼터 정보를 상위로 동기화하는 콜백
 * @param {Function} props.onShowModal - 한도 초과, 오류, 웹푸시 안내 등을 전역 `Modal`로 표시하는 콜백
 * @param {Function} props.onRefreshAiDecisions - 분석 완료(`done`) 시 AI 의사결정 목록 재조회를 트리거하는 콜백
 */
export default function MarketBanner({
  aiQuota,
  accountBalance,
  onQuotaUpdate,
  onShowModal,
  onRefreshAiDecisions,
}) {
  // [Antigravity-Comment] 5.1 기본 상태: 초기 렌더링 시 접힘(isAiBriefingExpanded = false) 상태로 시작
  const [isAiBriefingExpanded, setIsAiBriefingExpanded] = useState(false);

  // [Antigravity-Comment] 브리핑 데이터 및 Gemini API 키 인라인 설정 UI 상태
  // - aiBriefing: 최신/스트리밍 중인 시황 리포트, 한·미 지수, LLM 알고리즘 매매판정 메타데이터
  // - hasKey / maskedKey: 서버에 저장된 API 키 존재 여부 및 마스킹 문자열
  // - showKeyForm / keyInput / isSavingKey: API 키 입력 폼 토글, 입력값, 저장 중 로딩 플래그
  const [aiBriefing, setAiBriefing] = useState(null);
  const [hasKey, setHasKey] = useState(false);
  const [maskedKey, setMaskedKey] = useState('');
  const [showKeyForm, setShowKeyForm] = useState(false);
  const [keyInput, setKeyInput] = useState('');
  const [isSavingKey, setIsSavingKey] = useState(false);

  // [Antigravity-Comment] 웹푸시(Web Push) 알림 상태 및 중복 발송 방지용 ref
  // - pushPermission: 'default' | 'granted' | 'denied'
  // - hasNotifiedRef: 동일 수동 스트리밍 세션 내 `done` 이벤트와 타이프라이터 종료 시점 간 푸시 중복 발송 차단
  // - lastBriefingIdRef: 직전 폴링/완료 브리핑 ID (정기 자동갱신으로 새 ID가 생성되었을 때 푸시 알림 트리거용)
  const [pushPermission, setPushPermission] = useState(() => getNotificationPermission());
  const hasNotifiedRef = useRef(false);
  const lastBriefingIdRef = useRef(null);

  // [Antigravity-Comment] SSE 스트리밍 및 18ms 적응형 타이프라이터 엔진 제어 상태/ref
  // - aiStreaming: 실시간 스트리밍 및 잔여 타이핑 진행 여부 (true일 때 15초 폴링 덮어쓰기 차단)
  // - streamStage: 'CONNECTING' (서버 응답 대기) | 'STREAMING' (청크 수신 중) | '' (유휴)
  // - typewriterQueueRef: 수신된 텍스트 청크를 누적해 두고 18ms 주기로 소비하는 문자열 버퍼
  // - typingTimerRef: setInterval 핸들러 ID
  // - isStreamDoneRef: SSE 스트림 수신 완료 여부 (true이고 큐가 비었을 때만 스트리밍 최종 종료)
  // - abortControllerRef: 진행 중인 fetch SSE 요청을 언마운트 또는 재요청 시 취소하기 위한 컨트롤러
  const [aiStreaming, setAiStreaming] = useState(false);
  const [streamStage, setStreamStage] = useState(''); // 'CONNECTING' | 'STREAMING'
  const typewriterQueueRef = useRef('');
  const typingTimerRef = useRef(null);
  const isStreamDoneRef = useRef(false);
  const abortControllerRef = useRef(null);

  /**
   * [Antigravity-Comment]
   * 초기 마운트 및 15초 주기 폴링으로 최신 AI 시황 브리핑, API 키 설정 상태, 쿼터 정보를 조회합니다.
   * - 스트리밍 중(`aiStreaming === true`)에는 타이프라이터 중인 텍스트가 덮어써지지 않도록 즉시 반환합니다.
   * - 기존 `lastBriefingIdRef.current`와 다른 신규 브리핑 ID가 감지되면 백그라운드 자동/수동 분석 완료로 간주해 Web Push 알림을 발송합니다.
   * - 백그라운드 폴링 특성상 일시적 네트워크 실패는 UI 오류 모달을 띄우지 않고 무시합니다.
   */
  const loadBriefingState = useCallback(async () => {
    if (aiStreaming) return;
    try {
      const data = await api.getAiBriefing();
      if (data.latest) {
        if (lastBriefingIdRef.current && data.latest.id && data.latest.id !== lastBriefingIdRef.current) {
          sendMarketAnalysisPushNotification({
            title: '시황 분석이 끝났습니다',
            body: data.latest.trigger_type === 'AUTO'
              ? '⏰ 정기 Gemini AI 증시 뉴스 및 한·미 시장 분석이 완료되었습니다.'
              : 'AI 증시 뉴스 및 한·미 시장 종합 분석이 완료되었습니다.',
            url: '/',
          });
        }
        lastBriefingIdRef.current = data.latest.id;
        setAiBriefing(data.latest);
      }
      setHasKey(!!data.has_key);
      setMaskedKey(data.masked_key || '');
      if (data.quota && onQuotaUpdate) {
        onQuotaUpdate(data.quota);
      }
    } catch {}
  }, [aiStreaming, onQuotaUpdate]);

  // [Antigravity-Comment] 마운트 시 즉시 1회 브리핑 상태를 로드하고 15,000ms(15초) 주기 폴링 타이머 등록
  useEffect(() => {
    loadBriefingState();
    const timer = setInterval(loadBriefingState, 15000);
    return () => clearInterval(timer);
  }, [loadBriefingState]);

  // [Antigravity-Comment] 컴포넌트 언마운트 시 동작 중인 타이프라이터 인터벌 및 SSE fetch 스트림 안전 종료
  useEffect(() => {
    return () => {
      if (typingTimerRef.current) clearInterval(typingTimerRef.current);
      if (abortControllerRef.current) abortControllerRef.current.abort();
    };
  }, []);

  /**
   * [Antigravity-Comment]
   * 5.3 18ms 적응형 큐 기반 타이프라이터(Typewriter) 엔진을 시작합니다.
   * - 이미 타이머가 동작 중이면 중복 생성하지 않습니다.
   * - 큐 길이(`qLen`)에 따라 18ms마다 소비 글자 수를 동적으로 조절합니다:
   *   - 80자 초과: 4글자씩 (버퍼 지연 해소 가속)
   *   - 30자 초과: 2글자씩
   *   - 30자 이하: 1글자씩 (부드러운 실시간 타이핑 연출)
   * - 큐가 완전히 비고 `isStreamDoneRef.current === true`이면 타이머를 정리하고,
   *   스트리밍 상태를 종료하며 아직 발송되지 않았다면 완료 Web Push 알림을 전송합니다.
   */
  const startTypewriter = useCallback(() => {
    if (typingTimerRef.current) return;
    typingTimerRef.current = setInterval(() => {
      const qLen = typewriterQueueRef.current.length;
      if (qLen > 0) {
        const take = qLen > 80 ? 4 : qLen > 30 ? 2 : 1;
        const nextChars = typewriterQueueRef.current.slice(0, take);
        typewriterQueueRef.current = typewriterQueueRef.current.slice(take);
        setAiBriefing((prev) => ({
          ...(prev || {}),
          briefing_text: ((prev && prev.briefing_text) || '') + nextChars,
        }));
      } else if (isStreamDoneRef.current) {
        clearInterval(typingTimerRef.current);
        typingTimerRef.current = null;
        setAiStreaming(false);
        setStreamStage('');
        if (!hasNotifiedRef.current) {
          hasNotifiedRef.current = true;
          sendMarketAnalysisPushNotification({
            title: '시황 분석이 끝났습니다',
            body: 'AI 증시 뉴스 및 한·미 시장 종합 분석이 완료되었습니다.',
            url: '/',
          });
        }
      }
    }, 18);
  }, []);

  /**
   * [Antigravity-Comment]
   * 웹푸시 알림 권한 요청 및 테스트 알림 발송 버튼 핸들러입니다.
   * 브라우저 권한이 'denied'인 경우 브라우저 설정 안내 경고 모달을, 성공 시 확인 안내 모달을 표시합니다.
   */
  const handleTestPushNotification = async () => {
    const res = await testMarketAnalysisNotification();
    setPushPermission(res.permission);
    if (!res.success && res.permission === 'denied') {
      if (onShowModal) {
        onShowModal({
          title: '웹푸시 알림 권한 차단됨',
          message: '브라우저 주소창 좌측의 설정/자물쇠 아이콘을 클릭하여 [알림] 권한을 "허용"으로 변경해주세요.',
          type: 'warning',
        });
      }
    } else if (res.success) {
      if (onShowModal) {
        onShowModal({
          title: '웹푸시 알림 테스트 성공',
          message: '"시황 분석이 끝났습니다" 웹푸시 알림이 발송되었습니다.\n뉴스 분석이 끝나면 브라우저 및 OS 알림으로 실시간 수신됩니다.',
          type: 'info',
        });
      }
    }
  };

  /**
   * [Antigravity-Comment]
   * [⚡ AI 시황 분석 요청] 버튼 클릭 핸들러 (SSE 스트리밍 실행).
   *
   * [실행 흐름]
   * 1. 사전 검증: 잔여 수동 호출 횟수(`remainingCalls <= 0`) 초과 시 경고 모달 표시 후 중단, 이미 스트리밍 중이면 무시
   * 2. 권한 선제 요청: 사용자 클릭 제스처 컨텍스트에서 Notification 권한이 'default'이면 비동기 요청
   * 3. UI 초기화: 아코디언 자동 펼침, 기존 타이프라이터 타이머·AbortController 정리, 브리핑 본문 초기화
   * 4. SSE 연결: `POST /api/ai/stream-analyze` 호출 (HTTP 429 한도 초과 시 쿼터 동기화 및 경고 모달 후 조기 종료)
   * 5. 스트림 파싱: `TextDecoder`로 청크를 누적하고 `\n\n` 프레임 경계 및 `data:` 접두사를 파싱해 JSON 이벤트 처리
   *    - `meta`: 한·미 지수, 이동평균선, 체제, 환율, LLM 매매판정 및 쿼터 갱신
   *    - `chunk`: 텍스트 조각을 타이프라이터 큐에 적재하고 타이프라이터 가동
   *    - `done`: 스트림 완료 플래그 설정, 푸시 알림 발송, 브리핑 메타 확정, 쿼터/AI 의사결정 목록 갱신
   * 6. 예외 처리: `AbortError`는 의도적 취소로 간주해 무시하고, 그 외 오류는 스트리밍 상태 해제 후 오류 모달 표시
   */
  const handleRequestStreamAnalyze = async () => {
    const remainingCalls = aiQuota?.remaining_calls ?? aiQuota?.remainingManualCalls ?? 14;
    if (remainingCalls <= 0) {
      if (onShowModal) {
        onShowModal({
          title: '무료 API 호출 한도 안내',
          message: '금일 무료 api 호출 한도에 도달했습니다. 내일 다시 시도해주세요',
          type: 'warning',
        });
      }
      return;
    }

    if (aiStreaming) return;

    // [Antigravity-Comment] 사용자 제스처(버튼 클릭) 시점에 브라우저 알림 권한 선제 요청
    if (pushPermission === 'default') {
      requestNotificationPermission().then((granted) => {
        setPushPermission(getNotificationPermission());
      });
    }

    hasNotifiedRef.current = false;

    // [Antigravity-Comment] 1. 카드가 접혀 있으면 자동으로 펼침
    setIsAiBriefingExpanded(true);

    // [Antigravity-Comment] 2. 기존 타이머/스트림 정리 및 초기화
    if (typingTimerRef.current) {
      clearInterval(typingTimerRef.current);
      typingTimerRef.current = null;
    }
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }

    typewriterQueueRef.current = '';
    isStreamDoneRef.current = false;
    setAiStreaming(true);
    setStreamStage('CONNECTING');
    setAiBriefing((prev) => ({
      ...(prev || {}),
      briefing_text: '',
      trigger_type: 'MANUAL',
      created_at: new Date().toISOString(),
    }));

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const response = await fetch('/api/ai/stream-analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
      });

      // [Antigravity-Comment] HTTP 429(Rate Limit / 일일 무료 한도 소진) 응답 시 서버 최신 쿼터를 반영하고 안내 모달 표시
      if (response.status === 429) {
        const errData = await response.json().catch(() => ({}));
        setAiStreaming(false);
        setStreamStage('');
        if (errData.quota && onQuotaUpdate) onQuotaUpdate(errData.quota);
        if (onShowModal) {
          onShowModal({
            title: '무료 API 호출 한도 안내',
            message: errData.message || '금일 무료 api 호출 한도에 도달했습니다. 내일 다시 시도해주세요',
            type: 'warning',
          });
        }
        return;
      }

      if (!response.ok || !response.body) {
        throw new Error(`스트리밍 요청 실패 (${response.status})`);
      }

      setStreamStage('STREAMING');
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        // [Antigravity-Comment] 멀티바이트 UTF-8 문자가 청크 경계에서 잘리지 않도록 `{ stream: true }` 옵션으로 디코딩
        buffer += decoder.decode(value, { stream: true });

        // [Antigravity-Comment] SSE 이벤트 프레임 구분자(\n\n)로 분리하고, 미완성 마지막 조각은 다음 청크 처리를 위해 buffer에 유지
        const parts = buffer.split('\n\n');
        buffer = parts.pop() || '';

        for (const frame of parts) {
          const lines = frame.split('\n');
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const jsonStr = trimmed.slice(5).trim();
            if (!jsonStr) continue;

            try {
              const payload = JSON.parse(jsonStr);
              if (payload.type === 'meta') {
                setAiBriefing((prev) => ({
                  ...(prev || {}),
                  kr_index_price: payload.kr_index_price,
                  kr_daily_20ma: payload.kr_daily_20ma,
                  kr_intraday_60ma: payload.kr_intraday_60ma,
                  kr_regime_status: payload.kr_regime_status,
                  us_index_price: payload.us_index_price,
                  us_daily_20ma: payload.us_daily_20ma,
                  us_intraday_60ma: payload.us_intraday_60ma,
                  us_regime_status: payload.us_regime_status,
                  usd_krw_rate: payload.usd_krw_rate,
                  regime_status: payload.regime_status,
                  llm_algo_status: payload.llm_algo_status || prev?.llm_algo_status,
                  trigger_type: payload.trigger_type || 'MANUAL',
                }));
                if (payload.quota && onQuotaUpdate) {
                  onQuotaUpdate(payload.quota);
                }
              } else if (payload.type === 'chunk' && payload.text) {
                typewriterQueueRef.current += payload.text;
                startTypewriter();
              } else if (payload.type === 'done') {
                isStreamDoneRef.current = true;
                if (!hasNotifiedRef.current) {
                  hasNotifiedRef.current = true;
                  sendMarketAnalysisPushNotification({
                    title: '시황 분석이 끝났습니다',
                    body: 'AI 실시간 시황 및 봇 진단 분석이 완료되었습니다.',
                    url: '/',
                  });
                }
                if (payload.id) {
                  lastBriefingIdRef.current = payload.id;
                }
                setAiBriefing((prev) => ({
                  ...(prev || {}),
                  id: payload.id,
                  model: payload.model || prev?.model || 'gemini-3.5-flash-lite',
                  created_at: payload.created_at || prev?.created_at,
                  trigger_type: payload.trigger_type || 'MANUAL',
                }));
                if (payload.quota && onQuotaUpdate) {
                  onQuotaUpdate(payload.quota);
                }
                if (onRefreshAiDecisions) {
                  onRefreshAiDecisions();
                }
                startTypewriter();
              }
            } catch {}
          }
        }
      }

      // [Antigravity-Comment] 서버가 별도 `done` 이벤트 없이 스트림을 정상 종료한 경우에도 타이프라이터 종료 처리가 돌도록 보장
      isStreamDoneRef.current = true;
      startTypewriter();
    } catch (err) {
      if (err.name === 'AbortError') return;
      isStreamDoneRef.current = true;
      setAiStreaming(false);
      setStreamStage('');
      if (onShowModal) {
        onShowModal({
          title: 'AI 시황 분석 오류',
          message: err.message || '스트리밍 중 오류가 발생했습니다.',
          type: 'error',
        });
      }
    }
  };

  /**
   * [Antigravity-Comment]
   * 인라인 Gemini API 키 저장 폼 제출 핸들러입니다.
   * 저장 성공 시 마스킹된 키와 쿼터 상태를 갱신하고 폼을 닫은 뒤 성공 모달을 띄웁니다.
   */
  const handleSaveApiKey = async (e) => {
    e.preventDefault();
    if (!keyInput.trim()) return;
    setIsSavingKey(true);
    try {
      const res = await api.saveAiKey(keyInput.trim());
      setHasKey(!!res.has_key);
      setMaskedKey(res.masked_key || '');
      setKeyInput('');
      setShowKeyForm(false);
      if (res.quota && onQuotaUpdate) onQuotaUpdate(res.quota);
      if (onShowModal) {
        onShowModal({
          title: 'Gemini API 키 저장 완료',
          message: 'Gemini API 키가 안전하게 저장되었습니다. 이제 실시간 AI 시황 분석 및 봇 진단을 사용할 수 있습니다.',
          type: 'success',
        });
      }
    } catch (err) {
      if (onShowModal) {
        onShowModal({
          title: 'API 키 저장 실패',
          message: err.message,
          type: 'error',
        });
      }
    } finally {
      setIsSavingKey(false);
    }
  };

  // [Antigravity-Comment] API 쿼터 파생 값 (신/구 응답 키 호환 폴백 + 기본 일일 수동 한도 14건)
  const remainingCalls = aiQuota?.remaining_calls ?? aiQuota?.remainingManualCalls ?? 14;
  const manualLimit = aiQuota?.manual_limit ?? aiQuota?.manualDailyLimit ?? 14;
  const nextScheduledAt = aiQuota?.next_scheduled_at || aiQuota?.nextAutoSlotLabel || '00:00';

  // [Antigravity-Comment] 잔여 횟수 색상 분기: 0건(적색 #f87171), 1~3건(황색 #fbbf24), 4건 이상(녹색 #34d399)
  const quotaColor =
    remainingCalls <= 0 ? '#f87171' : remainingCalls <= 3 ? '#fbbf24' : '#34d399';
  const quotaBg =
    remainingCalls <= 0
      ? 'rgba(239, 68, 68, 0.18)'
      : remainingCalls <= 3
      ? 'rgba(245, 158, 11, 0.18)'
      : 'rgba(16, 185, 129, 0.15)';
  const quotaBorder =
    remainingCalls <= 0
      ? 'rgba(239, 68, 68, 0.45)'
      : remainingCalls <= 3
      ? 'rgba(245, 158, 11, 0.45)'
      : 'rgba(16, 185, 129, 0.4)';

  // [Antigravity-Comment] 한국 시장(KOSPI) 및 미국 시장(NASDAQ/QQQ) 지수·이동평균·체제 메타데이터 (초기 로딩 전 기본 폴백 포함)
  const krPrice = aiBriefing?.kr_index_price ?? 2580;
  const kr20Ma = aiBriefing?.kr_daily_20ma ?? 2565;
  const kr60Ma = aiBriefing?.kr_intraday_60ma ?? 2572;
  const isKrHold = aiBriefing?.kr_regime_status === 'HOLD_CASH';

  const usPrice = aiBriefing?.us_index_price ?? 502.4;
  const us20Ma = aiBriefing?.us_daily_20ma ?? 498.1;
  const us60Ma = aiBriefing?.us_intraday_60ma ?? 500.2;
  const isUsHold = aiBriefing?.us_regime_status === 'HOLD_CASH';

  const usdKrwRate = aiBriefing?.usd_krw_rate ?? 1385;
  const triggerType = aiBriefing?.trigger_type || 'AUTO';
  const createdAtStr = formatKstTimestamp(aiBriefing?.created_at);

  // [Antigravity-Comment] LLM 종합 매매 알고리즘 판정 상태 파생 변수 (BUY/HOLD/SELL 건수 및 주요 매수 추천 종목)
  const llmAlgo = aiBriefing?.llm_algo_status || {};
  const isAlgoProceeding = llmAlgo.is_proceeding !== false;
  const algoStatusCode = llmAlgo.status_code || 'ACTIVE';
  const algoBadgeText =
    llmAlgo.badge_text ||
    (isAlgoProceeding ? '🟢 알고리즘 매매 정상 진행 (비중 100%)' : '🔴 신규 매수 차단 (청산만 진행)');
  const algoBuyCount = llmAlgo.buy_count ?? 10;
  const algoHoldCount = llmAlgo.hold_count ?? 11;
  const algoSellCount = llmAlgo.sell_count ?? 0;
  const algoTopBuys = Array.isArray(llmAlgo.top_buy_stocks) && llmAlgo.top_buy_stocks.length > 0
    ? llmAlgo.top_buy_stocks.slice(0, 3).join(', ')
    : '엔비디아(NVDA), QQQ, SK하이닉스';

  // [Antigravity-Comment] 🇰🇷 한국(온주) 및 🇺🇸 미국(소수점) 분리 LLM 매매 판정 상태 (미수신 시 각 시장 체제 기반 폴백 생성)
  const krAlgo = llmAlgo.kr || {
    statusCode: isKrHold ? 'HALT_NEW_BUYS' : algoStatusCode,
    badgeText: isKrHold ? '🔴 국내 온주 매수 차단' : '🟢 국내 온주 정상 매매',
    detailText: isKrHold ? '코스피 급락 및 리스크 경보' : '국내 지수 및 20일선 정상',
    buyCount: 0,
  };
  const usAlgo = llmAlgo.us || {
    statusCode: isUsHold ? 'HALT_NEW_BUYS' : 'ACTIVE',
    badgeText: isUsHold ? '🔴 미국 소수점 매수 차단' : '🟢 미국 소수점 정상 매매',
    detailText: isUsHold ? '미국 증시 급락 경보' : '나스닥/S&P500 안정적 추세',
    buyCount: algoBuyCount,
  };

  return (
    <div
      className="ai-briefing-accordion-card"
      style={{
        background: 'linear-gradient(135deg, rgba(19, 27, 46, 0.95), rgba(15, 23, 42, 0.98))',
        border: '1px solid rgba(139, 92, 246, 0.4)',
        borderRadius: '12px',
        padding: '16px 20px',
        marginBottom: '22px',
        boxShadow: '0 10px 25px rgba(0, 0, 0, 0.35)',
      }}
    >
      {/* ====================================================================
          [Antigravity-Comment]
          5.1 아코디언 헤더 (좌측 타이틀/요약 뱃지 + 우측 액션 바)
          ==================================================================== */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '12px',
          flexWrap: 'wrap',
        }}
      >
        {/* [Antigravity-Comment] 헤더 좌측 영역 (클릭 시 아코디언 펼치기/접기 토글) */}
        <div
          onClick={() => setIsAiBriefingExpanded((prev) => !prev)}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            flexWrap: 'wrap',
            cursor: 'pointer',
            flex: 1,
            minWidth: '280px',
          }}
        >
          <span style={{ fontSize: '15.5px', fontWeight: 800, color: '#f8fafc', letterSpacing: '-0.3px' }}>
            🤖 AI 실시간 한·미 시장 분석 & 봇 진단
          </span>

          {/* 모델 뱃지 (보라색 네온 스타일 #c084fc) */}
          <span
            style={{
              fontSize: '11px',
              fontWeight: 700,
              padding: '2px 8px',
              borderRadius: '6px',
              background: 'rgba(192, 132, 252, 0.16)',
              color: '#c084fc',
              border: '1px solid rgba(192, 132, 252, 0.45)',
            }}
          >
            {aiBriefing?.model || 'Gemini Flash/Pro'}
          </span>

          {/* 미국 23시간 거래 세션 실시간 배지 */}
          {(() => {
            const usSession = accountBalance?.us_session || accountBalance?.real?.us_session;
            if (!usSession?.session) return null;
            const sess = usSession.session;
            const isRegular = sess === 'US_REGULAR';
            const isBlocked = sess === 'US_WEEKEND_CLOSED' || sess === 'US_BLOCKED_MAINTENANCE' || sess === 'US_BLOCKED_TRANSITION';
            const icon = isRegular ? '🔥' : sess === 'US_DAY_MARKET' ? '🌅' : isBlocked ? '⏸️' : '🌙';
            const modeText = isRegular
              ? (usSession.canTradeFractional ? '온주/소수점' : '온주전용')
              : (usSession.canBuyUnit ? '온주 지정가' : '매수 보류');
            return (
              <span
                title={`미국 23시간 세션: ${usSession.label} (${sess})`}
                style={{
                  fontSize: '11px',
                  fontWeight: 700,
                  padding: '2px 8px',
                  borderRadius: '6px',
                  background: isRegular
                    ? 'rgba(16, 185, 129, 0.18)'
                    : isBlocked
                    ? 'rgba(148, 163, 184, 0.16)'
                    : 'rgba(245, 158, 11, 0.18)',
                  color: isRegular ? '#6ee7b7' : isBlocked ? '#cbd5e1' : '#fbbf24',
                  border: isRegular
                    ? '1px solid rgba(16, 185, 129, 0.45)'
                    : isBlocked
                    ? '1px solid rgba(148, 163, 184, 0.35)'
                    : '1px solid rgba(245, 158, 11, 0.45)',
                }}
              >
                {icon} {usSession.label} · {modeText}
              </span>
            );
          })()}

          {/* 자동갱신 뱃지 (title 툴팁에 다음 예정 시각 next_scheduled_at 표시) */}
          <span
            title={`다음 자동 분석: 30분 단위 Flash 종합 판단 & 1시간 단위 Pro 심층 분석 (다음 예정: ${nextScheduledAt})`}
            style={{
              fontSize: '11px',
              fontWeight: 600,
              padding: '2px 8px',
              borderRadius: '6px',
              background: 'rgba(56, 189, 248, 0.14)',
              color: '#7dd3fc',
              border: '1px solid rgba(56, 189, 248, 0.35)',
            }}
          >
            ⚡ 30분(Flash) · 🏛️ 60분(Pro) 자동갱신
          </span>

          {/* 생성 시각 및 트리거 표시 */}
          {createdAtStr && (
            <span style={{ fontSize: '11.5px', color: '#94a3b8' }}>
              ({createdAtStr} · {triggerType === 'MANUAL' ? '⚡수동분석' : '⏰자동갱신'})
            </span>
          )}

          {/* 평일 주간 우대 환전(09:00~15:30 KST, 95% 우대) USD 사전 환전 권장 배너 */}
          {(() => {
            const isFxPrime = Boolean(accountBalance?.is_fx_prime_hours ?? accountBalance?.real?.is_fx_prime_hours);
            const isMockBal = Boolean(accountBalance?.real?.isMock);
            const usdCash = Number(accountBalance?.usd_cash ?? accountBalance?.availableUsd ?? accountBalance?.real?.availableUsd ?? 0);
            if (!isFxPrime || isMockBal || usdCash >= 100) return null;
            return (
              <div
                style={{
                  width: '100%',
                  marginTop: '6px',
                  padding: '6px 10px',
                  borderRadius: '8px',
                  background: 'rgba(245, 158, 11, 0.14)',
                  border: '1px solid rgba(245, 158, 11, 0.45)',
                  color: '#fde68a',
                  fontSize: '11.5px',
                  fontWeight: 600,
                }}
              >
                💡 주간 환율 우대(95%) 시간입니다 — 미국 23시간 온주 매매용 USD 사전 환전을 권장합니다 (현재 외화 예수금: ${usdCash.toFixed(2)})
              </div>
            );
          })()}

          {/* [Antigravity-Comment] 접혀 있을 때(!isAiBriefingExpanded)만 노출되는 한국·미국 시장/봇 요약 뱃지 묶음 */}
          {!isAiBriefingExpanded && (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
              <span
                title={krAlgo.detailText || '한국 시장 체제 및 국내 온주 매매 지침'}
                style={{
                  fontSize: '11px',
                  fontWeight: 700,
                  padding: '2px 8px',
                  borderRadius: '6px',
                  background: krAlgo.statusCode === 'HALT_NEW_BUYS' || isKrHold
                    ? 'rgba(239, 68, 68, 0.18)'
                    : krAlgo.statusCode === 'REDUCE_SIZE'
                    ? 'rgba(245, 158, 11, 0.18)'
                    : 'rgba(16, 185, 129, 0.16)',
                  color: krAlgo.statusCode === 'HALT_NEW_BUYS' || isKrHold
                    ? '#fca5a5'
                    : krAlgo.statusCode === 'REDUCE_SIZE'
                    ? '#fbbf24'
                    : '#6ee7b7',
                  border: krAlgo.statusCode === 'HALT_NEW_BUYS' || isKrHold
                    ? '1px solid rgba(239, 68, 68, 0.45)'
                    : krAlgo.statusCode === 'REDUCE_SIZE'
                    ? '1px solid rgba(245, 158, 11, 0.45)'
                    : '1px solid rgba(16, 185, 129, 0.4)',
                }}
              >
                🇰🇷 {krAlgo.badgeText} · KOSPI {Number(krPrice).toLocaleString()}
              </span>
              <span
                title={usAlgo.detailText || '미국 시장 체제 및 미국 소수점 매매 지침'}
                style={{
                  fontSize: '11px',
                  fontWeight: 700,
                  padding: '2px 8px',
                  borderRadius: '6px',
                  background: usAlgo.statusCode === 'HALT_NEW_BUYS' || isUsHold
                    ? 'rgba(239, 68, 68, 0.18)'
                    : usAlgo.statusCode === 'REDUCE_SIZE'
                    ? 'rgba(245, 158, 11, 0.18)'
                    : 'rgba(56, 189, 248, 0.16)',
                  color: usAlgo.statusCode === 'HALT_NEW_BUYS' || isUsHold
                    ? '#fca5a5'
                    : usAlgo.statusCode === 'REDUCE_SIZE'
                    ? '#fbbf24'
                    : '#38bdf8',
                  border: usAlgo.statusCode === 'HALT_NEW_BUYS' || isUsHold
                    ? '1px solid rgba(239, 68, 68, 0.45)'
                    : usAlgo.statusCode === 'REDUCE_SIZE'
                    ? '1px solid rgba(245, 158, 11, 0.45)'
                    : '1px solid rgba(56, 189, 248, 0.45)',
                }}
              >
                🇺🇸 {usAlgo.badgeText} · QQQ ${Number(usPrice).toLocaleString()}
              </span>
              <span
                style={{
                  fontSize: '11px',
                  fontWeight: 600,
                  padding: '2px 8px',
                  borderRadius: '6px',
                  background: 'rgba(148, 163, 184, 0.14)',
                  color: '#cbd5e1',
                  border: '1px solid rgba(148, 163, 184, 0.3)',
                }}
              >
                📊 BUY {algoBuyCount}건 · HOLD {algoHoldCount}건
              </span>
            </div>
          )}
        </div>

        {/* [Antigravity-Comment] 헤더 우측 액션 바: 쿼터 표시, 수동 스트리밍 분석, 웹푸시 제어, API 키 폼 토글, 아코디언 토글 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          {/* 무료 API 잔여 건수 뱃지 */}
          <span
            style={{
              fontSize: '11.5px',
              fontWeight: 700,
              padding: '5px 10px',
              borderRadius: '6px',
              background: quotaBg,
              color: quotaColor,
              border: `1px solid ${quotaBorder}`,
            }}
            title={`일일 총 무료 한도 ${aiQuota?.daily_total_limit || 50}건 중 정기 자동배치 예약(${aiQuota?.auto_reserved_count || 36}건)을 제외한 수동 호출 가능 잔여 건수 (다음 자동갱신: ${nextScheduledAt})`}
          >
            무료 API 잔여: {remainingCalls}/{manualLimit}건 (자동예약 제외)
          </span>

          {/* [Antigravity-Comment] [⚡ AI 시황 분석 요청] 버튼: 스트리밍 중 비활성화 및 진행 단계 텍스트 표시 */}
          <button
            type="button"
            className="btn-action"
            onClick={handleRequestStreamAnalyze}
            disabled={aiStreaming}
            style={{
              padding: '6px 12px',
              fontSize: '12px',
              fontWeight: 700,
              background: aiStreaming
                ? 'rgba(139, 92, 246, 0.25)'
                : 'linear-gradient(135deg, #6366f1, #8b5cf6)',
              borderColor: 'rgba(167, 139, 250, 0.5)',
              color: '#fff',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
            }}
          >
            {aiStreaming ? (
              <>
                <span className="ai-spin-icon" style={{ display: 'inline-block' }}>⏳</span>
                <span>{streamStage === 'CONNECTING' ? 'Gemini 연결 중...' : '실시간 스트리밍 중...'}</span>
              </>
            ) : (
              <span>⚡ AI 시황 분석 요청 ({remainingCalls}건 남음)</span>
            )}
          </button>

          {/* [Antigravity-Comment] 웹푸시(Web Push) 알림 상태 버튼: 브라우저 권한('granted' | 'denied' | 'default')별 3분기 UI */}
          {pushPermission === 'granted' ? (
            <button
              type="button"
              className="btn-action"
              onClick={handleTestPushNotification}
              title="웹푸시 알림 활성화됨 (클릭 시 테스트 알림 발송)"
              style={{
                padding: '6px 10px',
                fontSize: '11.5px',
                background: 'rgba(56, 189, 248, 0.16)',
                color: '#38bdf8',
                borderColor: 'rgba(56, 189, 248, 0.4)',
              }}
            >
              🔔 웹푸시 ON
            </button>
          ) : pushPermission === 'denied' ? (
            <button
              type="button"
              className="btn-action"
              onClick={handleTestPushNotification}
              title="브라우저 주소창 좌측 자물쇠 아이콘에서 알림 권한을 '허용'으로 변경해주세요"
              style={{
                padding: '6px 10px',
                fontSize: '11.5px',
                background: 'rgba(239, 68, 68, 0.16)',
                color: '#fca5a5',
                borderColor: 'rgba(239, 68, 68, 0.4)',
              }}
            >
              🔕 웹푸시 차단됨
            </button>
          ) : (
            <button
              type="button"
              className="btn-action"
              onClick={handleTestPushNotification}
              title="시황 분석 완료 시 웹푸시 알림을 받으려면 클릭하여 허용해주세요"
              style={{
                padding: '6px 10px',
                fontSize: '11.5px',
                background: 'rgba(245, 158, 11, 0.16)',
                color: '#fbbf24',
                borderColor: 'rgba(245, 158, 11, 0.4)',
              }}
            >
              🔔 웹푸시 알림 켜기
            </button>
          )}

          {/* [⚙️ API 키 설정됨 / API 키 등록] 버튼 */}
          <button
            type="button"
            className="btn-action"
            onClick={() => setShowKeyForm((prev) => !prev)}
            style={{
              padding: '6px 10px',
              fontSize: '11.5px',
              background: hasKey ? 'rgba(16, 185, 129, 0.14)' : 'rgba(245, 158, 11, 0.16)',
              color: hasKey ? '#34d399' : '#fbbf24',
              borderColor: hasKey ? 'rgba(16, 185, 129, 0.4)' : 'rgba(245, 158, 11, 0.4)',
            }}
          >
            ⚙️ {hasKey ? 'API 키 설정됨' : 'API 키 등록'}
          </button>

          {/* [▲ 분석 접기 / ▼ 분석 펼치기] 버튼 */}
          <button
            type="button"
            className="btn-action"
            onClick={() => setIsAiBriefingExpanded((prev) => !prev)}
            style={{ padding: '6px 10px', fontSize: '11.5px', color: '#cbd5e1' }}
          >
            {isAiBriefingExpanded ? '▲ 분석 접기' : '▼ 분석 펼치기'}
          </button>
        </div>
      </div>

      {/* [Antigravity-Comment] 인라인 Gemini API 키 입력/저장 폼 (showKeyForm 토글 시 노출) */}
      {showKeyForm && (
        <form
          onSubmit={handleSaveApiKey}
          style={{
            marginTop: '12px',
            padding: '12px 14px',
            background: 'rgba(15, 23, 42, 0.85)',
            border: '1px solid rgba(148, 163, 184, 0.3)',
            borderRadius: '8px',
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            flexWrap: 'wrap',
          }}
        >
          <span style={{ fontSize: '12px', color: '#cbd5e1', fontWeight: 600 }}>
            🔑 Gemini API Key {maskedKey ? `(현재: ${maskedKey})` : '(미등록)'}:
          </span>
          <input
            type="password"
            className="input-field"
            placeholder="AIzaSy... 로 시작하는 Gemini API 키 입력"
            value={keyInput}
            onChange={(e) => setKeyInput(e.target.value)}
            style={{ flex: 1, minWidth: '240px', padding: '7px 12px', fontSize: '12.5px' }}
          />
          <button
            type="submit"
            className="btn-action success"
            disabled={isSavingKey}
            style={{ padding: '7px 14px', fontSize: '12px' }}
          >
            {isSavingKey ? '저장 중...' : '💾 키 저장'}
          </button>
          <button
            type="button"
            className="btn-action"
            onClick={() => setShowKeyForm(false)}
            style={{ padding: '7px 12px', fontSize: '12px' }}
          >
            닫기
          </button>
        </form>
      )}

      {/* ====================================================================
          [Antigravity-Comment]
          5.2 펼쳐졌을 때 본문 영역 (상단 메타 요약 바 + 커스텀 마크다운 뷰어)
          ==================================================================== */}
      {isAiBriefingExpanded && (
        <div style={{ marginTop: '14px', paddingTop: '14px', borderTop: '1px solid rgba(148, 163, 184, 0.2)' }}>
          {/* [Antigravity-Comment] 상단 메타 요약 바: 한·미 지수·이평선·환율 + 한국/미국 LLM 매매판정 상태 */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
              padding: '12px 14px',
              marginBottom: '14px',
              background: 'rgba(9, 13, 24, 0.75)',
              border: '1px solid rgba(56, 189, 248, 0.25)',
              borderRadius: '8px',
              fontSize: '12px',
              color: '#cbd5e1',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '14px', flexWrap: 'wrap' }}>
                <span>
                  🇰🇷 <strong>KOSPI</strong>: {Number(krPrice).toLocaleString()} | 일봉20MA: {Number(kr20Ma).toLocaleString()} | 60분60MA: {Number(kr60Ma).toLocaleString()} | 체제:{' '}
                  <strong style={{ color: isKrHold ? '#f87171' : '#34d399' }}>
                    [{isKrHold ? '🔴 신규 매수 차단' : '🟢 정상 매수 허용'}]
                  </strong>
                </span>
                <span>
                  🇺🇸 <strong>NASDAQ(QQQ)</strong>: ${Number(usPrice).toLocaleString()} | 일봉20MA: ${Number(us20Ma).toLocaleString()} | 60분60MA: ${Number(us60Ma).toLocaleString()} | 체제:{' '}
                  <strong style={{ color: isUsHold ? '#f87171' : '#34d399' }}>
                    [{isUsHold ? '🔴 신규 매수 차단' : '🟢 정상 매수 허용'}]
                  </strong>
                </span>
                <span>
                  💱 <strong>원/달러 환율(USD/KRW)</strong>: {Number(usdKrwRate).toLocaleString()}원
                </span>
              </div>

              {aiStreaming && (
                <div
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    color: '#38bdf8',
                    fontWeight: 700,
                    fontSize: '11.5px',
                  }}
                >
                  <span className="mode-pulse-dot virtual" />
                  <span>한 자씩 실시간 타이핑 중...</span>
                </div>
              )}
            </div>

            {/* [Antigravity-Comment] LLM 판단 알고리즘 매매 진행 여부 & 소수점 예약대기 작동 원리 안내 */}
            <div
              style={{
                paddingTop: '8px',
                borderTop: '1px dashed rgba(148, 163, 184, 0.2)',
                display: 'flex',
                flexDirection: 'column',
                gap: '4px',
                lineHeight: 1.5,
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                  <span>
                    🇰🇷 <strong>한국 시장 LLM 매매판정</strong>:{' '}
                    <strong
                      style={{
                        color: krAlgo.statusCode === 'HALT_NEW_BUYS'
                          ? '#f87171'
                          : krAlgo.statusCode === 'REDUCE_SIZE'
                          ? '#fbbf24'
                          : '#34d399',
                      }}
                    >
                      [{krAlgo.badgeText}]
                    </strong>
                    <span style={{ fontSize: '11px', color: '#94a3b8', marginLeft: '6px' }}>
                      ({krAlgo.detailText})
                    </span>
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                  <span>
                    🇺🇸 <strong>미국 시장 LLM 매매판정</strong>:{' '}
                    <strong
                      style={{
                        color: usAlgo.statusCode === 'HALT_NEW_BUYS'
                          ? '#f87171'
                          : usAlgo.statusCode === 'REDUCE_SIZE'
                          ? '#fbbf24'
                          : '#34d399',
                      }}
                    >
                      [{usAlgo.badgeText}]
                    </strong>
                    <span style={{ fontSize: '11px', color: '#94a3b8', marginLeft: '6px' }}>
                      ({usAlgo.detailText})
                    </span>
                  </span>
                  <span>
                    | 📊 <strong>전체 LLM 신호</strong>: 매수(BUY) <strong style={{ color: '#34d399' }}>{algoBuyCount}건</strong> · 관망(HOLD) <strong>{algoHoldCount}건</strong> · 매도(SELL) <strong style={{ color: '#f87171' }}>{algoSellCount}건</strong>
                  </span>
                </div>
              </div>
              <div style={{ fontSize: '11.5px', color: '#94a3b8' }}>
                📌 <strong>[⏳ 소수점 예약대기] 의사결정 구조</strong>: ① <strong>청산대기(매도)</strong>는 각 봇의 <strong style={{ color: '#e2e8f0' }}>퀀트 목표 익절/손절 기준 도달</strong> 또는 <strong style={{ color: '#fca5a5' }}>LLM 뉴스 악재(SELL) 권고</strong> 시 발동하며, ② <strong>매수예정(신규 진입)</strong>은 <strong style={{ color: '#38bdf8' }}>100% LLM이 판단한 호재(BUY, 확신도 65%↑) 추천 결과</strong>를 기반으로 선정되어 미국 정규장(23:30 KST) 개장 즉시 자동 체결됩니다.
              </div>
            </div>
          </div>

          {/* [Antigravity-Comment] 마크다운 브리핑 본문 스크롤 컨테이너 (데이터 부재 시 스트리밍/유휴 안내 문구 폴백) */}
          <div
            style={{
              background: 'rgba(9, 13, 24, 0.6)',
              border: '1px solid rgba(255, 255, 255, 0.07)',
              borderRadius: '10px',
              padding: '18px 20px',
              maxHeight: '540px',
              overflowY: 'auto',
            }}
          >
            <MarkdownViewer
              content={
                aiBriefing?.briefing_text ||
                (aiStreaming
                  ? '실시간 한·미 시장 체제(Regime) 및 자동매매 봇 포지션 데이터를 수집하여 브리핑을 작성 중입니다...'
                  : '상단의 [⚡ AI 시황 분석 요청] 버튼을 클릭하시면 실시간 한·미 시장 체제 및 봇 진단 리포트가 스트리밍됩니다.')
              }
              isStreaming={aiStreaming}
            />
          </div>
        </div>
      )}
    </div>
  );
}
