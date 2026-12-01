/**
 * [Antigravity-Comment]
 * @file Modal.jsx
 * @description
 * 대시보드 전역에서 안내(info/warning/error) 및 확인·취소(confirm) 다이얼로그를 표시하는 공통 모달 컴포넌트입니다.
 *
 * [아키텍처 내 위치]
 * - `frontend/src/components/common/` 공용 UI 컴포넌트 계층에 위치하며,
 *   `App.jsx` 등 상위 컨테이너가 `modalInfo` 상태 객체를 전달하면 포털/오버레이 형태로 렌더링됩니다.
 *
 * [주요 의존 모듈 및 외부 연동]
 * - 외부 API/서비스 의존성 없는 순수 React UI 컴포넌트 (`useEffect`, `useRef`)
 */
import React, { useEffect, useRef } from 'react';

/**
 * [Antigravity-Comment]
 * 공통 안내/확인 모달 컴포넌트입니다.
 *
 * @param {Object} props
 * @param {Object|null} props.modalInfo - 모달 표시 설정 객체 (`null`이면 모달을 렌더링하지 않음)
 * @param {string} props.modalInfo.title - 모달 헤더 제목
 * @param {string|React.ReactNode} props.modalInfo.message - 본문 메시지 (`pre-wrap`으로 줄바꿈 보존)
 * @param {'info'|'warning'|'error'|'confirm'} [props.modalInfo.type='info'] - 모달 유형 (`confirm`일 때만 취소/확인 2버튼 렌더링)
 * @param {Function} [props.modalInfo.onConfirm] - `confirm` 모드에서 확인 버튼 클릭 시 실행할 콜백
 * @param {string} [props.modalInfo.cancelText] - `confirm` 모드 취소 버튼 라벨 (기본 '취소')
 * @param {string} [props.modalInfo.confirmText] - `confirm` 모드 확인 버튼 라벨 (기본 '확인 진행')
 * @param {'danger'|'success'|string} [props.modalInfo.confirmColor] - 확인 버튼 색상 테마
 * @param {string} [props.modalInfo.okText] - 단일 안내 모드 확인 버튼 라벨 (기본 '확인')
 * @param {Function} props.onClose - 모달 닫기 콜백 (상위 `modalInfo`를 `null`로 초기화)
 */
export default function Modal({ modalInfo, onClose }) {
  // [Antigravity-Comment] 모달이 열린 시각(ms)을 기록하는 ref.
  // 버튼을 빠르게 더블클릭해 모달이 열린 직후 오버레이 클릭이 연속 발생하여 즉시 닫히는 UX 버그를 방지합니다.
  const mountTimeRef = useRef(Date.now());

  // [Antigravity-Comment] 새로운 modalInfo가 주입되어 모달이 열릴 때마다 기준 시각을 현재 시각으로 갱신
  useEffect(() => {
    if (modalInfo) {
      mountTimeRef.current = Date.now();
    }
  }, [modalInfo]);

  // [Antigravity-Comment] modalInfo가 null/undefined이면 DOM을 렌더링하지 않고 조기 반환
  if (!modalInfo) return null;

  const { title, message, type = 'info', onConfirm } = modalInfo;

  /**
   * [Antigravity-Comment]
   * 모달 외부 어두운 배경(overlay) 클릭 시 모달을 닫습니다.
   * 단, 마운트 직후 350ms 이내의 클릭은 더블클릭 잔여 이벤트로 간주하여 무시합니다.
   */
  const handleOverlayClick = () => {
    // 더블클릭 오작동 방지: 모달 마운트 후 350ms 이내의 배경 클릭은 무시
    if (Date.now() - mountTimeRef.current < 350) return;
    onClose();
  };

  return (
    <div className="modal-overlay" onClick={handleOverlayClick}>
      {/* [Antigravity-Comment] 모달 카드 내부 클릭 시 이벤트 버블링으로 인해 오버레이 닫기가 트리거되지 않도록 차단 */}
      <div className="modal-content" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3 className="modal-title">{title}</h3>
          <button
            className="btn-action"
            style={{ padding: '4px 8px' }}
            onClick={onClose}
          >
            ✕
          </button>
        </div>
        {/* [Antigravity-Comment] 서버 오류 메시지나 안내 문구의 개행(\n)이 그대로 보이도록 pre-wrap 적용 */}
        <div className="modal-body" style={{ whiteSpace: 'pre-wrap', lineHeight: '1.6' }}>
          {message}
        </div>
        {/* [Antigravity-Comment] type === 'confirm' 여부에 따라 2버튼(취소/확인) 또는 단일 확인 버튼 분기 */}
        <div className="modal-footer">
          {type === 'confirm' ? (
            <>
              <button
                className="btn-action"
                style={{ padding: '8px 16px', fontSize: '13px' }}
                onClick={onClose}
              >
                {modalInfo.cancelText || '취소'}
              </button>
              <button
                className={
                  modalInfo.confirmColor === 'danger'
                    ? 'btn-action danger'
                    : modalInfo.confirmColor === 'success'
                    ? 'btn-action success'
                    : 'btn-primary'
                }
                style={{
                  fontWeight: 700,
                  padding: '8px 18px',
                  fontSize: '13px',
                }}
                onClick={() => {
                  if (onConfirm) onConfirm();
                  onClose();
                }}
              >
                {modalInfo.confirmText || '확인 진행'}
              </button>
            </>
          ) : (
            <button
              className="btn-primary"
              style={{ padding: '8px 22px', fontSize: '13px', fontWeight: 700 }}
              onClick={onClose}
            >
              {modalInfo.okText || '확인'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
