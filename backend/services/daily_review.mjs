import { reviewExit } from './intraday_review.mjs';
import { marketDate } from '../common/quote_safety.mjs';
import { isUsSymbol, calculateOrderBuyFee, calculateOrderSellCosts } from '../common/trade_ledger.mjs';
import { APP_VERSION } from '../config/version.mjs';

const DAY = 86400000;
const isoDay = ms => new Date(ms).toISOString().slice(0, 10);
const beforeEntry = new Set(['재진입 대기', '일일 진입 한도', '당일 연속 손실', '시장 매수 중지', '시장별 보유 한도', '제외 종목']);
const afterEntry = new Set(['시장 국면 차단', 'AI 매도 의견', '시간외 유동성 차단', '주문 예산 부족']);
const unresolved = new Set(['PENDING', 'TIMEOUT_UNKNOWN', 'LEDGER_SYNC_FAILED']);
const pct = (num, den) => den ? Math.round(1000000 * num / den) / 10000 : null;

function emptyCosts() {
  return { closed: 0, pnl: 0, grossPnl: 0, costs: 0, estimatedCosts: 0, costLosses: 0, missingCosts: 0 };
}

function addClose(summary, trade) {
  summary.closed++;
  const net = Number(trade.profit_krw);
  summary.pnl += net;
  if (trade.fee_and_tax == null || trade.buy_amount == null || trade.sell_amount == null || trade.profit_krw == null) {
    summary.missingCosts++;
    return;
  }
  const gross = Number(trade.sell_amount) - Number(trade.buy_amount);
  summary.grossPnl += gross;
  summary.costs += Number(trade.fee_and_tax);
  // 과거 원장과 별도로 현재 요율을 청산 건별로 적용한다.
  summary.estimatedCosts += calculateOrderBuyFee(trade.buy_amount, trade.stock_code)
    + calculateOrderSellCosts(trade.sell_amount, trade.stock_code).totalSellCosts;
  if (gross > 0 && net < 0 && gross < Number(trade.fee_and_tax)) summary.costLosses++;
}

function finishCosts(summary) {
  summary.pnl = Math.round(summary.pnl);
  summary.grossPnl = Math.round(summary.grossPnl);
  summary.costs = Math.round(summary.costs);
}

function emptyMarket(market) {
  return { market, evaluated: 0, signals: 0, postBlocked: 0, excluded: 0, reasons: [], conditions: [],
    versions: [], evaluatedByVersion: {}, buys: 0, ...emptyCosts(), wins: 0, attempts: 0, failedOrders: 0, pending: 0,
    priorEvaluated: 0, priorSignals: 0, status: 'unknown', notes: [] };
}

// 같은 평가의 BUY와 후속 차단을 중복 집계하지 않는다. 조건 통계는 별도 분모다.
function addSignal(m, row, today) {
  const n = Number(row.hits);
  const before = beforeEntry.has(row.reason);
  const after = afterEntry.has(row.reason);
  if (!today) {
    if (!before && !after) m.priorEvaluated += n;
    if (row.reason === 'BUY') m.priorSignals += n;
    return;
  }
  if (before) m.excluded += n;
  else if (after) m.postBlocked += n;
  else {
    m.evaluated += n;
    const counts = m.evaluatedByVersion;
    counts[row.algo_version] = (counts[row.algo_version] || 0) + n;
  }
  if (row.reason === 'BUY') m.signals += n;
  else m.reasons.push({ name: row.reason, count: n, version: row.algo_version });
  if (!m.versions.includes(row.algo_version)) m.versions.push(row.algo_version);
}

// 구버전의 일별 누계에는 조건별 장 구분이 없어 시간외 사유 횟수를 역으로 빼지 않는다.
function assessMissing(m, flag) {
  const compare = (a, b) => a.localeCompare(b, 'en', { numeric: true });
  const latest = [...m.versions].sort(compare).at(-1);
  const significant = (n, total) => n >= 5 && n >= total * 0.2;
  const action = 'market_service.mjs와 quant_algorithms.mjs에서 거래일·캐시·원천 지표 누락을 재현해라. 시간외 대기와 해당 시장 미지원 지표는 별도로 판정해라.';
  for (const version of m.versions) {
    const conditions = m.conditions.filter(c => c.version === version && c.missing);
    const reasons = m.reasons.filter(r => r.version === version);
    const missingBars = reasons.filter(r => /시가|고가|저가/.test(r.name) && r.name.includes('데이터 부족') &&
      !r.name.includes('정규장 외')).reduce((sum, r) => sum + r.count, 0);
    const evaluated = m.evaluatedByVersion[version] || 0;
    const candidates = [];
    for (const c of conditions) {
      const total = c.evaluated + c.missing;
      if (!significant(c.missing, total)) continue;
      const detail = `v${version} · ${c.name} ${c.missing}/${total}회`;
      if (m.market === 'US' && c.name.startsWith('시간외 일봉 대기 · ')) {
        m.notes.push(detail);
      } else if (m.market === 'US' && c.name === '외인·기관 수급 자료') {
        m.notes.push('미국 미지원 · ' + detail);
      } else if (m.market === 'US' && compare(version, '0.0.33') <= 0 &&
                 ['최소 거래대금', '시가 자료', '고가 자료', '저가 자료'].includes(c.name)) {
        flag('세션 미기록 · 정규장 누락 여부 확인 필요 · ' + detail);
      } else {
        candidates.push(detail);
      }
    }
    if (significant(missingBars, evaluated)) candidates.push(`v${version} · 필수 가격 ${missingBars}/${evaluated}회`);
    if (!candidates.length) continue;
    const detail = candidates.join(', ');
    if (version === latest) flag('자료 부족 · ' + detail, action);
    else flag('이전 버전 자료 부족 · ' + detail);
  }
}

function assess(m, issues, bot, mode) {
  m.reasons.sort((a, b) => b.count - a.count);
  m.conditions.sort((a, b) => (b.failurePct ?? -1) - (a.failurePct ?? -1) || b.evaluated - a.evaluated);
  m.signalPct = pct(m.signals, m.evaluated);
  m.priorPct = pct(m.priorSignals, m.priorEvaluated);
  finishCosts(m);
  m.status = m.evaluated || m.closed || m.buys ? 'ok' : 'unknown';
  const flag = (text, action) => {
    m.notes.push(text);
    if (action) {
      m.status = 'alert';
      issues.push({ bot: bot.bot_id, mode, market: m.market, text, action });
    } else if (m.status !== 'alert') m.status = 'watch';
  };
  if (m.pending) flag(`미확정 또는 원장 동기화 대기 주문 ${m.pending}건`,
    'order_intents와 체결 원장을 읽기 전용으로 대조하고 대사 누락 및 중복 주문 방지를 검증해라.');
  if (m.failedOrders) flag(`실패·거절 주문 ${m.failedOrders}건`,
    '주문 실패를 잔고·거래시간·브로커 오류로 구분하고 protected_order_gateway.mjs와 주문 수량 산식을 점검해라.');
  const invalid = m.conditions.some(c => c.passed < 0 || c.failed < 0 || c.missing < 0);
  if (invalid || m.postBlocked > m.signals || m.signals > m.evaluated) {
    flag('신호 또는 조건 집계 불일치', 'strategy_controls.mjs의 배치 집계와 DB 중복 반영 여부를 검증해라.');
  }
  assessMissing(m, flag);
  if (m.evaluated >= 100 && !m.signals) {
    const leading = m.conditions.find(c => c.evaluated >= 100 && c.failurePct >= 95);
    flag(leading ? `${leading.name} 탈락률 ${leading.failurePct}% · BUY 없음` : `평가 ${m.evaluated}회 중 BUY 없음`);
  }
  if (m.evaluated >= 100 && m.priorEvaluated >= 100 && m.priorSignals >= 10 &&
      m.signals * m.priorEvaluated * 5 <= m.priorSignals * m.evaluated) {
    flag(`이전 7일 대비 신호율 80% 이상 감소 · ${m.priorPct}% → ${m.signalPct}%`);
  }
  if (m.signals && m.signals === m.postBlocked) flag('매수 신호 전부 후속 필터에서 차단');
  else if (m.signals > m.postBlocked && !m.buys && !m.attempts) {
    flag(mode === 'REAL' ? '매수 신호 이후 주문 기록 없음 · 예산·우선순위 확인' : '신호 이후 가상 매수 없음 · 후보 순위·예산 확인');
  }
  if (m.missingCosts) flag(`비용 분석 자료 누락 ${m.missingCosts}건`);
  else if (m.grossPnl > 0 && m.pnl < 0 && m.costs > m.grossPnl) flag('거래비용 차감 후 손실 전환');
  if (m.closed >= 3 && !m.wins && m.pnl < 0) flag(`청산 ${m.closed}건 수익 없음`);
  if (m.status === 'unknown') m.notes.push(m.excluded ? '전략 평가 전 제외' : '평가 기록 없음 · 휴장 또는 자료 미수집 가능');
  if (m.status === 'ok') m.notes.push(m.evaluated < 100 ? '이상 징후 없음 · 표본 적음' : '이상 징후 없음');
}

function repairPrompt(report) {
  if (!report.issues.length) return '';
  const evidence = report.issues.map(({bot, mode, market, text, action}) => {
    const row = report.rows.find(r => r.id === bot && r.mode === mode);
    const m = row.markets.find(r => r.market === market);
    return `- ${mode} / ${market} / ${bot} · ${text} (평가 ${m.evaluated}회, BUY ${m.signals}회, 관측 버전 ${m.versions.join(', ') || '미상'})\n  ${action}`;
  }).join('\n');
  return `autoStockTrader의 ${report.day} 시장 현지일 일별 점검 결과를 검증하고 재현되는 결함만 수정해줘.
보고서 생성 버전 v${report.version}. fix.md와 AGENTS.md를 확인하고 아래 관측값을 strategy_signals, strategy_conditions, trades, order_intents와 대조해줘.
${evidence}

버전별로 분리해 최신 코드에서 이미 해결된 항목을 제외해줘. 반복 평가와 실제 주문을 구분하고 정상적인 방어·휴장·표본 부족이면 변경하지 말고 근거를 알려줘.
운영 DB와 실전 설정은 읽기 전용으로 유지하고 주문·재주문, 위험 제한 해제, 임계값 자동 완화는 하지 마.
결함별 회귀 테스트를 추가하고 npm test를 실행한 뒤 원인, 변경 파일, 검증 결과와 남은 위험을 정리해줘. `;
}

// 진입 시 저장한 알고리즘 버전별로 청산분을 비교한다. 매수 원금 합계가 수익률 분모다.
function versionPerformance(db, cutoff, through) {
  const start = isoDay(cutoff - 30 * DAY).replaceAll('-', '');
  const rows = db.prepare(`SELECT bot_id,trade_mode,stock_code,algo_version,sell_date,profit_krw,buy_amount
    FROM trades WHERE status='CLOSED' AND sell_date>=? AND sell_date<? AND profit_krw IS NOT NULL
    AND buy_amount>0 ORDER BY bot_id,trade_mode,sell_date`)
    .all(new Date(cutoff-31*DAY).toISOString(), new Date(cutoff).toISOString());
  const groups = new Map();
  for (const t of rows) {
    const market = isUsSymbol(t.stock_code) ? 'US' : 'KR';
    const ms = Date.parse(t.sell_date);
    if (!Number.isFinite(ms)) continue;
    const date = marketDate(market, ms);
    if (date < start || date > through) continue;
    const version = t.algo_version || '미상';
    const key = [t.bot_id,t.trade_mode,market,version].join('/');
    const g = groups.get(key) ?? {bot:t.bot_id,mode:t.trade_mode,market,version,closed:0,wins:0,pnl:0,principal:0};
    g.closed++;
    if (Number(t.profit_krw)>0) g.wins++;
    g.pnl += Number(t.profit_krw);
    g.principal += Number(t.buy_amount);
    groups.set(key,g);
  }
  return [...groups.values()].map(g => ({...g,returnPct:pct(g.pnl,g.principal),pnl:Math.round(g.pnl)}));
}

export function buildDailyReview(db, date, nowMs) {
  // 한국 09:00은 UTC 00:00이다. 집계 키는 각 시장의 전날 현지 날짜다.
  const cutoff = Date.parse(date + 'T00:00:00Z');
  const day = isoDay(cutoff - DAY);
  const key = day.replaceAll('-', '');
  const prior = isoDay(cutoff - 8 * DAY).replaceAll('-', '');
  const report = { date, day, version: APP_VERSION, generatedAt: new Date(nowMs).toISOString(), rows: [], issues: [] };
  report.versionPerformance = versionPerformance(db, cutoff, key);
  report.exitReview = [];
  report.costSummary = { REAL: emptyCosts(), VIRTUAL: emptyCosts() };
  const bots = db.prepare('SELECT bot_id,name,strategy_type,is_real_selected,is_real_running,is_virtual_running FROM bots ORDER BY bot_id').all();
  const groups = new Map();
  function group(id, mode, market) {
    const k = [id, mode, market].join('/');
    if (!groups.has(k)) groups.set(k, emptyMarket(market));
    return groups.get(k);
  }
  for (const r of db.prepare('SELECT * FROM strategy_signals WHERE trade_day BETWEEN ? AND ?').all(prior, key)) {
    addSignal(group(r.bot_id, r.trade_mode, r.market), r, r.trade_day === key);
  }
  for (const r of db.prepare('SELECT * FROM strategy_conditions WHERE trade_day=?').all(key)) {
    const evaluated = Number(r.evaluated), passed = Number(r.passed);
    const market = group(r.bot_id, r.trade_mode, r.market);
    market.conditions.push({ name: r.condition_name, version: r.algo_version, evaluated, passed,
      failed: evaluated - passed, missing: Number(r.missing), failurePct: pct(evaluated - passed, evaluated) });
    if (!market.versions.includes(r.algo_version)) market.versions.push(r.algo_version);
  }
  // 국내 자정부터 미국 장 종료까지를 포함한 범위를 읽은 후 시장 현지일로 다시 거른다.
  const from = new Date(cutoff - 2 * DAY).toISOString();
  const until = new Date(cutoff).toISOString();
  function inDay(value, market) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) && ms < cutoff && marketDate(market, ms) === key;
  }
  const entries = new Set();
  const trades = db.prepare(`SELECT id,bot_id,trade_mode,stock_code,buy_order_no,buy_date,sell_date,sell_price,sell_qty,sell_reason,buy_amount,sell_amount,fee_and_tax,profit_krw,status
    FROM trades WHERE (buy_date>=? AND buy_date<?) OR (sell_date>=? AND sell_date<?)`).all(from, until, from, until);
  for (const t of trades) {
    const market = isUsSymbol(t.stock_code) ? 'US' : 'KR';
    const m = group(t.bot_id, t.trade_mode, market);
    const entry = [t.trade_mode,t.bot_id,t.stock_code,t.buy_order_no || t.buy_date].join('/');
    if (inDay(t.buy_date, market) && !entries.has(entry)) {
      entries.add(entry);
      m.buys++;
    }
    if (t.status === 'CLOSED' && inDay(t.sell_date, market)) {
      addClose(m, t);
      if (t.sell_price > 0 && t.profit_krw != null) report.exitReview.push(reviewExit(db,t,market,cutoff));
      const total = report.costSummary[t.trade_mode];
      if (total) addClose(total, t);
      if (Number(t.profit_krw) > 0) m.wins++;
    }
  }
  Object.values(report.costSummary).forEach(finishCosts);
  const orders = db.prepare(`SELECT bot_id,market,side,status,created_at FROM order_intents
    WHERE created_at>=? AND created_at<?`).all(from, until);
  for (const o of orders) {
    if (!inDay(o.created_at, o.market)) continue;
    const m = group(o.bot_id, 'REAL', o.market);
    if (o.side === 'BUY') m.attempts++;
    if (unresolved.has(o.status)) m.pending++;
    if (['FAILED','REJECTED'].includes(o.status)) m.failedOrders++;
  }
  for (const mode of ['REAL','VIRTUAL']) {
    for (const bot of bots) {
      const markets = ['KR','US'].map(m => group(bot.bot_id, mode, m));
      const selected = Boolean(Number(bot.is_real_selected));
      const running = Boolean(Number(mode === 'REAL' ? bot.is_real_running : bot.is_virtual_running));
      // 월요일 08:30 교체 시 전일 실전 활동이 있던 봇도 보존한다.
      if (mode === 'REAL' && !selected && !running && !markets.some(m =>
        m.versions.length || m.buys || m.closed || m.pending || m.attempts || m.failedOrders)) continue;
      for (const market of markets) assess(market, report.issues, bot, mode);
      report.rows.push({ id: bot.bot_id, name: bot.name, strategy: bot.strategy_type, mode, selected, running, markets });
    }
  }
  report.prompt = repairPrompt(report);
  return report;
}

export function runDailyReview(db, nowMs = Date.now()) {
  const due = isoDay(nowMs);
  const last = db.prepare('SELECT MAX(review_date) AS d FROM daily_bot_reviews').get()?.d;
  if (last >= due) return last;
  if (!last && marketDate('KR', nowMs) !== due.replaceAll('-', '')) return;
  // 누락일은 한 번에 하루씩 복구한다. 병렬 기동 시에도 먼저 저장한 보고서를 유지한다.
  const date = last ? isoDay(Date.parse(last + 'T00:00:00Z') + DAY) : due;
  const report = buildDailyReview(db, date, nowMs);
  db.prepare('INSERT INTO daily_bot_reviews(review_date,generated_at,report_json) VALUES (?,?,?) ON CONFLICT(review_date) DO NOTHING')
    .run(date, report.generatedAt, JSON.stringify(report));
  return date;
}

export function readDailyReview(db, date) {
  const dates = db.prepare('SELECT review_date FROM daily_bot_reviews ORDER BY review_date DESC').all().map(r => r.review_date);
  const row = dates.length && db.prepare('SELECT report_json FROM daily_bot_reviews WHERE review_date=?').get(date || dates[0]);
  return { dates, report: row ? JSON.parse(row.report_json) : null };
}
