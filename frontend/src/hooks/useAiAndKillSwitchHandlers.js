import { api } from "../services/api";
import { sendMarketAnalysisPushNotification, requestNotificationPermission } from "../services/notificationService";

export function useAiAndKillSwitchHandlers({
  aiQuota,
  briefingStreamRef,
  newsStreamRef,
  riskGuardStatus,
  setModalInfo,
  setAiBriefingText,
  setIsBriefingStreaming,
  setAiQuota,
  setLatestAnalysis,
  setAiDecisions,
  setAiNewsText,
  setIsAiNewsStreaming,
  setRiskGuardStatus,
  fetchRiskGuardStatus,
  fetchBots,
}) {
  /**
   * [Antigravity-Comment] AI 실시간 시장 분석 & 봇 진단 SSE 스트리밍 시작
   * - 토큰(`parsed.char`)을 누적 표시하다가 `parsed.done` 수신 시 쿼터/최신분석/판단목록을 일괄 갱신합니다.
   */
  const handleStartBriefing = () => {
    if ((aiQuota?.remainingManualCalls ?? 14) <= 0) {
      setModalInfo({
        title: '무료 API 호출 한도 안내',
        message: '금일 무료 api 호출 한도에 도달했습니다. 내일 다시 시도해주세요',
        type: 'warning',
      });
      return;
    }

    if (briefingStreamRef.current) briefingStreamRef.current.close();
    setAiBriefingText('');
    setIsBriefingStreaming(true);

    const es = api.createBriefingStream();
    briefingStreamRef.current = es;

    es.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data);
        if (parsed.quotaExceeded || parsed.error) {
          setIsBriefingStreaming(false);
          es.close();
          if (parsed.quota) setAiQuota(parsed.quota);
          else setAiQuota((prev) => ({ ...prev, remainingManualCalls: 0 }));
          setModalInfo({
            title: '무료 API 호출 한도 안내',
            message: parsed.message || '금일 무료 api 호출 한도에 도달했습니다. 내일 다시 시도해주세요',
            type: 'warning',
          });
          return;
        }
        if (parsed.char) setAiBriefingText((prev) => prev + parsed.char);
        if (parsed.done) {
          setIsBriefingStreaming(false);
          es.close();
          if (parsed.quota) setAiQuota(parsed.quota);
          if (parsed.latestAnalysis) setLatestAnalysis(parsed.latestAnalysis);
          if (parsed.decisions) setAiDecisions(parsed.decisions);
          const remCalls = parsed.quota?.remainingManualCalls ?? Math.max(0, (aiQuota?.remainingManualCalls ?? 14) - 1);
          const maxCalls = parsed.quota?.manualDailyLimit ?? (aiQuota?.manualDailyLimit ?? 14);
          setModalInfo({
            title: 'AI 실시간 시장 분석 & 봇 진단 완료',
            message: `실시간 시장 분석 및 봇 진단 브리핑이 최신화되었습니다.\n\n• 남은 금일 무료 API 호출 건수: ${remCalls} / ${maxCalls}회\n  (하루 전체 자동분석 예약 6회 제외)`,
            type: 'info',
          });
        }
      } catch {}
    };

    es.onerror = () => {
      setIsBriefingStreaming(false);
      es.close();
    };
  };

  /**
   * [Antigravity-Comment] 증시 뉴스 Gemini AI 심층 시황 분석 SSE 스트리밍 시작
   * - 사용자 클릭 제스처 시점에 브라우저 웹 알림 권한을 선요청해 두고, 스트리밍 완료(`parsed.done`) 시 웹푸시 + 차임벨 알림을 발송합니다.
   */
  const handleStartAiNews = () => {
    requestNotificationPermission();

    if ((aiQuota?.remainingManualCalls ?? 14) <= 0) {
      setModalInfo({
        title: '무료 API 호출 한도 안내',
        message: '금일 무료 api 호출 한도에 도달했습니다. 내일 다시 시도해주세요',
        type: 'warning',
      });
      return;
    }

    if (newsStreamRef.current) newsStreamRef.current.close();
    setAiNewsText('');
    setIsAiNewsStreaming(true);

    const es = api.createNewsStream();
    newsStreamRef.current = es;

    es.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data);
        if (parsed.quotaExceeded || parsed.error) {
          setIsAiNewsStreaming(false);
          es.close();
          if (parsed.quota) setAiQuota(parsed.quota);
          else setAiQuota((prev) => ({ ...prev, remainingManualCalls: 0 }));
          setModalInfo({
            title: '무료 API 호출 한도 안내',
            message: parsed.message || '금일 무료 api 호출 한도에 도달했습니다. 내일 다시 시도해주세요',
            type: 'warning',
          });
          return;
        }
        if (parsed.char) setAiNewsText((prev) => prev + parsed.char);
        if (parsed.done) {
          setIsAiNewsStreaming(false);
          es.close();
          // [Antigravity-Comment] 분석 완료 시 백그라운드 웹푸시 알림 및 2음 차임벨 사운드 트리거
          sendMarketAnalysisPushNotification({
            title: '시황 분석이 끝났습니다',
            body: '수집된 증시 뉴스에 대한 Gemini AI 심층 시황 분석이 완료되었습니다.',
            url: '/#news',
          });
          if (parsed.quota) setAiQuota(parsed.quota);
          const remCalls = parsed.quota?.remainingManualCalls ?? Math.max(0, (aiQuota?.remainingManualCalls ?? 14) - 1);
          const maxCalls = parsed.quota?.manualDailyLimit ?? (aiQuota?.manualDailyLimit ?? 14);
          setModalInfo({
            title: '증시 뉴스 AI 심층 분석 완료',
            message: `수집된 증시 뉴스에 대한 Gemini AI 심층 시황 분석이 완료되었습니다.\n\n• 남은 금일 무료 API 호출 건수: ${remCalls} / ${maxCalls}회\n  (하루 전체 자동분석 예약 6회 제외)`,
            type: 'info',
          });
        }
      } catch {}
    };

    es.onerror = () => {
      setIsAiNewsStreaming(false);
      es.close();
    };
  };

  /**
   * [Antigravity-Comment] 긴급 실전 정지(Daily Kill-Switch) 수동 발동 핸들러
   * - 모든 신규 실전 매수(BUY)만 즉시 차단하며, 기존 실전 보유 포지션의 손절/익절 청산(SELL) 및 가상 아레나는 정상 유지됩니다.
   */
  const handleEmergencyKillSwitch = () => {
    setModalInfo({
      type: 'confirm',
      confirmColor: 'danger',
      confirmText: '🚨 긴급 실전 정지 발동',
      title: '🚨 긴급 실전 정지(Kill-Switch) 발동 확인',
      message:
        '일일 실전 킬스위치(Daily Kill-Switch)를 즉시 발동하시겠습니까?\n\n' +
        '• 차단 범위: 모든 실전 봇·AI·수동 실전 신규 매수(BUY) 주문 즉시 전면 차단\n' +
        '• 보유 포지션 보호(Position Stickiness): 이미 보유 중인 REAL OPEN 포지션의 손절·익절·트레일링 스탑 감시 및 매도 청산(SELL)은 정상 유지됩니다.\n' +
        '• 가상 경쟁 아레나(Track A)는 영향 없이 계속 가동됩니다.\n\n' +
        '긴급 실전 정지를 발동하시겠습니까?',
      onConfirm: async () => {
        try {
          const res = await api.toggleRiskGuardKillSwitch('ACTIVATE', '대시보드 수동 긴급 실전 정지');
          if (res?.status) setRiskGuardStatus(res.status);
          else await fetchRiskGuardStatus();
          await fetchBots();
          setModalInfo({
            title: '🚨 긴급 실전 킬스위치 발동 완료',
            message: res?.message || '모든 실전 신규 매수가 전면 차단되었습니다.',
            type: 'warning',
          });
        } catch (err) {
          setModalInfo({ title: '킬스위치 발동 실패', message: err.message, type: 'error' });
        }
      },
    });
  };

  /**
   * [Antigravity-Comment] 발동 중인 일일 실전 킬스위치 수동 해제 핸들러
   * - 해제 시 다음 스케줄러 틱부터 신규 실전 매수 게이트가 복구되고 연속 주문 에러 카운터가 0으로 초기화됩니다.
   */
  const handleReleaseKillSwitch = () => {
    setModalInfo({
      type: 'confirm',
      confirmColor: 'success',
      confirmText: '🔓 킬스위치 해제',
      title: '🔓 일일 실전 킬스위치 해제 확인',
      message:
        '발동 중인 일일 실전 킬스위치를 수동 해제하시겠습니까?\n\n' +
        `• 현재 발동 사유: ${riskGuardStatus?.killSwitch?.reason || '일일 실전 킬스위치 발동 중'}\n` +
        '• 해제 시 다음 스케줄러 틱부터 실전 신규 매수 게이트가 정상 복구되며 연속 주문 에러 카운터가 0으로 초기화됩니다.',
      onConfirm: async () => {
        try {
          const res = await api.toggleRiskGuardKillSwitch('DEACTIVATE', '대시보드 수동 해제');
          if (res?.status) setRiskGuardStatus(res.status);
          else await fetchRiskGuardStatus();
          await fetchBots();
          setModalInfo({
            title: '🔓 킬스위치 해제 완료',
            message: res?.message || '일일 실전 킬스위치가 안전하게 해제되었습니다.',
            type: 'success',
          });
        } catch (err) {
          setModalInfo({ title: '킬스위치 해제 실패', message: err.message, type: 'error' });
        }
      },
    });
  };


  return {
    handleStartBriefing,
    handleStartAiNews,
    handleEmergencyKillSwitch,
    handleReleaseKillSwitch,
  };
}
