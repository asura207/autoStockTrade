import { api } from "../services/api";

export function useSettingsHandlers({
  bots,
  botRatios,
  setBots,
  budgetSettings,
  setModalInfo,
  setPurchasePriority,
  setGatePasscodeMeta,
  fetchSettingsAndBalance,
  fetchBots,
  fetchHealth,
  fetchLeaderboard,
}) {
  /**
   * [Antigravity-Comment] 가상 매매 총 운용 예산 및 봇별 비율 저장 (미수정 봇 비율은 기본 10% 폴백)
   */
  const handleSaveBudget = async () => {
    setModalInfo({
      type: 'confirm',
      confirmColor: 'success',
      confirmText: '💾 예산 저장',
      title: '💾 가상 운용 예산 저장 확인',
      message: `가상 매매 총 운용 자본금을 ${Number(budgetSettings.virtualTotalBudget || 10000000).toLocaleString()}원으로 저장하시겠습니까?`,
      onConfirm: async () => {
        const allocations = bots.map((b) => ({
          bot_id: b.bot_id,
          ratio: botRatios[b.bot_id] ?? Math.round((b.allocation_ratio || 0.1) * 100),
        }));

        try {
          const res = await api.saveBudgetSettings({
            virtualTotalBudget: budgetSettings.virtualTotalBudget,
            realTotalBudget: budgetSettings.realTotalBudget,
            botAllocations: allocations,
          });
          setModalInfo({ title: '예산 저장 완료', message: res.message, type: 'success' });
          fetchSettingsAndBalance();
          fetchBots();
        } catch (err) {
          setModalInfo({ title: '설정 저장 실패', message: err.message, type: 'error' });
        }
      },
    });
  };

  /** [Antigravity-Comment] 주식 구매 우선순위(KR_UNIT / US_UNIT / US_FRACTIONAL) JSON 직렬화 저장 */
  const handleSavePurchasePriority = async (newPriority) => {
    setModalInfo({
      type: 'confirm',
      confirmColor: 'success',
      confirmText: '💾 우선순위 저장',
      title: '🎯 주식 구매 우선순위 저장 확인',
      message: '변경하신 주식 구매 우선순위(1~3순위)를 저장하여 향후 자동/전략 매매에 적용하시겠습니까?',
      onConfirm: async () => {
        try {
          await api.saveSettings({
            settings: {
              purchase_priority: JSON.stringify(newPriority),
            },
          });
          setPurchasePriority(newPriority);
          const labels = {
            KR_UNIT: '국내 주식 1주 (온주)',
            US_UNIT: '미국 주식 1주 (온주)',
            US_FRACTIONAL: '미국 주식 소수점 금액',
          };
          const textList = newPriority.map((p, i) => `${i + 1}순위: ${labels[p] || p}`).join('\n');
          setModalInfo({
            title: '구매 우선순위 저장 완료',
            message: `주식 구매 우선순위가 성공적으로 저장되었습니다.\n\n${textList}`,
            type: 'success',
          });
          fetchSettingsAndBalance();
        } catch (err) {
          setModalInfo({ title: '우선순위 저장 실패', message: err.message, type: 'error' });
        }
      },
    });
  };

  /**
   * [Antigravity-Comment] 특정 봇의 익절/손절/거래대금/수식 파라미터(`config_json`) 무중단 저장
   * - 호출 컴포넌트(`SettingsPanel` 내 에디터)에서 에러 상태를 표시할 수 있도록 실패 시 에러를 rethrow합니다.
   */
  const handleSaveBotConfig = async (botId, payload) => {
    try {
      const res = await api.saveBotStrategyConfig(botId, payload);
      if (res && res.bots) {
        setBots(res.bots);
      } else {
        await fetchBots();
      }
      setModalInfo({
        title: '알고리즘 파라미터 저장 완료',
        message: `[${botId}] 봇의 목표 익절(+${payload.take_profit_pct}%), 손절(${payload.stop_loss_pct}%), 거래대금 및 수식 파라미터(config_json)가 성공적으로 저장되었습니다.\n\n다음 스케줄러 틱(7초)부터 즉시 가상 아레나와 실전 매매에 무중단 반영됩니다.`,
        type: 'success',
      });
      return res;
    } catch (err) {
      setModalInfo({
        title: '알고리즘 파라미터 저장 실패',
        message: err.message || '봇 파라미터 저장 중 오류가 발생했습니다.',
        type: 'error',
      });
      throw err;
    }
  };

  /** [Antigravity-Comment] 개별 또는 전체('ALL') 봇 전략 파라미터를 팩토리 기본값으로 복원 */
  const handleResetBotConfig = async (botId = 'ALL') => {
    try {
      const res = await api.resetBotStrategyConfig(botId);
      if (res && res.bots) {
        setBots(res.bots);
      } else {
        await fetchBots();
      }
      setModalInfo({
        title: '알고리즘 파라미터 기본값 복원 완료',
        message: botId === 'ALL'
          ? '11개 모든 퀀트 봇의 알고리즘 파라미터가 팩토리 기본값(Factory Default)으로 성공적으로 복원되었습니다.'
          : `봇 [${botId}]의 파라미터가 초기 권장 기본값으로 복원되었습니다.`,
        type: 'info',
      });
      return res;
    } catch (err) {
      setModalInfo({
        title: '기본값 복원 실패',
        message: err.message || '봇 기본값 복원 중 오류가 발생했습니다.',
        type: 'error',
      });
      throw err;
    }
  };

  /** [Antigravity-Comment] 시스템 보안 입장 코드(Passcode) 변경 저장 및 기본 코드('coin') 여부 메타 갱신 */
  const handleSaveGatePasscode = async (newPasscode) => {
    const cleanCode = (newPasscode || '').trim();
    if (cleanCode.length < 4) {
      setModalInfo({ title: '오류', message: '변경할 입장 코드는 최소 4자 이상이어야 합니다.', type: 'error' });
      return;
    }
    if (cleanCode.toLowerCase() === 'coin') {
      setModalInfo({ title: '보안 오류', message: '기본 입장 코드(coin)는 보안상 사용할 수 없습니다.', type: 'error' });
      return;
    }
    setModalInfo({
      type: 'confirm',
      confirmColor: 'success',
      confirmText: '🔑 입장 코드 변경',
      title: '🔑 시스템 입장 코드(Passcode) 변경 확인',
      message: '시스템 보안 입장 코드를 변경하시겠습니까?\n\n변경 후에는 새로운 입장 코드로 인증하셔야 시스템에 접속하실 수 있습니다.',
      onConfirm: async () => {
        try {
          await api.saveSettings({ settings: { gate_passcode: cleanCode } });
          setGatePasscodeMeta({ configured: true, isDefault: false });
          setModalInfo({
            title: '입장 코드 변경 완료',
            message: '시스템 보안 입장 코드가 안전하게 변경되었습니다.',
            type: 'success',
          });
          await fetchSettingsAndBalance();
        } catch (err) {
          setModalInfo({ title: '입장 코드 저장 실패', message: err.message, type: 'error' });
        }
      },
    });
  };

  /** [Antigravity-Comment] 증권사 Open API · Gemini · 로컬 Ollama AI 연동 키 설정 저장 */
  const handleSaveKeys = async (form, onSuccess) => {
    setModalInfo({
      type: 'confirm',
      confirmColor: 'success',
      confirmText: '🔑 설정 저장',
      title: '🔑 API / AI 연동 설정 변경 확인',
      message: '입력하신 증권사 Open API · Gemini · 로컬 Ollama AI 설정을 저장하시겠습니까?\n\n기존 설정 파일이 갱신됩니다.',
      onConfirm: async () => {
        try {
          const res = await api.saveSettings({ brokerConfig: form });
          setModalInfo({ title: '설정 갱신 완료', message: res.message, type: 'success' });
          if (onSuccess) onSuccess();
          await Promise.all([fetchSettingsAndBalance(), fetchHealth()]);
        } catch (err) {
          setModalInfo({ title: '오류', message: err.message, type: 'error' });
        }
      },
    });
  };

  /** [Antigravity-Comment] PostgreSQL DB 및 거래 원장 JSON 백업 파일 다운로드 트리거 */
  const handleExportBackup = () => {
    setModalInfo({
      type: 'confirm',
      confirmColor: 'success',
      confirmText: '📦 백업 다운로드',
      title: '📦 데이터베이스 백업 내보내기',
      message: '현재 PostgreSQL 데이터베이스 및 모든 설정/거래 원장을 백업 파일로 다운로드하시겠습니까?',
      onConfirm: () => {
        window.open('/api/backup/export', '_blank');
        setModalInfo({
          title: '백업 다운로드 시작',
          message: '데이터베이스 백업 파일 생성을 완료했습니다.\n\n브라우저 다운로드 폴더를 확인해 주세요.',
          type: 'info',
        });
      },
    });
  };

  /** [Antigravity-Comment] 사용자 수동 요청으로 실전 계좌 잔고/예수금 즉시 재동기화 */
  const handleUserRefreshBalance = async () => {
    try {
      await fetchSettingsAndBalance();
      setModalInfo({
        title: '실전 계좌 동기화 완료',
        message: '토스증권 실전 계좌의 실시간 예수금 및 보유 주식 평가 정보가 최신 상태로 갱신되었습니다.',
        type: 'info',
      });
    } catch (err) {
      setModalInfo({ title: '동기화 실패', message: err.message, type: 'error' });
    }
  };

  /** [Antigravity-Comment] 사용자 수동 요청으로 아레나 리더보드 및 봇 수익률 즉시 갱신 */
  const handleUserRefreshLeaderboard = async () => {
    try {
      await Promise.all([fetchLeaderboard(), fetchBots()]);
      setModalInfo({
        title: '아레나 리더보드 갱신 완료',
        message: '11대 퀀트 알고리즘의 실시간 누적 수익률, 거래 건수, 손익 지표가 최신 시세 기준으로 갱신되었습니다.',
        type: 'info',
      });
    } catch (err) {
      setModalInfo({ title: '갱신 실패', message: err.message, type: 'error' });
    }
  };

  /**
   * [Antigravity-Comment] 로컬 백업 JSON 파일을 FileReader로 읽어 `/api/backup/import`로 DB 원장 복원
   * - 401 응답 시 일반 API 래퍼와 동일하게 `kis:auth-expired` 이벤트를 발행합니다.
   */
  const handleImportBackup = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';

    if (!String(file.name || '').toLowerCase().endsWith('.json')) {
      setModalInfo({ title: '파일 형식 오류', message: '백업 복원은 .json 파일만 업로드할 수 있습니다.', type: 'error' });
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      setModalInfo({ title: '파일 크기 초과', message: '백업 파일 크기는 최대 10MB까지 지원합니다.', type: 'error' });
      return;
    }

    try {
      const reader = new FileReader();
      reader.onload = async (evt) => {
        try {
          const parsed = JSON.parse(evt.target.result);
          setModalInfo({
            type: 'confirm',
            confirmColor: 'danger',
            confirmText: '♻️ 백업 복원 실행',
            title: '⚠️ 데이터베이스 백업 복원 확인',
            message: `선택한 백업 파일(${file.name})로 시스템 설정 및 봇 파라미터를 복원하시겠습니까?\n\n복원 직전 현재 상태는 서버에 자동 스냅샷 백업됩니다.`,
            onConfirm: async () => {
              try {
                const res = await fetch('/api/backup/import', {
                  method: 'POST',
                  credentials: 'same-origin',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(parsed),
                });
                if (res.status === 401) {
                  window.dispatchEvent(new CustomEvent('kis:auth-expired'));
                }
                const data = await res.json();
                if (res.ok) {
                  setModalInfo({ title: '복원 성공', message: data.message, type: 'success' });
                  fetchSettingsAndBalance();
                  fetchBots();
                } else {
                  setModalInfo({ title: '복원 실패', message: data.message, type: 'error' });
                }
              } catch (err) {
                setModalInfo({ title: '복원 오류', message: err.message, type: 'error' });
              }
            },
          });
        } catch (err) {
          setModalInfo({ title: '파일 파싱 오류', message: err.message, type: 'error' });
        }
      };
      reader.readAsText(file);
    } catch (err) {
      setModalInfo({ title: '오류', message: err.message, type: 'error' });
    }
  };


  return {
    handleSaveBudget,
    handleSavePurchasePriority,
    handleSaveBotConfig,
    handleResetBotConfig,
    handleSaveGatePasscode,
    handleSaveKeys,
    handleExportBackup,
    handleUserRefreshBalance,
    handleUserRefreshLeaderboard,
    handleImportBackup,
  };
}
