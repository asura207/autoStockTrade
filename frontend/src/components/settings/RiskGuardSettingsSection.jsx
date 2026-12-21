import React, { useState } from "react";
import { api } from "../../services/api";

/**
 * [Antigravity-Comment]
 * 실전 주문 안전 방화벽(Pre-Trade Risk Guard) 및 일일 킬스위치 제어 섹션 컴포넌트.
 *
 * 주요 역할:
 * - 킬스위치 상태, 금일 실전 매수 횟수, 금일 누적 실전 손익, 연속 오류/쿨다운 KPI 실시간 표시
 * - 방화벽 한도 설정(1회 최대 주문 금액, 일일 최대 매수 횟수, 일일 손실 킬스위치 %, 손절/일반 쿨다운 분, 연속 오류 상한, 당일 재진입 금지, 익영업일 자동 해제) 편집 및 저장
 * - 실계좌 잔고 수동 즉시 대사(`api.runRiskGuardReconcile`), 종목별 쿨다운/대사 잠금 해제(`api.deleteRiskGuardCooldown`), 긴급 정지/해제 제어
 * - 최근 방화벽 차단 및 킬스위치 감사 로그 테이블 렌더링
 *
 * @param {object} props
 * @param {object|null} [props.riskGuardStatus=null] - 상위에서 전달받은 Risk Guard 상태 (없으면 마운트 시 API 직접 조회)
 * @param {Function} [props.onRefreshRiskGuard] - 저장/대사/잠금 해제 후 상위 상태 동기화 콜백
 * @param {Function} [props.onEmergencyKillSwitch] - 긴급 실전 정지(킬스위치 발동) 콜백
 * @param {Function} [props.onReleaseKillSwitch] - 킬스위치 해제 콜백
 * @param {Function} [props.onShowModal] - 작업 결과/오류 알림 모달 표시 콜백
 * @returns {JSX.Element}
 */
export function RiskGuardSettingsSection({
  riskGuardStatus = null,
  onRefreshRiskGuard,
  onEmergencyKillSwitch,
  onReleaseKillSwitch,
  onShowModal,
}) {
  // [Antigravity-Comment] 방화벽 실시간 상태 스냅샷 (killSwitch, settings, activeCooldowns, recentLogs 등)
  const [status, setStatus] = useState(riskGuardStatus);
  // [Antigravity-Comment] 1회 주문 Fat-Finger 방지 최대 금액 상한 (단위: 원, 기본값 1,000,000원)
  const [maxSingleOrder, setMaxSingleOrder] = useState(1000000);
  // [Antigravity-Comment] 일일 실전 신규 매수 허용 최대 횟수 (단위: 회, 기본값 20회)
  const [maxDailyOrders, setMaxDailyOrders] = useState(20);
  // [Antigravity-Comment] 일일 누적 실전 손실 킬스위치 발동 한도 (단위: % 음수, 기본값 -3.0%)
  const [dailyLossLimitPct, setDailyLossLimitPct] = useState(-3.0);
  // [Antigravity-Comment] 연속 주문 실패 시 킬스위치를 발동할 임계 횟수 (단위: 회, 기본값 3회)
  const [maxConsecErrors, setMaxConsecErrors] = useState(3);
  // [Antigravity-Comment] 손절 청산 후 동일 종목 재진입 금지 쿨다운 시간 (단위: 분, 기본값 60분)
  const [stoplossCooldownMin, setStoplossCooldownMin] = useState(60);
  // [Antigravity-Comment] 일반 익절/청산 후 동일 종목 최소 쿨다운 시간 (단위: 분, 기본값 5분)
  const [uniqueVirtual, setUniqueVirtual] = useState(true);
  const [virtualCap, setVirtualCap] = useState(0);
  const [normalCooldownMin, setNormalCooldownMin] = useState(5);
  // [Antigravity-Comment] 손절 종목 당일(KST) 재진입 전면 차단 여부 (기본값 false)
  const [banSameDay, setBanSameDay] = useState(false);
  // [Antigravity-Comment] 익영업일 08:50 KST에 발동된 킬스위치를 자동 해제할지 여부 (안전상 기본값 false)
  const [autoResetNextDay, setAutoResetNextDay] = useState(false);
  // [Antigravity-Comment] 방화벽 설정 저장 요청 진행 중 여부
  const [saving, setSaving] = useState(false);
  // [Antigravity-Comment] 실계좌 수동 잔고 대사 요청 진행 중 여부
  const [reconciling, setReconciling] = useState(false);

  /**
   * [Antigravity-Comment]
   * API 응답 또는 props로 전달된 방화벽 상태 객체에서 각 설정 입력 폼 상태를 일괄 동기화한다.
   *
   * @param {object|null} st - Risk Guard 상태 객체
   * @returns {void}
   */
  const syncFromStatus = React.useCallback((st) => {
    if (!st) return;
    setStatus(st);
    const s = st.settings || {};
    setUniqueVirtual(s.guard_virtual_unique ?? true);
    setVirtualCap(s.guard_virtual_symbol_krw ?? 0);
    if (s.guard_max_single_order_krw !== undefined) setMaxSingleOrder(s.guard_max_single_order_krw);
    if (s.guard_max_daily_real_orders !== undefined) setMaxDailyOrders(s.guard_max_daily_real_orders);
    if (s.guard_daily_loss_limit_pct !== undefined) setDailyLossLimitPct(s.guard_daily_loss_limit_pct);
    if (s.guard_max_consecutive_errors !== undefined) setMaxConsecErrors(s.guard_max_consecutive_errors);
    if (s.guard_stoploss_cooldown_min !== undefined) setStoplossCooldownMin(s.guard_stoploss_cooldown_min);
    if (s.guard_normal_exit_cooldown_min !== undefined) setNormalCooldownMin(s.guard_normal_exit_cooldown_min);
    if (s.guard_stoploss_ban_same_day !== undefined) setBanSameDay(Boolean(s.guard_stoploss_ban_same_day));
    if (s.guard_auto_reset_next_day !== undefined) setAutoResetNextDay(Boolean(s.guard_auto_reset_next_day));
  }, []);

  // [Antigravity-Comment] 상위 prop(riskGuardStatus)이 있으면 우선 동기화하고, 없으면 독립 마운트 시 API로 초기 상태를 폴백 조회
  React.useEffect(() => {
    if (riskGuardStatus) {
      syncFromStatus(riskGuardStatus);
    } else {
      api.getRiskGuardStatus().then((res) => syncFromStatus(res)).catch(() => {});
    }
  }, [riskGuardStatus, syncFromStatus]);

  /**
   * [Antigravity-Comment]
   * 입력된 안전 방화벽 한도 설정을 백엔드(`api.saveRiskGuardSettings`)에 저장하고 상태를 재동기화한다.
   * 일일 손실 한도(%)는 양수 오입력을 방지하기 위해 항상 음수(`-Math.abs(...)`)로 정규화한다.
   *
   * @returns {Promise<void>}
   */
  const handleSaveGuard = async () => {
    setSaving(true);
    try {
      const res = await api.saveRiskGuardSettings({
        guard_max_single_order_krw: Number(maxSingleOrder),
        guard_max_daily_real_orders: Number(maxDailyOrders),
        guard_daily_loss_limit_pct: -Math.abs(Number(dailyLossLimitPct || -3.0)),
        guard_max_consecutive_errors: Number(maxConsecErrors),
        guard_stoploss_cooldown_min: Number(stoplossCooldownMin),
        guard_virtual_unique: uniqueVirtual,
        guard_virtual_symbol_krw: Number(virtualCap),
        guard_normal_exit_cooldown_min: Number(normalCooldownMin),
        guard_stoploss_ban_same_day: banSameDay,
        guard_auto_reset_next_day: autoResetNextDay,
      });
      if (res?.status) syncFromStatus(res.status);
      if (onRefreshRiskGuard) await onRefreshRiskGuard();
      if (onShowModal) {
        onShowModal({
          title: '🛡️ 안전 방화벽 설정 저장 완료',
          message: res?.message || '실전 주문 안전 방화벽 한도가 성공적으로 반영되었습니다.',
          type: 'success',
        });
      }
    } catch (err) {
      if (onShowModal) {
        onShowModal({ title: '방화벽 설정 저장 실패', message: err.message, type: 'error' });
      }
    } finally {
      setSaving(false);
    }
  };

  /**
   * [Antigravity-Comment]
   * 특정 종목에 걸려 있는 손절 쿨다운 또는 대사 잠금(`RECONCILE_REQUIRED`)을 수동 해제한다.
   *
   * @param {string} symbol - 잠금 해제할 종목 코드
   * @returns {Promise<void>}
   */
  const handleClearCooldown = async (symbol) => {
    try {
      const res = await api.deleteRiskGuardCooldown(symbol);
      if (res?.status) syncFromStatus(res.status);
      if (onRefreshRiskGuard) await onRefreshRiskGuard();
      if (onShowModal) {
        onShowModal({
          title: '종목 잠금 해제 완료',
          message: res?.message || `[${symbol}] 쿨다운/대사 잠금이 해제되었습니다.`,
          type: 'info',
        });
      }
    } catch (err) {
      if (onShowModal) {
        onShowModal({ title: '잠금 해제 실패', message: err.message, type: 'error' });
      }
    }
  };

  /**
   * [Antigravity-Comment]
   * 로컬 DB 포지션/예수금 원장과 토스증권 실계좌 잔고를 즉시 비교·대사(`api.runRiskGuardReconcile`)한다.
   * 불일치(`mismatches`)가 감지되면 경고 모달로 사용자에게 알린다.
   *
   * @returns {Promise<void>}
   */
  const handleManualReconcile = async () => {
    setReconciling(true);
    try {
      const res = await api.runRiskGuardReconcile();
      if (res?.status) syncFromStatus(res.status);
      if (onRefreshRiskGuard) await onRefreshRiskGuard();
      if (onShowModal) {
        onShowModal({
          title: '🔄 실계좌 잔고 즉시 대사 완료',
          message: res?.message || '로컬 DB 원장과 토스 실계좌 잔고 대사가 완료되었습니다.',
          type: res?.reconcile?.mismatches?.length > 0 ? 'warning' : 'success',
        });
      }
    } catch (err) {
      if (onShowModal) {
        onShowModal({ title: '실계좌 대사 실패', message: err.message, type: 'error' });
      }
    } finally {
      setReconciling(false);
    }
  };

  // [Antigravity-Comment] 방화벽 상태 객체에서 킬스위치 정보·활성 쿨다운 목록·감사 로그 안전 추출 (미수신 시 빈 기본값)
  const ks = status?.killSwitch || {};
  const activeCooldowns = status?.activeCooldowns || [];
  const recentLogs = status?.recentLogs || [];

  return (
    <div className="board-card" style={{ borderColor: ks.active ? 'rgba(239, 68, 68, 0.7)' : 'rgba(16, 185, 129, 0.4)', marginBottom: '24px' }}>
      <div className="card-title-row">
        <div>
          <div className="card-title">🛡️ 실전 주문 안전 방화벽 (Pre-Trade Risk Guard & Daily Kill-Switch)</div>
          <p style={{ fontSize: '13px', color: '#94a3b8', margin: '4px 0 0 0', lineHeight: 1.5 }}>
            • 토스증권 실전 주문(자동·AI·수동) 직전에 이중주문 락, Bad Tick, 손절 쿨다운, Fat-Finger 상한, 일일 손실 킬스위치를 중앙에서 강제 검증합니다.<br />
            • 킬스위치 발동 시에도 <strong>기존 실전 보유 포지션의 손절·익절 책임 청산(Position Stickiness)</strong>은 정상 유지됩니다.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
          <button
            type="button"
            className="btn-action primary"
            disabled={reconciling}
            onClick={handleManualReconcile}
            style={{ padding: '7px 12px', fontSize: '12px', fontWeight: 700 }}
          >
            {reconciling ? '⏳ 대사 실행 중...' : '🔄 실계좌 잔고 즉시 대사'}
          </button>
          {ks.active ? (
            <button
              type="button"
              className="btn-action success"
              onClick={onReleaseKillSwitch}
              style={{ padding: '7px 12px', fontSize: '12px', fontWeight: 700 }}
            >
              🔓 킬스위치 해제
            </button>
          ) : (
            <button
              type="button"
              className="btn-action danger"
              onClick={onEmergencyKillSwitch}
              style={{ padding: '7px 12px', fontSize: '12px', fontWeight: 700 }}
            >
              🚨 긴급 실전 정지
            </button>
          )}
        </div>
      </div>

      {/* 실시간 방화벽 KPI 요약 */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: '10px', margin: '14px 0 18px 0' }}>
        <div style={{ background: 'rgba(0,0,0,0.3)', padding: '11px 14px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.06)' }}>
          <div style={{ fontSize: '11px', color: '#94a3b8' }}>킬스위치 상태</div>
          <div style={{ fontSize: '14px', fontWeight: 700, marginTop: '3px', color: ks.active ? '#f87171' : '#34d399' }}>
            {ks.active ? '🚨 발동 (신규 매수 차단)' : '🟢 정상 보호 가동'}
          </div>
        </div>
        <div style={{ background: 'rgba(0,0,0,0.3)', padding: '11px 14px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.06)' }}>
          <div style={{ fontSize: '11px', color: '#94a3b8' }}>금일 실전 매수 횟수</div>
          <div style={{ fontSize: '14px', fontWeight: 700, marginTop: '3px', color: '#f8fafc' }}>
            {status?.todayRealOrderCount ?? 0} / {status?.maxDailyRealOrders ?? maxDailyOrders}회
          </div>
        </div>
        <div style={{ background: 'rgba(0,0,0,0.3)', padding: '11px 14px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.06)' }}>
          <div style={{ fontSize: '11px', color: '#94a3b8' }}>금일 누적 실전 손익 (실현+평가)</div>
          <div style={{ fontSize: '14px', fontWeight: 700, marginTop: '3px', color: (ks.dailyPnlPct ?? 0) >= 0 ? '#ef4444' : '#3b82f6' }}>
            {(ks.dailyPnlPct ?? 0) >= 0 ? `+${ks.dailyPnlPct ?? 0}%` : `${ks.dailyPnlPct ?? 0}%`} ({Math.round(ks.dailyPnlKrw ?? 0).toLocaleString()}원)
          </div>
        </div>
        <div style={{ background: 'rgba(0,0,0,0.3)', padding: '11px 14px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.06)' }}>
          <div style={{ fontSize: '11px', color: '#94a3b8' }}>연속 주문 실패 / 활성 쿨다운</div>
          <div style={{ fontSize: '14px', fontWeight: 700, marginTop: '3px', color: '#fbbf24' }}>
            오류 {status?.consecutiveOrderErrors ?? 0}/{status?.maxConsecutiveErrors ?? maxConsecErrors}회 · 잠금 {activeCooldowns.length}종목
          </div>
        </div>
      </div>

      {/* 방화벽 한도 설정 입력 폼 */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '12px', marginBottom: '14px' }}>
        <div style={{ background: 'rgba(0,0,0,0.25)', padding: '10px 12px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.06)' }}>
          <label style={{ fontSize: '12px', color: '#cbd5e1', fontWeight: 600 }}>1회 최대 주문 금액 상한 (원)</label>
          <input
            type="number"
            min="10000"
            step="50000"
            className="input-field"
            style={{ width: '100%', marginTop: '6px', padding: '6px 10px' }}
            value={maxSingleOrder}
            onChange={(e) => setMaxSingleOrder(e.target.value)}
          />
        </div>
        <div style={{ background: 'rgba(0,0,0,0.25)', padding: '10px 12px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.06)' }}>
          <label style={{ fontSize: '12px', color: '#cbd5e1', fontWeight: 600 }}>일일 최대 실전 매수 횟수 (회)</label>
          <input
            type="number"
            min="1"
            max="500"
            className="input-field"
            style={{ width: '100%', marginTop: '6px', padding: '6px 10px' }}
            value={maxDailyOrders}
            onChange={(e) => setMaxDailyOrders(e.target.value)}
          />
        </div>
        <div style={{ background: 'rgba(0,0,0,0.25)', padding: '10px 12px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.06)' }}>
          <label style={{ fontSize: '12px', color: '#cbd5e1', fontWeight: 600 }}>일일 손실 킬스위치 한도 (%)</label>
          <input
            type="number"
            step="0.5"
            min="-50"
            max="-0.5"
            className="input-field"
            style={{ width: '100%', marginTop: '6px', padding: '6px 10px' }}
            value={dailyLossLimitPct}
            onChange={(e) => setDailyLossLimitPct(e.target.value)}
          />
        </div>
        <div style={{ background: 'rgba(0,0,0,0.25)', padding: '10px 12px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.06)' }}>
          <label style={{ fontSize: '12px', color: '#cbd5e1', fontWeight: 600 }}>손절 종목 재진입 쿨다운 (분)</label>
          <input
            type="number"
            min="1"
            max="1440"
            className="input-field"
            style={{ width: '100%', marginTop: '6px', padding: '6px 10px' }}
            value={stoplossCooldownMin}
            onChange={(e) => setStoplossCooldownMin(e.target.value)}
          />
        </div>
        <div style={{ background: 'rgba(0,0,0,0.25)', padding: '10px 12px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.06)' }}>
          <label style={{ fontSize: '12px', color: '#cbd5e1', fontWeight: 600 }}>연속 주문 실패 킬스위치 (회)</label>
          <input
            type="number"
            min="1"
            max="20"
            className="input-field"
            style={{ width: '100%', marginTop: '6px', padding: '6px 10px' }}
            value={maxConsecErrors}
            onChange={(e) => setMaxConsecErrors(e.target.value)}
          />
        </div>
        <div style={{ background: 'rgba(0,0,0,0.25)', padding: '10px 12px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.06)' }}>
          <label style={{ fontSize: '12px', color: '#cbd5e1', fontWeight: 600 }}>일반 익절 최소 쿨다운 (분)</label>
          <input
            type="number"
            min="0"
            max="240"
            className="input-field"
            style={{ width: '100%', marginTop: '6px', padding: '6px 10px' }}
            value={normalCooldownMin}
            onChange={(e) => setNormalCooldownMin(e.target.value)}
          />
        </div>
      </div>

      <fieldset style={{padding:14, marginBottom:18, border:'1px solid var(--border-color)', borderRadius:8}}>
        <legend>가상 아레나 종목 집중도 관리</legend>
        <label><input type="checkbox" checked={uniqueVirtual} onChange={e=>setUniqueVirtual(e.target.checked)} /> 보유 종목의 자동·AI 중복 매수 차단</label>
        <label style={{display:'block',marginTop:10}}>전체 가상 봇의 종목별 합산 원금 한도 (원)
          <input type="number" min="0" step="1" className="input-field" value={virtualCap}
            onChange={e=>setVirtualCap(e.target.value)} style={{marginLeft:8,maxWidth:'100%'}} />
        </label>
        <p style={{fontSize:12}}>0원이면 원금 한도를 적용하지 않습니다. 한도는 수동 매수에도 적용하며 기존 보유분은 매도하지 않습니다. 중복 차단 시 먼저 매수한 봇이 종목을 보유합니다.</p>
      </fieldset>

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px', marginBottom: '18px' }}>
        <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', fontSize: '12.5px', color: '#cbd5e1' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
            <input type="checkbox" checked={banSameDay} onChange={(e) => setBanSameDay(e.target.checked)} />
            <span>손절 종목 당일(KST) 재진입 전면 금지</span>
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
            <input type="checkbox" checked={autoResetNextDay} onChange={(e) => setAutoResetNextDay(e.target.checked)} />
            <span>익영업일 08:50 KST 킬스위치 자동 해제 (기본 OFF 권장)</span>
          </label>
        </div>
        <button
          type="button"
          className="btn-action success"
          disabled={saving}
          onClick={handleSaveGuard}
          style={{ fontWeight: 700, padding: '8px 16px' }}
        >
          {saving ? '저장 중...' : '💾 방화벽 한도 설정 저장'}
        </button>
      </div>

      {/* 활성 쿨다운 & 타임아웃 대사 잠금 종목 배지 */}
      <div style={{ marginBottom: '16px' }}>
        <div style={{ fontSize: '12.5px', fontWeight: 700, color: '#cbd5e1', marginBottom: '8px' }}>
          🔒 활성 쿨다운 / 대사 잠금 종목 ({activeCooldowns.length}건)
        </div>
        {activeCooldowns.length === 0 ? (
          <div style={{ fontSize: '12px', color: '#64748b', background: 'rgba(0,0,0,0.2)', padding: '10px 12px', borderRadius: '6px' }}>
            현재 매수 제한(손절 쿨다운 / RECONCILE_REQUIRED) 중인 종목이 없습니다.
          </div>
        ) : (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
            {activeCooldowns.map((cd) => (
              <span
                key={cd.stockCode}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '8px',
                  padding: '6px 10px',
                  borderRadius: '999px',
                  fontSize: '12px',
                  background: cd.type === 'RECONCILE_REQUIRED' ? 'rgba(239, 68, 68, 0.18)' : 'rgba(245, 158, 11, 0.16)',
                  border: cd.type === 'RECONCILE_REQUIRED' ? '1px solid rgba(248, 113, 113, 0.5)' : '1px solid rgba(251, 191, 36, 0.45)',
                  color: cd.type === 'RECONCILE_REQUIRED' ? '#fca5a5' : '#fde68a',
                }}
                title={cd.reason}
              >
                <strong>{cd.stockCode}</strong>
                <span>{cd.type === 'RECONCILE_REQUIRED' ? '대사잠금' : '쿨다운'} · {cd.remainingMin}분 남음</span>
                <button
                  type="button"
                  onClick={() => handleClearCooldown(cd.stockCode)}
                  style={{
                    background: 'rgba(255,255,255,0.12)',
                    border: 'none',
                    color: '#fff',
                    borderRadius: '999px',
                    cursor: 'pointer',
                    padding: '1px 7px',
                    fontSize: '11px',
                    fontWeight: 700,
                  }}
                >
                  ✕ 해제
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      {/* 최근 방화벽 감사/차단 로그 (최신 20건) */}
      <div>
        <div style={{ fontSize: '12.5px', fontWeight: 700, color: '#cbd5e1', marginBottom: '8px' }}>
          📋 최근 방화벽 차단 및 이벤트 로그 (최신 {recentLogs.length}건)
        </div>
        {recentLogs.length === 0 ? (
          <div style={{ fontSize: '12px', color: '#64748b', background: 'rgba(0,0,0,0.2)', padding: '10px 12px', borderRadius: '6px' }}>
            기록된 방화벽 차단/킬스위치 이벤트가 없습니다.
          </div>
        ) : (
          <div style={{ maxHeight: '220px', overflowY: 'auto', background: 'rgba(0,0,0,0.28)', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.06)' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11.5px' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid rgba(255,255,255,0.08)', color: '#94a3b8', textAlign: 'left' }}>
                  <th style={{ padding: '7px 10px' }}>시각</th>
                  <th style={{ padding: '7px 10px' }}>유형 / 규칙</th>
                  <th style={{ padding: '7px 10px' }}>종목</th>
                  <th style={{ padding: '7px 10px' }}>상세 사유</th>
                </tr>
              </thead>
              <tbody>
                {recentLogs.map((log) => (
                  <tr key={log.id} style={{ borderBottom: '1px solid rgba(255,255,255,0.04)' }}>
                    <td style={{ padding: '6px 10px', color: '#94a3b8', whiteSpace: 'nowrap' }}>
                      {String(log.created_at || '').slice(5, 19).replace('T', ' ')}
                    </td>
                    <td style={{ padding: '6px 10px', whiteSpace: 'nowrap' }}>
                      <span
                        style={{
                          padding: '2px 6px',
                          borderRadius: '4px',
                          fontWeight: 700,
                          fontSize: '10.5px',
                          background: log.event_type === 'KILL_SWITCH_ON' || log.event_type === 'BLOCKED'
                            ? 'rgba(239, 68, 68, 0.2)'
                            : log.event_type === 'KILL_SWITCH_OFF'
                            ? 'rgba(16, 185, 129, 0.2)'
                            : 'rgba(245, 158, 11, 0.2)',
                          color: log.event_type === 'KILL_SWITCH_ON' || log.event_type === 'BLOCKED'
                            ? '#fca5a5'
                            : log.event_type === 'KILL_SWITCH_OFF'
                            ? '#6ee7b7'
                            : '#fde68a',
                        }}
                      >
                        {log.rule_code || log.event_type}
                      </span>
                    </td>
                    <td style={{ padding: '6px 10px', color: '#e2e8f0', fontWeight: 600 }}>
                      {log.stock_code || '-'}
                    </td>
                    <td style={{ padding: '6px 10px', color: '#cbd5e1' }}>
                      {log.reason}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}


