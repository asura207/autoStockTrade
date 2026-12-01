/**
 * [Antigravity-Comment] 프론트엔드 애플리케이션 최상위 엔트리포인트 (Entry Point)
 *
 * - 아키텍처 위치: `frontend/index.html`의 `<div id="root">`에 React 트리(`App`)를 마운트하는 부트스트랩 모듈.
 * - 주요 의존성:
 *   - `react` / `react-dom/client`: React 18 Concurrent Root 생성 및 StrictMode 검증.
 *   - `./App.jsx`: 게이트 인증, 실전/가상 트레이딩 대시보드, SSE 실시간 스트림 등 전체 UI/상태 오케스트레이션.
 *   - `./styles.css`: Pretendard 폰트 기반 다크 트레이딩 대시보드 전역 스타일시트.
 *   - `./services/notificationService`: PWA/W3C Web Push 알림 수신용 Service Worker 등록 유틸리티.
 */
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App.jsx';
import './styles.css';
import { registerServiceWorker } from './services/notificationService';

// [Antigravity-Comment] W3C Web Push & Background Notification Service Worker 등록
// window 'load' 이벤트 시점에 `/sw.js`를 등록하며, 미지원 브라우저/환경에서는 조용히 무시됩니다.
registerServiceWorker();

// [Antigravity-Comment] React 18 루트 컨테이너 마운트
// React.StrictMode는 개발 환경에서 부수효과 누수를 검증하기 위해 렌더링/이펙트를 2회 실행할 수 있습니다(프로덕션 빌드에서는 1회).
ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);


