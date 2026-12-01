import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  formatLocalYyyymmdd,
  parseYyyymmddToLocalStartMs,
  msUntilNextLocalMidnight,
  isActiveLogFilename,
  parseRotatedLogFilename,
  isRotatedLogExpired,
  rotateAndCleanupLogs,
} from '../backend/common/log_rotator.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempLogsDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ast-log-rot-test-'));
}

function localMs(year, month, day, hour = 0, minute = 0, second = 0, ms = 0) {
  return new Date(year, month - 1, day, hour, minute, second, ms).getTime();
}

function setFileTimes(filePath, ms) {
  const dt = new Date(ms);
  fs.utimesSync(filePath, dt, dt);
}

test('1. Date formatting, parsing & filename classification helpers', () => {
  const sampleMs = localMs(2026, 11, 15, 23, 59, 59, 500);
  assert.equal(formatLocalYyyymmdd(sampleMs), '20261115');
  assert.equal(parseYyyymmddToLocalStartMs('20261115'), localMs(2026, 11, 15, 0, 0, 0, 0));
  assert.equal(parseYyyymmddToLocalStartMs('20260230'), null);
  assert.equal(parseYyyymmddToLocalStartMs('notadate'), null);

  const untilMidnight = msUntilNextLocalMidnight(localMs(2026, 11, 15, 23, 59, 0, 0));
  assert.equal(untilMidnight, 60150);

  assert.equal(isActiveLogFilename('backend.log'), true);
  assert.equal(isActiveLogFilename('llm_filter.log'), true);
  assert.equal(isActiveLogFilename('.hidden.log'), false);
  assert.equal(isActiveLogFilename('backend.log_20261115'), false);

  assert.deepEqual(parseRotatedLogFilename('backend.log_20261115'), {
    baseName: 'backend.log',
    dateStr: '20261115',
  });
  assert.equal(parseRotatedLogFilename('backend.log_20260231'), null);
  assert.equal(parseRotatedLogFilename('.backend.pid'), null);
});

test('2. Midnight rotation creates *.log_yyyymmdd & fresh 0600 *.log files without overwriting on re-runs', () => {
  const logsDir = makeTempLogsDir();
  try {
    const names = ['backend.log', 'frontend.log', 'llm_filter.log', 'tunnel.log'];
    const day15Ms = localMs(2026, 11, 15, 18, 30, 0);

    for (const n of names) {
      const p = path.join(logsDir, n);
      fs.writeFileSync(p, `line from 11/15 in ${n}\n`, { mode: 0o644 });
      setFileTimes(p, day15Ms);
    }

    // Same-day startup run on 2026-11-15: should initialize tracking state, NOT rotate active day
    const middayRes = rotateAndCleanupLogs({
      logsDir,
      nowMs: localMs(2026, 11, 15, 19, 0, 0),
    });
    assert.equal(middayRes.rotated.length, 0);
    assert.equal(fs.existsSync(path.join(logsDir, 'backend.log_20261115')), false);

    // Simulate a line written at 2026-11-16 00:00:00.050 right before rotation runs
    fs.appendFileSync(path.join(logsDir, 'backend.log'), 'last-ms line\n');
    setFileTimes(path.join(logsDir, 'backend.log'), localMs(2026, 11, 16, 0, 0, 0, 50));

    // Midnight rollover at 2026-11-16 00:00:00.200
    const midnightRes = rotateAndCleanupLogs({
      logsDir,
      nowMs: localMs(2026, 11, 16, 0, 0, 0, 200),
    });
    assert.equal(midnightRes.rotated.length, 4);

    for (const n of names) {
      const archivePath = path.join(logsDir, `${n}_20261115`);
      const activePath = path.join(logsDir, n);
      assert.equal(fs.existsSync(archivePath), true, `${archivePath} must exist`);
      assert.equal(fs.existsSync(activePath), true, `${activePath} must exist`);
      assert.equal(fs.statSync(activePath).size, 0, `${activePath} should start fresh`);
      assert.equal(fs.statSync(activePath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(archivePath).mode & 0o777, 0o600);
      assert.match(fs.readFileSync(archivePath, 'utf8'), /line from 11\/15/);
    }

    // Write new 11/16 data, then invoke rotateAndCleanupLogs again (e.g. overlapping cron + scheduler)
    fs.writeFileSync(path.join(logsDir, 'backend.log'), 'fresh 11/16 line\n');
    setFileTimes(path.join(logsDir, 'backend.log'), localMs(2026, 11, 16, 0, 0, 3));
    const duplicateRes = rotateAndCleanupLogs({
      logsDir,
      nowMs: localMs(2026, 11, 16, 0, 0, 5),
    });
    assert.equal(duplicateRes.rotated.length, 0);
    assert.equal(fs.readFileSync(path.join(logsDir, 'backend.log'), 'utf8'), 'fresh 11/16 line\n');
    assert.doesNotMatch(fs.readFileSync(path.join(logsDir, 'backend.log_20261115'), 'utf8'), /fresh 11\/16 line/);
  } finally {
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});

test('3. Missed-midnight catchup and non-clobbering archive append safety', () => {
  const logsDir = makeTempLogsDir();
  try {
    const archivePath = path.join(logsDir, 'backend.log_20261113');
    const activePath = path.join(logsDir, 'backend.log');

    fs.writeFileSync(archivePath, 'part1\n', { mode: 0o600 });
    fs.writeFileSync(activePath, 'part2\n', { mode: 0o600 });
    setFileTimes(archivePath, localMs(2026, 11, 13, 23, 0, 0));
    setFileTimes(activePath, localMs(2026, 11, 13, 23, 59, 0));

    const res = rotateAndCleanupLogs({
      logsDir,
      nowMs: localMs(2026, 11, 15, 9, 0, 0),
    });
    assert.equal(res.rotated.length, 1);
    assert.equal(res.rotated[0].archive, 'backend.log_20261113');
    assert.equal(fs.readFileSync(archivePath, 'utf8'), 'part1\npart2\n');
    assert.equal(fs.statSync(activePath).size, 0);
  } finally {
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});

test('4. Seven-day retention deletes rotated logs >7 days old while preserving recent archives and active/pid files', () => {
  const logsDir = makeTempLogsDir();
  try {
    const nowMs = localMs(2026, 11, 15, 0, 0, 1);

    const files = {
      // 8 days old -> DELETE
      'backend.log_20261107': localMs(2026, 11, 7, 12, 0, 0),
      // 7 days 1 second old (created 11/08 00:00) -> DELETE
      'frontend.log_20261108': localMs(2026, 11, 8, 0, 0, 0),
      // 6 days old -> KEEP
      'llm_filter.log_20261109': localMs(2026, 11, 9, 12, 0, 0),
      // 1 day old -> KEEP
      'tunnel.log_20261114': localMs(2026, 11, 14, 18, 0, 0),
    };

    for (const [name, ts] of Object.entries(files)) {
      const p = path.join(logsDir, name);
      fs.writeFileSync(p, `archive ${name}\n`, { mode: 0o600 });
      setFileTimes(p, ts);
    }

    // Active log and hidden pid file must never be deleted by retention
    const activeLog = path.join(logsDir, 'backend.log');
    fs.writeFileSync(activeLog, 'active\n', { mode: 0o600 });
    setFileTimes(activeLog, nowMs);

    const pidFile = path.join(logsDir, '.backend.pid');
    fs.writeFileSync(pidFile, '999999\n');
    setFileTimes(pidFile, localMs(2026, 11, 1, 0, 0, 0));

    assert.equal(isRotatedLogExpired(path.join(logsDir, 'backend.log_20261107'), 'backend.log_20261107', 7, nowMs), true);
    assert.equal(isRotatedLogExpired(path.join(logsDir, 'frontend.log_20261108'), 'frontend.log_20261108', 7, nowMs), true);
    assert.equal(isRotatedLogExpired(path.join(logsDir, 'llm_filter.log_20261109'), 'llm_filter.log_20261109', 7, nowMs), false);

    const res = rotateAndCleanupLogs({ logsDir, retentionDays: 7, nowMs });
    assert.deepEqual(res.deleted.sort(), ['backend.log_20261107', 'frontend.log_20261108']);
    assert.equal(fs.existsSync(path.join(logsDir, 'backend.log_20261107')), false);
    assert.equal(fs.existsSync(path.join(logsDir, 'frontend.log_20261108')), false);
    assert.equal(fs.existsSync(path.join(logsDir, 'llm_filter.log_20261109')), true);
    assert.equal(fs.existsSync(path.join(logsDir, 'tunnel.log_20261114')), true);
    assert.equal(fs.existsSync(activeLog), true);
    assert.equal(fs.existsSync(pidFile), true);
  } finally {
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});

test('5. copytruncate preserves inode & open fd append when non-SIGUSR1 process holds log file', async () => {
  const logsDir = makeTempLogsDir();
  const logPath = path.join(logsDir, 'tunnel.log');
  const fd = fs.openSync(logPath, 'a', 0o600);
  let child = null;

  try {
    child = spawn('sleep', ['10'], { stdio: ['ignore', fd, fd] });
    fs.closeSync(fd);
    fs.writeFileSync(path.join(logsDir, '.tunnel.pid'), `${child.pid}\n`);

    fs.appendFileSync(logPath, 'BEFORE_COPYTRUNCATE\n');
    const origIno = fs.statSync(logPath).ino;
    const day15Ms = localMs(2026, 11, 15, 22, 0, 0);
    setFileTimes(logPath, day15Ms);

    const res = rotateAndCleanupLogs({
      logsDir,
      nowMs: localMs(2026, 11, 16, 0, 0, 1),
      services: {
        'tunnel.log': { pidFile: '.tunnel.pid', expectedCmd: 'sleep', supportsSigusr1: false },
      },
    });

    assert.equal(res.rotated.length, 1);
    assert.equal(res.rotated[0].mode, 'copytruncate');
    assert.equal(fs.statSync(logPath).ino, origIno);
    assert.equal(fs.statSync(logPath).size, 0);
    assert.equal(fs.readFileSync(path.join(logsDir, 'tunnel.log_20261115'), 'utf8'), 'BEFORE_COPYTRUNCATE\n');
  } finally {
    if (child) child.kill('SIGKILL');
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});

test('6. Live Node daily_logger switches to newly created file upon SIGUSR1 rotation', async () => {
  const logsDir = makeTempLogsDir();
  const logPath = path.join(logsDir, 'backend.log');
  const loggerUrl = new URL('../backend/common/daily_logger.mjs', import.meta.url).href;
  let child = null;

  try {
    const childCode = `
      import fs from 'node:fs';
      import { initDailyFileLogger } from '${loggerUrl}';
      initDailyFileLogger({ logFilePath: ${JSON.stringify(logPath)} });
      console.log('NODE_BEFORE_MIDNIGHT');
      process.stdout.write('READY\\n');
      setInterval(() => {
        if (fs.existsSync(${JSON.stringify(path.join(logsDir, 'trigger_after'))})) {
          console.log('NODE_AFTER_MIDNIGHT');
          process.exit(0);
        }
      }, 40);
    `;

    child = spawn(process.execPath, ['--input-type=module', '-e', childCode], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, NODE_ENV: 'production' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    fs.writeFileSync(path.join(logsDir, '.backend.pid'), `${child.pid}\n`);

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Node child did not log before rotation')), 4000);
      const poll = setInterval(() => {
        if (fs.existsSync(logPath) && fs.readFileSync(logPath, 'utf8').includes('NODE_BEFORE_MIDNIGHT')) {
          clearTimeout(timer);
          clearInterval(poll);
          resolve();
        }
      }, 30);
    });

    setFileTimes(logPath, localMs(2026, 11, 15, 23, 59, 0));

    const res = rotateAndCleanupLogs({
      logsDir,
      nowMs: localMs(2026, 11, 16, 0, 0, 1),
      services: {
        'backend.log': { pidFile: '.backend.pid', expectedCmd: 'node', supportsSigusr1: true },
      },
    });
    assert.equal(res.rotated.length, 1);
    assert.equal(res.rotated[0].mode, 'rename');
    assert.equal(res.signaledPids.includes(child.pid), true);

    await new Promise((r) => setTimeout(r, 80));
    fs.writeFileSync(path.join(logsDir, 'trigger_after'), '1');

    const exitCode = await new Promise((resolve) => child.on('exit', resolve));
    assert.equal(exitCode, 0);

    const oldContent = fs.readFileSync(path.join(logsDir, 'backend.log_20261115'), 'utf8');
    const newContent = fs.readFileSync(logPath, 'utf8');
    assert.match(oldContent, /NODE_BEFORE_MIDNIGHT/);
    assert.doesNotMatch(oldContent, /NODE_AFTER_MIDNIGHT/);
    assert.match(newContent, /NODE_AFTER_MIDNIGHT/);
    assert.doesNotMatch(newContent, /NODE_BEFORE_MIDNIGHT/);
  } finally {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});

test('7. Live Python llm_filter_worker log reopener switches fd via SIGUSR1 without breaking sleep', async () => {
  const logsDir = makeTempLogsDir();
  const logPath = path.join(logsDir, 'llm_filter.log');
  const pyDir = path.join(PROJECT_ROOT, 'backend', 'python');
  let child = null;

  try {
    const pyCode = `
import os, sys, time
sys.path.insert(0, ${JSON.stringify(pyDir)})
from llm_filter_worker import init_log_reopener, logger
init_log_reopener(${JSON.stringify(logPath)})
logger.info("PY_BEFORE_MIDNIGHT")
for _ in range(80):
    if os.path.exists(${JSON.stringify(path.join(logsDir, 'py_trigger_after'))}):
        break
    time.sleep(0.05)
logger.info("PY_AFTER_MIDNIGHT")
`;

    child = spawn('python3', ['-c', pyCode], {
      cwd: PROJECT_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    fs.writeFileSync(path.join(logsDir, '.llm_filter.pid'), `${child.pid}\n`);

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Python child did not log before rotation')), 4000);
      const poll = setInterval(() => {
        if (fs.existsSync(logPath) && fs.readFileSync(logPath, 'utf8').includes('PY_BEFORE_MIDNIGHT')) {
          clearTimeout(timer);
          clearInterval(poll);
          resolve();
        }
      }, 30);
    });

    setFileTimes(logPath, localMs(2026, 11, 15, 23, 59, 0));

    const res = rotateAndCleanupLogs({
      logsDir,
      nowMs: localMs(2026, 11, 16, 0, 0, 1),
      services: {
        'llm_filter.log': { pidFile: '.llm_filter.pid', expectedCmd: 'python3', supportsSigusr1: true },
      },
    });
    assert.equal(res.rotated.length, 1);
    assert.equal(res.rotated[0].mode, 'rename');
    assert.equal(res.signaledPids.includes(child.pid), true);

    await new Promise((r) => setTimeout(r, 80));
    fs.writeFileSync(path.join(logsDir, 'py_trigger_after'), '1');

    const exitCode = await new Promise((resolve) => child.on('exit', resolve));
    assert.equal(exitCode, 0);

    const oldContent = fs.readFileSync(path.join(logsDir, 'llm_filter.log_20261115'), 'utf8');
    const newContent = fs.readFileSync(logPath, 'utf8');
    assert.match(oldContent, /PY_BEFORE_MIDNIGHT/);
    assert.doesNotMatch(oldContent, /PY_AFTER_MIDNIGHT/);
    assert.match(newContent, /PY_AFTER_MIDNIGHT/);
    assert.doesNotMatch(newContent, /PY_BEFORE_MIDNIGHT/);
  } finally {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});
