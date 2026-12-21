import React, { useEffect, useRef, useState } from 'react';
import { usePageSelection } from '../../hooks/usePageSelection';
import { api } from '../../services/api';
import './DailyReviewPanel.css';

const statuses = { alert: '확인 필요', watch: '관찰', ok: '이상 없음', unknown: '평가 보류' };
const number = n => n.toLocaleString('ko-KR');
const percent = n => n == null ? '—' : n.toLocaleString('ko-KR', { maximumFractionDigits: 4 }) + '%';
const kst = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'short', timeStyle: 'short' });

const providers = { codex: 'Codex', antigravity: 'Antigravity CLI' };
const stages = { running: '분석 중', done: '완료', failed: '실패' };

function ReportQuestions({ date, provider, analysis, busy, reload }) {
  const [question, setQuestion] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const turns = analysis.turns || [];
  const disabled = busy || sending;
  async function submit(event) {
    event.preventDefault();
    if (!question.trim() || disabled) return;
    setSending(true);
    setError('');
    try {
      await api.askDailyReview(date, provider, {
        question: question.trim(), completedAt: analysis.completedAt, turn: turns.length,
      });
      setQuestion('');
      reload();
    } catch (err) {
      setError(err.message);
    } finally {
      setSending(false);
    }
  }
  return <section className="dr-chat">
    <h4>{providers[provider]}에 추가 질문</h4>
    {turns.map((turn, index) => <div className="dr-turn" key={index}>
      <p className="dr-question">{turn.question}</p>
      <p>{turn.answer}</p>
      <small className="dr-muted">{kst.format(new Date(turn.answered_at))} KST</small>
    </div>)}
    {analysis.pendingQuestion && <p role="status" className="dr-question">{analysis.pendingQuestion} · 답변 작성 중…</p>}
    {analysis.failedQuestion && <button type="button" onClick={() => setQuestion(analysis.failedQuestion)}>실패한 질문 불러오기</button>}
    <form onSubmit={submit}>
      <textarea aria-label="리포트 추가 질문" rows={3} maxLength={2000} value={question}
        placeholder="예) 실전 봇과 가상 봇의 매수 결과가 달랐던 이유는 무엇인가요?"
        disabled={disabled} onChange={e => setQuestion(e.target.value)} />
      <div className="dr-line">
        <small className="dr-muted">이 리포트와 최근 문답 6개를 함께 전송합니다. 계좌번호와 인증 정보는 입력하지 마세요.</small>
        <button className="dr-copy" type="submit" disabled={disabled || !question.trim()}>질문 보내기</button>
      </div>
      {error && <p role="alert" className="dr-alert">{error}</p>}
    </form>
  </section>;
}

function AnalysisPanel({ report, data, reload }) {
  const [provider, setProvider] = usePageSelection('reviewProvider', 'codex', id => Object.hasOwn(providers, id));
  const [sending, setSending] = useState({});
  const [errors, setErrors] = useState({});
  const results = { codex: data.analysis, antigravity: data.antigravity };
  const analysis = results[provider];
  const running = id => sending[id] || results[id]?.state === 'running';

  async function start(id) {
    setProvider(id);
    setErrors(prev => ({ ...prev, [id]: '' }));
    setSending(prev => ({ ...prev, [id]: true }));
    try {
      await api.analyzeDailyReview(report.date, id, results[id]?.completedAt);
      reload();
    } catch (e) {
      setErrors(prev => ({ ...prev, [id]: e.message }));
    } finally {
      setSending(prev => ({ ...prev, [id]: false }));
    }
  }

  return <section className="dr-codex">
    <div className="dr-line">
      <h3>수동 분석 요청</h3>
      <div className="dr-tools" role="group" aria-label="수동 분석 요청">
        {Object.entries(providers).map(([id, title]) =>
          <button key={id} type="button" className="dr-copy" disabled={running(id)} onClick={() => start(id)}>
            {title} {running(id) ? '분석 중…' : results[id]?.completedAt ? '재분석 요청' : '분석 요청'}
          </button>)}
      </div>
    </div>
    {data.automatic?.length > 0 && <p>매일 오전 9시 자동 분석 · {data.automatic.map(id => providers[id]).join(' · ')}</p>}
    <p className="dr-muted">선택한 도구에 저장된 점검 자료를 전송하며 서버 계정의 사용량이 차감될 수 있습니다.
      재분석이 완료되면 해당 도구의 기존 리포트를 교체하고 새 문답을 시작합니다. 코드 수정이나 주문은 실행하지 않습니다.</p>
    <div className="dr-tools" role="group" aria-label="분석 결과 보기">
      {Object.entries(providers).map(([id, title]) => {
        const stage = stages[results[id]?.state];
        return <button type="button" key={id} aria-pressed={provider === id} onClick={() => setProvider(id)}>
          {title} 리포트{stage && ' · ' + stage}
        </button>;
      })}
    </div>
    {running(provider) && <p role="status">최대 5분 걸릴 수 있습니다. 화면을 닫아도 분석은 계속됩니다.</p>}
    {!running(provider) && (errors[provider] || analysis?.message) &&
      <p role="alert" className="dr-alert">{errors[provider] || analysis.message}</p>}
    {analysis?.completedAt ? <>
      <span className="dr-ok">{providers[provider]} · 마지막 분석 완료 {kst.format(new Date(analysis.completedAt))} KST</span>
      <div className="dr-result">{analysis.text}</div>
      <ReportQuestions key={provider + analysis.completedAt} date={report.date} provider={provider}
        analysis={analysis} busy={running(provider)} reload={reload} />
    </> : !running(provider) && <p className="dr-muted">저장된 {providers[provider]} 리포트가 없습니다.</p>}
  </section>;
}

function ReviewPrompt({ report }) {
  const [message, setMessage] = useState('');
  const field = useRef(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(report.prompt);
      setMessage('수정 프롬프트를 복사했습니다.');
    } catch {
      const input = field.current;
      if (!input) return;
      input.closest('details').open = true;
      input.focus();
      input.select();
      let copied = false;
      try { copied = document.execCommand('copy'); } catch { /* 수동 복사 지원 */ }
      setMessage(copied ? '수정 프롬프트를 복사했습니다.' : '선택된 텍스트를 직접 복사해 주세요.');
    }
  }
  if (!report.prompt) return <p className="dr-muted">수정 검토 대상으로 분류된 항목이 없습니다.</p>;
  return <div className="dr-prompt">
    <div className="dr-line">
      <strong>수정 검토 후보 {report.issues.length}건</strong>
      <button type="button" className="dr-copy" onClick={copy}>수정 프롬프트 전체 복사</button>
    </div>
    {report.issues.map((item, i) => <div key={i}>
      {item.mode === 'REAL' ? '실전' : '가상'} · {item.market} · {item.bot} — {item.text}
    </div>)}
    <div role="status">{message}</div>
    <details>
      <summary>에이전트에게 전달할 내용 보기</summary>
      <textarea aria-label="수정 프롬프트" readOnly ref={field} value={report.prompt} rows={10} />
    </details>
  </div>;
}

function CostDetail({ m }) {
  if (!m.closed || m.costs == null) return null;
  if (m.missingCosts) return <><dt>비용 분석 보류</dt><dd>자료 누락 {number(m.missingCosts)}건</dd></>;
  return <>
    <dt>비용 차감 전 손익</dt><dd>{number(m.grossPnl)}원</dd>
    <dt>원장 수수료·세금</dt><dd>{number(m.costs)}원</dd>
    <dt>현행 요율 추정 비용</dt><dd>{number(m.estimatedCosts)}원</dd>
    <dt>비용 차감 후 손실 전환</dt><dd className={m.costLosses ? 'dr-watch' : ''}>{number(m.costLosses)}건</dd>
  </>;
}

function MarketDetail({ m, real }) {
  return <section className="dr-detail">
    <h4>{m.market === 'KR' ? '국내' : '미국'} · <span className={'dr-' + m.status}>{statuses[m.status]}</span></h4>
    {m.notes.map(note => <p key={note}>{note}</p>)}
    <dl>
      <dt>전략 평가 / 평가 전 제외</dt><dd>{number(m.evaluated)} / {number(m.excluded)}회</dd>
      <dt>BUY / 신호 후 차단</dt><dd>{number(m.signals)} / {number(m.postBlocked)}회</dd>
      <dt>신호율 / 이전 7일 신호율</dt><dd>{percent(m.signalPct)} / {percent(m.priorPct)}</dd>
      {real && <><dt>매수 주문 시도</dt><dd>{m.attempts}건</dd>
        <dt>주문 실패 / 미확정·대사 대기</dt><dd>{m.failedOrders} / {m.pending}건</dd></>}
      <dt>매수 / 청산 / 수익 청산</dt><dd>{m.buys} / {m.closed} / {m.wins}건</dd>
      <CostDetail m={m} />
      <dt>실현손익</dt><dd>{number(m.pnl)}원</dd>
    </dl>
    {!!m.reasons.length && <><h5>주요 차단·미충족 사유</h5>
      {m.reasons.slice(0, 3).map(r => <p key={r.version + r.name}>{r.name} · {number(r.count)}회 (v{r.version})</p>)}</>}
    {!!m.conditions.length && <><h5>세부 조건 · 탈락 / 평가 · 자료 부족</h5>
      {m.conditions.map(c => <p key={c.version + c.name}>{c.name} (v{c.version}) · {number(c.failed)} / {number(c.evaluated)}회
        {' '}({percent(c.failurePct)}) · 부족 {number(c.missing)}회</p>)}</>}
    <p className="dr-muted">관측 버전 {m.versions.join(', ') || '없음'}</p>
  </section>;
}

function BotGroup({ rows, real }) {
  return <section>
    <h3>{real ? '실전 배치 및 활동 봇' : '가상 봇'} <span className="dr-muted">{rows.length}대</span></h3>
    {!rows.length && <p className="dr-muted">대상 봇이 없습니다.</p>}
    {rows.map(row => <details className="dr-bot" key={row.id}>
      <summary>
        <span className="dr-name"><b>{row.name}</b>
          <small>{row.id} · {real && !row.selected && !row.running ? '전일 활동' : row.running ? '가동' : '정지'}</small>
        </span>
        {row.markets.map(m => <span className="dr-market" key={m.market}>
          <b>{m.market} <span className={'dr-' + m.status}>{statuses[m.status]}</span></b>
          <small>신호 {number(m.signals)} · 매수 {number(m.buys)} · {number(m.pnl)}원</small>
        </span>)}
      </summary>
      <div className="dr-columns">{row.markets.map(m => <MarketDetail key={m.market} m={m} real={real} />)}</div>
    </details>)}
  </section>;
}

function ExitComparison({ report }) {
  if (!report.exitReview) return null;
  const eligible = report.exitReview.filter(r => r.paired);
  const pairs = eligible.filter(r => r.alternative);
  const won = x => number(Math.round(x)) + '원';
  const mode = x => x === 'REAL' ? '실전' : '가상';
  const delta = pairs.reduce((s,r) => s + r.alternative.delta, 0);
  const time = ms => new Date(ms).toLocaleTimeString('ko-KR',{timeZone:'Asia/Seoul',hour12:false});
  return <section>
    <h3>청산 후 가격과 전략 비교</h3>
    <div className="dr-detail">
      <strong>BOT 08 가상 · VWAP 이탈 0.5% → 0.6%</strong>
      <p>비교 가능 {pairs.length} / {eligible.length}건
        {pairs.length > 0 && <> · 추정 순손익 차이 {won(delta)} · 개선 {pairs.filter(r=>r.alternative.delta>0).length}건</>}</p>
      <p className="dr-muted">동일 진입을 기준으로 다음 분부터 분봉 종가로 청산 조건을 다시 평가합니다. 30분까지 신호가 없으면 그때 평가합니다. 매수 1호가가 없으면 종가를 사용하며 매도 비용을 반영합니다. 장중 경로와 재진입은 반영하지 않습니다.</p>
    </div>
    <details>
      <summary>청산별 관측 가격과 손익 ({report.exitReview.length}건)</summary>
      <p className="dr-muted">정규장 수신 시세 기준입니다. 각 목표 시각부터 1분 이내에 관측한 첫 분봉 종가를 표시합니다. 자료가 없으면 —로 표시합니다.</p>
      <div className="table-wrapper"><table className="custom-table">
        <thead><tr>{['모드 / 종목','봇 / 청산 시각(KST)','청산가','5분','15분','30분','원장 순손익','0.6% 추정 순손익','차이 / 사유'].map(h=><th key={h}>{h}</th>)}</tr></thead>
        <tbody>{report.exitReview.map(r => <tr key={r.id}>
          <td>{mode(r.mode)} · {r.code}</td><td>{r.bot}<br/>{time(r.sold)}</td><td>{won(r.price)}</td>
          {r.prices.map((p,i)=><td key={i}>{p == null ? '—' : won(p)}</td>)}
          <td>{won(r.pnl)}</td>
          <td>{r.alternative ? won(r.alternative.pnl) : r.paired ? '비교 보류' : '—'}</td>
          <td>{r.alternative ? <>{won(r.alternative.delta)} · {r.alternative.reason}</> : '—'}</td>
        </tr>)}</tbody>
      </table></div>
    </details>
    <details>
      <summary>최근 30일 매수 버전별 성과</summary>
      <p className="dr-muted">대상일까지 시장 현지 청산일 기준입니다. 수익률은 순손익 합계 ÷ 청산분 매수 원금 합계입니다. 버전별 거래 기간과 표본이 다릅니다.</p>
      <div className="table-wrapper"><table className="custom-table">
        <thead><tr>{['봇','모드','시장','매수 버전','청산','승률','원금','순손익','수익률'].map(h=><th key={h}>{h}</th>)}</tr></thead>
        <tbody>{report.versionPerformance.map(r=><tr key={[r.bot,r.mode,r.market,r.version].join('/')}>
          <td>{r.bot}</td><td>{mode(r.mode)}</td><td>{r.market}</td><td>{r.version}</td>
          <td>{r.closed}건</td><td>{(100*r.wins/r.closed).toFixed(1)}%</td>
          <td>{won(r.principal)}</td><td>{won(r.pnl)}</td><td>{r.returnPct.toFixed(2)}%</td>
        </tr>)}</tbody>
      </table></div>
    </details>
  </section>;
}

export default function DailyReviewPanel() {
  const [date, setDate] = usePageSelection('reviewDate', '', day => /^\d{4}-\d{2}-\d{2}$/.test(day));
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const polling = data?.analysis?.state === 'running' || data?.antigravity?.state === 'running';
  useEffect(() => {
    let active = true;
    let timer;
    const load = async () => {
      try {
        const result = await api.getDailyReview(date);
        if (active) { setData(result); setError(''); }
      } catch (err) {
        if (active) setError(err.message);
      } finally {
        if (active) timer = setTimeout(load, polling ? 3000 : 60000);
      }
    };
    load();
    return () => { active = false; clearTimeout(timer); };
  }, [date, refresh, polling]);
  const report = data?.report;
  const markets = report?.rows.flatMap(row => row.markets) || [];
  return <section className="daily-review">
    <div className="dr-line">
      <div><h2>일별 점검</h2><p className="dr-muted">매일 오전 9시 · 한국시간</p></div>
      <div className="dr-tools">
        <select aria-label="점검일" value={date} onChange={e => { setData(null); setDate(e.target.value); }}>
          <option value="">최신 보고서</option>
          {date && !data && <option value={date}>{date}</option>}
          {data?.dates.map(d => <option key={d} value={d}>{d}</option>)}
        </select>
        <button type="button" onClick={() => setRefresh(n => n + 1)}>새로고침</button>
      </div>
    </div>
    {error && <p role="alert" className="dr-alert">점검 보고서 조회 실패 · {error}</p>}
    {!error && !data && <p>점검 기록을 불러오는 중입니다.</p>}
    {data && !report && <p>아직 저장된 보고서가 없습니다. 다음 오전 9시에 첫 점검을 진행합니다.</p>}
    {report && <>
      <p>점검일 {report.date} · 대상 {report.day} (시장 현지일) · 생성 {kst.format(new Date(report.generatedAt))} KST · v{report.version}</p>
      <div className="dr-counts">{Object.entries(statuses).map(([key, text]) =>
        <div key={key}><span className={'dr-' + key}>{text}</span><strong>{markets.filter(m => m.status === key).length}</strong></div>)}</div>
      <p className="dr-muted">봇별 국내·미국을 각각 집계합니다. 봇 이름을 누르면 조건별 탈락률과 주문 내역을 볼 수 있습니다.</p>
      {report.costSummary && <section>
        <h3>청산 손익과 거래비용</h3>
        <div className="dr-columns">{Object.entries(report.costSummary).map(([mode, m]) =>
          <section className="dr-detail" key={mode}>
            <b>{mode === 'REAL' ? '실전' : '가상'} · 청산 {number(m.closed)}건</b>
            <dl><CostDetail m={m} />
              <dt>원장 순손익</dt><dd><strong>{number(m.pnl)}원</strong></dd>
            </dl>
          </section>)}</div>
        <p className="dr-muted">추정 비용은 청산 건별 매수·매도 금액에 현재 설정된 요율을 적용한 비교값입니다. 원장 순손익에는 다시 차감하지 않습니다. 환전 비용과 슬리피지는 별도 추정하지 않습니다.</p>
      </section>}
      <ExitComparison report={report} />
      <AnalysisPanel key={'analysis-' + report.date} report={report} data={data}
        reload={() => setRefresh(n => n + 1)} />
      <ReviewPrompt key={report.date} report={report} />
      <details className="dr-help">
        <summary>판정 기준과 집계 범위</summary>
        <p>평가 100회 이상 신호 없음, 신호 후 차단·미매수, 수익 청산 없이 3건 이상 손실을 관찰합니다. 당일과 이전 7일 각각 평가 100회 이상이고 이전 BUY가 10회 이상이면 신호율 80% 이상 감소도 표시합니다. 무거래만으로 오류를 판정하지 않습니다.</p>
        <p>실패·미확정 주문, 통계 불일치, 자료 부족 5회 이상이면서 20% 이상이면 수정 검토 후보입니다. 프롬프트 복사는 매매 설정을 바꾸지 않습니다.</p>
        <p>신호율은 반복 평가 대비 BUY 비율입니다. 이전 7일은 직전 7개 달력일 합계입니다. 세부 조건은 동시 탈락이 가능하며 미평가와 자료 부족은 분모에서 제외합니다.</p>
        <p>당일 여러 버전의 신호를 합산합니다. 주문·체결은 해당 봇 원장 기준이며 분할 청산은 건별로 셉니다. 배치·가동 및 주문 상태는 보고서 생성 시점 기준입니다.</p>
      </details>
      <BotGroup real rows={report.rows.filter(row => row.mode === 'REAL')} />
      <BotGroup rows={report.rows.filter(row => row.mode === 'VIRTUAL')} />
    </>}
  </section>;
}
