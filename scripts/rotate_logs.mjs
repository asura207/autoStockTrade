#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RETENTION_DAYS, rotateAndCleanupLogs } from '../backend/common/log_rotator.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  let logsDir = path.join(PROJECT_ROOT, 'logs');
  let retentionDays = DEFAULT_RETENTION_DAYS;
  let verbose = false;

  for (const arg of argv) {
    if (arg.startsWith('--logs-dir=')) {
      logsDir = path.resolve(arg.slice('--logs-dir='.length));
    } else if (arg.startsWith('--retention-days=')) {
      const parsed = Number.parseInt(arg.slice('--retention-days='.length), 10);
      if (Number.isInteger(parsed) && parsed > 0) retentionDays = parsed;
    } else if (arg === '--verbose' || arg === '-v') {
      verbose = true;
    }
  }
  return { logsDir, retentionDays, verbose };
}

const { logsDir, retentionDays, verbose } = parseArgs(process.argv.slice(2));
const result = rotateAndCleanupLogs({ logsDir, retentionDays });

if (verbose || result.rotated.length > 0 || result.deleted.length > 0) {
  console.log(
    `[LogRotator] date=${result.todayStr} rotated=${result.rotated.length} deleted=${result.deleted.length}`
  );
}
