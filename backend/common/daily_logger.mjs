/**
 * [Antigravity-Comment]
 * 파일명: backend/common/daily_logger.mjs
 *
 * [전체 역할]
 * - Node.js 프로세스의 `process.stdout.write`와 `process.stderr.write`를 가로채어
 *   지정된 일별 로그 파일에 직접 기록하는 무중단 재오픈(Reopenable) 로거입니다.
 * - 외부 로그 로테이터(`log_rotator.mjs`)가 기존 로그 파일을 `*.log_YYYYMMDD`로 이동시킨 뒤
 *   `SIGUSR1` 시그널을 보내거나 inode가 바뀌었을 때, 프로세스 재시작 없이 새 로그 파일을 열어 이어 씁니다.
 *
 * [아키텍처 내 위치 및 외부 연동]
 * - `daily_logger_bootstrap.mjs`에 의해 서버/프로세스 부팅 최상단에서 자동 초기화됩니다.
 * - 리눅스 `/proc/self/fd/1` 심볼릭 링크를 검사하여 셸 리다이렉션(`>> logs/backend.log`) 환경도 자동 감지합니다.
 */
import fs from 'node:fs';
import path from 'node:path';

// [Antigravity-Comment] 현재 프로세스에 활성화된 싱글톤 로거 컨트롤러 인스턴스 (중복 래핑 및 리소스 누수 방지용)
let activeLogger = null;

/**
 * [Antigravity-Comment]
 * 관리 대상 로그 파일의 절대 경로를 결정합니다.
 *
 * [경로 결정 우선순위]
 * 1. 호출 인자 `explicitPath`가 주어지면 해당 경로 반환
 * 2. 환경변수 `LOG_FILE`이 설정되어 있으면 해당 경로 반환
 * 3. 테스트 실행(`NODE_ENV=test`, `--test` 플래그, `*.test.mjs`) 또는 대화형 TTY 터미널이면 null 반환 (파일 로깅 비활성화)
 * 4. 리눅스 `/proc/self/fd/1`의 실제 타깃이 `logs/<name>.log` 패턴이면 해당 경로를 자동 감지하여 반환
 *
 * @param {string|null} explicitPath - 명시적으로 지정한 로그 파일 경로
 * @returns {string|null} 결정된 로그 파일 절대 경로 또는 비활성화 시 null
 */
function resolveManagedLogPath(explicitPath) {
  if (explicitPath) {
    return path.resolve(explicitPath);
  }
  if (process.env.LOG_FILE) {
    return path.resolve(process.env.LOG_FILE);
  }
  const isTestRun =
    process.env.NODE_ENV === 'test' ||
    process.execArgv.some((arg) => arg === '--test' || arg.startsWith('--test-')) ||
    process.argv.some((arg) => arg.endsWith('.test.mjs'));
  if (isTestRun || process.stdout.isTTY) {
    return null;
  }
  try {
    const fd1Target = fs.readlinkSync('/proc/self/fd/1');
    if (fd1Target && /(?:^|\/)logs\/[A-Za-z0-9_.-]+\.log$/.test(fd1Target)) {
      return fd1Target;
    }
  } catch {}
  return null;
}

/**
 * [Antigravity-Comment]
 * stdout/stderr 출력에 대해 재오픈 가능한 파일 로거를 초기화합니다.
 * SIGUSR1 시그널 수신 또는 외부 로그 로테이션 발생 시 프로세스를 재시작하지 않고도
 * 새로 생성된 일일 로그 파일로 쓰기 대상을 원자적으로 전환합니다.
 *
 * 부수효과:
 * - 로그 디렉터리 생성(0700) 및 대상 파일 오픈(0600)
 * - `process.stdout.write` / `process.stderr.write` 메서드 몽키 패치
 * - `registerSignals=true`인 경우 `process`에 `SIGUSR1` 리스너 등록
 *
 * @param {object} [options] - 로거 초기화 옵션
 * @param {string|null} [options.logFilePath=null] - 수동 지정할 로그 파일 경로
 * @param {boolean} [options.registerSignals=true] - SIGUSR1 핸들러 자동 등록 여부
 * @returns {{ getLogPath: () => string, reopen: () => void, close: () => void }|null} 로거 컨트롤러 또는 비활성화 시 null
 */
export function initDailyFileLogger({ logFilePath = null, registerSignals = true } = {}) {
  const targetPath = resolveManagedLogPath(logFilePath);
  if (!targetPath) return null;

  // [Antigravity-Comment] 동일 경로로 이미 초기화된 경우 기존 컨트롤러를 재사용해 stdout/stderr 이중 래핑 방지
  if (activeLogger && activeLogger.getLogPath() === targetPath) {
    return activeLogger;
  }
  if (activeLogger) {
    activeLogger.close();
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });

  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const origStderrWrite = process.stderr.write.bind(process.stderr);

  // [Antigravity-Comment] 현재 열린 파일 디스크립터(fd), 해당 파일의 inode, 마지막 stat 확인 시각(ms)
  let fd = null;
  let currentIno = null;
  let lastStatCheckMs = 0;

  /**
   * [Antigravity-Comment]
   * 대상 로그 파일을 append 모드(0600)로 새로 열고 inode를 갱신한 뒤 이전 fd를 닫습니다.
   * 새 fd를 먼저 열고 교체함으로써 로그 쓰기 공백을 최소화합니다.
   */
  const openTargetFd = () => {
    const nextFd = fs.openSync(targetPath, 'a', 0o600);
    try {
      fs.chmodSync(targetPath, 0o600);
    } catch {}
    const st = fs.fstatSync(nextFd);
    const prevFd = fd;
    fd = nextFd;
    currentIno = st.ino;
    lastStatCheckMs = Date.now();
    if (prevFd !== null && prevFd !== nextFd) {
      try {
        fs.closeSync(prevFd);
      } catch {}
    }
  };

  openTargetFd();

  /**
   * [Antigravity-Comment]
   * 현재 보유한 fd가 디스크상의 실제 파일과 일치하는지 확인합니다.
   * 매 쓰기마다 stat I/O가 발생하지 않도록 최소 1000ms 간격으로 쓰로틀링하며,
   * 로테이션(rename)으로 inode가 달라졌거나 파일이 삭제(ENOENT)된 경우 즉시 새 fd를 엽니다.
   */
  const ensureCurrentFd = () => {
    if (fd === null) {
      openTargetFd();
      return;
    }
    const now = Date.now();
    if (now - lastStatCheckMs < 1000) return;
    lastStatCheckMs = now;
    try {
      const diskStat = fs.statSync(targetPath);
      if (diskStat.ino !== currentIno) {
        openTargetFd();
      }
    } catch (err) {
      if (err?.code === 'ENOENT') {
        openTargetFd();
      }
    }
  };

  /**
   * [Antigravity-Comment]
   * `stream.write(chunk[, encoding][, callback])` 시그니처를 호환하는 래퍼 함수를 생성합니다.
   * 파일 쓰기 중 예외 발생 시 로깅 유실을 막기 위해 원본 `stdout`/`stderr` 쓰기로 안전하게 폴백합니다.
   *
   * @param {Function} fallbackWrite - 원본 `process.stdout.write` 또는 `process.stderr.write` 바인딩 함수
   * @returns {Function} 대체할 `write` 메서드
   */
  const makeWriter = (fallbackWrite) => function managedWrite(chunk, encoding, callback) {
    let enc = encoding;
    let cb = callback;
    // [Antigravity-Comment] Node Stream 규약상 두 번째 인자가 콜백 함수일 수 있으므로 인자 정규화
    if (typeof encoding === 'function') {
      cb = encoding;
      enc = undefined;
    }
    try {
      ensureCurrentFd();
      const buf = Buffer.isBuffer(chunk) || chunk instanceof Uint8Array
        ? chunk
        : Buffer.from(String(chunk), typeof enc === 'string' ? enc : 'utf8');
      fs.writeSync(fd, buf);
      if (typeof cb === 'function') cb();
      return true;
    } catch {
      return fallbackWrite(chunk, encoding, callback);
    }
  };

  process.stdout.write = makeWriter(origStdoutWrite);
  process.stderr.write = makeWriter(origStderrWrite);

  // [Antigravity-Comment] log_rotator가 SIGUSR1을 전송하면 즉시 새 로그 파일을 재오픈하도록 처리
  const onSigUsr1 = () => {
    try {
      openTargetFd();
    } catch {}
  };

  if (registerSignals) {
    process.on('SIGUSR1', onSigUsr1);
  }

  const controller = {
    getLogPath: () => targetPath,
    reopen: () => openTargetFd(),
    close: () => {
      if (registerSignals) {
        process.off('SIGUSR1', onSigUsr1);
      }
      process.stdout.write = origStdoutWrite;
      process.stderr.write = origStderrWrite;
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
        fd = null;
        currentIno = null;
      }
      if (activeLogger === controller) {
        activeLogger = null;
      }
    },
  };

  activeLogger = controller;
  return controller;
}

/**
 * [Antigravity-Comment]
 * 현재 프로세스에 활성화된 일별 파일 로거 컨트롤러를 반환합니다.
 *
 * @returns {object|null} 활성 로거 컨트롤러 또는 미초기화 시 null
 */
export function getActiveDailyLogger() {
  return activeLogger;
}

/**
 * [Antigravity-Comment]
 * 활성화된 일별 파일 로거의 파일 디스크립터를 수동으로 재오픈합니다.
 * `log_rotator.mjs`가 동일 프로세스 내부에서 로테이션을 실행할 때 콜백으로 호출됩니다.
 *
 * @returns {boolean} 활성 로거가 존재해 재오픈을 수행했으면 true, 아니면 false
 */
export function reopenActiveDailyLogger() {
  if (!activeLogger) return false;
  activeLogger.reopen();
  return true;
}
