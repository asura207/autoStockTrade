/**
 * [Antigravity-Comment]
 * 파일 역할: Express 없이 순수 Node `http` 모듈에서 요청 바디(JSON) 파싱과 표준 JSON 응답 전송을 담당하는 라우터 헬퍼.
 * 아키텍처 위치: backend/routes/router_helpers.mjs — Router 및 모든 Controller 계층에서 공통으로 사용한다.
 * 주요 의존 모듈: 없음 (순수 Node HTTP 스트림/응답 API 사용).
 */

/**
 * [Antigravity-Comment]
 * 역할: HTTP 요청 스트림을 비동기로 읽어 JSON 객체로 파싱한다.
 * 매개변수: req {http.IncomingMessage} — Node HTTP 요청 객체.
 * 반환값: {Promise<Object>} 파싱된 JSON 객체 (빈 바디, JSON 파싱 실패, 스트림 에러 또는 10MB 초과 시 빈 객체 `{}` 폴백).
 * 부수효과: 본문 크기가 10MB(10 * 1024 * 1024 바이트)를 초과하면 대용량 메모리 고갈(DoS) 방지를 위해 소켓을 즉시 파기(`req.destroy()`)한다.
 */
export async function parseJsonBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
      // [Antigravity-Comment] 10MB 초과 페이로드 차단 (백업 JSON import 등을 수용하되 과도한 메모리 할당 방지)
      if (body.length > 10 * 1024 * 1024) {
        req.destroy();
        resolve({});
      }
    });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        // [Antigravity-Comment] 잘못된 JSON 입력 시 서버 크래시 대신 빈 객체로 폴백
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

/**
 * [Antigravity-Comment]
 * 역할: 공통 보안/CORS 헤더를 포함하여 JSON 응답을 직렬화 후 전송한다.
 * 매개변수:
 * - res {http.ServerResponse}: Node HTTP 응답 객체 (`res.__corsHeaders`가 Router에서 미리 주입될 수 있음)
 * - statusCode {number}: HTTP 상태 코드 (예: 200, 400, 401, 500)
 * - data {*}: `JSON.stringify` 가능한 응답 페이로드
 * - extraHeaders {Object}: Set-Cookie, Retry-After 등 추가 응답 헤더 (선택)
 * 반환값: 없음 (void).
 */
export function sendJson(res, statusCode, data, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    // [Antigravity-Comment] 브라우저의 MIME 타입 스니핑 공격 방어
    'X-Content-Type-Options': 'nosniff',
    ...(res.__corsHeaders || {}),
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

/**
 * [Antigravity-Comment]
 * 역할: 표준 에러 포맷(`{ error: true, message }`)으로 HTTP 에러 JSON 응답을 전송하는 래퍼 함수.
 * 매개변수:
 * - res {http.ServerResponse}: Node HTTP 응답 객체
 * - statusCode {number}: HTTP 에러 상태 코드 (4xx / 5xx)
 * - message {string}: 클라이언트에게 노출할 에러 메시지
 * - extraHeaders {Object}: Retry-After 등 추가 헤더 (선택)
 * 반환값: 없음 (void).
 */
export function sendError(res, statusCode, message, extraHeaders = {}) {
  sendJson(res, statusCode, { error: true, message }, extraHeaders);
}
