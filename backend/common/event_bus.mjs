/**
 * [Antigravity-Comment]
 * 파일명: backend/common/event_bus.mjs
 *
 * [전체 역할]
 * - 백엔드 내부에서 발생하는 실시간 상태 변화(체결, 봇 상태, 시세/포지션 갱신 등)를
 *   대시보드 클라이언트에 전달하는 인메모리 Pub/Sub 이벤트 버스 및 SSE(Server-Sent Events) 스트림 어댑터입니다.
 *
 * [아키텍처 내 위치 및 외부 연동]
 * - 스케줄러, 주문 실행기, 봇 엔진 등이 `dashboardEventBus.publish()`로 이벤트를 발행합니다.
 * - HTTP 서버(`node_server.mjs`)의 SSE 엔드포인트가 `attachSseResponse()`를 호출해 브라우저에 이벤트를 푸시합니다.
 * - `metrics_collector.mjs`의 `sseEventsPublished` 카운터를 증가시켜 발행량을 관측 지표로 기록합니다.
 */
import { EventEmitter } from 'node:events';
import { metricsCollector } from './metrics_collector.mjs';

/**
 * [Antigravity-Comment]
 * Node.js `EventEmitter`를 래핑하여 순차 이벤트 ID 부여, 구독 해제 헬퍼 반환,
 * SSE HTTP 응답 생명주기 및 주기적 하트비트 관리를 캡슐화한 이벤트 버스 클래스입니다.
 */
class DashboardEventBus {
  /**
   * [Antigravity-Comment]
   * 다수의 대시보드 탭/클라이언트가 동시에 SSE를 연결해도 경고가 발생하지 않도록
   * 최대 리스너 한도를 200으로 상향하고 이벤트 시퀀스 번호를 0으로 초기화합니다.
   */
  constructor() {
    this.emitter = new EventEmitter();
    this.emitter.setMaxListeners(200);
    this.seq = 0;
  }

  /**
   * [Antigravity-Comment]
   * 대시보드 이벤트를 생성해 모든 SSE 구독자에게 브로드캐스트합니다.
   * 부수효과:
   * - 내부 시퀀스 `this.seq` 1 증가
   * - `metricsCollector`의 `sseEventsPublished` 카운터 1 증가
   * - `'dashboard_event'` 채널로 이벤트 엔벨로프 emit
   *
   * @param {string} eventType - SSE `event:` 필드에 실릴 이벤트 유형명 (빈 값이면 무시)
   * @param {*} [payload={}] - 전송할 페이로드 (객체가 아니면 `{ value: payload }`로 래핑)
   * @returns {{ id: number, type: string, timestamp: string, payload: object }|undefined} 발행된 이벤트 엔벨로프
   */
  publish(eventType, payload = {}) {
    if (!eventType) return;
    this.seq += 1;
    const envelope = {
      id: this.seq,
      type: String(eventType),
      timestamp: new Date().toISOString(),
      payload: payload && typeof payload === 'object' ? payload : { value: payload },
    };
    metricsCollector.incrementCounter('sseEventsPublished', 1);
    this.emitter.emit('dashboard_event', envelope);
    return envelope;
  }

  /**
   * [Antigravity-Comment]
   * 대시보드 이벤트 리스너를 등록하고, 등록을 해제할 수 있는 클린업 함수를 반환합니다.
   *
   * @param {(envelope: object) => void} listener - 이벤트 수신 콜백
   * @returns {() => void} 구독 해제(unsubscribe) 함수
   */
  subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    this.emitter.on('dashboard_event', listener);
    return () => {
      this.emitter.off('dashboard_event', listener);
    };
  }

  /**
   * [Antigravity-Comment]
   * 현재 활성화된 SSE/내부 이벤트 구독자 수를 반환합니다.
   *
   * @returns {number} 등록된 리스너 수
   */
  getSubscriberCount() {
    return this.emitter.listenerCount('dashboard_event');
  }

  /**
   * [Antigravity-Comment]
   * HTTP 요청/응답 쌍에 SSE(Server-Sent Events) 스트림을 연결합니다.
   *
   * [동작 흐름]
   * 1. `text/event-stream` 및 프록시 버퍼링 비활성화(`X-Accel-Buffering: no`) 헤더 전송
   * 2. 연결 직후 클라이언트에 초기 `connected` 이벤트 전송
   * 3. 이벤트 버스 구독 등록 후 수신 시 SSE 포맷(`id`, `event`, `data`)으로 기록
   * 4. 프록시/로드밸런서 유휴 타임아웃 방지를 위해 `heartbeatMs`마다 주석 핑(`: ping`) 전송
   * 5. `req`/`res` 종료·에러 또는 쓰기 실패 시 타이머·리스너를 1회만 안전하게 정리(`cleanup`)
   *
   * @param {import('node:http').IncomingMessage} req - HTTP 요청 객체
   * @param {import('node:http').ServerResponse} res - HTTP 응답 스트림 객체
   * @param {object} [options] - SSE 연결 옵션
   * @param {Record<string, string>} [options.corsHeaders={}] - 응답 헤더에 병합할 CORS 헤더
   * @param {number} [options.heartbeatMs=25000] - 하트비트 핑 전송 주기 (밀리초, 기본 25초)
   * @returns {() => void} 수동으로 연결 및 리소스를 정리할 때 호출하는 cleanup 함수
   */
  attachSseResponse(req, res, { corsHeaders = {}, heartbeatMs = 25000 } = {}) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...corsHeaders,
    });

    // [Antigravity-Comment] 이미 닫히거나 파괴된 소켓에 write() 호출 시 발생하는 예외를 방어하는 안전 출력 헬퍼
    const writeSafe = (chunk) => {
      if (res.writableEnded || res.destroyed) return false;
      try {
        res.write(chunk);
        return true;
      } catch (_) {
        return false;
      }
    };

    writeSafe(`event: connected\ndata: ${JSON.stringify({ ok: true, connectedAt: new Date().toISOString() })}\n\n`);

    const onEvent = (envelope) => {
      const ok = writeSafe(`id: ${envelope.id}\nevent: ${envelope.type}\ndata: ${JSON.stringify(envelope)}\n\n`);
      if (!ok) cleanup();
    };

    const unsubscribe = this.subscribe(onEvent);

    const heartbeat = setInterval(() => {
      const ok = writeSafe(`: ping ${Date.now()}\n\n`);
      if (!ok) cleanup();
    }, heartbeatMs);
    // [Antigravity-Comment] 하트비트 타이머가 프로세스 정상 종료(SIGTERM 등)를 가로막지 않도록 unref 처리
    if (typeof heartbeat.unref === 'function') {
      heartbeat.unref();
    }

    // [Antigravity-Comment] 중복 정리 실행을 막는 멱등성 가드 플래그
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      unsubscribe();
      req.off('close', cleanup);
      res.off('close', cleanup);
      res.off('error', cleanup);
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);

    return cleanup;
  }
}

// [Antigravity-Comment] 애플리케이션 전역에서 공유하는 대시보드 이벤트 버스 싱글톤 인스턴스
export const dashboardEventBus = new DashboardEventBus();
export default dashboardEventBus;
