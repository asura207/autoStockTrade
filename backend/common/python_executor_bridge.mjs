/**
 * [Antigravity-Comment]
 * 파일명: backend/common/python_executor_bridge.mjs
 *
 * [전체 역할]
 * - Node.js 백엔드(매매 스케줄러, AI 분석 엔진)와 Python 실전 주문 실행기(`backend/python/toss_executor.py`)를
 *   연결하는 프로세스 간 IPC(CLI + JSON stdout) 브릿지 클래스입니다.
 * - 15초 강제 타임아웃, SIGTERM 종료 및 네트워크/타임아웃 모호 상태(`isAmbiguousTimeout`) 분류를 통해
 *   실전 주문 중 타임아웃이 발생했을 때 리스크 가드가 대사(Reconciliation) 및 격리 절차를 밟을 수 있게 합니다.
 *
 * [아키텍처 내 위치 및 외부 연동]
 * - `node:child_process`의 `execFile`로 `backend/python/toss_executor.py`를 서브프로세스로 호출합니다.
 * - 환경변수 `PYTHON_BIN`으로 Python 실행 바이너리 경로(예: virtualenv python)를 지정할 수 있습니다.
 */
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getBrokerAccountMode } from '../config/env.mjs';

// [Antigravity-Comment] 현재 ESM 파일 경로 및 프로젝트 루트 디렉터리 계산 (common/ -> backend/ -> root)
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '../..');

/**
 * [Antigravity-Comment]
 * Node.js ⨉ Python 하이브리드 연동 브릿지 (PythonExecutorBridge)
 * - LLM 분석 및 봇 스케줄러(Node.js)의 매매 결정을 받아
 * - 실제 토스증권 API 주문 및 정밀 체결(Python Core Executor)을 수행
 */
export class PythonExecutorBridge {
  /**
   * [Antigravity-Comment]
   * 실행할 `toss_executor.py` 스크립트 경로를 초기화합니다.
   *
   * @param {string} [projectRoot=DEFAULT_ROOT] - 프로젝트 루트 디렉터리 경로
   */
  constructor(projectRoot = DEFAULT_ROOT) {
    this.projectRoot = projectRoot || DEFAULT_ROOT;
    this.scriptPath = path.join(this.projectRoot, 'backend', 'python', 'toss_executor.py');
  }

  /**
   * [Antigravity-Comment]
   * `toss_executor.py`를 `--action`, `--params`, `--root` 인자와 함께 단발성 서브프로세스로 실행하고
   * 표준 출력(stdout)의 JSON 응답을 파싱해 반환합니다.
   *
   * [에러 및 타임아웃 안전 처리]
   * - 실행 시간이 15,000ms를 초과하면 `SIGTERM`으로 강제 종료하여 좀비 프로세스 누적을 방지합니다.
   * - 프로세스 타임아웃(`isTimeout`) 또는 소켓 단절/읽기 타임아웃 등 브로커 체결 여부가 불확실한 오류는
   *   `wrappedErr.isAmbiguousTimeout = true`로 태깅하여 호출측이 단순 재주문이 아닌 주문 대사(`order-status`)를 수행하도록 유도합니다.
   * - 종료 코드가 0이 아니더라도 `stdout`에 JSON `{ error: ... }`가 담겨 있으면 해당 브로커 오류 메시지를 우선 추출합니다.
   *
   * @param {string} action - Python 실행기에 전달할 액션명 (`'order' | 'order-status' | 'balance' | 'health' | 'rate'`)
   * @param {object} [params={}] - 액션별 JSON 직렬화 파라미터
   * @returns {Promise<object>} Python 실행기가 반환한 JSON 파싱 객체
   */
  runCommand(action, params = {}) {
    return new Promise((resolve, reject) => {
      const args = [
        this.scriptPath,
        '--action', action,
        '--params', JSON.stringify(params),
        '--root', this.projectRoot,
      ];

      // [Antigravity-Comment] 미국 23시간 지정가/세션/미체결 타임아웃 명시적 CLI 플래그 전달
      if (action === 'order' && params && typeof params === 'object') {
        if (params.orderType) {
          args.push('--order-type', String(params.orderType).toUpperCase());
        }
        const limitPriceVal = params.limitPrice ?? (String(params.orderType || '').toUpperCase() === 'LIMIT' ? params.price : null);
        if (limitPriceVal !== null && limitPriceVal !== undefined && Number(limitPriceVal) > 0) {
          args.push('--limit-price', String(Number(limitPriceVal)));
        }
        if (params.sessionCode) {
          args.push('--session', String(params.sessionCode));
        }
        if (params.timeoutSec !== null && params.timeoutSec !== undefined && Number(params.timeoutSec) > 0) {
          args.push('--timeout-sec', String(Math.floor(Number(params.timeoutSec))));
        }
      }

      const pythonBin = process.env.PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3');

      // [Antigravity-Comment] 지정가 미체결 폴링(timeoutSec) 시 Node.js가 조기 SIGTERM하지 않도록 프로세스 타임아웃 동적 여유 확보
      const requestedTimeoutSec = Number(params?.timeoutSec || 0);
      const execTimeoutMs = requestedTimeoutSec > 0
        ? Math.max(25000, (requestedTimeoutSec + 15) * 1000)
        : 25000;

      // [Antigravity-Comment] 3.3 명시적 타임아웃(기본 25초, 지정가 폴링 시 timeoutSec+15초) 및 좀비화 방지
      const child = execFile(pythonBin, args, {
        timeout: execTimeoutMs,
        killSignal: 'SIGTERM',
        maxBuffer: 10 * 1024 * 1024,
      }, (error, stdout, stderr) => {
        if (error) {
          let errMsg = stderr ? stderr.trim() : error.message;
          const isTimeout = Boolean(
            error.killed ||
            error.signal === 'SIGTERM' ||
            error.code === 'ETIMEDOUT' ||
            String(errMsg || '').toLowerCase().includes('timeout')
          );
          const lowerMsg = String(errMsg || '').toLowerCase();
          // [Antigravity-Comment] 주문 요청이 브로커 서버에 도달했을 수 있으나 응답만 끊긴 모호한 네트워크 오류 판별
          const isNetworkAmbiguous =
            lowerMsg.includes('econnreset') ||
            lowerMsg.includes('econnaborted') ||
            lowerMsg.includes('socket hang up') ||
            lowerMsg.includes('timed out') ||
            lowerMsg.includes('readtimeout') ||
            lowerMsg.includes('connection aborted');
          const isAmbiguousTimeout = isTimeout || isNetworkAmbiguous;
          if (isTimeout) {
            errMsg = `Python 프로세스 실행 타임아웃(25000ms 초과)으로 안전하게 강제 종료되었습니다.`;
          }
          if (stdout) {
            try {
              const parsed = JSON.parse(stdout.trim());
              if (parsed.error) errMsg = parsed.error;
            } catch (e) {}
          }
          const wrappedErr = new Error(`[PythonExecutor] ${errMsg}`);
          wrappedErr.isTimeout = isTimeout;
          wrappedErr.isAmbiguousTimeout = isAmbiguousTimeout;
          return reject(wrappedErr);
        }

        const raw = (stdout || '').trim();
        if (!raw) {
          return reject(new Error(`[PythonExecutor] 빈 응답 반환 (stderr: ${stderr || '없음'})`));
        }

        try {
          const result = JSON.parse(raw);
          if (result && result.error) {
            return reject(new Error(`[PythonExecutor] 브로커 주문 에러: ${result.error}`));
          }
          resolve(result);
        } catch (e) {
          reject(new Error(`[PythonExecutor] JSON 파싱 실패: "${raw.slice(0, 200)}" (stderr: ${stderr || '없음'})`));
        }
      });
    });
  }

  /**
   * [Antigravity-Comment]
   * 실전 매수/매도 주문을 브로커(토스증권)로 발송합니다.
   * 국내 일반 주문 및 해외 소수점 거래, 중복 주문 방지를 위한 멱등성 키(`clientOrderId`)를 지원합니다.
   *
   * @param {object} orderParams - 주문 파라미터 (종목코드, 매매구분, 수량/금액, 가격, clientOrderId 등)
   * @returns {Promise<object>} 브로커 주문/체결 응답 결과
   */
  async executeOrder(orderParams) {
    if (getBrokerAccountMode(this.projectRoot) === 'VIRTUAL') {
      throw new Error('[ACCOUNT_MODE_VIRTUAL] 현재 환경설정의 매매 기본 모드가 가상매매(VIRTUAL)로 설정되어 실전 주문이 차단되었습니다.');
    }
    return this.runCommand('order', orderParams);
  }

  /**
   * [Antigravity-Comment]
   * 실전 주문의 현재 체결 상태를 조회합니다(타임아웃/모호 오류 발생 시 대사 및 고아 주문 복구용).
   *
   * @param {object} [params] - 조회 식별자
   * @param {string} [params.clientOrderId=''] - 클라이언트 멱등 주문 ID
   * @param {string} [params.orderId=''] - 브로커 원주문 번호
   * @returns {Promise<object>} 주문 상태 및 체결 정보
   */
  async getOrderStatus({ clientOrderId = '', orderId = '' } = {}) {
    return this.runCommand('order-status', { clientOrderId, orderId });
  }

  /**
   * 미체결/부분체결 잔여 주문을 브로커에 취소 요청하고 취소 후 상태를 재조회합니다.
   */
  async cancelOrder({ orderId = '', clientOrderId = '' } = {}) {
    return this.runCommand('cancel', { orderId, clientOrderId });
  }

  /**
   * [Antigravity-Comment]
   * Python 실행기를 통해 토스증권 계좌의 실시간 예수금 및 보유 잔고 현황을 조회합니다.
   *
   * @returns {Promise<object>} 계좌 잔고 및 보유 종목 스냅샷
   */
  async getBalance() {
    return this.runCommand('balance');
  }

  /**
   * [Antigravity-Comment]
   * Python 실행기 및 브로커 세션의 헬스체크를 수행합니다.
   *
   * @returns {Promise<object>} Python 환경 및 세션 정상 여부
   */
  async getHealth() {
    return this.runCommand('health');
  }

  /**
   * [Antigravity-Comment]
   * 실시간 원/달러(USD/KRW) 환율을 조회합니다. 응답에 환율이 없으면 안전 기본값 1340원으로 폴백합니다.
   *
   * @returns {Promise<number>} 원/달러 환율 (KRW)
   */
  async getExchangeRate() {
    const res = await this.runCommand('rate');
    return res.exchangeRate || 1340;
  }
}
