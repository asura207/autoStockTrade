/**
 * [Antigravity-Comment]
 * 파일명: backend/common/log_rotator.mjs
 *
 * [전체 역할]
 * - `logs/` 디렉터리 내 활성 로그 파일(`*.log`)을 일자별 아카이브(`*.log_YYYYMMDD`)로 로테이션하고,
 *   보존 기한(`DEFAULT_RETENTION_DAYS`, 기본 7일)이 지난 과거 아카이브를 자동 삭제하는 로그 관리 모듈입니다.
 * - 실행 중인 데몬 프로세스를 PID 파일과 `/proc/<pid>/cmdline`으로 검증한 뒤,
 *   `SIGUSR1` 재오픈 지원 서비스는 무중단 rename 방식으로, 미지원 서비스(예: cloudflared)는 copytruncate 방식으로 안전하게 로테이션합니다.
 *
 * [아키텍처 내 위치 및 외부 연동]
 * - 백엔드 스케줄러(자정 타이머) 또는 CLI/스크립트에서 `rotateAndCleanupLogs()`를 호출합니다.
 * - `daily_logger.mjs`와 연동하여 `SIGUSR1` 또는 `onReopenCurrentProcess` 콜백으로 현재 프로세스의 로그 fd를 즉시 전환합니다.
 */
import fs from 'node:fs';
import path from 'node:path';

// [Antigravity-Comment] 로테이션된 아카이브 로그 기본 보존 일수 (7일 경과 시 자동 삭제)
export const DEFAULT_RETENTION_DAYS = 7;
// [Antigravity-Comment] 하루를 밀리초로 환산한 상수 (24시간 = 86,400,000ms)
const DAY_MS = 24 * 60 * 60 * 1000;
// [Antigravity-Comment] 자정 타이머 오차/시스템 클록 지터 보정용 허용 오차 (5초)
const MIDNIGHT_JITTER_MS = 5000;
// [Antigravity-Comment] 비정상 종료로 남은 락 파일(`.rotate.lock`)을 만료(stale)로 간주해 강제 회수하는 임계 시간 (30초)
const LOCK_STALE_MS = 30000;

// [Antigravity-Comment] 관리 대상 활성 로그 파일명 정규식 (예: backend.log, llm_filter.log)
const ACTIVE_LOG_RE = /^[A-Za-z0-9_.-]+\.log$/;
// [Antigravity-Comment] 일별 로테이션 아카이브 파일명 정규식 (예: backend.log_20261125)
const ROTATED_LOG_RE = /^(.+\.log)_(\d{8})$/;

// [Antigravity-Comment] 시스템 주요 데몬별 로그 파일, PID 파일 위치, 프로세스 검증 키워드, SIGUSR1 무중단 재오픈 지원 여부 매핑 테이블
export const DEFAULT_LOG_SERVICES = {
  'backend.log': { pidFile: '.backend.pid', expectedCmd: 'node_server.mjs', supportsSigusr1: true },
  'frontend.log': { pidFile: '.frontend.pid', expectedCmd: 'frontend_server.mjs', supportsSigusr1: true },
  'llm_filter.log': { pidFile: '.llm_filter.pid', expectedCmd: 'llm_filter_worker.py', supportsSigusr1: true },
  'tunnel.log': { pidFile: '.tunnel.pid', expectedCmd: 'cloudflared', supportsSigusr1: false },
};

/**
 * [Antigravity-Comment]
 * Date 객체 또는 epoch 밀리초를 로컬 시간대 기준 'YYYYMMDD' 문자열로 포맷합니다.
 *
 * @param {Date|number} [input=Date.now()] - 변환할 날짜/시각
 * @returns {string} 'YYYYMMDD' 형식의 날짜 문자열
 */
export function formatLocalYyyymmdd(input = Date.now()) {
  const d = input instanceof Date ? input : new Date(input);
  const y = String(d.getFullYear()).padStart(4, '0');
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

/**
 * [Antigravity-Comment]
 * 'YYYYMMDD' 문자열을 로컬 시간대 기준 해당 날짜 자정(00:00:00.000)의 epoch 밀리초로 파싱합니다.
 * 윤년·월별 일수 불일치(예: 20260230)처럼 달력상 유효하지 않은 날짜는 null을 반환합니다.
 *
 * @param {string} yyyymmdd - 파싱할 8자리 날짜 문자열
 * @returns {number|null} 자정 epoch ms 또는 유효하지 않은 경우 null
 */
export function parseYyyymmddToLocalStartMs(yyyymmdd) {
  if (!/^\d{8}$/.test(String(yyyymmdd || ''))) return null;
  const y = Number(yyyymmdd.slice(0, 4));
  const m = Number(yyyymmdd.slice(4, 6));
  const d = Number(yyyymmdd.slice(6, 8));
  const dt = new Date(y, m - 1, d, 0, 0, 0, 0);
  // [Antigravity-Comment] JS Date 자동 롤오버(예: 2월 30일 -> 3월 2일) 여부를 역검증하여 잘못된 날짜 차단
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) {
    return null;
  }
  return dt.getTime();
}

/**
 * [Antigravity-Comment]
 * 다음 로컬 자정까지 남은 밀리초를 계산합니다.
 * 자정 직전 조기 타이머 발화(early-tick skew)로 날짜가 바뀌기 전에 실행되는 것을 막기 위해 +150ms 버퍼를 더합니다.
 *
 * @param {number} [nowMs=Date.now()] - 현재 시각(epoch ms)
 * @returns {number} 다음 자정(+150ms)까지 남은 밀리초 (최소 1000ms)
 */
export function msUntilNextLocalMidnight(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const nextMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 150).getTime();
  return Math.max(1000, nextMidnight - nowMs);
}

/**
 * [Antigravity-Comment]
 * 파일명이 관리 대상 활성 `*.log` 파일(예: `backend.log`)인지 판별합니다.
 * 점(`.`)으로 시작하는 숨김 파일이나 메타 파일은 제외합니다.
 *
 * @param {string} filename - 검사할 파일명
 * @returns {boolean} 활성 로그 파일명 규칙에 부합하면 true
 */
export function isActiveLogFilename(filename) {
  return Boolean(filename && !filename.startsWith('.') && ACTIVE_LOG_RE.test(filename));
}

/**
 * [Antigravity-Comment]
 * 로테이션된 아카이브 파일명(`*.log_YYYYMMDD`)을 파싱하여 원본 파일명과 날짜 문자열을 추출합니다.
 *
 * @param {string} filename - 검사할 파일명
 * @returns {{ baseName: string, dateStr: string }|null} 유효한 아카이브 파일이면 파싱 결과, 아니면 null
 */
export function parseRotatedLogFilename(filename) {
  if (!filename || filename.startsWith('.')) return null;
  const match = ROTATED_LOG_RE.exec(filename);
  if (!match) return null;
  const [, baseName, dateStr] = match;
  if (parseYyyymmddToLocalStartMs(dateStr) === null) return null;
  return { baseName, dateStr };
}

/**
 * [Antigravity-Comment]
 * 배타적 파일 생성(`wx` 플래그)을 이용해 동시 로테이션 실행을 막는 디렉터리 락을 획득합니다.
 * 기존 락 파일이 `LOCK_STALE_MS`(30초)를 초과한 부실 락(stale lock)이면 제거 후 1회 재시도합니다.
 *
 * @param {string} lockPath - 락 파일 경로
 * @param {number} [nowMs=Date.now()] - 현재 시각(epoch ms)
 * @returns {boolean} 락 획득 성공 시 true, 이미 다른 작업이 실행 중이면 false
 */
function acquireLock(lockPath, nowMs = Date.now()) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, `${process.pid}\n`);
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') return false;
      try {
        const st = fs.statSync(lockPath);
        if (nowMs - st.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      return false;
    }
  }
  return false;
}

/**
 * [Antigravity-Comment]
 * 획득했던 로테이션 락 파일을 삭제해 해제합니다. (이미 없어도 무시)
 *
 * @param {string} lockPath - 락 파일 경로
 */
function releaseLock(lockPath) {
  try {
    fs.unlinkSync(lockPath);
  } catch {}
}

/**
 * [Antigravity-Comment]
 * 각 활성 로그 파일의 현재 추적 일자(`activeDate`)를 담은 상태 JSON 파일을 로드합니다.
 * 파일이 없거나 JSON이 손상된 경우 빈 상태 `{ files: {} }`로 안전하게 폴백합니다.
 *
 * @param {string} statePath - 상태 파일(`.log_rotation_state.json`) 경로
 * @returns {{ files: Record<string, { activeDate: string }>, lastRunAt?: string }} 로드된 상태 객체
 */
function loadState(statePath) {
  try {
    if (!fs.existsSync(statePath)) return { files: {} };
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.files && typeof parsed.files === 'object') {
      return parsed;
    }
  } catch {}
  return { files: {} };
}

/**
 * [Antigravity-Comment]
 * 임시 파일에 먼저 기록한 뒤 `fs.renameSync`로 교체하여 상태 JSON 파일의 원자적 저장(Atomic Write)을 보장합니다.
 * 파일 권한은 항상 소유자 전용(0600)으로 유지합니다.
 *
 * @param {string} statePath - 상태 파일 최종 경로
 * @param {object} state - 저장할 상태 객체
 */
function saveState(statePath, state) {
  const tmpPath = `${statePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, statePath);
  fs.chmodSync(statePath, 0o600);
}

/**
 * [Antigravity-Comment]
 * PID 파일과 리눅스 `/proc/<pid>/cmdline`을 대조하여 해당 서비스 프로세스가 실제로 살아있는지 확인합니다.
 * PID 재사용으로 전혀 다른 프로세스에 `SIGUSR1` 시그널이 잘못 전송되는 사고를 방지합니다.
 *
 * @param {string} logsDir - PID 파일이 위치한 로그 디렉터리 경로
 * @param {{ pidFile?: string, expectedCmd?: string }} meta - 서비스 메타데이터
 * @returns {number|null} 살아있고 명령행이 일치하는 프로세스 PID, 아니면 null
 */
function getAliveServicePid(logsDir, meta) {
  if (!meta?.pidFile) return null;
  const pidPath = path.join(logsDir, meta.pidFile);
  if (!fs.existsSync(pidPath)) return null;
  let pid;
  try {
    pid = Number.parseInt(fs.readFileSync(pidPath, 'utf8').trim(), 10);
  } catch {
    return null;
  }
  if (!Number.isInteger(pid) || pid <= 1) return null;

  try {
    process.kill(pid, 0);
  } catch {
    return null;
  }

  if (meta.expectedCmd && fs.existsSync(`/proc/${pid}/cmdline`)) {
    try {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
      if (!cmdline.includes(meta.expectedCmd)) return null;
    } catch {
      return null;
    }
  }
  return pid;
}

/**
 * [Antigravity-Comment]
 * 현재 프로세스 외의 다른 프로세스가 해당 로그 파일을 열어두고 있는지 `/proc/<pid>/fd` 심볼릭 링크를 전수 검사합니다.
 * `supportsSigusr1: false`인 프로세스(예: 외부 바이너리/셸 리다이렉션)가 파일을 잡고 있을 때
 * `rename` 대신 `copytruncate` 모드를 선택해야 하는지 판정하기 위해 사용됩니다.
 *
 * @param {string} filePath - 검사할 활성 로그 파일 경로
 * @returns {boolean} 다른 프로세스가 해당 파일의 fd를 열고 있으면 true
 */
function hasOpenProcHolder(filePath) {
  if (!fs.existsSync('/proc')) return false;
  let resolvedTarget;
  try {
    resolvedTarget = fs.realpathSync(filePath);
  } catch {
    return false;
  }

  let pids = [];
  try {
    pids = fs.readdirSync('/proc');
  } catch {
    return false;
  }

  for (const pidStr of pids) {
    if (!/^\d+$/.test(pidStr)) continue;
    const pid = Number(pidStr);
    if (pid === process.pid) continue;
    const fdDir = `/proc/${pidStr}/fd`;
    let fds = [];
    try {
      fds = fs.readdirSync(fdDir);
    } catch {
      continue;
    }
    for (const fdName of fds) {
      try {
        const target = fs.readlinkSync(`${fdDir}/${fdName}`);
        if (target === resolvedTarget) return true;
      } catch {}
    }
  }
  return false;
}

/**
 * [Antigravity-Comment]
 * 동일 날짜에 여러 번 로테이션이 발생하여 아카이브 파일이 이미 존재하는 경우,
 * 기존 아카이브를 덮어쓰지 않고 뒤에 내용을 이어 붙입니다(0600 권한 유지).
 *
 * @param {string} srcPath - 활성 로그 파일 경로
 * @param {string} destPath - 대상 아카이브 파일 경로
 */
function appendFileSafe(srcPath, destPath) {
  const data = fs.readFileSync(srcPath);
  fs.appendFileSync(destPath, data, { mode: 0o600 });
  fs.chmodSync(destPath, 0o600);
}

/**
 * [Antigravity-Comment]
 * 소유자 전용 권한(0600)을 가진 빈 활성 로그 파일을 생성합니다.
 *
 * @param {string} filePath - 생성할 로그 파일 경로
 */
function createEmptyLogFile(filePath) {
  const fd = fs.openSync(filePath, 'a', 0o600);
  fs.closeSync(fd);
  fs.chmodSync(filePath, 0o600);
}

/**
 * [Antigravity-Comment]
 * SIGUSR1 재오픈을 지원하지 않는 프로세스가 열고 있는 로그 파일을 `copytruncate` 방식으로 로테이션합니다.
 * 원본 내용을 아카이브로 복사/추가하고 타임스탬프를 보존한 뒤, 원본 파일 크기만 0으로 잘라 기존 fd를 유지합니다.
 *
 * @param {string} activePath - 활성 로그 파일 경로
 * @param {string} archivePath - 아카이브 파일 경로
 * @param {fs.Stats} origStat - 로테이션 직전 원본 파일의 stat 정보
 */
function rotateViaCopyTruncate(activePath, archivePath, origStat) {
  if (fs.existsSync(archivePath)) {
    appendFileSafe(activePath, archivePath);
  } else {
    fs.copyFileSync(activePath, archivePath);
  }
  fs.chmodSync(archivePath, 0o600);
  try {
    fs.utimesSync(archivePath, origStat.atime, origStat.mtime);
  } catch {}
  fs.truncateSync(activePath, 0);
  fs.chmodSync(activePath, 0o600);
}

/**
 * [Antigravity-Comment]
 * `rename` 방식으로 활성 로그 파일을 아카이브로 이동시키고, 새 빈 활성 로그 파일을 생성합니다.
 * 동일 아카이브 파일이 이미 있으면 append 후 원본을 삭제하여 로그 유실을 방지합니다.
 *
 * @param {string} activePath - 활성 로그 파일 경로
 * @param {string} archivePath - 아카이브 파일 경로
 */
function rotateViaRename(activePath, archivePath) {
  if (fs.existsSync(archivePath)) {
    appendFileSafe(activePath, archivePath);
    fs.unlinkSync(activePath);
  } else {
    fs.renameSync(activePath, archivePath);
  }
  fs.chmodSync(archivePath, 0o600);
  createEmptyLogFile(activePath);
}

/**
 * [Antigravity-Comment]
 * 로테이션된 아카이브 파일이 생성 시점 또는 마지막 기록 시점 기준으로 `retentionDays`를 초과했는지 판별합니다.
 * 자정 지터(`MIDNIGHT_JITTER_MS`)를 차감한 임계치와 파일의 `mtimeMs` 및 유효한 `birthtimeMs`를 검사합니다.
 *
 * @param {string} filePath - 아카이브 파일 전체 경로
 * @param {string} filename - 아카이브 파일명
 * @param {number} [retentionDays=DEFAULT_RETENTION_DAYS] - 보존 일수
 * @param {number} [nowMs=Date.now()] - 현재 기준 시각(epoch ms)
 * @returns {boolean} 만료되어 삭제 대상이면 true
 */
export function isRotatedLogExpired(filePath, filename, retentionDays = DEFAULT_RETENTION_DAYS, nowMs = Date.now()) {
  const parsed = parseRotatedLogFilename(filename);
  if (!parsed) return false;

  const suffixStartMs = parseYyyymmddToLocalStartMs(parsed.dateStr);
  if (suffixStartMs === null) return false;

  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;

  const retentionMs = retentionDays * DAY_MS;
  const effectiveThresholdMs = retentionMs - MIDNIGHT_JITTER_MS;

  // 1) Explicit old mtime (covers real age and test `utimes` / `touch -d`)
  if (nowMs - stat.mtimeMs >= effectiveThresholdMs) {
    return true;
  }

  // 2) Birth time (when valid & consistent with suffix date so legacy pre-rotation monolithic logs are not prematurely dropped)
  const validBirthMs = Number.isFinite(stat.birthtimeMs) && stat.birthtimeMs > 0 ? stat.birthtimeMs : null;
  if (validBirthMs !== null && validBirthMs >= suffixStartMs - MIDNIGHT_JITTER_MS) {
    if (nowMs - validBirthMs >= effectiveThresholdMs) {
      return true;
    }
  }

  return false;
}

/**
 * [Antigravity-Comment]
 * 전날(과거 일자) 활성 `*.log` 파일을 `*.log_YYYYMMDD` 아카이브로 로테이션하고,
 * 새 빈 `*.log` 파일을 생성한 뒤 실행 중인 데몬에 파일 디스크립터 재오픈 시그널(`SIGUSR1`)을 보냅니다.
 * 이후 보존 기간(`retentionDays`)이 지난 오래된 아카이브 파일을 정리합니다.
 *
 * 부수효과:
 * - `.rotate.lock` 생성/해제, `.log_rotation_state.json` 상태 갱신
 * - 로그 파일 이동/복사/초기화 및 만료 파일 삭제
 * - 살아있는 데몬 PID에 `SIGUSR1` 시그널 전송 또는 `onReopenCurrentProcess` 콜백 호출
 *
 * @param {object} [options] - 로테이션 실행 옵션
 * @param {string} options.logsDir - 로그 디렉터리 경로 (필수)
 * @param {number} [options.retentionDays=DEFAULT_RETENTION_DAYS] - 아카이브 보존 일수
 * @param {number} [options.nowMs=Date.now()] - 기준 시각(epoch ms)
 * @param {object} [options.services=DEFAULT_LOG_SERVICES] - 서비스별 PID/SIGUSR1 메타데이터 맵
 * @param {((activePath: string) => void)|null} [options.onReopenCurrentProcess=null] - 현재 프로세스 로그 재오픈 콜백
 * @returns {{ skipped: boolean, reason?: string, todayStr?: string, rotated: Array, deleted: Array, signaledPids?: Array }} 실행 결과 요약
 */
export function rotateAndCleanupLogs({
  logsDir,
  retentionDays = DEFAULT_RETENTION_DAYS,
  nowMs = Date.now(),
  services = DEFAULT_LOG_SERVICES,
  onReopenCurrentProcess = null,
} = {}) {
  if (!logsDir) {
    throw new Error('logsDir is required');
  }
  fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });

  const lockPath = path.join(logsDir, '.rotate.lock');
  if (!acquireLock(lockPath, nowMs)) {
    return { skipped: true, reason: 'LOCK_BUSY', rotated: [], deleted: [] };
  }

  try {
    const todayStr = formatLocalYyyymmdd(nowMs);
    const statePath = path.join(logsDir, '.log_rotation_state.json');
    const state = loadState(statePath);
    const entries = fs.readdirSync(logsDir);

    const activeNames = entries.filter(isActiveLogFilename).sort();
    const activeSet = new Set(activeNames);
    const rotated = [];
    const deleted = [];
    const signaledPids = [];

    // [Antigravity-Comment] 디렉터리에서 사라진 파일의 추적 키를 상태 파일에서 정리
    for (const trackedName of Object.keys(state.files)) {
      if (!activeSet.has(trackedName)) {
        delete state.files[trackedName];
      }
    }

    for (const filename of activeNames) {
      const activePath = path.join(logsDir, filename);
      let stat;
      try {
        stat = fs.lstatSync(activePath);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;

      const mtimeDateStr = formatLocalYyyymmdd(stat.mtimeMs);
      const trackedDate = state.files[filename]?.activeDate;
      const effectiveDate = trackedDate || mtimeDateStr;

      // [Antigravity-Comment] 오늘 날짜(또는 미래 날짜)로 이미 기록/추적 중인 파일은 로테이션하지 않고 상태만 동기화
      if (effectiveDate >= todayStr) {
        state.files[filename] = { activeDate: todayStr };
        continue;
      }

      const serviceMeta = services[filename] || null;
      const alivePid = serviceMeta ? getAliveServicePid(logsDir, serviceMeta) : null;
      const canReopen = Boolean(serviceMeta?.supportsSigusr1);
      // [Antigravity-Comment] SIGUSR1 재오픈이 불가하고 열린 프로세스가 존재하면 fd 유지를 위해 copytruncate 선택
      const needsCopyTruncate = Boolean(!canReopen && (alivePid || hasOpenProcHolder(activePath)));

      const archiveDateStr = effectiveDate;
      const archiveFilename = `${filename}_${archiveDateStr}`;
      const archivePath = path.join(logsDir, archiveFilename);

      if (stat.size > 0) {
        if (needsCopyTruncate) {
          rotateViaCopyTruncate(activePath, archivePath, stat);
        } else {
          rotateViaRename(activePath, archivePath);
        }
        rotated.push({
          file: filename,
          archive: archiveFilename,
          mode: needsCopyTruncate ? 'copytruncate' : 'rename',
        });
      } else if (!needsCopyTruncate) {
        // [Antigravity-Comment] 0바이트 로그도 새 날의 birth 타임스탬프를 갱신하도록 재생성
        try {
          fs.unlinkSync(activePath);
        } catch {}
        createEmptyLogFile(activePath);
      }

      state.files[filename] = { activeDate: todayStr };

      // [Antigravity-Comment] 무중단 재오픈 지원 서비스가 실행 중이면 현재 프로세스 콜백 또는 SIGUSR1 시그널로 새 fd 전환 유도
      if (canReopen) {
        if (alivePid === process.pid && typeof onReopenCurrentProcess === 'function') {
          try {
            onReopenCurrentProcess(activePath);
            signaledPids.push(alivePid);
          } catch {}
        } else if (alivePid && alivePid !== process.pid) {
          try {
            process.kill(alivePid, 'SIGUSR1');
            signaledPids.push(alivePid);
          } catch {}
        } else if (alivePid === process.pid) {
          try {
            process.kill(process.pid, 'SIGUSR1');
            signaledPids.push(process.pid);
          } catch {}
        }
      }
    }

    // [Antigravity-Comment] 방금 새로 생성된 아카이브까지 포함해 보존 기한 초과 여부를 일괄 검사
    const allAfter = fs.readdirSync(logsDir).sort();
    for (const filename of allAfter) {
      if (!parseRotatedLogFilename(filename)) continue;
      const filePath = path.join(logsDir, filename);
      if (isRotatedLogExpired(filePath, filename, retentionDays, nowMs)) {
        try {
          fs.unlinkSync(filePath);
          deleted.push(filename);
        } catch {}
      }
    }

    state.lastRunAt = new Date(nowMs).toISOString();
    saveState(statePath, state);

    return {
      skipped: false,
      todayStr,
      rotated,
      deleted,
      signaledPids,
    };
  } finally {
    releaseLock(lockPath);
  }
}
