# 매수 신호 0건 조사와 수정 검토서

2026-12-15 작성 · 비교 기준 `b22cd60` (v0.0.26) · 검토 대상 `2ccc920` (v0.0.31)

**검토할 질문은 두 가지다.** 첫째, 실전과 가상이 같은 시장의 유효한 시세로 전략을 평가하고 그 결과를 정확히 기록하는가? 둘째, 시장 강도 필터가 실제로 수익성 있는 진입을 과도하게 막았다는 증거가 있는가? 두 질문을 따로 판정한다. 테스트 통과로 수익성까지 입증할 수는 없다.

**현재 결론** — 미국 거래일 2026-12-14의 v0.0.26 실전 봇 03·07·09에서 매수 신호가 없었다. PostgreSQL의 통계는 존재했고 SQLite 백업이 빠져 있었다. 시세 처리와 평가 표본 차이를 수정하고 조건별 계측을 추가했다. 필터를 완전히 해제해도 해당일 종가에서는 세 봇 모두 신호가 없었다. 장중 모든 기회를 복원할 수는 없다. **운영 매수 기준 40%를 유지했다.**

이 문서의 커밋은 v0.0.32다. 기능 검토와 과거 통계 조회에는 위의 고정 커밋과 각 행의 `algo_version`을 사용한다. 문서 작성 당시 실행 중인 서버는 v0.0.31이었다. 버전 변경 후 재기동하면 `qualifiedBots`가 새 버전의 가상 청산 표본만 사용하므로 버전 경계에서 선출 후보가 줄 수 있다.

## 1. 검토 순서와 판정 방식

1. 저장소 루트에서 아래 명령으로 커밋과 변경 파일을 확인한다. 운영 계정에 주문을 내거나 DB를 초기화할 필요가 없다.
2. §2의 각 항목을 **적합 / 부분 적합 / 부적합 / 검증 보류** 중 하나로 판정한다. 필수 동작이 재현되면 적합, 일부 경우에만 맞으면 부분 적합, 반례가 있으면 부적합, 입력이나 증거가 부족하면 검증 보류다.
3. §3의 집계와 §4의 시뮬레이션을 별도로 검증한다. 결과 보고에는 커밋, 파일·함수, 입력, 기대값, 관측값, 영향과 재현 명령을 남긴다. 테스트가 실패하면 기존 기대값이나 모의 데이터가 바뀐 이유도 확인한다.

```bash
git log --reverse --oneline b22cd60..2ccc920
git diff --stat b22cd60..2ccc920 -- backend frontend/src tests
git diff 291aea1..7fb2e18 -- tests
git diff 7fb2e18..2ccc920 -- backend/common/quant_algorithms.mjs
```

Node.js 22 환경과 설치한 의존성을 사용한다. 다음은 모의 주문과 메모리 SQLite를 쓰는 핵심 회귀 테스트다. 전체 검증은 `npm test`로 실행한다. 운영 정적 파일을 덮어쓰지 않도록 프런트엔드 검증 빌드는 임시 디렉터리로 보낸다.

```bash
TZ=Asia/Seoul USE_POSTGRES=false SQLITE_DB_PATH=:memory: AUTOSTOCK_TEST_MODE=1 node --test \
  tests/infra_llm_observability.test.mjs tests/trading_regression.test.mjs \
  tests/algorithm_boundaries.test.mjs tests/session_safety.test.mjs \
  tests/regression/botcheck_part3_real_trading.test.mjs tests/strategy_controls.test.mjs
npm --prefix frontend run build -- --outDir "$(mktemp -d)"
```

v0.0.31 작업 당시 전체 테스트 188건과 주문 보호 자체 검사 9건이 통과했다. 11개 전략별 모의 입력 1,000개씩을 v0.0.30과 대조했을 때 매수 여부·점수·사유가 일치했다. 이 11,000건 비교는 일회성 검사다. 다시 비교할 때는 **현재 HEAD 대신** `7fb2e18`과 `2ccc920`의 함수를 각각 불러와 같은 입력과 고정 시각으로 실행한다. 현재 함수에 계측 옵션만 켜고 끄는 테스트로는 두 버전 간 변경을 검증할 수 없다.

## 2. 변경별 검토 기준

### v0.0.27 · 30c24b4 · 통계 백업

- [pg_sync.mjs](backend/db/pg_sync.mjs)의 `BACKUP_TABLES_SPEC`, `syncPgToSqliteBackup`과 [스케줄러](backend/services/scheduler_service.mjs)의 5분 주기 호출을 확인한다. 운영 원본은 PostgreSQL, 로컬 SQLite는 주기적 백업이다.
- `strategy_signals`의 키는 거래일·버전·봇·모드·시장·사유다. 누적 횟수가 2에서 5로 변한 원본을 두 번 동기화했을 때 백업은 5여야 한다. 다른 사유와 모드의 행을 덮어쓰면 안 된다. v0.0.31의 `strategy_conditions`는 사유 대신 조건명을 쓴다.
- [백업 회귀 테스트](tests/infra_llm_observability.test.mjs)에서 ‘전략 신호 백업’을 확인한다. 운영 비교에는 완료된 거래일과 동일 버전을 쓴다. 현재 주기 지연과 실제 누락을 구분한다. 두 통계 테이블은 UPSERT 방식이며 원본 삭제까지 복제하지 않는다.

### v0.0.28 · 315980b · 미국 당일 일봉과 시세 누락

- [needsUsBarRefresh](backend/common/quote_safety.mjs), [getUsDailyCandles](backend/common/kiwoom_client.mjs), [getOrUpdateCandles와 buildEnrichedQuote](backend/services/market_service.mjs)를 순서대로 확인한다. 뉴욕 현지 거래일을 사용한다.
- 정규장 직전 전일 봉을 받은 뒤 개장 첫 평가에 다시 조회한다. 당일 봉이 늦으면 59초에는 캐시를 쓰고 60초 이후 첫 요청에서 재조회한다. 당일 실봉이 이미 DB에 있으면 외부 응답이 전일까지여도 보존한다. 전일 OHLC로 당일 시가·고가·저가를 꾸며내면 부적합이다.
- [미국 개장 회귀 테스트](tests/trading_regression.test.mjs)와 [전략 진입부](backend/common/quant_algorithms.mjs)의 누락 사유를 대조한다. 정규장 안팎과 필요한 가격 항목을 구분한다. 1분은 정상적인 전일 실봉 캐시 재조회 기준이다. 합성 봉과 외부 장애 경로는 별도로 확인한다.
- **미확정** — 과거 일별 합계에는 원천 응답과 평가 시각이 없다. 기존 누락 전부가 캐시 때문이었다거나 정규장 중 누락률이 얼마나 줄었는지는 이 자료만으로 판정할 수 없다.

### v0.0.29 · 291aea1 · 국내·미국 시장 강도 분리

- [computeMarketBreadth와 createMarketBreadthLookup](backend/common/quant_algorithms.mjs)를 확인한다. 시장별 유효 시세 중 현재가가 20일선 **이상**인 종목의 비율이다. 종목의 명시된 시장을 우선하고 없으면 코드로 판별한다. 표본이 시장별 5개 미만이면 `null`이며 해당 방어 조건은 건너뛴다.
- 국내 1/5, 미국 5/5인 경우와 반대 경우를 모두 시험한다. 정확히 40%면 시장 강도 차단이 없어야 한다. 40% 미만에서는 추세·돌파만 차단하고 회귀 전략은 면제한다. 가상 및 일봉 모의 투자금의 35% 미만 절반 조정은 별도 규칙이다.
- [실전](backend/services/scheduler/real_trading_track.mjs), [가상](backend/services/scheduler_service.mjs), [일봉 리플레이와 순차 검증](backend/common/virtual_engine.mjs)에서 평가 및 금액 결정에 선택한 종목의 시장을 쓰는지 확인한다. [경계 테스트](tests/algorithm_boundaries.test.mjs)와 [실전 혼합 후보 테스트](tests/regression/botcheck_part3_real_trading.test.mjs)가 근거다.

### v0.0.30 · 7fb2e18 · 매수 후보와 시장 강도 표본 통일

- [selectEntryQuotes와 freshQuote](backend/common/quote_safety.mjs)를 실전·가상 양쪽에서 매수 평가 직전에 호출한다. 매수 후보와 시장 강도는 같은 시세 집합에서 출발한다. 이후 보유·쿨다운·한도·제외 종목·위험 제한에 따라 최종 후보 수는 달라진다.
- 모의 시세·합성 봉·비정상 가격·시각 없음·미래·거래일 불일치·60초 초과는 제외한다. 정확히 60초는 허용한다. 제공된 시각을 모두 검사하므로 수신 시각만 새롭고 원천 시각이 오래됐으면 제외해야 한다. 원천 시각 자체가 없고 수신 시각만 유효한 경우는 통과할 수 있다.
- 미국 개장 후 10분 매수 유예를 공통 적용한다. 가상은 정규장 전용이다. 실전은 브로커 세션과 현지 시계가 일치하고 허용된 주문 방식이 있어야 한다. 시간외 온주, 소수점 마감, ATS 허용 설정을 각각 검사한다. 매수 필터가 기존 포지션의 청산 검사를 막으면 부적합이다.
- [세션 테스트](tests/session_safety.test.mjs)와 실전 혼합 후보 테스트에서 매도 처리 도중 만료한 시세도 시장 강도에서 빠지는지 확인한다. 기존 모의 시세에 거래 가능한 날짜·시각을 넣은 변경이 원래의 중복 주문·예산·슬롯 검사까지 무력화하지 않았는지 살핀다.
- **주의** — 공통 필터에서 제외된 시세는 전략 신호와 조건 통계에 들어오지 않는다. 통계가 비어 있다는 사실만으로 어느 세션 검사에서 탈락했는지는 알 수 없다.

### v0.0.31 · 2ccc920 · 11개 전략 조건별 계측

- [evaluatePureQuantAlgorithm](backend/common/quant_algorithms.mjs)의 `check`와 [signalBatch.evaluate 및 strategyStats](backend/common/strategy_controls.mjs)를 대조한다. 진입 판단에는 원래 비교값을 반환하고 계측에는 충족·탈락·자료 부족을 구분한다. 실전과 가상에서 같은 평가를 두 번 실행하거나 대표 신호와 조건 수를 합산하면 부적합이다.
- 같은 단계에서 거래량과 RSI가 동시에 미달하면 두 조건에 각각 탈락 1건이다. 앞 단계에서 반환하면 뒤 조건은 미평가다. 계측한 자료 부족은 `missing`에 기록하며 분모에 넣지 않는다. 일부 조기 반환은 기존 대표 사유에만 남는다. 모든 자료 누락이 세부 조건 행으로 변환된다고 가정하지 않는다.
- `evaluated = passed + failed`, `failure_pct = 100 × failed / evaluated`다. 평가 0회는 비율 미정으로 표시한다. [조건 테스트](tests/strategy_controls.test.mjs)에서 RSI 평가 2회·탈락 1회·누락 1회라면 50%다. 같은 배치를 다시 저장해도 누적치가 늘지 않아야 한다.
- [PostgreSQL](backend/db/schema_pg.mjs)과 [SQLite](backend/db/schema_sqlite.mjs) 스키마, 백업, [조회 API](backend/routes/router.mjs) `GET /api/performance/strategy-stats`, [전략 설정](frontend/src/components/settings/BotStrategyTunerSection.jsx) → [진입 조건별 탈락률](frontend/src/components/settings/EntryConditionStats.jsx)까지 확인한다. 인증된 화면에서 봇·거래일·버전·시장·모드를 바꿔 SQL 결과와 비교한다.
- **범위** — 조건 조회는 전체 테이블에 존재하는 최근 7개 서로 다른 거래일 키 기준이다. 시장별로 각각 7일을 보장하지 않는다. 대표 신호 조회는 최대 3,000행이다. 같은 버전·일자 안에서 설정값을 바꾸면 통계가 섞일 수 있다. 이전 버전의 미계측 조건은 소급 복원되지 않는다.

## 3. 원본 수치와 검산 SQL

아래 SELECT를 PostgreSQL 읽기 전용 연결과 SQLite 백업에서 각각 실행한다. `trade_day`는 시장 현지일의 YYYYMMDD 형식이다. 미국 거래일 12월 14일에는 한국시간 15일의 배포분도 포함될 수 있어 버전을 고정해야 한다.

```sql
SELECT trade_mode, bot_id, SUM(hits) AS hits,
       SUM(CASE WHEN reason='BUY' THEN hits ELSE 0 END) AS buys,
       SUM(CASE WHEN reason LIKE '%시장브레드스방어%' THEN hits ELSE 0 END) AS breadth_blocks,
       SUM(CASE WHEN reason LIKE '%시가·고가·저가 데이터 부족%' THEN hits ELSE 0 END) AS missing_ohlc,
       SUM(CASE WHEN reason='제외 종목' THEN hits ELSE 0 END) AS excluded
FROM strategy_signals
WHERE trade_day='20261214' AND market='US' AND algo_version='0.0.26'
GROUP BY trade_mode, bot_id ORDER BY trade_mode, bot_id;
```

| 실전 봇 | 기록 합계 | 제외 종목 | 시장 강도 차단 | 필수 가격 부족 | BUY |
|---|---:|---:|---:|---:|---:|
| 03 BB-RSI | 75,885 | 1,464 | 0 | 35,576 | 0 |
| 07 일목균형표 | 75,885 | 1,464 | 48,163 | 12,735 | 0 |
| 09 켈트너 | 75,885 | 1,464 | 48,163 | 0 | 0 |
| 합계 | 227,655 | 4,392 | 96,326 | 48,311 | 0 |

이 표에서는 제외 종목을 빼면 봇별 74,421회다. 03번의 47.8%는 35,576 ÷ 74,421이다. 가상 BUY는 06번 2회, 08번 3회였다. 모두 반복 평가 횟수다. 일반적으로 BUY 이후에도 시장 국면·AI·예산 등 추가 차단 행이 생길 수 있어 `SUM(hits)`를 고유 기회 수로 쓰면 안 된다. 주문 시도는 `order_intents`, 체결은 `trades`에서 별도 검증한다.

```sql
SELECT trade_day, algo_version, bot_id, trade_mode, market, condition_name,
       evaluated, passed, evaluated-passed AS failed, missing,
       100.0*(evaluated-passed)/NULLIF(evaluated,0) AS failure_pct
FROM strategy_conditions
WHERE algo_version='0.0.31' AND trade_day='20261215' AND market='KR'
ORDER BY bot_id, trade_mode, condition_name;
```

검사할 불변식은 `0 ≤ passed ≤ evaluated`와 `missing ≥ 0`이다. 행이 없을 때는 해당 날짜·버전의 실행 여부, 시장 개장 여부, 선행 차단, 마지막 백업 시각을 확인한다.

## 4. 시장 강도 기준 완화 실험

**실험에서만** 하한을 40%, 35%, 30%, 25%, 20%, 0%로 바꿨다. 0%는 진입 차단만 해제하며 35% 미만 투자금 절반 조정은 유지했다. 실전 선정 03·07·09번 중 03번은 진입 차단이 면제되는 대조군이다. 03번도 투자금 조정은 받는다.

- 2026-12-14까지 저장된 실제 일봉을 사용했다. 국내 17종목은 9월 28일, 미국 15종목은 9월 29일부터 각각 54거래일이다. 시작 전에 20봉 이상을 확보했다. 일목균형표는 53봉이 필요해 초반에 일부 종목이 빠진다. 전 종목이 53봉을 갖춘 최근 22거래일을 별도로 비교했다.
- [일봉 엔진](backend/common/virtual_engine.mjs)의 `_simulateWindow`를 사용했다. 봇마다 1천만 원으로 독립 실행하고 시장별로 합산했다. 전일 신호는 다음 시가에 진입하며, 매수·매도 각각 0.05% 슬리피지와 [원장 비용](backend/common/trade_ledger.mjs)을 적용했다. 국내 수수료 편도 0.015%와 매도세 0.18%, 미국 수수료 편도 0.25%다. 최대 7거래일 보유 규칙과 구간 말 강제 청산이 있다.
- 전체 444회는 시장별 전략 조합 17개 × 4구간(54일, 22일, 전·후반 각 11일) × 6기준에 실전 배정금 22일 비교 36회를 더한 수다. 장중 VWAP가 필요한 08·11번은 양 시장에서, 국내 수급이 필요한 02번은 미국에서 제외했다. 구간이 중첩되므로 444개 독립 표본으로 해석하지 않는다.

### 실전 선정 세 봇의 54거래일 합산

| 하한 | 국내 완료 거래 | 국내 순손익(원) | 미국 완료 거래 | 미국 순손익(원) |
|---|---:|---:|---:|---:|
| 40% | 6 | +70,250 | 4 | −127,661 |
| 35% | 6 | +70,250 | 4 | −127,661 |
| 30% | 6 | +70,250 | 5 | −138,956 |
| 25% | 6 | +70,250 | 5 | −138,956 |
| 20% | 9 | +46,208 | 6 | −265,701 |
| 0% | 9 | +46,208 | 7 | −235,463 |

**반대 증거도 확인한다.** 최근 22거래일의 미국 결과는 40%에서 2건 −158,605원, 0%에서 3건 −128,333원이었다. 07번 추가 1건으로 손실이 줄었다. 국내는 같은 비교에서 0건 0원에서 1건 −24,452원으로 바뀌었다. 기간에 따라 결론이 달라지므로 40%가 최적이라고 단정할 수 없다. 54일 결과와 적은 표본을 근거로 운영값을 유지했다.

**12월 14일 종가 재평가** — 미국 15종목 중 20일선 이상은 2개였다. 하한 0%에서도 03·07·09번 모두 BUY 0건이었다. 03번은 14종목이 RSI 조건 미달, 07번은 9종목이 음운에서 차단, 09번은 15종목 모두 직전 스퀴즈 미충족이었다. 일봉으로 장중 호가, 시세 지연, 실시간 AI 판단, 실제 잔고와 주문 가능성을 재현하지 못한다. 실전 계좌 손익 예측에 사용하지 않는다.

### 핵심 비교 재실행

아래 코드는 저장소 루트에서 v0.0.31 엔진과 로컬 SQLite 백업을 읽어 위 표의 54일·22일 결과를 다시 계산한다. 메모리에서만 평가 옵션을 추가한다. 40% 결과가 원본 엔진과 전 항목 일치하는지 비교한다. `scripts/validate_strategies.mjs`는 다른 설정을 비교하므로 이 실험의 대체 명령이 아니다.

```bash
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { VirtualPaperTradingEngine as Original } from './backend/common/virtual_engine.mjs';
import { isUsSymbol } from './backend/common/trade_ledger.mjs';

const db = new DatabaseSync('data/auto_stock_trade.db', {readOnly:true});
const base = pathToFileURL(process.cwd() + '/backend/common/');
const call = 'evaluatePureQuantAlgorithm(simBot, enriched, { marketBreadth: breadthFor(enriched) })';
const src = readFileSync(new URL('virtual_engine.mjs', base), 'utf8')
  .replace(/from '([.][^']+)'/g, (_, path) => "from '" + new URL(path, base) + "'");
assert.equal(src.split(call).length, 2, '엔진이 달라짐. 고정 커밋 확인 필요');
const modified = src.replace(call, call.replace('{ marketBreadth:', '{ breadthThreshold: simBot.threshold, marketBreadth:'));
const { VirtualPaperTradingEngine } = await import('data:text/javascript;base64,' + Buffer.from(modified).toString('base64'));
const control = new Original(() => db);
const experiment = new VirtualPaperTradingEngine(() => db);
const bots = db.prepare("SELECT * FROM bots WHERE substr(bot_id,1,6) IN ('bot_03','bot_07','bot_09') ORDER BY bot_id").all();
assert.equal(bots.length, 3);
const rows = db.prepare("SELECT symbol, candle_date AS date, open, high, low, close, volume FROM ohlcv_candles WHERE timeframe='1d' AND candle_date<='2026-12-14' ORDER BY symbol, candle_date").all();
for (const market of ['KR','US']) {
  const series = new Map();
  for (const {symbol: code, ...bar} of rows) {
    if (isUsSymbol(code) !== (market === 'US')) continue;
    assert(bar.volume > 0 && bar.low > 0 && bar.low <= Math.min(bar.open,bar.close) && bar.high >= Math.max(bar.open,bar.close));
    if (!series.has(code)) series.set(code, {stock:{code, name:code, market}, candles:[]});
    series.get(code).candles.push(bar);
  }
  assert.equal(series.size, market === 'KR' ? 17 : 15);
  const dates = Array.from(series.values())[0].candles.slice(-74).map(c => c.date);
  assert.equal(dates.length, 74);
  assert.equal(dates.at(-1), '2026-12-14');
  for (const {candles} of series.values()) assert.deepEqual(candles.slice(-74).map(c => c.date), dates);
  for (const days of [54,22]) for (const percent of [40,35,30,25,20,0]) {
    let count = 0, pnl = 0;
    for (const bot of bots) {
      const args = [series, days, 1, 10000000];
      const result = experiment._simulateWindow({...bot, threshold:percent/100}, ...args);
      if (percent === 40) assert.deepEqual(result, control._simulateWindow(bot, ...args));
      count += result.totalTrades;
      pnl += result.profitKrw;
    }
    console.log(market, days, percent, count, pnl);
  }
}
db.close();
JS
```

위 재실행은 로컬 DB에 현재 남아 있는 봇 설정과 봉을 읽는다. 당시 03·07·09번의 최소 거래대금은 각각 50억 원, 손절/익절은 순서대로 −2.5/+3.5%, −2.8/+6.5%, −2.5/+6.0%였다. 03번은 BB 20·2σ와 RSI 30, 국내 연속 하락 3봉, 07번은 9/26/52, 09번은 EMA 20과 ATR 1.2배였다. 07·09번은 국내 손실권 추세 이탈 0.8%였다. 데이터나 설정이 바뀌면 먼저 입력 차이를 기록한다.

최초 실험의 로컬 임시 경로는 `/tmp/ast-breadth-20261215/`다. 남아 있다면 `compare.mjs`, `runs.json`, `comparison.csv`, `last.mjs`를 참조한다. CSV의 SHA-256은 `c2bfe2e220b3b1cc5499104fca3d73ed7d2add860d85da586d15fc30374f3400`이다. 이 파일과 당시 DB 스냅샷은 Git에 포함하지 않았다. 입력이 없으면 과거 수치의 독립 재현은 검증 보류로 표시한다.

## 5. 문서 작성 시 재검증과 검토 양식

2026-12-15에 위 명령을 실행했다. 핵심 테스트 64건과 프런트엔드 임시 빌드가 통과했다. 빌드에서 500 kB 초과 번들 경고가 있었다. 두 SQL은 SQLite에서 실행됐고, 핵심 비교 24개 조합(2시장 × 2기간 × 6기준)의 거래 수와 순손익은 최초 실험과 일치했다. 이 결과는 검토자가 독립적으로 내릴 아래 판정과 구분한다.

| 항목 | 판정 | 코드·테스트 근거 | 관측값과 기대값 차이 | 영향 및 후속 조치 |
|---|---|---|---|---|
| 백업 누락 및 중복 | | | | |
| 개장 시 일봉 갱신 | | | | |
| 시장별 강도와 표본 | | | | |
| 실전·가상 후보와 청산 분리 | | | | |
| 조건 통계와 원래 매수 판단 보존 | | | | |
| 실험 재현 및 결론의 한계 | | | | |

후속 검토에서 우선 확인할 점은 거래 가능 표본이 5개 미만일 때의 방어 생략 빈도, 선행 필터 제외 건수의 관측 가능성, 동일 버전 중 설정 변경으로 인한 통계 혼합이다. RSI·일목균형표·켈트너의 임계값 완화와 자동 선출 방식 변경은 이번 작업 범위에 포함되지 않았다.
