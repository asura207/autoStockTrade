# 📜 autoStockTrader 버전별 변경 이력 (Version History)

이 문서는 **autoStockTrader** 프로젝트의 릴리즈별 수정 내역과 개발 히스토리를 기록하는 공식 체인지로그(Changelog)입니다.

---

## 📌 버전 관리 정책 (Version Policy)

1. **시작 버전**: `v0.0.1`부터 시작되었습니다.
2. **버전 증가 규칙**: **Git 커밋 1건당 패치(Patch) 버전을 1씩 순차 증가**시킵니다.
   - 예: `0.0.1` ➡️ `0.0.2` ➡️ `0.0.3` ➡️ ... ➡️ `0.0.X`
3. **규칙 유지 원칙**: 사용자의 별도 지침이나 명시적 변경 요청이 없는 한 **`0.0.숫자` 증가 형태를 지속적으로 유지**합니다.
4. **웹 대시보드 실시간 확인**: 
   - 웹 대시보드 상단 사이드바 브랜드 헤더 (`Kiwoom ⨉ Toss v0.0.X`)
   - 대시보드 메인 최하단 푸터 (`v0.0.X`)
   - 사이드바 시스템 상태 푸터 (`v0.0.X`)
   - 환경설정(Settings) 패널 ➡️ `시스템 버전 및 릴리즈 정보`
   - 백엔드 REST API: `GET /api/health` 응답의 `version` 필드

---

## 🚀 버전별 상세 변경 내역 (Changelog)

### [0.0.55] - 2026-12-23
- `kr_real_trading_enabled` 설정(운영 기본값 `'false'`)을 추가해 국내 주식은 시세·지표·AI 분석만 유지하고, 별도 활성화 전까지 실전 자동매수 및 AI 실전 매수는 미국장만 집행하도록 분리했다.
- 매주 월요일 08:30 주간 자동 로테이션(`rotateWeeklyTopBotsByFamily`) 시 실계좌 통합 예수금/자산 기준(20만원 미만 1개, 20만~150만원 미만 2개, 150만원 이상 3개)으로 실전 배정 봇 개수를 자동 산출·선출하도록 개선했다.

### [0.0.54] - 2026-12-23
- 토스증권 계좌·주문 API에서 `403 ip-not-allowed`(허용 IP 차단), 인증/권한 오류, 정기점검, 5xx·부분 장애가 발생하면 캐시된 토큰이 남아 있더라도 `/api/health`의 `tossHealth` 상태에 즉시 반영하고 정상 응답 시 자동 복구하도록 개선했다.
- 대시보드 상단 `토스 시세/매매(US)` 상태 배지에 `IP차단`·`인증오류`·`API오류`(빨간색), `점검중`(노란색) 표시와 상세 오류 툴팁을 추가했다.

### [0.0.53] - 2026-12-22
- 실계좌 대사 및 잔고 동기화 시 이미 원장 일치 또는 브로커 미보유가 확인된 `LEDGER_SYNC_FAILED` 매수 인텐트 잠금을 해소해 영구 매수 차단을 방지했다. (브로커 보유·로컬 미등록 건은 복원 전까지 차단 유지)
- 청산 시각이 분 말미(`:53`~`:59`)일 때 5·15·30분 관측 가격과 BOT 08 0.6% 대안 평가가 누락되던 경계 버그를 수정했다.
- `/api/system/settings` 허용 키·검증에 `guard_virtual_unique`·`guard_virtual_symbol_krw`를 추가하고, `getGuardSettings` 정수 보정, PG→SQLite `intraday_minutes` 백업 한도 상향(50,000행), 가상 원금 한도 초과 시 차순위 후보 탐색, `summarizeExposure`의 `ALL` 모드 대응을 반영했다.

### [0.0.52] - 2026-12-21
- 주간 거래 점검 요청 시 운영 버전과 적용 시점을 직접 확인하고 개선 전후 성과, 주문 정합성, 장중 시세 및 전략별 위험을 비교하도록 AGENTS.md에 기록했다. 매매 로직 변경은 없다.

### [0.0.51] - 2026-12-21
- 정규장 시세로 분별 OHLC·누적 거래량·VWAP과 청산 지표를 수집한다. 원시 분봉과 비교용 청산 정보는 30일간 보관한다.
- 일별 점검에서 청산 5·15·30분 뒤 관측 가격과 최근 30일 진입 버전별 성과를 표시한다. BOT 08 가상 VWAP 청산은 0.6% 대안과 최대 30분까지 비교하며 실제 주문 조건은 0.5%로 유지한다.

### [0.0.50] - 2026-12-21
- 실전 매수 시 다른 봇의 동일 종목 미확정 주문과 원장 동기화 실패를 확인한다. 매도는 기존 담당 봇 기준을 유지한다.
- 가상 자동·AI 매수는 기본적으로 이미 보유 중인 종목을 건너뛴다. 방화벽 설정에서 중복 차단과 가상 수동 매수까지 포함하는 종목별 합산 원금 한도(기본 0원, 제한 없음)를 조정할 수 있다.
- 실전과 가상 보유 화면에서 전체 보유 원금 대비 종목별 비중과 중복 보유 봇을 표시한다.

### [0.0.49] - 2026-12-21
- BOT 06 미국 실전·가상 자동매수에 같은 종목 청산 후 최소 30분 대기를 적용한다. 매수일과 무관하게 청산 시각을 기준으로 판정하며 기존 손절 대기는 단축하지 않는다. 전략 설정에서 시장별 0~1440분으로 조정할 수 있다.
- 모의투자 재진입 대기 조회에서 평가 시각 이후의 청산을 제외한다.

### [0.0.48] - 2026-12-21
- 부분 매도 시 청산분에 배분한 매수 수수료를 원래 수수료에서 차감해 포지션과 보유 원장에 같은 잔액을 기록한다.
- 일별 점검에서 실전·가상 및 봇·시장별 청산 손익, 원장 비용, 현행 요율 추정 비용과 비용 차감 후 손실 전환 건수를 비교한다.

### [0.0.47] - 2026-12-21
- 실전 주문이 60초를 넘겨도 접수 대기 또는 체결 미확정 상태라면 동일 봇·종목·방향의 재주문을 차단한다. 기동 대사 유예 중 중복 차단, 조회 장애 후 취소 확정, 미국 소수점 지연 체결의 반복 동기화와 원장 일치 여부를 회귀 테스트한다.

### [0.0.46] - 2026-12-19
- 해외 주식 배당 상단 요약 카드(상세 이력 4카드·티커별 회수율 5카드)의 금액 표기를 선택한 통화 기준으로 통일했다. 달러(USD) 선택 시 달러만, 원화(KRW) 선택 시 원화만 표시하며 반대 통화 병기를 제거했다.

### [0.0.45] - 2026-12-19
- 해외 주식 배당 티커별 회수율 현황의 다섯 번째 요약 카드(`전체 누적 월평균 배당금`)를 `올해 누적 배당금` 카드로 교체했다.
- 티커별 배당 요약 API가 KST 기준 올해 세전·세후 누적 배당금을 원화·달러 기준으로 함께 반환하며 검색 필터에 맞춰 집계한다.

### [0.0.44] - 2026-12-19
- 해외 주식 배당 화면 상단에 `전체 스크린샷` 버튼을 추가했다. 헤더, 요약 지표 카드, 월별 배당금 추이 그래프와 현재 탭의 전체 테이블을 스크롤 잘림 없이 고해상도 PNG 파일로 저장한다.
- 좁은 화면의 가로 스크롤 테이블과 `<select>`/`<input>` 선택 상태를 보존하고, 외부 웹폰트 접근 불가 시 시스템 폰트로 자동 폴백하며 캔버스 크기 한계에 맞춰 배율을 안전 조정한다.

### [0.0.43] - 2026-12-18
- 인증·스케줄러 테스트가 실행할 때마다 임시 비밀번호를 생성하도록 변경했다. 과거 테스트와 일치한 운영 초기 설정값을 교체하고 기존 DB 로그인 정보는 유지했다.
- 신규 설치에서 공통 입장 코드를 제거했다. 설치 마법사는 개인 코드를 필수로 검증하고 scrypt 해시만 저장한다.
- Linux와 Windows 설치기는 PostgreSQL 비밀번호를 난수로 생성한다. 직접 구성하는 경우 Compose와 PostgreSQL 설정 스크립트에서 비밀번호 누락을 차단한다.

### [0.0.42] - 2026-12-17
- PostgreSQL 워커의 완료 신호와 응답에 요청 번호를 대조한다. 이전 요청의 지연 신호로 잘못된 조회 결과를 반환하지 않도록 수정했다.
- 입장 코드 조회 실패 시 기본값 인증을 차단하고 로그인 시도 횟수를 차감하지 않고 503을 반환한다. 실전 주문 전 입장 코드 확인이 불가능할 때도 주문을 보류한다.
- 가상 전용 모드에서 실전 봇의 대기 문구를 갱신하는 함수의 누락된 import를 복원했다.

### [0.0.41] - 2026-12-17
- Codex와 Antigravity CLI의 일별 리포트와 추가 답변을 주식 전문가가 초보 개인 투자자에게 친절하게 설명하는 해요체로 작성한다. 핵심 수치와 전문 용어의 의미를 풀어 설명하고, 확인된 사실과 추가 점검이 필요한 부분을 구분한다.

### [0.0.40] - 2026-12-17
- 오전 9시 일별 점검을 저장한 후 Codex 분석을 자동으로 실행한다. 기동 시 당일 누락분을 확인하고 완료한 보고서는 유지한다. 실패 시 시작 시각 기준 5분 후 한 번 더 시도한다.
- Codex 및 Antigravity CLI 리포트 아래에서 추가 질문을 보낼 수 있다. 리포트와 최근 6개 문답을 참조하며, 날짜·도구·리포트 생성 시각별로 문답을 저장하고 백업한다.

### [0.0.39] - 2026-12-17
- 토스 주문 응답과 상태 조회의 execution.filledQuantity 및 execution.averageFilledPrice를 읽는다. 실제 체결 수량이 없을 때 주문 수량으로 대체하지 않는다.
- 미확정 실전 매수가 브로커 조회에서 체결로 확정되면 최초 상태 전환 시에만 알림을 요청한다. 미국 지연 체결가는 달러로 표시하고 동시 대사가 이미 확정한 상태를 덮어쓰지 않도록 한다. 실전 체결 알림은 시각·방향·종목별로 채널의 API 수락 여부를 기록한다.

### [0.0.38] - 2026-12-16
- 현재 방문 기록에 선택한 메뉴와 일별 점검의 날짜·분석 도구를 저장해 새로고침 시 복원한다. 처음 방문하거나 저장된 메뉴가 유효하지 않으면 실전 매매 화면을 연다.

### [0.0.37] - 2026-12-16
- 일별 점검에서 Codex와 Antigravity CLI 수동 분석 요청 버튼을 항상 표시한다. 완료된 날짜도 도구별로 재분석하며 성공한 경우에만 기존 리포트를 교체한다. 진행 중이거나 이전 완료 시각으로 재전송된 요청은 중복 실행하지 않는다.

### [0.0.36] - 2026-12-16
- 일별 점검에서 Codex와 Antigravity CLI를 선택해 같은 날짜의 집계를 각각 분석한다. 도구별 진행 상태, 오류, 재시도와 완료 결과를 분리하고 기존 Codex 리포트를 유지한다.
- Antigravity는 임시 작업 폴더에서 샌드박스와 계획 모드, 승인 요청 설정으로 실행한다. 표준 입력으로 집계를 보내고 성공한 최종 답변만 날짜별로 저장·백업한다.

### [0.0.35] - 2026-12-16
- 일별 점검에서 사용자가 선택한 날짜의 저장된 프롬프트와 실전·가상 집계를 서버의 Codex CLI로 분석한다. 수정 후보가 없는 날도 분석할 수 있다. 주문과 코드 변경은 수행하지 않는다.
- 인증된 화면에서 진행 상태와 실패 시 재시도를 제공한다. 완료된 분석은 날짜별로 저장하고 중복 요청에 재사용하며 PostgreSQL에서 SQLite로 백업한다.

### [0.0.34] - 2026-12-16
- 일별 점검의 필수 가격 누락률을 관측 버전별로 계산하고 이전 버전에서만 기준을 넘은 누락은 관찰로 표시한다. 미국의 미지원 수급과 세션 정보가 없는 v0.0.33 이하 가격·거래대금 누락을 구분한다.
- 미국 시간외 당일 실봉 대기 중 발생한 가격·거래대금 누락은 별도 조건명으로 기록한다. 매수·주문 판단과 위험 한도는 유지한다.

### [0.0.33] - 2026-12-15
- 매일 한국시간 09시에 전일 국내·미국 시장별 가상 봇과 실전 배치·활동 봇의 신호율, 조건 탈락, 주문 및 실현손익을 점검한다. 날짜별 보고서를 저장하고 재기동 시 누락일을 보충한다.
- 인증된 웹 일별 점검 메뉴에서 날짜별 판정과 근거를 조회하고 자료 부족·집계 불일치·주문 이상에 대한 수정 검토 프롬프트를 한 번에 복사할 수 있다. 매매 규칙과 설정은 변경하지 않는다.

### [0.0.32] - 2026-12-15
- fix.md에 v0.0.27~v0.0.31의 매수 평가·통계 변경과 시장 강도 완화 실험을 정리했다. 변경별 판정 기준, 검산 SQL, 실험 재실행 방법과 검증 한계를 포함했다. 매매 규칙은 변경하지 않았다.

### [0.0.31] - 2026-12-15
- 11개 전략의 실전·가상 매수 평가에서 세부 조건별 평가·충족·탈락·자료 부족 횟수를 집계한다. 같은 단계의 동시 탈락을 각각 기록하고 선행 차단으로 생략한 조건과 자료 부족은 탈락률 분모에서 제외한다.
- 전략 설정에서 최근 7개 거래일의 봇·시장·모드·버전별 조건 통계를 조회할 수 있다. PostgreSQL과 SQLite에 기존 신호 건수와 별도로 저장하고 백업에 포함한다.

### [0.0.30] - 2026-12-15
- 실전과 가상의 신규 매수 후보 및 시장 강도 계산에 같은 시세 검사를 적용한다. 모의 시세, 합성 일봉, 유효하지 않은 가격, 시각 미확인·미래·60초 초과 시세와 거래일이 다른 시세를 제외한다.
- 매수 평가 직전에 거래 가능 시간을 확인한다. 미국 개장 직후 10분 유예를 공통 적용하고 실전의 시간외 온주 허용 설정과 가상의 정규장 제한을 유지한다. 보유 포지션 청산은 신규 매수 필터와 분리한다.

### [0.0.29] - 2026-12-15
- 실전·가상 매매와 일봉 백테스트·워크포워드 검증에서 20일 이동평균선 이상인 종목의 비율을 국내와 미국으로 나눠 계산한다. 매수 방어와 가상 투자금 조정에 해당 종목의 시장만 반영한다.
- 유효 표본 5개 기준을 시장마다 독립적으로 적용한다. 다른 시장의 시세로 부족한 표본을 채우지 않는다.

### [0.0.28] - 2026-12-15
- 미국 정규장 개장 시 전일 일봉 캐시를 갱신하고, 당일 봉이 늦으면 1분 간격으로 재조회한다. 외부 응답이 전일까지만 들어오면 저장된 당일 실봉을 유지한다.
- 미국 시세 부족으로 진입을 보류한 경우 정규장 안팎과 누락된 시가·고가·저가 항목을 구분해 기록한다.

### [0.0.27] - 2026-12-15
- PostgreSQL에서 SQLite로 백업할 때 누락되던 매수 신호와 차단 사유 통계를 포함했다. 거래일·버전·봇·매매 모드·시장·사유별 누적 횟수를 최신 값으로 갱신한다.

### [0.0.26] - 2026-12-13
- 국내·미국 전략 설정을 분리했다. 손실권 추세 이탈, 역추세 연속 하락 필터, 종목별 당일 연속 손실·진입 한도와 최대 보유시간을 선택할 수 있다. 새 조건은 기본적으로 꺼져 있다.
- 매수 시점의 버전을 기록하고 분할 매도에도 유지한다. 봇별 매수 신호와 차단 사유를 시장·모드·버전별로 집계하고 설정 화면에 표시한다.
- 자동 선출은 현 버전의 최근 7일 일반 가상 전략 청산이 5건 이상이고 순손익과 주간 수익률이 양수인 후보를 대상으로 한다. 세 전략군 모두 후보를 확보하지 못하면 기존 배정을 유지한다.
- 워크포워드에서 합성 일봉 보충을 제거하고 시장별 거래일을 맞췄다. 전일 신호의 익일 시가 체결, 수수료·세금과 양방향 슬리피지를 반영하고 표본이 적으면 안정도 판정을 보류한다.
- 신규 회귀 테스트 11건과 읽기 전용 일봉 검증 스크립트를 추가했다. 4개 검증 구간에서 변경안의 합산 손익은 기존 대비 국내 44,175원 증가, 미국 4,273원 감소했다. 표본 부족으로 운영 전략 기본값은 유지했다.

### [0.0.25] - 2026-12-13
- 변동성 돌파와 MACD 매수에서 설정한 거래량 배수를 그대로 적용하고, 엔벨로프 매수는 저가가 하단에 닿은 뒤 반등한 경우로 제한했다.
- 일목균형표는 설정 기간 전체를 확보해 계산한다. 신규 진입은 직전 종가가 직전 구름대 상단 이하이고 현재가가 현재 상단을 넘을 때만 허용한다. 기본 설정에서 두 시점 비교에 53봉이 필요하다.
- 켈트너 직전 봉 수축과 현재 상단 계산에 동일한 EMA 기간과 ATR 배수를 적용하고, 눌림목 진입은 5일선 > 단기선 > 장기선 순서를 확인한다.
- 잭 켈로그 봇에서 근사 VWAP에 의한 기술적 청산을 차단했다. 공통 손절 규칙은 유지한다.
- 11개 봇에서 매수 조건 미충족과 성공 사유를 구분하고 실제 계산값과 청산 조건에 맞게 문구를 수정했다. 알고리즘 회귀 테스트 11건을 추가했다.

### [0.0.24] - 2026-12-13
- 국내와 미국 가상 매수·매도를 각 시장 정규장으로 제한하고 체결 직전에 시간을 다시 확인한다. 국내는 거래량이 있는 당일 일봉, 미국은 토스 거래일 확인이 필요하다.
- 같은 사이클에 청산한 종목의 재매수를 막고 가상 거래 이력으로 봇별 손절·일반 청산 대기 시간을 재시작 후에도 적용한다.
- 실전 자동·수동·AI 매수에서 주문 의도를 저장하기 전에 종목별 재매수 제한을 확인한다.
- 누락된 시가·고가·저가와 거래량의 임의 보정을 제거하고 당일 자료로만 보완한다. 시장 현지 거래일과 시세 시각을 확인해 60초 초과 지연 시세를 차단한다.

### [0.0.23] - 2026-12-13
- 실전 자동·수동·AI 주문에서 체결 수량 추정을 제거하고 부분체결 후 취소된 주문의 실제 체결분을 보존했다.
- 미확정 주문의 대사와 매수 예약금 처리를 보강하고 SQLite 및 PostgreSQL에 누적 체결 수량과 평균 체결가 열을 추가했다.
- 전략별 필수 지표가 누락된 경우 진입을 제한하고, 대시보드에 AI 장애 상태와 선택적 자동매수 보류 설정을 추가했다.
- 모의 주문과 부분 매도 복원 등 회귀 테스트 6건을 추가했다.

### [0.0.22] - 2026-12-11
- **커밋 성격**: `fix`
- **커밋 메시지**: `fix(v0.0.22): resolve P0 regressions and P1 fail-closed, DB sync, security, and infra hardening (excluding reason.md)`
- **주요 내용**: 2차 정밀 감사에서 확인된 P0 회귀 버그 3건(`0-1`~`0-3`)과 P1 핵심 항목(지표 fail-open 제거, 백테스트 다음 봉 시가/합성 차단, 매수 filledQty 폴백 제거·부분청산 fail-closed, 슬리피지 이탈 가드, `requestKiwoomTr` 실연동, 시세 캐시/호가 날조 제거, 온보딩 `'coin'` 차단·락, 백업 복원 검증·트랜잭션, PG→SQLite 복합키 백업, Docker/CI/빌드 무결성 검증)을 최소 변경(리팩터링 없음)으로 수정했다.
- **세부 변경사항**:
  - **P0 회귀 수정 (`0-1`~`0-3`)**:
    - `backend/common/virtual_engine.mjs`: 미정의 `candleMap` 참조를 `stockSeriesMap.get(enriched.code)?.candles ?? []`로 수정.
    - `frontend/src/App.jsx`, `useSettingsHandlers.js`, `useAiAndKillSwitchHandlers.js`: `setAiNewsSummary`/`setIsNewsStreaming` 미정의 참조를 `setAiNewsText`/`setIsAiNewsStreaming`으로 교체, `bots`/`botRatios`/`setBots` 전달 및 알림 유틸 import 복원.
    - `backend/controllers/settings_controller.mjs`: `saveGuardSettings(guardPatch, db)` 인자 순서 및 `guard_*` snake_case 키 정렬, `guard_stoploss_ban_same_day`/`guard_normal_exit_cooldown_min`/`guard_auto_reset_next_day` 및 US 시간외 가드 허용 키(`ALLOWED_SYSTEM_SETTING_KEYS`) 연동.
  - **퀀트·백테스트·주문·시세 (`1-1`~`1-6`)**:
    - `indicator_calculator.mjs` / `quant_algorithms.mjs`: 데이터 부족 시 `null`/차단(fail-closed), 20봉 미만 합성 캔들 자동 대체 제거.
    - `virtual_engine.mjs`: Walk-Forward 다음 봉 시가 진입 + 편도 0.05% 슬리피지 통일, 65봉 미만 자동 합성 대체 제거 및 `isSyntheticCandles` 전파.
    - `real_buy_executor.mjs` / `trade_ledger.mjs` / `pre_trade_guard.mjs`: `filledQty<=0` 시 1주/목표금액 폴백 제거(`TIMEOUT_UNKNOWN` 보류), `closeTradeAndPosition(allowPartial=false)` 부분 수량 throw, `validateOrderPriceDeviation` 슬리피지 이탈 가드 추가.
    - `kiwoom_client.mjs` / `toss_client.mjs` / `overseas_ledger_tr.mjs`: `requestKiwoomTr`를 `ka10001`/`ka10060`/`ka10063`에 실연동, 일봉 캐시 키에 `count` 포함, `getUsMeta` TTL(10분), `askPrice1`/`bidPrice1` 현재가 날조 제거(`null`), `_shareLedgerCache.coveredEndIso` 실패 시 전진 차단.
  - **보안·DB·프론트·인프라 (`1-8`~`1-14`)**:
    - `onboarding_controller.mjs`: `'coin'` 기본 코드 거부, `postComplete` 동시성 락(`onboardingCompleteInFlight`) 및 선택적 `ONBOARDING_BOOTSTRAP_TOKEN` 검증.
    - `settings_controller.mjs`: `importBackup` 가드 범위/봇 TP·SL/`config_json` 검증 및 트랜잭션 적용.
    - `pg_sync.mjs` / `schema_pg.mjs` / `seed_and_migrate.mjs`: `ohlcv_candles`/`investor_daily_flows` 복합키 UPSERT, PG `ledger_audit_logs`(`SERIAL`)·`schema_migrations` 추가, 누락 컬럼 3종(`related_news`, `model_type`, `analysis_type`) 보강, `scheduler_service.mjs` `investor_daily_flows` 컬럼명(`symbol`) 및 `_stopped` 가드 수정.
    - `App.jsx` / `useSettingsHandlers.js`: `realTotalBudget` 초기값 `0`원 변경, 백업 복원 `.json`·10MB 제한 검증.
    - `Dockerfile` / `docker-compose.yml` / `.env.example` / `bump_version.mjs` / `build_installer.mjs` / `package.json`: `npm ci` 고정·`USER node`·`HEALTHCHECK` 추가, 약한 기본 비밀번호/패스코드 제거, `TZ=Asia/Seoul` 테스트 고정, `build_installer.mjs` 루트↔`install/app` SHA-256·파일 수·버전 대조 검증 추가.
  - **검증**: `TZ=Asia/Seoul USE_POSTGRES=false SQLITE_DB_PATH=:memory: AUTOSTOCK_TEST_MODE=1 npm test` **145/145 PASS** + QA 스크립트 3종(`test_quant_indicators`, `qa_quant_algorithms`, `test_pre_trade_guard`) 전수 통과 + `npm run build` 프론트 빌드 및 `/install` 무결성 대조 통과.

---

### [0.0.21] - 2026-12-11
- **커밋 성격**: `refactor`
- **커밋 메시지**: `refactor(frontend,tests): modularize styles.css, SettingsPanel, App.jsx hooks, and botcheck regression tests (v0.0.21)`
- **주요 내용**: 3단계 프론트엔드 및 테스트 대형 파일 4종(`styles.css`, `SettingsPanel.jsx`, `App.jsx`, `botcheck_fixes.test.mjs`) 모듈 분리 리팩터링을 완료하여 전체 2,000줄 이상 초대형 파일 분리를 마무리했다.
- **세부 변경사항**:
  - **스타일 분리 (`frontend/src/styles.css`: 2,379줄 → 5줄)**: `frontend/src/styles/` 하위 4개 모듈(`tokens_and_base.css`, `layout_and_sidebar.css`, `components.css`, `panels_and_responsive.css`)로 분리.
  - **설정 패널 분리 (`frontend/src/components/settings/SettingsPanel.jsx`: 2,288줄 → 1,300줄)**: `BotStrategyTunerSection.jsx`(535줄), `RiskGuardSettingsSection.jsx`(465줄) 분리 및 re-export 유지.
  - **루트 앱 훅 분리 (`frontend/src/App.jsx`: 2,135줄 → 1,650줄)**: `utils/gateSession.js`, `hooks/useSettingsHandlers.js`, `hooks/useAiAndKillSwitchHandlers.js`로 분리.
  - **회귀 테스트 분리 (`tests/botcheck_fixes.test.mjs`: 3,579줄 → 4개 스위트)**: `tests/regression/botcheck_part1_broker_sync.test.mjs` ~ `part4_audits.test.mjs` 4개 도메인 스위트로 분할하고 `package.json` `test` 스크립트 연동.
  - **검증**: `npm run build`(`/install` 동기화) 및 `npm test` **140/140 PASS** + QA 3종 전수 통과.

---

### [0.0.20] - 2026-12-11
- **커밋 성격**: `refactor`
- **커밋 메시지**: `refactor(trade,ai,llm): modularize trade_service, llm_decision_service, and ai_service into cohesive submodules with Facade compatibility (v0.0.20)`
- **주요 내용**: 2단계 대형 소스파일 3종(`trade_service.mjs`, `llm_decision_service.mjs`, `ai_service.mjs`) 모듈 분리 리팩터링을 완료하고 기존 import 경로 100% 하위호환(Facade 패턴)을 유지했다.
- **세부 변경사항**:
  - **매매 서비스 분리 (`backend/services/trade_service.mjs`: 2,090줄 → 272줄)**: `backend/services/trade/` 하위 4개 모듈(`protected_order_gateway.mjs`, `manual_trade_executor.mjs`, `stats_aggregator.mjs`, `hybrid_evaluator.mjs`)로 분리.
  - **LLM 판단 서비스 분리 (`backend/common/llm_decision_service.mjs`: 2,873줄 → 1,455줄)**: `backend/common/llm/` 하위 4개 모듈(`regime_normalizer.mjs`, `external_analyzers.mjs`, `circuit_breaker.mjs`, `market_analysis_runner.mjs`)로 분리.
  - **AI 서비스 분리 (`backend/services/ai_service.mjs`: 2,963줄 → 1,009줄)**: `backend/services/ai/` 하위 5개 모듈(`constants.mjs`, `fact_collector.mjs`, `briefing_generator.mjs`, `ai_real_buy_executor.mjs`, `regime_gate.mjs`)로 분리.
  - **검증**: `npm run build`(`/install` 동기화) 및 `npm test` **140/140 PASS** + QA 3종 전수 통과.

---

### [0.0.19] - 2026-12-11
- **커밋 성격**: `refactor`
- **커밋 메시지**: `refactor(core): modularize db, kiwoom_client, and scheduler_service into cohesive submodules with Facade compatibility (v0.0.19)`
- **주요 내용**: 1단계 대형 소스파일 모듈 분리 리팩터링을 수행하여 3개 핵심 백엔드 파일(`db/index.mjs`, `kiwoom_client.mjs`, `scheduler_service.mjs`)의 코드 길이를 대폭 축소하고 기존 import 경로 100% 하위호환(Facade 패턴)을 유지했다.
- **세부 변경사항**:
  - **DB 계층 분리 (`backend/db/index.mjs`: 2,064줄 → 237줄)**: `sql_dialect.mjs`, `adapters.mjs`, `schema_sqlite.mjs`, `schema_pg.mjs`, `seed_and_migrate.mjs` 5개 하위 모듈로 분리.
  - **키움 클라이언트 분리 (`backend/common/kiwoom_client.mjs`: 2,795줄 → 1,011줄)**: `backend/common/kiwoom/` 하위 4개 모듈(`stock_universe.mjs`, `overseas_dividend_parser.mjs`, `investor_flow_parser.mjs`, `overseas_ledger_tr.mjs`)로 분리.
  - **스케줄러 분리 (`backend/services/scheduler_service.mjs`: 4,422줄 → 972줄)**: `backend/services/scheduler/` 하위 6개 모듈(`real_order_state.mjs`, `llm_schedule_runner.mjs`, `broker_position_sync.mjs`, `real_buy_executor.mjs`, `real_trading_track.mjs`, `weekly_jobs.mjs`)로 분리.
  - **검증**: `npm run build`(`/install` 동기화) 및 `npm test` **140/140 PASS** + QA 3종 전수 통과.

---

### [0.0.18] - 2026-12-11
- **커밋 성격**: `fix / feat / security`
- **커밋 메시지**: `fix(trading,security,scheduler): enforce fill confirmation gate, unify kill-switch (-3.0%), harden settings/auth guards, and add scheduler/fail-closed tests (v0.0.18)`
- **주요 내용**: 실전 운용 안정성과 보안 강화를 위해 체결 확정 게이트, 킬스위치 단일화, 원장 트랜잭션/부분체결·고아 인텐트 복구, 설정 API 가드 우회 차단, 인증·DB 보안 및 프론트엔드 수동 청산/에러 배너/SSE 표시를 일괄 개선하고 검증 테스트를 확충했다.
- **세부 변경사항**:
  - **체결 확정 게이트 & 원장 원자성 (`backend/python/toss_executor.py`, `backend/services/trade_service.mjs`, `backend/services/scheduler_service.mjs`, `backend/common/trade_ledger.mjs`)**:
    - 미체결(`isPendingFill`/`SUBMITTED`) 응답 재조회 및 미확정 시 원장 기록 보류(`TIMEOUT_UNKNOWN`), 시간외 지정가 부분체결 타임아웃 시 잔여 수량 자동 취소 및 취소 후 상태 재조회 검증.
    - `openTradeAndPosition`/`closeTradeAndPosition` 내부 원자적 트랜잭션 강제, `allowPartial` 분할 청산 및 `sellQty` 범위 검증, 수동/자동 매도 `executionPrice`/`filledQty` 우선 반영.
    - `cancel` CLI 및 `PythonExecutorBridge.cancelOrder()` 노출, `clientOrderId` UUID 계열 통일, HTTP 429/422/5xx 분류 및 지수 백오프, 토큰 캐시 원자적 쓰기(`tmp+rename`).
  - **킬스위치 단일화 & 지표/시세 Fail-Closed (`backend/common/risk_guard.mjs`, `backend/common/pre_trade_guard.mjs`, `backend/common/indicator_calculator.mjs`, `backend/common/kiwoom_client.mjs`, `backend/services/market_service.mjs`)**:
    - 일일 손실 한도를 `guard_daily_loss_limit_pct`(**-3.0%**) 단일 원천으로 통일하고, `dailyPnl`을 전일 종가 대비 당일 변동분 + 금일 실현손익, 분모를 `real_total_budget` 고정 및 `safeFinite`로 보강.
    - 60봉 미만 `ma60=null`, 20봉 미만 `ret20d=null` 및 `hasInsufficientData`/`missingIndicators` 반환, 합성 캔들 시드 고정 결정론적 PRNG 전환.
    - `kiwoom_client.mjs` `isMock` 전파, `getAccessToken` in-flight 공유 및 `requestKiwoomTr` 공용 헬퍼 추가, 호가 날조(`ask=bid=currentPrice`)·거래량 `100000` 폴백·`getMarketRegime()` 가짜 `kosdaq60MA` 제거.
    - `toss_client.mjs`/`toss_executor.py` `accountSeq=1` silent 폴백 제거 및 `sendOrder` 파라미터/모의모드 검증.
  - **보안·설정 가드·DB 정합성 (`backend/common/auth_session.mjs`, `backend/controllers/settings_controller.mjs`, `backend/controllers/onboarding_controller.mjs`, `backend/controllers/health_controller.mjs`, `backend/services/bot_service.mjs`, `backend/db/index.mjs`, `backend/db/pg_sync.mjs`)**:
    - DB 초기 `gate_passcode` scrypt 해시 시딩 + 기동 시 기존 평문 자동 해시 마이그레이션 + 평문 비교 분기 제거, 기본 코드(`coin`) 실전 주문 차단, 온보딩 완료 루프백 전용 제한, 로그아웃 서버 측 세션 폐기 목록 및 응답 본문 `token` 제거.
    - `POST /api/system/settings` `guard_*` 우회 차단(범위 검증 강제), `BotService.updateBot` 존재/TP·SL 범위/`DEFAULT_BOT_PRESETS` 기반 `config_json` 키 화이트리스트 적용.
    - `ALLOW_SQLITE_FALLBACK` 명시 옵션화(`SQLITE_DB_PATH` 존중), `schema_migrations`/`PRAGMA user_version`, 손익 0원 날조 백필 중단(`ledger_audit_logs` 기록), `min_volume_krw` 50억 시드·마이그레이션, PG→SQLite 백업 테이블 보강 및 `mirrorDeletes` 0건 안전 가드.
  - **수급·스케줄러·백테스트·프론트·인프라 (`backend/services/investor_flow_service.mjs`, `backend/common/virtual_engine.mjs`, `backend/common/log_rotator.mjs`, `frontend/src/*`, `scripts/*`, `Dockerfile`, `docker-compose.yml`, `tests/scheduler.test.mjs`)**:
    - 일일 수급 부분 실패 종목(`failedSymbols`) 당일 재시도, 백필 종목별 검사 및 실패 시 리셋, 장중 갱신 실패 시 타임스탬프 롤백, 주간 로테이션/배당 지연 보정 창 및 기동 직후 인텐트 대사 스윕 추가.
    - 주간 로테이션 하한(전원 음수/무거래 관망), `bot_08` VWAP 이탈 청산, `bot_05` SuperTrend 단일 산식(`calcSuperTrendUpper`), FastReplay 0.05% 슬리피지·다음 봉 시가 진입, 로그 로테이션 KST 단일화.
    - `PositionsTable` 즉시 청산 버튼(실전 2차 확인), `App.jsx` 에러 배너·재시도·`fetchStats` 모드 복원·백업 복원 확인 모달·패스코드 규칙, `Header` SSE 상태 배지, `SettingsPanel` `1,000만원` 폴백 저장 차단 및 `realTotalBudget` 입력란 복원.
    - `tests/scheduler.test.mjs` 신설(140/140 PASS), `bump_version.mjs` 락파일·인스톨러 버전 동기화, `build_installer.mjs` 클린 복사, Docker `npm ci`/헬스체크 및 `package.json` 스크립트 보강.

---

### [0.0.17] - 2026-12-10
- **커밋 성격**: `fix / docs`
- **커밋 메시지**: `fix(quant,investor): harden null missing-data guards, stale ka10063 cache invalidation, >90d as-of query, and daily sync retry` (bc3ab4a, 2026-12-10) — 코드 자체는 bc3ab4a로 이미 main에 반영됐고, 이 릴리스는 그 내용을 README·history.md에 문서로 반영하고 버전 정책(커밋 1건당 패치 1 증가)을 복원하기 위해 v0.0.17로 올린다.
- **주요 내용**: v0.0.16(65fdd9c)을 외부 검토(Gemini)가 재검토해 발견한 `Number(null) === 0` 우회 구멍을 메운 후속 수정이다. v0.0.16의 "데이터 없으면 차단" 방향은 유지하면서, 없는 데이터가 0으로 둔갑해 진입 조건을 통과하던 경로와 수급·스케줄러의 후속 결함을 수정했다. 파라미터 변경이나 새 기능은 없다.
- **세부 변경사항**:
  - **null 가드 강화 (`backend/common/quant_algorithms.mjs`)**:
    - `finiteOr()`와 신규 `parseStrictFinite()`가 `null`·`undefined`·빈 문자열을 fallback·NaN으로 처리한다. 전에는 `Number(null)`이 0이 돼서 없는 데이터가 0으로 둔갑해 진입 조건을 통과할 수 있었다.
    - 적용 지점: bot_02 수급 streak·20일 수익률, bot_04 MACD 히스토그램(직전 포함), bot_09 볼린저 상단, VWAP(스캘프·Kellogg 둘 다 0 이하 차단), 이치모쿠 Span A/B, 볼린저 표준편차 등.
    - 단, bot_02는 차단만 강화한 것이 아니다. `ret20d`가 없어도 **캔들 20개 이상이면 캔들로 20일 수익률을 직접 계산**해 진입을 허용하도록 복원했다.
  - **수급 서비스 (`backend/services/investor_flow_service.mjs`)**:
    - `loadInvestorFlows()`에 `beforeDate` 추가: `getInvestorStreakAsOf()`가 최신 90건만 가져오던 것을 고쳐, **90일 넘게 쌓인 DB에서도 과거 날짜 기준 streak를 제대로 조회**한다. 백테스트 as-of 버그 수정이다.
    - ka10060 오늘 행에 실제 금액이 들어오면 이전 ka10063 메모리 캐시를 덮어쓰지 않고 **무효화**한다. 순매도 전환이 와도 옛날 "양매수" 잠정치가 남아있는 것을 막는다.
    - ka10063 랭킹이 음수면 무시하고, SQL NULL 금액은 0이 아니라 null로 유지한다. `provisional`이 아닐 때 `provisionalSource`도 null로 정리했다.
  - **스케줄러 (`backend/services/scheduler_service.mjs`)**:
    - 일일 동기화가 전 종목 실패하면 날짜 잠금을 풀어서, **16:10~16:59 안에 5분 쿨다운 후 재시도**할 수 있게 했다. 전에는 실패해도 그날은 다시 돌지 않았다.
    - 장중 잠정치 갱신은 백필·일일 동기화 진행 중에는 중복 실행하지 않는다.
  - **테스트**: `tests/investor_flow.test.mjs`에 IF-15/16/17 신설(IF-15: ka10063 음수 무시 + ka10060 순매도 전환 시 stale 캐시 무효화, IF-16: SQL NULL 유지 + 100일치 데이터에서 95일 전 as-of 조회, IF-17: bot_04/09/02의 null 가드 + 캔들 20개로 bot_02 진입). `tests/investor_flow.test.mjs` 17/17 통과, 전체 `npm test` **134/134 통과**(v0.0.16의 131개 + 신규 3개).
  - **미검증 사항**: v0.0.16과 동일하게, 실제 키움 호출은 로컬에 `broker_config.json`이 없어 검증하지 못했다. 키가 있는 서버에서 첫 동기화·백필 및 장중 오늘 행 잠정치 동작을 확인해야 한다.

---

### [0.0.16] - 2026-12-10
- **커밋 성격**: `fix / feat`
- **커밋 메시지**: `fix(quant): block entries on missing data instead of estimating; feat(investor): wire Kiwoom ka10060/ka10063 supply flow to bot_02 with 60-day backfill and intraday provisional streak (v0.0.16)`
- **주요 내용**: 11대 퀀트 봇 전수 검사에서 발견한 "데이터 누락 시 추정값으로 조건을 통과시키는" 오류를 전수 수정하고, bot_02의 실수급 데이터 연동을 완료했다. 누락 데이터는 추정하지 않고 진입을 차단하는 것이 원칙이다. 키움 ka10060으로 국내 17종목의 일별 외인·기관 순매수를 받아 `investor_daily_flows`에 저장하고 bot_02 streak를 주입한다. 장 마감 후 16:10 일일 동기화, 시작 시 60일 백필, 장중에는 확정 streak 2인 종목만 15분마다 ka10060 오늘 행(잠정치) + ka10063 동시순매수 랭킹으로 확인한다.
- **세부 변경사항**:
  - **알고리즘 안전성 (`backend/common/quant_algorithms.mjs`, `backend/common/indicator_calculator.mjs`)**:
    - MA60 누락 시 `가격 × 0.98` 추정 제거 → `NaN`으로 차단, 이전 변동폭 추정(`가격 × 1.5%`, 당일 변동폭) 제거, ADX 누락 시 25 추정 제거, `calcExtendedSMA` 패딩 제거(캔들 부족 시 `null`).
    - bot_02 프록시 streak 전면 제거: `inst_net_buy_streak`·20일 수익률·MA60이 없으면 차단.
    - bot_03 표준편차 임의 추정 제거, bot_04 MACD 히스토그램 0/-1 기본값 제거, bot_05 ADX/ATR 누락 차단, bot_06 약한 반등 경로 제거(`low × 1.008` 이상만 허용), bot_07 이평선 폴백 제거 + 약세 구름 차단, bot_08/11 근사 VWAP 차단, bot_09 `wasSqueezed ?? true`·히스토그램 기본값 제거, bot_10 볼륨 게이트 추가 및 미지 전략 타입 차단.
    - VWAP 근사 플래그(`isVwapApproximate`) 도입: 첫 틱 Typical Price 폴백을 VWAP 핵심 봇이 쓰지 못하게 차단하고, 일봉 리플레이에서만 명시적으로 허용.
    - 트레일링 스톱 주석을 실제 동작(40% / 순 +1.0%)에 맞게 수정.
  - **프리셋·시드 동기화 (`backend/db/index.mjs`, `backend/services/bot_service.mjs`)**: bot_04 `vol_mult` 2.0 → 3.0, bot_05 `min_adx` 20 → 25, bot_06 TP 4.0% → 3.0% + `rsi_max: 40` 추가, bot_09 `atr_mult` 1.2 → 1.5 + `min_vol_ratio: 1.15` 추가. 기존 DB는 시드 보존 규칙 때문에 설정 복원이 필요하다.
  - **수급 연동 (`backend/common/kiwoom_client.mjs`, `backend/services/investor_flow_service.mjs`, `backend/services/market_service.mjs`, `backend/services/scheduler_service.mjs`, `backend/common/virtual_engine.mjs`)**:
    - ka10060(종목별투자자기관별차트)으로 일별 외인·기관 순매수 조회, ka10063(장중 동시순매수 랭킹)은 보조 확인용. streak는 확정일 기준 외인·기관 양매수 연속일이며, 장중 잠정치 양매수 시 +1.
    - `investor_daily_flows` 테이블 신설(확정 플래그 포함, 확정 행은 잠정치로 덮지 않음). 백테스트는 리플레이 날짜 기준 streak 조회.
    - 미국 종목은 키움에 수급 TR이 없어 bot_02 차단 유지.
  - **테스트**: `npm test` 131/131 통과(신규 `tests/investor_flow.test.mjs` 14개 포함), QA 스크립트 100%, pre-trade 9/9 통과.
  - **미검증 사항**: 실제 키움 호출은 로컬에 `broker_config.json`이 없어 검증하지 못했다. 키가 있는 서버에서 첫 동기화·백필 및 장중 오늘 행 잠정치 동작을 확인해야 한다.

---

### [0.0.15] - 2026-12-01
- **커밋 성격**: `sec / fix / chore`
- **커밋 메시지**: `sec: 입장코드 scrypt 해시·설정 키 화이트리스트·가상매매 실전차단·실체결가 검증 및 합성지표 매수 차단 (v0.0.15)`
- **주요 내용**: 외부 코드 점검(보안·실전 주문 안전성·보조지표 신뢰성·문서 정합성)의 미반영 및 부분 반영 항목을 전수 보완하여 입장 비밀번호 `scrypt` 해시 저장, 시스템 설정 키 허용 목록(Allowlist) 검증, Gemini API 키 헤더(`x-goog-api-key`) 전송, `account_mode=VIRTUAL` 전역 실전 주문 차단, 토스 실체결가·체결수량 폴링 검증, 합성 보조지표 진입 원천 차단 적용.
- **세부 변경사항**:
  - **보안 심화 (`backend/common/auth_session.mjs`, `backend/controllers/settings_controller.mjs`, `backend/controllers/onboarding_controller.mjs`, `backend/common/llm_decision_service.mjs`, `backend/services/ai_service.mjs`, `backend/python/llm_filter_worker.py`)**:
    - 입장 비밀번호(`gate_passcode`) DB 저장 시 `scrypt$<salt>$<hash>` 단방향 해시 적용(기존 평문 레거시 무중단 호환 검증 포함).
    - `POST /api/system/settings` 및 백업 복원(`importBackup`)에 허용된 시스템 설정 키 화이트리스트(`ALLOWED_SYSTEM_SETTING_KEYS`) 강제 적용으로 임의 키 주입 원천 차단.
    - Node.js 및 Python 워커의 모든 Gemini API 호출에서 URL 쿼리 파라미터(`?key=...`) 노출을 제거하고 `x-goog-api-key` HTTP 헤더 방식으로 일원화.
  - **실전 주문 안전성 강화 (`backend/config/env.mjs`, `backend/common/pre_trade_guard.mjs`, `backend/common/python_executor_bridge.mjs`, `backend/python/toss_executor.py`, `backend/services/scheduler_service.mjs`, `backend/services/trade_service.mjs`, `backend/services/ai_service.mjs`)**:
    - 환경설정의 매매 기본 모드(`account_mode`)를 실시간 조회하여 `VIRTUAL` 설정 시 스케줄러·Pre-Trade 가드(`ACCOUNT_MODE_VIRTUAL`)·Python 주문 브리지 3중 계층에서 실전 주문을 차단.
    - 토스 시장가 주문 직후 주문 상태 조회(`get_order_status`) 폴링을 수행하여 거부/취소 주문을 즉시 실패 처리하고, 실제 체결 단가(`executionPrice`)와 체결 수량(`filledQty`)을 원장(`trades`, `bot_positions`)에 반영.
    - `toss_executor.py`에서 수량 누락 시 암묵적 `1주` 기본값 폴백을 제거하여 명시적 `ValueError`로 차단하고, Python 내부 HTTP 타임아웃 합계(`< 25s`)와 Node 브리지 타임아웃(`25,000ms`) 정합성 확보.
  - **보조지표 신뢰성 및 운영 정합성 보완 (`backend/common/indicator_calculator.mjs`, `backend/common/quant_algorithms.mjs`, `package.json`, `scripts/bump_version.mjs`)**:
    - 유효 일봉 캔들 20개 미만 시 `isSyntheticCandles: true`를 자동 태깅하고, 순수 퀀트 알고리즘(`evaluatePureQuantAlgorithm`) 및 가상 아레나(Track A)에서 합성 지표·지표 누락 종목의 매수 진입을 원천 차단.
    - `ai_trade_decisions` 실전 체결 상태 갱신 범위를 최근 2시간 이내 의사결정으로 한정하고, 시세 선조회 예외 경고 로깅 추가 및 `README.md` 버전 배지 자동 동기화·패키지 메타데이터 현행화.

---

### [0.0.14] - 2026-12-01
- **커밋 성격**: `sec / feat / fix`
- **커밋 메시지**: `sec: 게이트 하드코딩 우회 제거·HMAC 세션 인증 도입, 실전 원장 방어 가드 및 빅테크·ETF 감시 유니버스 확장 (v0.0.14)`
- **주요 내용**: 레거시 하드코딩 입장코드 우회 로직 전면 제거 및 HMAC-SHA256 서명 세션 쿠키·IP Rate Limit 인증 체계 도입, 실전 주문 멱등성(`order_intents`)·일일 손실 킬스위치·Pre-Trade 리스크 가드 고도화, 로컬 Ollama(`qwen3-news`) 30분 분석 연동, 해외배당 내역 트래커 구축, 한·미 주요 빅테크 및 ETF 감시 종목(32개) 확대.
- **세부 변경사항**:
  - **보안 강화 및 레거시 덤프 정리 (`backend/common/auth_session.mjs`, `backend/controllers/health_controller.mjs`, `backend/routes/router.mjs`)**:
    - 구버전 하드코딩 패스코드 및 고정 문자열 토큰 우회 경로를 완전히 제거하고, 상수 시간 비교(`timingSafeEqualText`), `HttpOnly` HMAC-SHA256 서명 세션 토큰, 5회 실패 시 15분 IP 차단(429) 및 전역 `/api/*` 인증 게이트 적용.
    - 레거시 소스 덤프 파일(`full_source*.md`) 정리 및 `.gitignore` 보호 강화.
  - **실전 원장 원자성 & Pre-Trade Risk Guard (`backend/common/pre_trade_guard.mjs`, `backend/common/risk_guard.mjs`, `backend/common/trade_ledger.mjs`, `backend/services/scheduler_service.mjs`)**:
    - `order_intents` 기반 주문 멱등성·타임아웃 대사 복구(`LEDGER_SYNC_FAILED` / `TIMEOUT_UNKNOWN`), 비정상 시세(Bad Tick) 차단, 손절 종목 재진입 쿨다운, 일일 손실 한도 Kill-Switch 및 10분 주기 토스 실계좌 원장 자동 대사 구현.
    - PostgreSQL 16 스칼라 `MAX/MIN` -> `GREATEST/LEAST` 방언 자동 변환기(`translateSql`) 및 일별 로그 로테이션(`log_rotator.mjs`) 적용.
  - **로컬 Ollama 뉴스/시황 엔진, SSE 실시간 스트림 & 해외배당 관리 (`backend/common/llm_decision_service.mjs`, `backend/common/event_bus.mjs`, `backend/services/dividend_service.mjs`, `frontend/src/`)**:
    - 로컬 Ollama(`qwen3-news`) 1순위 시황/레짐 분석 및 다단계 LLM 폴백 체인, 대시보드 SSE 실시간 푸시, 키움 연동 해외배당 조회/관리 탭(`Dividends`) 및 초기 온보딩 마법사 탑재.
  - **한·미 빅테크 및 대표 ETF 감시 유니버스 확장 (`backend/common/kiwoom_client.mjs`, `backend/common/toss_client.mjs`, `frontend/src/App.jsx`)**:
    - 미국 소수점 매매 지원 빅테크·반도체·대표지수 종목(`AMZN`, `GOOGL`, `META`, `AVGO`, `AMD`, `SPY`, `XLK`, `SMH`, `MAGS`) 및 국내 상장 저단가 빅테크 ETF(`381170` TIGER 미국테크TOP10, `379810` KODEX 미국나스닥100)를 추가하여 총 32개(국내 17 + 미국 15) 감시 체계 구축.
  - **자동화 회귀 테스트 및 배포 패키지 최신화 (`tests/*.test.mjs`, `scripts/build_installer.mjs`)**:
    - 보안·원장 정합성·알고리즘·리스크 가드 통합 테스트 스위트(`npm test`) 구축 및 `/install` 독립 배포 번들 `v0.0.14` 동기화.

---

### [0.0.13] - 2026-11-14
- **커밋 성격**: `feat`
- **커밋 메시지**: `feat: 30분/1시간 소프트 레짐 라우팅·포지션 책임 청산 및 주간 전략군별 1위 봇 자동 로테이션 엔진 구축 (v0.0.13)`
- **주요 내용**: 30분 Flash / 1시간 Pro 뉴스·시황 기반 **신규 진입 소프트 레짐 라우팅(Soft Regime Routing)**, 탈락/교체 봇 미청산 물량의 **끝까지 책임 청산(Position Stickiness)**, 11대 퀀트 봇의 **3대 전략군(`BREAKOUT` / `TREND` / `REVERSION`) UI 식별 배지**, 그리고 최근 7일 시가평가(MTM) 성과 기반 **주간 전략군별 1위 봇 자동 로테이션 및 원클릭 제어 시스템** 구축.
- **세부 변경사항**:
  - **DB 스키마 확장 및 시드 (`backend/db/index.mjs`)**:
    - `ai_trade_decisions` 테이블에 `model_tier`, `market_regime`, `allowed_families_json`, `regime_multiplier`, `hot_sectors_json`, `avoid_tickers_json` 컬럼 마이그레이션 및 기존 행 백필 추가.
    - `seedWeeklyRotationSettings`를 신설해 `weekly_auto_rotation_enabled`, `last_weekly_rotation_date`, `last_weekly_rotation_summary`, `virtual_fast_cycle_mode` 기본값 시드.
  - **소프트 레짐 라우팅 & 뉴스 촉매 게이트 (`backend/common/quant_algorithms.mjs`, `backend/common/llm_decision_service.mjs`, `backend/services/ai_service.mjs`)**:
    - `getBotStrategyFamily()`로 11대 봇을 `BREAKOUT`, `TREND`, `REVERSION` 3대 전략군으로 매핑하고, `calculateDynamicPositionSize()`가 `regimeMultiplier`를 반영하도록 확장.
    - `LLMDecisionService` 프롬프트·파서·폴백 메타에 `market_regime`, `confidence`, `allowed_families`, `regime_multiplier`, `hot_sectors`, `avoid_tickers` 연동.
    - `evaluateStockNewsCatalyst()` 및 `evaluateRegimeGateForNewEntry()`를 통해 Pro(60분) + Flash(30분) 히스테리시스, 서킷 브레이커 순수 퀀트 폴백, 최근 RSS 호재/악재 촉매 필터링 구현.
  - **주간 전략군별 1위 로테이션 엔진 & Position Stickiness (`backend/services/bot_service.mjs`, `backend/services/scheduler_service.mjs`)**:
    - `getAllBotsWithArenaMetrics()`: 최근 7일 가상 실현손익 + 실시간 오픈 포지션 시가평가(MTM) 기반 `weekly_return_pct`, `weekly_win_rate`, `weekly_trade_count`, `weekly_composite_score`, `is_family_weekly_top` 산출.
    - `rotateWeeklyTopBotsByFamily()` 및 `syncActiveRealBotsAvailableKrw()`: 3대 전략군별 1위 3개 봇 선출, `-1.0%` 미만 축소·`+2.0%` 이상 우대 정규화(합계 `100%`), `is_real_running` 승계, 탈락 봇 미청산 포지션 원금 보호 및 청산 시 가용 현금 즉시 재편입.
    - `runRealTradingTrackWithSoftRouting()` 및 `checkAndRunWeeklyAutoRotation()`: 매주 월요일 `08:30 KST` 자동 로테이션 및 실전 책임 청산 루프 연동.
  - **REST API & 프론트엔드 대시보드 UI 고도화 (`backend/controllers/bot_controller.mjs`, `backend/routes/router.mjs`, `frontend/src/utils/strategyFamilies.jsx`, `frontend/src/services/api.js`, `frontend/src/App.jsx`, `frontend/src/components/lab/LabPanel.jsx`, `frontend/src/components/trading/BotCard.jsx`, `frontend/src/components/trading/TradesTable.jsx`, `frontend/src/components/settings/SettingsPanel.jsx`)**:
    - `GET /api/bots/weekly-rotation-status`, `POST /api/bots/rotate-weekly-top`, `POST /api/bots/weekly-rotation-toggle` 엔드포인트 및 프론트엔드 API 연동.
    - 전략군 공용 배지(`StrategyFamilyBadge`)를 가상 아레나·실전 봇 카드·체결 내역·환경설정 튜너에 일괄 적용하고, `LabPanel` 상단에 주간 1위 자동 선출 버튼·월요일 `08:30` 자동 교체 ON/OFF 토글·최근 7일/누적 순위 전환·`👑 주간 전략군 1위` 배지 추가.
  - **패키지 메타데이터 및 배포 번들 동기화**:
    - `version.json`, `package.json`, `frontend/package.json`, `install/app/package.json` 버전을 `0.0.13`으로 일괄 갱신 및 `/install` 배포 패키지 동기화.

---

### [0.0.12] - 2026-11-13
- **커밋 성격**: `feat`
- **커밋 메시지**: `feat: 11대 퀀트 봇 알고리즘 파라미터 UI 실시간 튜닝 및 원클릭 초기화 시스템 구축 (v0.0.12)`
- **주요 내용**: `[⚙️ 환경설정]` 화면 내 11대 퀀트 봇 알고리즘 파라미터(`config_json`, 목표 익절, 원칙 손절, 최소 거래대금) 실시간 정밀 튜너 UI 구축, 개별 봇 및 전체 봇 팩토리 기본값(Factory Default) 원클릭 복원 API 연동, 슬라이더 및 한글 메타데이터 사전 제공, 7초 스케줄러 무중단 실시간 반영.
- **세부 변경사항**:
  - **백엔드 봇 파라미터 튜닝 및 초기화 서비스 신설 (`backend/services/bot_service.mjs`)**:
    - `DEFAULT_BOT_PRESETS`: 11개 봇의 권장 기본값(익절, 손절, 최소 거래대금, 전략별 `config_json`) 프리셋 사전 정의.
    - `updateBotStrategyConfig(botId, payload)`: 개별 봇의 `take_profit_pct`, `stop_loss_pct`, `min_volume_krw`, `config_json` 유효성 검증(익절 +0.3~50%, 손절 -0.2~-30%, 음수 자동 보정) 및 DB 갱신 함수 구현.
    - `resetBotStrategyConfig(targetBotId)`: 개별 봇 또는 전체('ALL') 봇 설정을 초기 시드 프리셋으로 원클릭 롤백하는 트랜잭션 함수 구현.
  - **REST API 라우트 확장 (`backend/routes/router.mjs`, `backend/controllers/bot_controller.mjs`)**:
    - `POST /api/bots/:botId/config`: 개별 봇 알고리즘 파라미터 저장 엔드포인트 연동.
    - `POST /api/bots/reset-config`: 개별 또는 전체 봇 파라미터 기본값 복원 엔드포인트 연동.
  - **프론트엔드 API 클라이언트 연동 (`frontend/src/services/api.js`)**:
    - `saveBotStrategyConfig(botId, payload)` 및 `resetBotStrategyConfig(botId)` 함수 추가.
  - **환경설정 UI 내 11대 봇 정밀 튜닝 섹션 신설 (`frontend/src/components/settings/SettingsPanel.jsx`)**:
    - `PARAM_META`: 11대 봇의 `config_json` 내 31개 기술적 지표 파라미터(K 계수, 볼린저 표준편차, RSI 과매도, SuperTrend ATR 배수, 일목 전환/기준선, 잭 켈로그 거래량 배수 등)에 대한 한글 라벨, 단위, 스텝, 최소/최대 범위, 설명문 매핑.
    - `BotStrategyTunerSection`: 전체 봇 / ★ 실전 담당 봇 필터링 탭, 선택된 봇 공통 리스크 관리(익절/손절/거래대금) 카드, `config_json` 슬라이더 & 숫자 입력 폼 동적 렌더링, 개별 봇 복원 / 전체 봇 복원 / 실시간 저장 버튼 구현.
  - **App 상태 및 모달 알림 연동 (`frontend/src/App.jsx`)**:
    - `handleSaveBotConfig` 및 `handleResetBotConfig` 핸들러를 구현하여 설정 저장 및 복원 시 최신 봇 목록 상태(`bots`) 즉시 동기화 및 직관적 알림 모달 출력.
  - **패키지 메타데이터 및 배포 번들 동기화**:
    - `version.json`, `package.json`, `frontend/package.json`, `install/app/package.json` 버전을 `0.0.12`로 통일 및 인스톨러 빌드 최신화.

---

### [0.0.11] - 2026-11-13
- **커밋 성격**: `feat`
- **커밋 메시지**: `feat: 11대 퀀트 봇 시계열 지표 엔진, 동적 config_json 및 트레일링 스탑 고도화 (v0.0.11)`
- **주요 내용**: 실제 시계열 캔들(OHLCV) 기반 기술적 지표 계산 모듈 신설(`indicator_calculator.mjs`), DB `config_json` 동적 바인딩 및 11대 봇 진입 수식 정밀화, 전략별 기술적 청산 및 최고가 추적 트레일링 스탑(`highest_price`, `trailing_active`), 가상 아레나 무작위 매수 제거 및 변동성(ATR) 기반 동적 포지션 사이징(`calculateDynamicPositionSize`).
- **세부 변경사항**:
  - **시계열 기술적 지표 계산 모듈 신설 (`backend/common/indicator_calculator.mjs`)**:
    - SMA/EMA(5, 20, 60), Wilder RSI(14), 표준편차 볼린저 밴드(20, 2σ), MACD(12, 26, 9) 및 히스토그램, ATR(10) & SuperTrend, ADX(14, +DI/-DI), 일목균형표(전환선, 기준선, 선행스팬 A/B 구름대), Stoch-RSI(%K, %D), 켈트너 채널(EMA20 ± 1.5 ATR) 및 볼린저-켈트너 Squeeze 판정 모듈 신규 구현.
    - `generateSyntheticCandles()`: 캔들이 비어있거나 부족한 환경에서도 시세 연속성을 보장하는 지표 합성 생성기 탑재.
    - `enrichStockWithIndicators()`: 수집된 종목 시세에 모든 시계열 기술적 보조지표를 일괄 주입하여 퀀트 평가의 무결성 확보.
  - **DB `config_json` 동적 바인딩 및 11대 봇 진입 알고리즘 정밀화 (`backend/common/quant_algorithms.mjs`)**:
    - `parseBotConfig()`: DB `bots.config_json`의 전략 파라미터(`k_factor`, `bb_std`, `min_adx`, `envelope_pct`, `vwap_stop_buffer` 등)를 파싱하여 수식에 동적 바인딩.
    - 11대 봇(`bot_01` ~ `bot_11`) 각각의 정통 퀀트 진입 수식 전면 개편 및 엄격한 0~100 점수화 모델 적용.
  - **전략별 기술적 청산 및 트레일링 스탑 구현 (`backend/common/quant_algorithms.mjs`, `backend/services/scheduler_service.mjs`)**:
    - `evaluatePureQuantExit()`: 고정 익절(`take_profit_pct`)/손절(`stop_loss_pct`), 목표 수익률 65% 이상 도달 후 고점 대비 35% 이상 반납 시 조기 익절하는 트레일링 스탑, 전략별 고유 기술적 청산(MACD 데드크로스, 볼린저/엔벨로프 20일선 복귀, 일목 기준선 이탈, 잭 켈로그 VWAP 칼손절 등) 일원화.
    - `bot_positions` 테이블에 `highest_price`, `trailing_active` 컬럼 추가 및 영속적 추적 마이그레이션 (`backend/db/index.mjs`).
  - **가상 아레나 무작위 진입 제거 및 변동성 기반 동적 포지션 사이징 (`backend/services/scheduler_service.mjs`)**:
    - `virtual_fast_cycle_mode` 기본값을 `'false'`로 변경하여 데모용 무작위 진입(`Math.random() < 0.65`)을 차단하고 100% 순수 퀀트 수식 기반의 진정한 전략 경쟁 아레나 구현.
    - `calculateDynamicPositionSize()`: 신호 점수 가중치와 변동성(ATR%) 댐퍼를 결합한 15~40% 동적 자금 배분 알고리즘 적용.
  - **30일 고속 시뮬레이션 및 포지션 생성 엔진 동기화 (`backend/common/virtual_engine.mjs`)**:
    - `executeVirtualBuy` 시 `highest_price`를 진입가로 초기화 등록하여 트레일링 스탑 추적 정합성 확보.
  - **패키지 메타데이터 및 배포 번들 동기화**:
    - `version.json`, `package.json`, `frontend/package.json`, `install/app/package.json` 버전을 `0.0.11`로 통일 및 인스톨러 빌드 최신화.

---

### [0.0.10] - 2026-11-13
- **커밋 성격**: `fix`
- **커밋 메시지**: `fix: 실전 매매 체결 병목 방어 및 스케줄러 동시성 락 강화, 게이트 인증 및 문서 정합성 일원화 (v0.0.10)`
- **주요 내용**: 전체 소스 코드 및 문서 정밀 전수 검사, 스케줄러 7초 주기 동시성 뮤텍스 락 보강, 게이트 기본 입장 코드(`coin`) 일원화, `README.md` 원격 저장소 URL 및 라이선스 마크다운 링크 정정, 배포 번들 동기화
- **세부 변경사항**:
  - **스케줄러 동시성 락(Mutex) 보강 (`backend/services/scheduler_service.mjs`)**:
    - `runCycle()` 진입 시 `isRunningCycle`과 `isTickRunning`을 동시 검증 및 세팅하여 타이머 겹침 및 경쟁 상태(Race Condition)를 원천 차단
    - `finally` 블록에서 두 플래그를 모두 안전하게 해제하여 무중단 연속성 보장
  - **게이트 인증 기본 패스코드 일원화**:
    - `.env.example`, `env.mjs`, `setup_wizard`, `README.md`, `start_services.sh`, `SettingsPanel.jsx`, `GateModal.jsx` 전반의 게이트 패스코드 기본 표기를 초기 코드 `coin`으로 일치
    - 사용자 지정 입장 코드(`GATE_PASSCODE` / DB `gate_passcode`) 및 기본 `coin` 코드 검증 지원
  - **공식 문서 마크다운 및 원격 저장소 URL 정정 (`README.md`)**:
    - `README.md` 내 원격 저장소 안내 주소를 최신 공식 주소(`https://github.com/asura207/autoStockTrade.git`)로 갱신
    - 라이선스 섹션 마크다운 링크를 GitHub 공식 LICENSE URL로 완벽 연결
  - **패키지 메타데이터 및 배포 번들 동기화**:
    - `version.json`, `package.json`, `frontend/package.json`, `install/app/package.json` 버전을 `0.0.10`으로 통일
    - Vite 빌드 및 독립형 배포 패키지(`install/app/`) 자동 동기화

---

### [0.0.9] - 2026-11-13
- **커밋 성격**: `feat`
- **커밋 메시지**: `feat: 11번째 신규 퀀트 봇('잭 켈로그 VWAP 핵심레벨 돌파') 추가 및 전체 시스템 확장 (v0.0.9)`
- **주요 내용**: 11번째 신규 퀀트 봇(`bot_11_jack_kellogg_vwap`) 추가, 4대 순수 퀀트 수식 진입 필터 및 VWAP·시가 이탈 칼손절(Key Level Cut) 로직 구현, 가상 아레나 및 실전 매매 연동, UI/문서 동기화
- **세부 변경사항**:
  - **DB 시드 확장 (`backend/db/index.mjs`)**:
    - 11번째 퀀트 봇 객체 `bot_11_jack_kellogg_vwap` ('잭 켈로그 VWAP 핵심레벨 돌파', `KELLOGG-VWAP #11`, `JACK_KELLOGG_VWAP`) UPSERT 시드 등록
    - 가상 시드 10,000,000원, 목표 익절 +6.0%, 고정 손절 -2.0%, `is_virtual_running = 1` 가상 아레나 상시 가동 설정
  - **순수 퀀트 알고리즘 수식 엔진 (`backend/common/quant_algorithms.mjs`)**:
    - `evaluatePureQuantAlgorithm` 내 `case 'JACK_KELLOGG_VWAP':` 분기 추가
    - 4대 진입 조건 수식화:
      1. VWAP 상단 유지 (`price >= vwap`)
      2. 핵심 레벨 상회 (`price > openPrice && changePct >= 1.5`)
      3. 거래량 폭발 필터 (`volumeRatio >= 2.0`)
      4. 당일 고가 부근 눌림/횡보 후 돌파 (`distFromHighPct <= 3.5`) 및 극단적 과열 추격 방지 (`rsi <= 78`)
  - **잭 켈로그 전용 칼손절(Key Level Cut) 청산 로직 (`backend/services/scheduler_service.mjs`)**:
    - Track A (가상 아레나) 및 Track B (실전 매매) 청산 루프 모두에 `JACK_KELLOGG_VWAP` 전략 전용 핵심 지지선 이탈 검사 탑재
    - 주가가 VWAP(-0.5% 버퍼)과 당일 시가를 동시에 하향 이탈(`curPrice < vwapPrice * 0.995 && curPrice < openPrice`) 시 고정 손절선(-2.0%) 도달 전이라도 즉시 조기 칼손절 집행
  - **30일 고속 시뮬레이션 및 봇 서비스 확장 (`virtual_engine.mjs`, `bot_service.mjs`)**:
    - 30일 고속 시뮬레이션(`runFastReplayTest`)에 11번째 봇 전략 정의 추가 및 백테스팅 지원
    - 전체 11대 가상 봇 실시간 메트릭 산출 및 실전 1~3대 봇 선택/예산 분배 연동
  - **프론트엔드 UI 및 설치 마법사 동기화**:
    - `LabPanel.jsx`, `SettingsPanel.jsx`, `App.jsx`: "10대 봇" 하드코딩 표기를 동적 봇 개수 및 "11대 퀀트 봇"으로 전면 갱신
    - 온보딩 마법사(`wizard_ui.html`) 및 독립 패키지 안내서(`README_INSTALL.txt`) 문구 동기화
  - **공식 기술 문서 최신화**:
    - `README.md`, `prompt.md`의 퀀트 전략 종합 요약표에 11번 `bot_11_jack_kellogg_vwap` 명세 추가
  - **패키지 메타데이터 및 배포 번들 동기화**:
    - `version.json`, `package.json`, `frontend/package.json`, `install/app/package.json` 버전을 `0.0.9`로 일괄 업데이트
    - Vite 빌드 및 독립형 배포 패키지(`install/app/`) 자동 동기화

---

### [0.0.8] - 2026-11-13
- **커밋 성격**: `feat`
- **커밋 메시지**: `feat: 실전 수익 통계 상단 이번달 1일 및 현재 평가자산 증감 표기, 월별 기록 및 그래프 시각화 추가 (v0.0.8)`
- **주요 내용**: 실전 수익 통계 상단 이번 달 1일 시점 평가자산, 현재 시점 평가자산, 증감액/율 표기, 월별 스냅샷 자동 기록 및 반응형 차트 구현
- **세부 변경사항**:
  - **월별 평가자산 스냅샷 DB 설계**:
    - SQLite 및 PostgreSQL 듀얼 DB에 `monthly_asset_snapshots` 테이블 신설 (`backend/db/index.mjs`)
    - 연월(`year_month`), 1일 평가자산(`month_start_asset`), 현재 평가자산(`current_asset`), 증감액(`change_krw`), 증감율(`change_pct`) 등 저장
  - **월별 자산 스냅샷 관리 서비스 개발**:
    - `backend/services/asset_snapshot_service.mjs` 신설
    - 토스증권 실계좌 실시간 잔고(`tossClient.getAccountBalance()`)와 연동하여 1일 평가자산 및 현재 시점 평가자산 자동 산출/저장
    - 스케줄러(`scheduler_service.mjs`) 5분 주기로 스냅샷 자동 갱신 및 월 단위 자동 보존 파이프라인 구축
    - 과거 월(9월, 10월) 비교 기준 시드 데이터 자동 초기화 지원
  - **통계 API 및 컨트롤러 확장**:
    - `backend/services/trade_service.mjs`: `getStats()` 내에 `monthlyAssets` 데이터 자동 탑재 및 `getMonthlyAssets()` 정적 메서드 추가
    - `backend/controllers/trade_controller.mjs` 및 `router.mjs`: 비동기 처리 파이프라인 정비 및 `GET /api/stats/monthly-assets` 엔드포인트 개설
  - **프론트엔드 통계 UI 및 인터랙티브 차트 구현**:
    - `frontend/src/components/stats/MonthlyAssetSection.jsx` 신설
    - 상단 3단 주요 지표 카드: 이번 달 1일 평가자산, 현재 시점 총 평가자산, 자산 증감액/증감율(늘어남 ▲ / 줄어듬 ▼ 배지)
    - 고해상도 SVG 기반 월별 보유 자산 증감 반응형 차트:
      - `월초 vs 월말 자산 총액 비교` 듀얼 바 차트 모드
      - `월별 순증감액 (+/-)` 0선 기준 모드
      - 막대 호버 시 툴팁 및 상세 금액 인터랙션 제공
    - `frontend/src/components/stats/StatsPanel.jsx` 최상단에 월별 자산 섹션 통합
  - **실전 봇 3개 복원 및 분배 방어 로직 개선**:
    - 봇 3개(`momentum_bot_real`, `scalping_bot_real`, `swing_bot_real`) 정상 활성화 및 예산 분배 비율 가드 보강 (`backend/services/bot_service.mjs`)
  - **배포 및 패키지 메타데이터 동기화**:
    - `version.json`, `package.json`, `frontend/package.json`, `install/app/package.json` 버전을 `0.0.8`로 일괄 업데이트
    - Vite 빌드 및 독립형 배포 패키지(`install/app/`) 자동 동기화

---

### [0.0.7] - 2026-11-12
- **커밋 성격**: `feat`
- **커밋 메시지**: `feat: 프로젝트 버전 체계(0.0.X) 확립, history.md 제정 및 웹 대시보드 버전 UI/API 연동`
- **주요 내용**: 프로젝트 버전 관리 체계(0.0.X) 확립, `history.md` 제정 및 웹 대시보드 전반 버전 표시 UI/API 연동
- **세부 변경사항**:
  - **버전 정책 수립**: Git 커밋 1건당 1씩 증가하는 `0.0.X` 버전 규칙 확립 및 단일 소스(`version.json`) 구축
  - **히스토리 문서화**: 프로젝트 기원(`0.0.1`)부터 현재까지의 전체 커밋 히스토리를 상세 정리한 `history.md` 신규 생성
  - **백엔드 연동**: `backend/config/version.mjs` 신설 및 `GET /api/health` 응답에 `version: APP_VERSION` 필드 탑재
  - **웹 대시보드 UI 연동**:
    - 사이드바 브랜드 타이틀 옆 실시간 버전 배지(`brand-version-badge`) 추가
    - 사이드바 최하단 시스템 정보에 버전 표기 연동
    - 메인 대시보드 하단 푸터(`app-footer`)에 버전 배지 추가
    - 환경설정(`SettingsPanel.jsx`) 내 6번째 섹션 `시스템 버전 및 릴리즈 정보` 신설
  - **패키지 메타데이터 동기화**: `package.json`, `frontend/package.json`, `install/app/package.json` 버전을 `0.0.7`로 통일
  - **배포 번들 빌드**: Vite 프로덕션 빌드 및 `/install` 독립형 배포 패키지(`install/app/frontend_dist`) 동기화 완료
  - **버전 범프 유틸리티**: 차기 커밋 시 자동 버전 관리를 돕는 `scripts/bump_version.mjs` 스크립트 제공

---

### [0.0.6] - 2026-11-12
- **커밋 해시**: `41eebe58f2e23e83c9e59626825cdf19926f92a0`
- **커밋 성격**: `fix`
- **커밋 메시지**: `fix: 푸터(Footer) 레이아웃 위치 오류 수정 및 하단 배치 고정`
- **세부 변경사항**:
  - **레이아웃 수정**: `App.jsx` 내 `footer` 요소를 수평 `app-container`의 flex 자식에서 `main-content` 내부 최하단으로 이동
  - **스타일 개선**: `styles.css` 내 `.main-content`에 `flex-direction: column` 적용 및 `.app-footer` 하단 밀착/패딩/여백 스타일 추가
  - **반응형 최적화**: 모바일(900px 및 480px 이하) 환경에서도 푸터가 메인 컨텐츠 영역 최하단에 자연스럽게 밀착되도록 조정
  - **배포 번들 동기화**: Vite 프로덕션 빌드 재수행 및 `/install` 독립형 배포 패키지(`frontend_dist`) 정적 애셋 갱신

---

### [0.0.5] - 2026-11-12
- **커밋 해시**: `96f2f3e22f1f7539f4dce5ce84945e5cb0fff419`
- **커밋 성격**: `docs`
- **커밋 메시지**: `docs: README.md 10대 퀀트 봇 명세 현행화, 듀얼 DB 정합성 통일 및 기본 패스코드 일원화`
- **세부 변경사항**:
  - **문서 현행화**: `README.md` 최상단에 Apache 2.0 라이선스 및 최신 기술 스택 배지 보강
  - **10대 퀀트 봇 명세 수록**: 구버전 3대 봇 설명 표를 실제 소스코드에 구현된 10대 퀀트 알고리즘 봇(단기 모멘텀, 골든크로스, 볼린저밴드, RSI 역추세, 수급 추종, 변동성 돌파 등) 명세로 전면 현행화
  - **듀얼 DB 아키텍처 정합성 통일**: 내장 SQLite(WAL 초고속 모드) ⨉ 외부 PostgreSQL 16 듀얼 DB 실시간 동기화 파이프라인 구조 명세 정비
  - **보안 패스코드 일원화**: 대시보드 기본 입장 패스코드를 초기값 `coin`으로 `README.md`, 설정 마법사 UI/서버, 배포 안내서 전반에 단일화
  - **디렉토리 구조 현행화**: `/install` 패키지 및 최신 디렉토리 트리 반영

---

### [0.0.4] - 2026-11-12
- **커밋 해시**: `7c4f3b1c4a66b2caacecf34ae67cbe2dc82d19cc`
- **커밋 성격**: `feat`
- **커밋 메시지**: `feat: 비개발자용 원클릭 독립 배포 패키지(/install), 웹 설정 마법사 및 DB 동기화 고도화`
- **세부 변경사항**:
  - **원클릭 배포 패키지 구축**: 비개발자 사용자를 위한 Windows(`AutoStockTrader_Windows_Run.bat`), Linux(`AutoStockTrader_Linux_Run.sh`) 독립형 실행 런처 및 종료 스크립트 작성
  - **독립 패키지 빌더**: 전체 프로젝트를 의존성 포함 배포형으로 패키징하는 `scripts/build_installer.mjs` 자동화 스크립트 구현
  - **웹 설정 마법사 (Setup Wizard)**: 최초 사용자를 위한 Step-by-Step 웹 설정 마법사(포트 3001) 및 독립 서버/UI 탑재
  - **DB 동기화 모듈 (pg_sync)**: SQLite WAL ⨉ PostgreSQL 16 실시간 백그라운드 동기화 모듈(`backend/db/pg_sync.mjs`) 탑재 및 DB 격리 안정화
  - **텔레그램 알림 연동**: 실전/가상 매매 체결 및 시스템 경고를 실시간 발송하는 `notification_service.mjs` 연동
  - **프론트엔드 예산 관리 바**: 실시간 실전 총예산 및 봇별 예산 배분 슬라이더 UI(`BudgetBar.jsx`) 추가 및 대시보드 연동
  - **컨테이너 오케스트레이션**: `Dockerfile` 및 `docker-compose.yml` 구성 파일 추가

---

### [0.0.3] - 2026-11-11
- **커밋 해시**: `79f725c4fd4cff1e0bf76f3ad13b45528060158a`
- **커밋 성격**: `feat`
- **커밋 메시지**: `feat: 키움/토스 하이브리드 국내·미국 주식 자동매매 및 Gemini LLM 듀얼 트랙 리스크 관리 고도화`
- **세부 변경사항**:
  - **하이브리드 브로커 파이프라인**: 
    - 키움 Open API (국내 0초 지연 실시간 호가/체결 시세)
    - 토스증권 Open API (미국 실시간 시세 및 0.0001주 단위 소수점/단주 매매)
    - 기존 KIS 클라이언트 대비 키움-토스 하이브리드 특화 구조로 엔진 개편
  - **Gemini LLM 듀얼 트랙 고도화**: 실시간 뉴스 감성 분석(Bull/Bear 점수화)과 시장 거시 체제(Regime Filter) 판별 듀얼 트랙 프롬프트 추론 최적화
  - **가상 경쟁 아레나(Virtual Arena)**: 10대 알고리즘 봇 실시간 시뮬레이션 매매 엔진(`virtual_engine.mjs`) 및 스케줄러 동기화 강화
  - **프론트엔드 UI 대대적 개편**: `HybridBoard`, `PositionsTable`, `StatsPanel`, `NewsPanel` 컴포넌트 기능 고도화

---

### [0.0.2] - 2026-11-10
- **커밋 해시**: `dfa3f720dbbfb4e69d0b08369cedecbdbf908dca`
- **커밋 성격**: `chore`
- **커밋 메시지**: `Create LICENSE`
- **세부 변경사항**:
  - **오픈소스 라이선스 제정**: `Apache License 2.0` 정식 라이선스 파일(`LICENSE`) 추가
  - **법적 권리 및 면책 조항 정의**: 시스템 사용에 따른 상업적 이용 가능 범위 및 투자 손실에 대한 개발자 면책 조항 법적 근거 마련

---

### [0.0.1] - 2026-11-09
- **커밋 해시**: `817bf2afb8b48eddcbedfc829ec7360c2d9460a9`
- **커밋 성격**: `feat`
- **커밋 메시지**: `초기화 후 재커밋`
- **세부 변경사항**:
  - **최초 베이스라인 시스템 구축**: 키움 Open API 시세 조회 및 토스/KIS 증권 매매 연동 백엔드 기반 구축
  - **백엔드 HTTP 서버**: Node.js 순수 HTTP 모듈 기반 고성능 경량 REST API 서버(`backend/node_server.mjs`) 및 라우터 구현
  - **리액트 대시보드 UI**: Vite + React 18 기반 5개 탭 네비게이션(실전 매매, 가상 아레나, 수익 통계, AI 뉴스, 환경설정) 단일 페이지 애플리케이션(SPA) 구축
  - **AI 감성 분석 워커**: Google Gemini LLM 기반 실시간 뉴스 수집 및 투자 리스크 분석 Python 파이프라인(`llm_filter_worker.py`) 연동
  - **데이터베이스 아키텍처**: 내장 SQLite 초고속 캐싱 및 외부 PostgreSQL 16 영구 스토리지 듀얼 데이터베이스 기본 설계
  - **시스템 관리 스크립트**: 원클릭 서비스 기동(`start_services.sh`), 종료(`stop_services.sh`), Cloudflare 보안 터널링(`start_tunnel.sh`) 제공
