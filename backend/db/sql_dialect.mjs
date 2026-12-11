/**
 * SQLite -> PostgreSQL SQL 방언 변환 및 구문 분리 유틸리티
 */
const TABLES_WITH_SERIAL_ID = new Set([
  "trades",
  "bot_positions",
  "virtual_performance_logs",
  "ai_market_briefings",
  "stock_news",
  "ai_news_briefings",
  "ai_trade_decisions",
  "monthly_asset_snapshots",
  "order_intents",
  "risk_guard_logs",
  "overseas_dividends",
  "overseas_stock_purchases",
]);

/**
 * - 문자열 리터럴 내부 제외, 괄호 깊이 추적으로 중첩 식 안전 처리
 * - 추가로 `IFNULL(` 토큰도 PostgreSQL 표준 `COALESCE(`로 치환합니다.
 * - 직전 문자가 식별자/점(`[a-zA-Z0-9_.]`)인 경우(`FOO_MAX(` 등)는 함수명으로 오인하지 않도록 건너뜁니다.
 *
 * @param {string} sql - 변환할 SQL 문자열
 * @returns {string} PostgreSQL 호환 함수명으로 변환된 SQL 문자열
 */
function translateScalarMaxMinToPg(sql) {
  let out = '';
  let i = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;

  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" && !inDoubleQuote) {
      if (inSingleQuote && sql[i + 1] === "'") {
        out += "''";
        i += 2;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && !inSingleQuote) {
      if (inDoubleQuote && sql[i + 1] === '"') {
        out += '""';
        i += 2;
        continue;
      }
      inDoubleQuote = !inDoubleQuote;
      out += ch;
      i += 1;
      continue;
    }

    if (!inSingleQuote && !inDoubleQuote) {
      // SQL 주석(-- ... \n, /* ... */) 내부는 원형 보존
      if (ch === '-' && sql[i + 1] === '-') {
        const nl = sql.indexOf('\n', i + 2);
        const end = nl === -1 ? sql.length : nl + 1;
        out += sql.slice(i, end);
        i = end;
        continue;
      }
      if (ch === '/' && sql[i + 1] === '*') {
        const closeIdx = sql.indexOf('*/', i + 2);
        const end = closeIdx === -1 ? sql.length : closeIdx + 2;
        out += sql.slice(i, end);
        i = end;
        continue;
      }

      const prevCh = i > 0 ? sql[i - 1] : ' ';
      if (!/[a-zA-Z0-9_.]/.test(prevCh)) {
        const rest = sql.slice(i);
        const ifnullMatch = rest.match(/^IFNULL\s*\(/i);
        if (ifnullMatch) {
          out += 'COALESCE(';
          i += ifnullMatch[0].length;
          continue;
        }
        const fnMatch = rest.match(/^(MAX|MIN)\s*\(/i);
        if (fnMatch) {
          const fnName = fnMatch[1].toUpperCase();
          const openParenIdx = i + fnMatch[0].length - 1;
          let depth = 1;
          let j = openParenIdx + 1;
          let innerSingle = false;
          let innerDouble = false;
          let hasTopLevelComma = false;

          // [Antigravity-Comment] 괄호 depth === 1 수준에 콤마(,)가 존재하면 다중 인자 스칼라 함수, 없으면 단일 인자 집계 함수로 판별
          while (j < sql.length && depth > 0) {
            const c = sql[j];
            if (c === "'" && !innerDouble) {
              if (innerSingle && sql[j + 1] === "'") {
                j += 2;
                continue;
              }
              innerSingle = !innerSingle;
            } else if (c === '"' && !innerSingle) {
              if (innerDouble && sql[j + 1] === '"') {
                j += 2;
                continue;
              }
              innerDouble = !innerDouble;
            } else if (!innerSingle && !innerDouble) {
              if (c === '(') depth += 1;
              else if (c === ')') depth -= 1;
              else if (c === ',' && depth === 1) hasTopLevelComma = true;
            }
            j += 1;
          }

          if (depth === 0) {
            const innerSql = sql.slice(openParenIdx + 1, j - 1);
            // 중첩된 MAX(a, MIN(b, c)) 식까지 재귀적으로 변환
            const transformedInner = translateScalarMaxMinToPg(innerSql);
            if (hasTopLevelComma) {
              out += `${fnName === 'MAX' ? 'GREATEST' : 'LEAST'}(${transformedInner})`;
            } else {
              out += `${sql.slice(i, openParenIdx + 1)}${transformedInner})`;
            }
            i = j;
            continue;
          }
        }
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * [Antigravity-Comment]
 * SQLite 스타일 SQL 문장을 PostgreSQL 호환 문장으로 변환하는 메인 변환기입니다.
 * 1) `?` 플레이스홀더를 `$1, $2, $3...` 로 변환 (문자열 리터럴 및 SQL 주석 내부 `?`는 제외)
 * 2) `INSERT OR REPLACE INTO` 사용 시 즉시 예외를 던져 PG 런타임 오류 사전 차단
 * 3) `INSERT OR IGNORE INTO` -> `INSERT INTO ... ON CONFLICT DO NOTHING` 변환
 * 4) SQLite 스칼라 `MAX(a, b)/MIN(a, b)/IFNULL` -> PostgreSQL `GREATEST/LEAST/COALESCE` 변환
 *
 * @param {string} sql - 원본 SQLite 호환 SQL
 * @returns {string} PostgreSQL에서 실행 가능한 변환 SQL
 * @throws {Error} PostgreSQL에서 지원하지 않는 `INSERT OR REPLACE` 구문 감지 시
 */
export function translateSql(sql) {
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let out = '';
  let paramIdx = 1;

  for (let i = 0; i < sql.length; i++) {
    const char = sql[i];
    if (char === "'" && !inDoubleQuote) {
      if (inSingleQuote && sql[i + 1] === "'") {
        out += "''";
        i += 1;
      } else {
        inSingleQuote = !inSingleQuote;
        out += char;
      }
    } else if (char === '"' && !inSingleQuote) {
      if (inDoubleQuote && sql[i + 1] === '"') {
        out += '""';
        i += 1;
      } else {
        inDoubleQuote = !inDoubleQuote;
        out += char;
      }
    } else if (!inSingleQuote && !inDoubleQuote && char === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i + 2);
      const end = nl === -1 ? sql.length : nl + 1;
      out += sql.slice(i, end);
      i = end - 1;
    } else if (!inSingleQuote && !inDoubleQuote && char === '/' && sql[i + 1] === '*') {
      const closeIdx = sql.indexOf('*/', i + 2);
      const end = closeIdx === -1 ? sql.length : closeIdx + 2;
      out += sql.slice(i, end);
      i = end - 1;
    } else if (char === '?' && !inSingleQuote && !inDoubleQuote) {
      out += `$${paramIdx++}`;
    } else {
      out += char;
    }
  }

  // INSERT OR REPLACE INTO는 PostgreSQL 미지원(ON CONFLICT DO UPDATE 필요) — SQLite 통과 후 PG 런타임 장애 원천 차단
  if (/INSERT\s+OR\s+REPLACE\s+INTO\s+/i.test(out)) {
    throw new Error('[DB] PostgreSQL 호환성 위반: INSERT OR REPLACE 대신 INSERT ... ON CONFLICT DO UPDATE를 사용하세요.');
  }

  // INSERT OR IGNORE INTO tbl (cols) VALUES (...) -> INSERT INTO tbl (cols) VALUES (...) ON CONFLICT DO NOTHING
  const hadInsertOrIgnore = /INSERT\s+OR\s+IGNORE\s+INTO\s+/i.test(out);
  if (hadInsertOrIgnore) {
    out = out.replace(/INSERT\s+OR\s+IGNORE\s+INTO\s+/gi, 'INSERT INTO ');
    if (!/ON\s+CONFLICT/i.test(out)) {
      out = out.replace(/;?\s*$/, ' ON CONFLICT DO NOTHING');
    }
  }

  out = translateScalarMaxMinToPg(out);
  return out;
}

/**
 * [Antigravity-Comment]
 * 다중 SQL 스크립트(`exec()`) 실행 전, 문자열 리터럴('...', "...") 및 SQL 주석(-- ..., /* ... *\/) 내부의
 * 세미콜론을 훼손하지 않으면서 개별 SQL 문장 배열로 분리합니다.
 * @param {string} sql - 세미콜론으로 구분된 복합 SQL 문자열
 * @returns {string[]} 공백이 제거된 비어 있지 않은 개별 SQL 문장 목록
 */
export function splitSqlStatements(sql) {
  const stmts = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" && !inDouble) {
      cur += ch;
      if (inSingle && sql[i + 1] === "'") {
        cur += "'";
        i += 1;
      } else {
        inSingle = !inSingle;
      }
    } else if (ch === '"' && !inSingle) {
      cur += ch;
      if (inDouble && sql[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inDouble = !inDouble;
      }
    } else if (!inSingle && !inDouble && ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i + 2);
      const end = nl === -1 ? sql.length : nl + 1;
      cur += sql.slice(i, end);
      i = end - 1;
    } else if (!inSingle && !inDouble && ch === '/' && sql[i + 1] === '*') {
      const closeIdx = sql.indexOf('*/', i + 2);
      const end = closeIdx === -1 ? sql.length : closeIdx + 2;
      cur += sql.slice(i, end);
      i = end - 1;
    } else if (!inSingle && !inDouble && ch === ';') {
      const trimmed = cur.trim();
      if (trimmed) stmts.push(trimmed);
      cur = '';
    } else {
      cur += ch;
    }
  }
  const tail = cur.trim();
  if (tail) stmts.push(tail);
  return stmts;
}

/**
 * [Antigravity-Comment]
 * INSERT 문에서 대상 테이블을 추출하여 `TABLES_WITH_SERIAL_ID` 포함 여부 및 `RETURNING` 절 미존재 여부를 판별합니다.
 * @param {string} sql - 변환된 SQL 문장
 * @returns {boolean} `RETURNING id`를 자동 부착해야 하면 `true`
 */
export function shouldAppendReturningId(sql) {
  const match = sql.match(/INSERT\s+INTO\s+([a-zA-Z0-9_]+)/i);
  if (!match) return false;
  const tbl = match[1].toLowerCase();
  return TABLES_WITH_SERIAL_ID.has(tbl) && !/RETURNING\s+/i.test(sql);
}
