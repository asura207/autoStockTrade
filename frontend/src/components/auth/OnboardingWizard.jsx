/**
 * [Antigravity-Comment]
 * @file OnboardingWizard.jsx
 * @description
 * Docker 또는 신규 환경에서 최초 실행 시(`onboardingRequired === true`) 대시보드 진입 전에
 * 필수 설정을 5단계(Step-by-Step)로 안내·검증·저장하는 초기 온보딩 마법사 컴포넌트입니다.
 */
import React, { useState } from 'react';
import { api } from '../../services/api';

function getKstDateString(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

const STEP_ITEMS = [
  { num: 1, label: '환경 점검 · 모드' },
  { num: 2, label: '보안 패스코드' },
  { num: 3, label: '증권사 API' },
  { num: 4, label: 'AI · 알림 연동' },
  { num: 5, label: '예산 · 시작하기' },
];

export default function OnboardingWizard({ status, onCompleted }) {
  const envInfo = status?.environment || {};
  const isDocker = Boolean(envInfo.isDocker);
  const defaultOllamaUrl = envInfo.defaultOllamaUrl || (isDocker ? 'http://host.docker.internal:11434' : 'http://127.0.0.1:11434');

  const [step, setStep] = useState(1);
  const [errorMsg, setErrorMsg] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Step 1: Account Mode
  const [accountMode, setAccountMode] = useState('VIRTUAL');

  // Step 2: Security Gate Passcode
  const [gatePasscode, setGatePasscode] = useState('');
  const [gatePasscodeConfirm, setGatePasscodeConfirm] = useState('');

  // Step 3: Kiwoom & Toss API Keys
  const [kiwoomSkip, setKiwoomSkip] = useState(false);
  const [kiwoomAppKey, setKiwoomAppKey] = useState('');
  const [kiwoomAppSecret, setKiwoomAppSecret] = useState('');

  const [tossSkip, setTossSkip] = useState(false);
  const [tossApiKey, setTossApiKey] = useState('');
  const [tossApiSecret, setTossApiSecret] = useState('');
  const [tossAccountNo, setTossAccountNo] = useState('');

  // Step 4: AI & Notifications
  const [geminiApiKey, setGeminiApiKey] = useState('');
  const [useLocalOllama, setUseLocalOllama] = useState(true);
  const [ollamaBaseUrl, setOllamaBaseUrl] = useState(defaultOllamaUrl);
  const [ollamaModel, setOllamaModel] = useState(envInfo.defaultOllamaModel || 'qwen3-news');
  const [telegramBotToken, setTelegramBotToken] = useState('');
  const [telegramChatId, setTelegramChatId] = useState('');
  const [discordWebhookUrl, setDiscordWebhookUrl] = useState('');

  // Step 5: Initial Budgets
  const [realBudget, setRealBudget] = useState(String(envInfo.defaultRealBudget || 10000000));
  const [virtualSeedPerBot, setVirtualSeedPerBot] = useState(String(envInfo.defaultVirtualSeedPerBot || 1000000));

  const validateCurrentStep = (targetStep = step) => {
    setErrorMsg('');

    if (targetStep === 2) {
      const code = gatePasscode.trim();
      if (code.length < 4) {
        setErrorMsg('보안 게이트 패스코드는 최소 4자 이상 입력해주세요.');
        return false;
      }
      if (code.toLowerCase() === 'coin') {
        setErrorMsg('초기 기본값(coin)은 보안상 사용할 수 없습니다. 본인만의 패스코드를 설정해주세요.');
        return false;
      }
      if (code !== gatePasscodeConfirm.trim()) {
        setErrorMsg('입력하신 보안 패스코드와 확인 패스코드가 일치하지 않습니다.');
        return false;
      }
    }

    if (targetStep === 3) {
      if (!kiwoomSkip) {
        const hasKwAny = Boolean(kiwoomAppKey.trim() || kiwoomAppSecret.trim());
        const hasKwAll = Boolean(kiwoomAppKey.trim() && kiwoomAppSecret.trim());
        if (hasKwAny && !hasKwAll) {
          setErrorMsg('키움증권 App Key와 App Secret을 모두 입력하거나, "나중에 등록" 체크박스를 선택해주세요.');
          return false;
        }
      }

      if (!tossSkip) {
        const hasTossAny = Boolean(tossApiKey.trim() || tossApiSecret.trim() || tossAccountNo.trim());
        const hasTossAll = Boolean(tossApiKey.trim() && tossApiSecret.trim() && tossAccountNo.replace(/[^0-9]/g, '').length >= 8);
        if (hasTossAny && !hasTossAll) {
          setErrorMsg('토스증권 API Key, API Secret, 숫자 계좌번호(8자리 이상)를 모두 입력하거나 "나중에 등록"을 선택해주세요.');
          return false;
        }
        if (accountMode === 'REAL' && !hasTossAll) {
          setErrorMsg('1단계에서 실전 매매(REAL) 모드를 선택하셨습니다. 토스증권 API 키와 계좌번호를 모두 입력하거나 1단계에서 가상 매매(VIRTUAL) 모드로 변경해주세요.');
          return false;
        }
      } else if (accountMode === 'REAL') {
        setErrorMsg('실전 매매(REAL) 모드에서는 토스증권 API 연동을 건너뛸 수 없습니다.');
        return false;
      }
    }

    if (targetStep === 4) {
      if (useLocalOllama && ollamaBaseUrl.trim()) {
        try {
          const parsed = new URL(ollamaBaseUrl.trim());
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            setErrorMsg('Ollama 서버 주소는 http:// 또는 https:// 로 시작해야 합니다.');
            return false;
          }
        } catch {
          setErrorMsg(`올바른 Ollama URL 형식이 아닙니다. (예: ${defaultOllamaUrl})`);
          return false;
        }
      }
      if (discordWebhookUrl.trim()) {
        try {
          const parsedHook = new URL(discordWebhookUrl.trim());
          if (parsedHook.protocol !== 'https:' && parsedHook.protocol !== 'http:') {
            setErrorMsg('디스코드 웹훅 URL 형식이 올바르지 않습니다.');
            return false;
          }
        } catch {
          setErrorMsg('디스코드 웹훅 URL 형식이 올바르지 않습니다.');
          return false;
        }
      }
    }

    if (targetStep === 5) {
      const rBudget = Number(realBudget);
      const vBudget = Number(virtualSeedPerBot);
      if (!Number.isFinite(rBudget) || rBudget < 100000) {
        setErrorMsg('실전 매매 기준 총 예산은 최소 100,000원 이상 입력해주세요.');
        return false;
      }
      if (!Number.isFinite(vBudget) || vBudget < 100000) {
        setErrorMsg('가상 아레나 봇당 시드 머니는 최소 100,000원 이상 입력해주세요.');
        return false;
      }
    }

    return true;
  };

  const handleNext = () => {
    if (!validateCurrentStep(step)) return;
    setStep((prev) => Math.min(5, prev + 1));
  };

  const handlePrev = () => {
    setErrorMsg('');
    setStep((prev) => Math.max(1, prev - 1));
  };

  const handleComplete = async () => {
    for (let s = 1; s <= 5; s += 1) {
      if (!validateCurrentStep(s)) {
        setStep(s);
        return;
      }
    }

    setIsSubmitting(true);
    setErrorMsg('');
    try {
      const payload = {
        account_mode: accountMode,
        security: {
          gate_passcode: gatePasscode.trim(),
        },
        kiwoom: {
          skip: kiwoomSkip || (!kiwoomAppKey.trim() && !kiwoomAppSecret.trim()),
          app_key: kiwoomAppKey.trim(),
          app_secret: kiwoomAppSecret.trim(),
        },
        toss: {
          skip: tossSkip || (!tossApiKey.trim() && !tossApiSecret.trim()),
          api_key: tossApiKey.trim(),
          api_secret: tossApiSecret.trim(),
          account_no: tossAccountNo.replace(/[^0-9]/g, ''),
        },
        ai: {
          gemini_api_key: geminiApiKey.trim(),
          use_local_ollama_news: useLocalOllama,
          ollama_base_url: ollamaBaseUrl.trim() || defaultOllamaUrl,
          ollama_news_model: ollamaModel.trim() || 'qwen3-news',
        },
        notifications: {
          telegram_bot_token: telegramBotToken.trim(),
          telegram_chat_id: telegramChatId.trim(),
          discord_webhook_url: discordWebhookUrl.trim(),
        },
        budget: {
          real_total_budget: Math.round(Number(realBudget) || 10000000),
          virtual_seed_per_bot: Math.round(Number(virtualSeedPerBot) || 1000000),
        },
      };

      const res = await api.completeOnboarding(payload);
      const authTime = res.authTime || Date.now();
      const authDate = res.authDate || getKstDateString(new Date(authTime));
      localStorage.setItem('kis_gate_passed', 'true');
      localStorage.setItem('kis_gate_auth_time', authTime.toString());
      localStorage.setItem('kis_gate_auth_date', authDate);
      onCompleted();
    } catch (err) {
      setErrorMsg(err.message || '초기 설정 저장 중 오류가 발생했습니다.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const cardStyle = {
    background: 'rgba(15, 23, 42, 0.75)',
    border: '1px solid rgba(51, 65, 85, 0.75)',
    borderRadius: '10px',
    padding: '16px 18px',
    marginBottom: '14px',
  };

  const labelStyle = {
    display: 'block',
    fontSize: '12.5px',
    fontWeight: 600,
    color: '#e2e8f0',
    marginBottom: '6px',
  };

  return (
    <div
      style={{
        minHeight: '100vh',
        background: 'radial-gradient(circle at top center, #132238 0%, #090d16 70%)',
        color: '#f1f5f9',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '28px 16px',
      }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: '820px',
          background: 'rgba(17, 24, 39, 0.96)',
          border: '1px solid rgba(56, 189, 248, 0.28)',
          borderRadius: '16px',
          boxShadow: '0 24px 50px rgba(0, 0, 0, 0.65)',
          overflow: 'hidden',
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: '24px 28px 18px',
            borderBottom: '1px solid rgba(51, 65, 85, 0.7)',
            background: 'rgba(15, 23, 42, 0.8)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
            <span
              style={{
                fontSize: '12px',
                fontWeight: 700,
                color: '#38bdf8',
                background: 'rgba(56, 189, 248, 0.14)',
                border: '1px solid rgba(56, 189, 248, 0.35)',
                padding: '4px 10px',
                borderRadius: '999px',
              }}
            >
              🪄 최초 실행 온보딩 마법사 {status?.version ? `(v${status.version})` : ''}
            </span>
            <span style={{ fontSize: '12px', color: '#94a3b8' }}>
              {isDocker ? '🐳 Docker 클린 컨테이너 환경' : '💻 로컬 실행 환경'} · Step {step} / 5
            </span>
          </div>
          <h1 style={{ fontSize: '21px', fontWeight: 800, marginTop: '10px', color: '#fff' }}>
            AutoStockTrader 초기 환경 설정 (Step-by-Step)
          </h1>
          <p style={{ fontSize: '13px', color: '#94a3b8', marginTop: '4px', lineHeight: 1.5 }}>
            개인 API 키와 DB가 깨끗하게 초기화된 상태입니다. 단계별로 필요한 정보를 입력하면 즉시 가동됩니다.
          </p>
        </div>

        {/* Stepper */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(5, minmax(0, 1fr))',
            gap: '6px',
            padding: '14px 28px',
            background: 'rgba(9, 13, 22, 0.85)',
            borderBottom: '1px solid rgba(51, 65, 85, 0.7)',
          }}
        >
          {STEP_ITEMS.map((item) => {
            const isActive = item.num === step;
            const isDone = item.num < step;
            return (
              <div
                key={item.num}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '7px',
                  fontSize: '12px',
                  fontWeight: isActive ? 700 : 500,
                  color: isActive ? '#38bdf8' : isDone ? '#34d399' : '#64748b',
                }}
              >
                <span
                  style={{
                    width: '22px',
                    height: '22px',
                    borderRadius: '50%',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: '11px',
                    fontWeight: 800,
                    flexShrink: 0,
                    background: isActive ? '#38bdf8' : isDone ? '#10b981' : '#1e293b',
                    color: isActive || isDone ? '#020617' : '#94a3b8',
                  }}
                >
                  {isDone ? '✓' : item.num}
                </span>
                <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {item.label}
                </span>
              </div>
            );
          })}
        </div>

        {/* Step Body */}
        <div style={{ padding: '26px 28px', minHeight: '390px' }}>
          {errorMsg && (
            <div
              style={{
                background: 'rgba(239, 68, 68, 0.14)',
                border: '1px solid rgba(248, 113, 113, 0.45)',
                color: '#fca5a5',
                borderRadius: '8px',
                padding: '11px 14px',
                fontSize: '13px',
                marginBottom: '16px',
                lineHeight: 1.45,
              }}
            >
              ⚠️ {errorMsg}
            </div>
          )}

          {/* STEP 1 */}
          {step === 1 && (
            <div>
              <h2 style={{ fontSize: '17px', fontWeight: 700, marginBottom: '6px' }}>
                1단계: 실행 컨테이너·데이터베이스 상태 확인 및 시작 모드 선택
              </h2>
              <p style={{ fontSize: '13px', color: '#94a3b8', marginBottom: '18px' }}>
                내장 DB와 런타임 연결 상태를 확인한 뒤 시작할 매매 모드를 선택해주세요.
              </p>

              <div style={cardStyle}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '12px' }}>
                  <div>
                    <div style={{ fontSize: '11.5px', color: '#94a3b8' }}>런타임 환경</div>
                    <div style={{ fontSize: '13.5px', fontWeight: 700, color: '#38bdf8', marginTop: '3px' }}>
                      {isDocker ? '🐳 Docker 컨테이너 스택' : `Node.js ${envInfo.nodeVersion || ''}`}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: '11.5px', color: '#94a3b8' }}>데이터베이스 연결</div>
                    <div style={{ fontSize: '13.5px', fontWeight: 700, color: '#34d399', marginTop: '3px' }}>
                      {envInfo.pgConnected
                        ? `🟢 PostgreSQL 16 연결됨 (${envInfo.pgDatabase || 'stock'})`
                        : '🟢 내장 SQLite (WAL 모드) 연결됨'}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: '11.5px', color: '#94a3b8' }}>초기 DB 상태</div>
                    <div style={{ fontSize: '13.5px', fontWeight: 700, color: '#e2e8f0', marginTop: '3px' }}>
                      ✨ 클린 초기화 완료 (11대 봇 준비)
                    </div>
                  </div>
                </div>
              </div>

              <div style={{ fontSize: '13px', fontWeight: 700, marginBottom: '10px', color: '#e2e8f0' }}>
                시작 매매 모드 선택
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '12px' }}>
                <div
                  onClick={() => setAccountMode('VIRTUAL')}
                  style={{
                    ...cardStyle,
                    marginBottom: 0,
                    cursor: 'pointer',
                    border: accountMode === 'VIRTUAL' ? '2px solid #38bdf8' : '1px solid rgba(51, 65, 85, 0.75)',
                    background: accountMode === 'VIRTUAL' ? 'rgba(56, 189, 248, 0.1)' : cardStyle.background,
                  }}
                >
                  <div style={{ fontSize: '11.5px', fontWeight: 700, color: '#34d399', marginBottom: '6px' }}>
                    🟢 추천 · 안전 시작
                  </div>
                  <div style={{ fontSize: '15px', fontWeight: 700, marginBottom: '6px' }}>
                    가상 경쟁 아레나 우선 시작 (VIRTUAL)
                  </div>
                  <div style={{ fontSize: '12.5px', color: '#94a3b8', lineHeight: 1.5 }}>
                    실제 주문 없이 11대 퀀트 전략 봇이 실시간 시세로 가상 모의투자를 먼저 수행합니다. API 키가 없어도 바로 시작할 수 있으며 언제든 실전으로 전환 가능합니다.
                  </div>
                </div>

                <div
                  onClick={() => {
                    setAccountMode('REAL');
                    setTossSkip(false);
                  }}
                  style={{
                    ...cardStyle,
                    marginBottom: 0,
                    cursor: 'pointer',
                    border: accountMode === 'REAL' ? '2px solid #f59e0b' : '1px solid rgba(51, 65, 85, 0.75)',
                    background: accountMode === 'REAL' ? 'rgba(245, 158, 11, 0.1)' : cardStyle.background,
                  }}
                >
                  <div style={{ fontSize: '11.5px', fontWeight: 700, color: '#fbbf24', marginBottom: '6px' }}>
                    ⚡ 실전 계좌 연동
                  </div>
                  <div style={{ fontSize: '15px', fontWeight: 700, marginBottom: '6px' }}>
                    실전 매매 모드 준비 (REAL)
                  </div>
                  <div style={{ fontSize: '12.5px', color: '#94a3b8', lineHeight: 1.5 }}>
                    3단계에서 토스증권 Open API 키와 계좌번호를 등록하여 실전 계좌 잔고 연동 및 실전 매매 준비 상태로 시작합니다.
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* STEP 2 */}
          {step === 2 && (
            <div>
              <h2 style={{ fontSize: '17px', fontWeight: 700, marginBottom: '6px' }}>
                2단계: 웹 대시보드 보안 게이트 패스코드 설정 (필수)
              </h2>
              <p style={{ fontSize: '13px', color: '#94a3b8', marginBottom: '18px' }}>
                외부 비인가 접속을 차단하기 위해 대시보드 입장 시 사용할 개인 보안 코드를 설정합니다. (자정마다 세션 자동 만료)
              </p>

              <div style={cardStyle}>
                <div style={{ marginBottom: '14px' }}>
                  <label style={labelStyle}>개인 보안 입장 코드 (4자 이상, 초기 기본값 &apos;coin&apos; 사용 불가)</label>
                  <input
                    type="password"
                    className="input-field"
                    value={gatePasscode}
                    onChange={(e) => setGatePasscode(e.target.value)}
                    placeholder="사용하실 보안 패스코드를 입력하세요"
                    autoFocus
                  />
                </div>
                <div>
                  <label style={labelStyle}>보안 입장 코드 확인</label>
                  <input
                    type="password"
                    className="input-field"
                    value={gatePasscodeConfirm}
                    onChange={(e) => setGatePasscodeConfirm(e.target.value)}
                    placeholder="동일한 패스코드를 한 번 더 입력하세요"
                  />
                </div>
              </div>

              <div style={{ fontSize: '12px', color: '#94a3b8', lineHeight: 1.5 }}>
                🔒 설정하신 패스코드는 평문으로 API나 백업 파일에 절대 노출되지 않으며, HMAC-SHA256 서명 HttpOnly 쿠키 인증에 사용됩니다.
              </div>
            </div>
          )}

          {/* STEP 3 */}
          {step === 3 && (
            <div>
              <h2 style={{ fontSize: '17px', fontWeight: 700, marginBottom: '6px' }}>
                3단계: 증권사 Open API 키 연동 (키움증권 시세 ⨉ 토스증권 매매)
              </h2>
              <p style={{ fontSize: '13px', color: '#94a3b8', marginBottom: '16px' }}>
                발급받은 API 키가 있다면 입력하고, 아직 없다면 아래 체크박스를 선택하거나 비워두고 대시보드 [환경설정]에서 나중에 등록할 수 있습니다.
              </p>

              {/* Kiwoom */}
              <div style={cardStyle}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
                  <div style={{ fontSize: '14px', fontWeight: 700 }}>📊 키움증권 Open API (국내 실시간 시세 · 호가)</div>
                  <label style={{ fontSize: '12px', color: '#38bdf8', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <input
                      type="checkbox"
                      checked={kiwoomSkip}
                      onChange={(e) => setKiwoomSkip(e.target.checked)}
                    />
                    키 없이 무료 대체 시세로 먼저 시작 (나중에 등록)
                  </label>
                </div>
                {!kiwoomSkip && (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '12px' }}>
                    <div>
                      <label style={labelStyle}>App Key</label>
                      <input
                        type="text"
                        className="input-field"
                        value={kiwoomAppKey}
                        onChange={(e) => setKiwoomAppKey(e.target.value)}
                        placeholder="키움 Open API App Key"
                      />
                    </div>
                    <div>
                      <label style={labelStyle}>App Secret</label>
                      <input
                        type="password"
                        className="input-field"
                        value={kiwoomAppSecret}
                        onChange={(e) => setKiwoomAppSecret(e.target.value)}
                        placeholder="키움 Open API App Secret"
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* Toss */}
              <div style={cardStyle}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
                  <div style={{ fontSize: '14px', fontWeight: 700 }}>
                    ⚡ 토스증권 Open API (국내·미국 실전 주문 및 잔고)
                    {accountMode === 'REAL' && <span style={{ color: '#fbbf24', marginLeft: '6px', fontSize: '12px' }}>* 실전 모드 필수</span>}
                  </div>
                  {accountMode !== 'REAL' && (
                    <label style={{ fontSize: '12px', color: '#38bdf8', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <input
                        type="checkbox"
                        checked={tossSkip}
                        onChange={(e) => setTossSkip(e.target.checked)}
                      />
                      키 없이 가상 아레나 전용으로 시작 (나중에 등록)
                    </label>
                  )}
                </div>
                {!tossSkip && (
                  <>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '12px', marginBottom: '10px' }}>
                      <div>
                        <label style={labelStyle}>API Key (Client ID)</label>
                        <input
                          type="text"
                          className="input-field"
                          value={tossApiKey}
                          onChange={(e) => setTossApiKey(e.target.value)}
                          placeholder="토스증권 Open API Key"
                        />
                      </div>
                      <div>
                        <label style={labelStyle}>API Secret (Client Secret)</label>
                        <input
                          type="password"
                          className="input-field"
                          value={tossApiSecret}
                          onChange={(e) => setTossApiSecret(e.target.value)}
                          placeholder="토스증권 Open API Secret"
                        />
                      </div>
                    </div>
                    <div>
                      <label style={labelStyle}>토스증권 계좌번호 (하이픈 제외 숫자만 입력)</label>
                      <input
                        type="text"
                        className="input-field"
                        value={tossAccountNo}
                        onChange={(e) => setTossAccountNo(e.target.value)}
                        placeholder="예: 10000000000 (본인 계좌번호 숫자 입력)"
                      />
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

          {/* STEP 4 */}
          {step === 4 && (
            <div>
              <h2 style={{ fontSize: '17px', fontWeight: 700, marginBottom: '6px' }}>
                4단계: AI 시황·뉴스 분석 엔진 및 실시간 알림 설정 (선택)
              </h2>
              <p style={{ fontSize: '13px', color: '#94a3b8', marginBottom: '16px' }}>
                Google Gemini 또는 로컬 Ollama LLM을 연결하면 30분/1시간 주기 거시 레짐 판단이 활성화됩니다. 미입력 시에도 순수 퀀트 룰베이스 폴백으로 안전하게 동작합니다.
              </p>

              <div style={cardStyle}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                  <span style={{ fontSize: '14px', fontWeight: 700 }}>🤖 Google Gemini API Key</span>
                  <a
                    href="https://aistudio.google.com"
                    target="_blank"
                    rel="noreferrer"
                    style={{ fontSize: '12px', color: '#38bdf8', textDecoration: 'none' }}
                  >
                    AI Studio 키 발급 ↗
                  </a>
                </div>
                <input
                  type="password"
                  className="input-field"
                  value={geminiApiKey}
                  onChange={(e) => setGeminiApiKey(e.target.value)}
                  placeholder="Gemini API Key (선택 사항 — 비워두면 룰베이스/Ollama 폴백)"
                />
              </div>

              <div style={cardStyle}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
                  <span style={{ fontSize: '14px', fontWeight: 700 }}>🦙 로컬 Ollama 뉴스 분석기 연동</span>
                  <label style={{ fontSize: '12px', color: '#34d399', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <input
                      type="checkbox"
                      checked={useLocalOllama}
                      onChange={(e) => setUseLocalOllama(e.target.checked)}
                    />
                    로컬 Ollama 우선 사용 활성화
                  </label>
                </div>
                {useLocalOllama && (
                  <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: '12px' }}>
                    <div>
                      <label style={labelStyle}>Ollama 서버 URL</label>
                      <input
                        type="text"
                        className="input-field"
                        value={ollamaBaseUrl}
                        onChange={(e) => setOllamaBaseUrl(e.target.value)}
                        placeholder={defaultOllamaUrl}
                      />
                    </div>
                    <div>
                      <label style={labelStyle}>모델 태그명</label>
                      <input
                        type="text"
                        className="input-field"
                        value={ollamaModel}
                        onChange={(e) => setOllamaModel(e.target.value)}
                        placeholder="qwen3-news"
                      />
                    </div>
                  </div>
                )}
              </div>

              <div style={cardStyle}>
                <div style={{ fontSize: '14px', fontWeight: 700, marginBottom: '10px' }}>
                  🔔 텔레그램 / 디스코드 실시간 체결·리스크 경보 (선택)
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '10px', marginBottom: '10px' }}>
                  <div>
                    <label style={labelStyle}>Telegram Bot Token</label>
                    <input
                      type="password"
                      className="input-field"
                      value={telegramBotToken}
                      onChange={(e) => setTelegramBotToken(e.target.value)}
                      placeholder="선택 입력"
                    />
                  </div>
                  <div>
                    <label style={labelStyle}>Telegram Chat ID</label>
                    <input
                      type="text"
                      className="input-field"
                      value={telegramChatId}
                      onChange={(e) => setTelegramChatId(e.target.value)}
                      placeholder="선택 입력"
                    />
                  </div>
                </div>
                <div>
                  <label style={labelStyle}>Discord Webhook URL</label>
                  <input
                    type="text"
                    className="input-field"
                    value={discordWebhookUrl}
                    onChange={(e) => setDiscordWebhookUrl(e.target.value)}
                    placeholder="https://discord.com/api/webhooks/... (선택 입력)"
                  />
                </div>
              </div>
            </div>
          )}

          {/* STEP 5 */}
          {step === 5 && (
            <div>
              <h2 style={{ fontSize: '17px', fontWeight: 700, marginBottom: '6px' }}>
                5단계: 초기 운용 예산 설정 및 최종 확인
              </h2>
              <p style={{ fontSize: '13px', color: '#94a3b8', marginBottom: '16px' }}>
                초기 예산을 확인한 뒤 아래 시작 버튼을 클릭하면 모든 설정이 저장되고 대시보드가 즉시 열립니다.
              </p>

              <div style={{ ...cardStyle, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '14px' }}>
                <div>
                  <label style={labelStyle}>실전 매매 기준 총 예산 (원화 KRW)</label>
                  <input
                    type="number"
                    className="input-field"
                    min="100000"
                    step="100000"
                    value={realBudget}
                    onChange={(e) => setRealBudget(e.target.value)}
                  />
                  <div style={{ fontSize: '12px', color: '#34d399', marginTop: '4px' }}>
                    {(Number(realBudget) || 0).toLocaleString()}원 (토스 실계좌 연동 시 예수금 90% 기준으로 자동 동기화)
                  </div>
                </div>
                <div>
                  <label style={labelStyle}>가상 아레나 봇 1대당 초기 시드 (원화 KRW)</label>
                  <input
                    type="number"
                    className="input-field"
                    min="100000"
                    step="100000"
                    value={virtualSeedPerBot}
                    onChange={(e) => setVirtualSeedPerBot(e.target.value)}
                  />
                  <div style={{ fontSize: '12px', color: '#38bdf8', marginTop: '4px' }}>
                    봇당 {(Number(virtualSeedPerBot) || 0).toLocaleString()}원 · 11대 총 {((Number(virtualSeedPerBot) || 0) * 11).toLocaleString()}원
                  </div>
                </div>
              </div>

              <div style={cardStyle}>
                <div style={{ fontSize: '13.5px', fontWeight: 700, marginBottom: '10px', color: '#fff' }}>
                  📋 초기 설정 최종 요약
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '150px 1fr', rowGap: '7px', columnGap: '12px', fontSize: '12.5px' }}>
                  <span style={{ color: '#94a3b8' }}>시작 매매 모드</span>
                  <span style={{ fontWeight: 700, color: accountMode === 'REAL' ? '#fbbf24' : '#34d399' }}>
                    {accountMode === 'REAL' ? '실전 매매 모드 (REAL)' : '가상 경쟁 아레나 우선 (VIRTUAL)'}
                  </span>

                  <span style={{ color: '#94a3b8' }}>보안 패스코드</span>
                  <span>개인 전용 코드 설정 완료 ({gatePasscode.trim().length}자)</span>

                  <span style={{ color: '#94a3b8' }}>키움증권 API</span>
                  <span>{!kiwoomSkip && kiwoomAppKey.trim() ? '🟢 App Key 등록' : '⚪ 미등록 (무료 대체 시세 자동 폴백)'}</span>

                  <span style={{ color: '#94a3b8' }}>토스증권 API</span>
                  <span>{!tossSkip && tossApiKey.trim() ? '🟢 API Key · 계좌번호 등록' : '⚪ 미등록 (가상 매매 전용)'}</span>

                  <span style={{ color: '#94a3b8' }}>AI 시황 엔진</span>
                  <span>
                    {geminiApiKey.trim() ? 'Gemini API 연동' : 'Gemini 미등록'} ·{' '}
                    {useLocalOllama ? `Ollama ON (${ollamaModel || 'qwen3-news'})` : 'Ollama OFF'}
                  </span>

                  <span style={{ color: '#94a3b8' }}>실시간 알림</span>
                  <span>
                    {(telegramBotToken.trim() && telegramChatId.trim()) || discordWebhookUrl.trim()
                      ? '🟢 웹훅 알림 활성화'
                      : '⚪ 미설정 (대시보드에서 추후 등록 가능)'}
                  </span>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            padding: '18px 28px',
            borderTop: '1px solid rgba(51, 65, 85, 0.7)',
            background: 'rgba(15, 23, 42, 0.8)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <button
            type="button"
            className="btn-action"
            onClick={handlePrev}
            disabled={step === 1 || isSubmitting}
            style={{ visibility: step === 1 ? 'hidden' : 'visible', padding: '10px 18px' }}
          >
            ← 이전 단계
          </button>

          {step < 5 ? (
            <button
              type="button"
              className="btn-primary"
              onClick={handleNext}
              style={{ width: 'auto', padding: '10px 24px' }}
            >
              다음 단계 ({step}/5) →
            </button>
          ) : (
            <button
              type="button"
              className="btn-primary"
              onClick={handleComplete}
              disabled={isSubmitting}
              style={{
                width: 'auto',
                padding: '11px 28px',
                background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
              }}
            >
              {isSubmitting ? '초기 설정 저장 및 기동 중...' : '🚀 설정 완료 및 대시보드 시작하기'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
