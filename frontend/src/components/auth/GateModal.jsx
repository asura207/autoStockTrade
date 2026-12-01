/**
 * [Antigravity-Comment]
 * @file GateModal.jsx
 * @description
 * 시스템 최상위 진입점에서 개인 입장 코드(Passcode) 인증을 수행하는 보안 게이트 모달 컴포넌트입니다.
 *
 * [아키텍처 내 위치]
 * - `frontend/src/components/auth/` 계층에 위치하며, `App.jsx`에서 인증 상태(`kis_gate_passed`)가
 *   확인되지 않았을 때 대시보드 본문 대신 전체 화면 게이트(.gate-screen)로 렌더링됩니다.
 *
 * [주요 의존 모듈 및 외부 연동]
 * - `../../services/api` (`api.verifyGate`): 백엔드 보안 게이트 검증 API 호출
 * - 브라우저 `localStorage`: 인증 성공 여부 및 KST 기준 인증 날짜/시각 영속화 (일일 자정 만료 정책 지원)
 * - `Intl.DateTimeFormat`: KST(`Asia/Seoul`) 날짜 문자열 폴백 생성
 */
import React, { useState } from 'react';
import { api } from '../../services/api';

/**
 * [Antigravity-Comment]
 * 주어진 Date 객체를 한국 표준시(Asia/Seoul, KST) 기준 'YYYY-MM-DD' 형식 문자열로 변환합니다.
 * 백엔드 일일 자정(00:00 KST) 세션 만료 정책과 날짜 문자열 포맷을 일치시키기 위해 `en-CA` 로케일을 사용합니다.
 *
 * @param {Date} [date=new Date()] - 변환할 기준 시각
 * @returns {string} KST 기준 'YYYY-MM-DD' 날짜 문자열
 */
function getKstDateString(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/**
 * [Antigravity-Comment]
 * 보안 게이트 인증 모달 컴포넌트입니다.
 *
 * @param {Object} props
 * @param {Function} props.onAuthenticated - 입장 코드 검증 및 localStorage 저장이 완료되었을 때 호출되는 부모 상태 전환 콜백
 */
export default function GateModal({ onAuthenticated }) {
  // [Antigravity-Comment] 사용자가 입력 중인 입장 코드 문자열 상태 (기본값: 빈 문자열)
  const [passcodeInput, setPasscodeInput] = useState('');
  // [Antigravity-Comment] 인증 실패 사유 또는 서버 통신 오류 안내 문구 (에러 없을 시 빈 문자열)
  const [errorMsg, setErrorMsg] = useState('');
  // [Antigravity-Comment] 인증 API 요청 진행 여부 (중복 제출 방지 및 버튼 비활성화 제어용)
  const [isLoading, setIsLoading] = useState(false);

  /**
   * [Antigravity-Comment]
   * 게이트 폼 제출 시 입장 코드를 백엔드로 전송해 검증하고, 성공 시 일일 세션 정보를 localStorage에 기록합니다.
   * - 부수효과: `api.verifyGate` HTTP 요청, `localStorage` 3개 키 저장, `onAuthenticated()` 콜백 실행
   */
  const handleSubmit = async (e) => {
    e.preventDefault();
    // [Antigravity-Comment] 공백만 입력된 경우 불필요한 API 호출을 막기 위해 조기 종료
    if (!passcodeInput.trim()) return;

    setErrorMsg('');
    setIsLoading(true);
    try {
      const res = await api.verifyGate(passcodeInput);
      if (res.success) {
        // [Antigravity-Comment] 서버 응답에 타임스탬프/날짜가 누락된 경우 클라이언트 KST 기준으로 폴백 계산
        const authTime = res.authTime || Date.now();
        const authDate = res.authDate || getKstDateString(new Date(authTime));
        // [Antigravity-Comment] App 초기화 및 자정 세션 만료 검사에서 참조하는 3종의 로컬 스토리지 키 저장
        localStorage.setItem('kis_gate_passed', 'true');
        localStorage.setItem('kis_gate_auth_time', authTime.toString());
        localStorage.setItem('kis_gate_auth_date', authDate);
        onAuthenticated();
      } else {
        // [Antigravity-Comment] 서버가 실패 응답(success: false)을 반환한 경우 메시지 표시 (미제공 시 기본 문구 폴백)
        setErrorMsg(res.message || '인증에 실패했습니다.');
      }
    } catch (err) {
      // [Antigravity-Comment] 네트워크 단절 또는 HTTP 예외 발생 시 사용자 안내 문구로 폴백
      setErrorMsg(err.message || '인증 서버 통신 오류');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="gate-screen">
      <div className="gate-card">
        <div className="gate-icon">📈</div>
        <h1 className="gate-title">키움(시세) ⨉ 토스(매매) AI 퀀트 시스템</h1>
        <p className="gate-desc">
          본 시스템은 키움증권 시세 조회 및 토스증권 매매 연동 전용 게이트입니다.<br />
          개인 입장 코드를 입력하고 접속하세요.
        </p>
        {/* [Antigravity-Comment] 입장 코드 입력 및 서버 검증을 트리거하는 보안 게이트 폼 */}
        <form onSubmit={handleSubmit} className="gate-form">
          <input
            type="password"
            className="input-field"
            value={passcodeInput}
            onChange={(e) => setPasscodeInput(e.target.value)}
            placeholder="입장 코드를 입력하세요"
            autoComplete="current-password"
            autoFocus
          />
          {/* [Antigravity-Comment] 인증 실패 또는 통신 오류 메시지가 존재할 때만 오류 배너 표시 */}
          {errorMsg && <div style={{ color: '#ef4444', fontSize: '13px' }}>{errorMsg}</div>}
          <button type="submit" className="btn-primary" disabled={isLoading}>
            {isLoading ? '인증 확인 중...' : '보안 게이트 입장'}
          </button>
          {/* [Antigravity-Comment] KST 자정(00:00) 기준 일일 세션 자동 만료 보안 정책 안내 */}
          <div style={{ fontSize: '11.5px', color: '#64748b', marginTop: '4px', lineHeight: '1.4' }}>
            🔒 일일 보안 세션: 자정(00:00)이 지나 날짜가 바뀌면 보안을 위해 인증이 자동 만료됩니다.
          </div>
        </form>
      </div>
    </div>
  );
}
