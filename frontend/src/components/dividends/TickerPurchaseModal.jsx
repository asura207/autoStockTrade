/**
 * [Antigravity-Comment]
 * @file TickerPurchaseModal.jsx
 * @description
 * 특정 해외주식 티커의 매수 이력(최초 매수 / 분할 매수)을 조회·추가·삭제하는 다크 테마 모달입니다.
 * - 달러 단가 + 환율 입력 시 원화 단가/총액을 자동 계산하며, 반대로 원화 단가 입력 시 달러 단가를 자동 역산합니다.
 * - 매수 건 추가/삭제 즉시 티커별 평균 구매가 및 세전/세후 원금 회수율이 재계산되도록 부모 콜백을 호출합니다.
 */
import React, { useState, useEffect, useCallback } from 'react';
import { api } from '../../services/api';

function getTodayIso() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function formatUsd(val, digits = 2) {
  const num = Number(val || 0);
  return `$${num.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: Math.max(digits, 4),
  })}`;
}

function formatKrw(val) {
  return `${Math.round(Number(val || 0)).toLocaleString('ko-KR')}원`;
}

function formatShares(val) {
  const num = Number(val || 0);
  if (num <= 0) return '0주';
  return `${num.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 4 })}주`;
}

const SOURCE_LABELS = {
  KIWOOM_API: '키움 체결',
  KIWOOM_HOLDING: '키움 잔고',
  MANUAL: '수동 입력',
};

export default function TickerPurchaseModal({
  isOpen,
  ticker,
  stockName = '',
  onClose,
  onUpdated,
}) {
  const [items, setItems] = useState([]);
  const [summary, setSummary] = useState({
    purchaseCount: 0,
    priceBasisType: 'NONE',
    totalShares: 0,
    avgBuyPriceUsd: 0,
    avgBuyPriceKrw: 0,
    totalCostUsd: 0,
    totalCostKrw: 0,
  });
  const [isLoading, setIsLoading] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [deletingId, setDeletingId] = useState(null);
  const [errorMsg, setErrorMsg] = useState('');

  // 신규 매수 입력 폼 상태
  const [buyDate, setBuyDate] = useState(() => getTodayIso());
  const [qty, setQty] = useState('');
  const [buyPriceUsd, setBuyPriceUsd] = useState('');
  const [fxRate, setFxRate] = useState('1350');
  const [buyPriceKrw, setBuyPriceKrw] = useState('');
  const [memo, setMemo] = useState('');

  const loadPurchases = useCallback(async () => {
    if (!ticker) return;
    setIsLoading(true);
    setErrorMsg('');
    try {
      const res = await api.fetchTickerPurchases(ticker);
      setItems(Array.isArray(res?.items) ? res.items : []);
      if (res?.summary) {
        setSummary(res.summary);
      }
      if (res?.defaultFxRate && Number(res.defaultFxRate) > 100) {
        setFxRate((prev) => (prev === '1350' ? String(res.defaultFxRate) : prev));
      }
    } catch (err) {
      setErrorMsg(err.message || '매수 이력을 불러오지 못했습니다.');
    } finally {
      setIsLoading(false);
    }
  }, [ticker]);

  useEffect(() => {
    if (isOpen && ticker) {
      setBuyDate(getTodayIso());
      setQty('');
      setBuyPriceUsd('');
      setBuyPriceKrw('');
      setMemo('');
      setErrorMsg('');
      loadPurchases();
    }
  }, [isOpen, ticker, loadPurchases]);

  if (!isOpen || !ticker) return null;

  const handleUsdChange = (val) => {
    setBuyPriceUsd(val);
    const usd = parseFloat(val);
    const fx = parseFloat(fxRate);
    if (Number.isFinite(usd) && usd > 0 && Number.isFinite(fx) && fx > 0) {
      setBuyPriceKrw(String(Math.round(usd * fx)));
    } else if (!val) {
      setBuyPriceKrw('');
    }
  };

  const handleKrwChange = (val) => {
    setBuyPriceKrw(val);
    const krw = parseFloat(val);
    const fx = parseFloat(fxRate);
    if (Number.isFinite(krw) && krw > 0 && Number.isFinite(fx) && fx > 0) {
      setBuyPriceUsd((krw / fx).toFixed(4));
    } else if (!val) {
      setBuyPriceUsd('');
    }
  };

  const handleFxChange = (val) => {
    setFxRate(val);
    const fx = parseFloat(val);
    const usd = parseFloat(buyPriceUsd);
    if (Number.isFinite(fx) && fx > 0 && Number.isFinite(usd) && usd > 0) {
      setBuyPriceKrw(String(Math.round(usd * fx)));
    }
  };

  const handleAddSubmit = async (e) => {
    e.preventDefault();
    if (isSubmitting) return;
    setErrorMsg('');

    const parsedQty = parseFloat(qty);
    const parsedUsd = parseFloat(buyPriceUsd);
    const parsedKrw = parseFloat(buyPriceKrw);
    const parsedFx = parseFloat(fxRate);

    if (!Number.isFinite(parsedQty) || parsedQty <= 0) {
      setErrorMsg('매수 수량을 0보다 크게 입력해주세요.');
      return;
    }
    if ((!Number.isFinite(parsedUsd) || parsedUsd <= 0) && (!Number.isFinite(parsedKrw) || parsedKrw <= 0)) {
      setErrorMsg('1주당 매수가(USD 또는 KRW)를 입력해주세요.');
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await api.addTickerPurchase(ticker, {
        stockName,
        buyDate,
        qty: parsedQty,
        buyPriceUsd: Number.isFinite(parsedUsd) && parsedUsd > 0 ? parsedUsd : 0,
        fxRate: Number.isFinite(parsedFx) && parsedFx > 0 ? parsedFx : 0,
        buyPriceKrw: Number.isFinite(parsedKrw) && parsedKrw > 0 ? parsedKrw : 0,
        memo: memo.trim(),
      });
      if (res?.tickerPurchases) {
        setItems(res.tickerPurchases.items || []);
        setSummary(res.tickerPurchases.summary || summary);
      } else {
        await loadPurchases();
      }
      setQty('');
      setBuyPriceUsd('');
      setBuyPriceKrw('');
      setMemo('');
      if (typeof onUpdated === 'function') {
        onUpdated();
      }
    } catch (err) {
      setErrorMsg(err.message || '매수 이력 추가에 실패했습니다.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDelete = async (id) => {
    if (deletingId) return;
    setDeletingId(id);
    setErrorMsg('');
    try {
      const res = await api.deleteTickerPurchase(id);
      if (res?.tickerPurchases) {
        setItems(res.tickerPurchases.items || []);
        setSummary(res.tickerPurchases.summary || summary);
      } else {
        await loadPurchases();
      }
      if (typeof onUpdated === 'function') {
        onUpdated();
      }
    } catch (err) {
      setErrorMsg(err.message || '매수 이력 삭제에 실패했습니다.');
    } finally {
      setDeletingId(null);
    }
  };

  const previewQty = parseFloat(qty) || 0;
  const previewUsd = parseFloat(buyPriceUsd) || 0;
  const previewKrw = parseFloat(buyPriceKrw) || 0;

  return (
    <div className="modal-overlay" onClick={onClose} role="dialog" aria-modal="true" aria-label={`${ticker} 매수 이력 관리`}>
      <div className="modal-card dividend-purchase-modal" onClick={(e) => e.stopPropagation()}>
        <div className="dividend-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <span className="dividend-ticker-badge" style={{ fontSize: '13px', padding: '4px 10px' }}>
              {ticker}
            </span>
            <div>
              <h3 style={{ margin: 0, fontSize: '16px', color: '#f8fafc' }}>
                {stockName || ticker} 매수 이력 관리
              </h3>
              <div style={{ fontSize: '12px', color: '#94a3b8', marginTop: '2px' }}>
                1회 매수는 최초 구매가, 2회 이상 분할 매수는 가중평균 구매가로 자동 산출됩니다.
              </div>
            </div>
          </div>
          <button type="button" className="dividend-banner-close" onClick={onClose} aria-label="닫기" style={{ fontSize: '18px' }}>
            ✕
          </button>
        </div>

        {/* 현재 매수 요약 바 */}
        <div className="dividend-modal-summary">
          <div className="dividend-modal-summary-item">
            <span className="label">산출 기준</span>
            <span className="val">
              {summary.priceBasisType === 'INITIAL' ? (
                <span className="dividend-basis-badge initial">최초 매수</span>
              ) : summary.priceBasisType === 'AVERAGE' ? (
                <span className="dividend-basis-badge average">평균 ({summary.purchaseCount}회 매수)</span>
              ) : (
                <span className="dividend-basis-badge none">원금 미등록</span>
              )}
            </span>
          </div>
          <div className="dividend-modal-summary-item">
            <span className="label">총 매수 수량</span>
            <span className="val">{formatShares(summary.totalShares)}</span>
          </div>
          <div className="dividend-modal-summary-item">
            <span className="label">1주당 구매가</span>
            <span className="val">
              {summary.avgBuyPriceUsd > 0 ? (
                <>
                  <strong>{formatUsd(summary.avgBuyPriceUsd, 2)}</strong>{' '}
                  <span style={{ color: '#94a3b8', fontSize: '11.5px' }}>({formatKrw(summary.avgBuyPriceKrw)})</span>
                </>
              ) : '-'}
            </span>
          </div>
          <div className="dividend-modal-summary-item">
            <span className="label">총 매수 원금</span>
            <span className="val">
              {summary.totalCostUsd > 0 ? (
                <>
                  <strong style={{ color: '#38bdf8' }}>{formatUsd(summary.totalCostUsd, 2)}</strong>{' '}
                  <span style={{ color: '#34d399', fontSize: '11.5px' }}>({formatKrw(summary.totalCostKrw)})</span>
                </>
              ) : '-'}
            </span>
          </div>
        </div>

        {errorMsg && (
          <div className="dividend-banner error" style={{ marginTop: 0, marginBottom: '12px' }}>
            <span>⚠️ {errorMsg}</span>
          </div>
        )}

        {/* 수동 매수 건 추가 폼 */}
        <form onSubmit={handleAddSubmit} className="dividend-purchase-form">
          <div className="dividend-purchase-form-title">➕ 매수 내역 추가 (분할 매수 보정)</div>
          <div className="dividend-purchase-form-grid">
            <label className="dividend-form-field">
              <span>매수일</span>
              <input
                type="date"
                className="input-field"
                value={buyDate}
                onChange={(e) => setBuyDate(e.target.value)}
                required
              />
            </label>
            <label className="dividend-form-field">
              <span>매수 수량 (주)</span>
              <input
                type="number"
                step="any"
                min="0"
                className="input-field"
                placeholder="예: 10"
                value={qty}
                onChange={(e) => setQty(e.target.value)}
                required
              />
            </label>
            <label className="dividend-form-field">
              <span>1주당 매수가 (USD $)</span>
              <input
                type="number"
                step="any"
                min="0"
                className="input-field"
                placeholder="예: 28.50"
                value={buyPriceUsd}
                onChange={(e) => handleUsdChange(e.target.value)}
              />
            </label>
            <label className="dividend-form-field">
              <span>적용 환율 (원/$)</span>
              <input
                type="number"
                step="any"
                min="1"
                className="input-field"
                placeholder="예: 1350"
                value={fxRate}
                onChange={(e) => handleFxChange(e.target.value)}
              />
            </label>
            <label className="dividend-form-field">
              <span>1주당 매수가 (KRW 원)</span>
              <input
                type="number"
                step="any"
                min="0"
                className="input-field"
                placeholder="자동 계산"
                value={buyPriceKrw}
                onChange={(e) => handleKrwChange(e.target.value)}
              />
            </label>
            <label className="dividend-form-field">
              <span>메모 (선택)</span>
              <input
                type="text"
                className="input-field"
                placeholder="예: 1차 분할매수"
                value={memo}
                onChange={(e) => setMemo(e.target.value)}
              />
            </label>
          </div>
          <div className="dividend-purchase-form-footer">
            <div style={{ fontSize: '12px', color: '#94a3b8' }}>
              {previewQty > 0 && (previewUsd > 0 || previewKrw > 0) ? (
                <>
                  예상 매수금액:{' '}
                  <strong style={{ color: '#38bdf8' }}>{formatUsd(previewQty * previewUsd, 2)}</strong> /{' '}
                  <strong style={{ color: '#34d399' }}>{formatKrw(previewQty * previewKrw)}</strong>
                </>
              ) : (
                '달러 단가와 환율을 입력하면 원화 단가·총액이 자동 계산됩니다.'
              )}
            </div>
            <button type="submit" className="btn-primary" disabled={isSubmitting} style={{ padding: '8px 16px', fontSize: '13px' }}>
              {isSubmitting ? '저장 중...' : '💾 매수 내역 저장'}
            </button>
          </div>
        </form>

        {/* 저장된 매수 이력 테이블 */}
        <div className="table-wrapper" style={{ maxHeight: '260px', overflowY: 'auto' }}>
          <table className="custom-table" style={{ minWidth: '580px' }}>
            <thead>
              <tr>
                <th>매수일</th>
                <th style={{ textAlign: 'right' }}>수량</th>
                <th style={{ textAlign: 'right' }}>매수 단가 ($ / 원)</th>
                <th style={{ textAlign: 'right' }}>매수 금액 ($ / 원)</th>
                <th style={{ textAlign: 'right' }}>환율</th>
                <th style={{ textAlign: 'center' }}>출처</th>
                <th style={{ textAlign: 'center', width: '64px' }}>삭제</th>
              </tr>
            </thead>
            <tbody>
              {isLoading ? (
                <tr>
                  <td colSpan={7} style={{ textAlign: 'center', padding: '24px', color: '#94a3b8' }}>
                    매수 이력을 불러오는 중...
                  </td>
                </tr>
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={7} style={{ textAlign: 'center', padding: '26px', color: '#94a3b8' }}>
                    등록된 매수 이력이 없습니다. 위 입력 폼에서 매수가를 추가해 주세요.
                  </td>
                </tr>
              ) : (
                items.map((row) => (
                  <tr key={row.id}>
                    <td style={{ fontFeatureSettings: '"tnum"' }}>{row.buy_date}</td>
                    <td style={{ textAlign: 'right', fontFeatureSettings: '"tnum"' }}>
                      {formatShares(row.qty)}
                    </td>
                    <td style={{ textAlign: 'right', fontFeatureSettings: '"tnum"' }}>
                      <div className="dividend-dual-cell">
                        <span className="primary">{formatUsd(row.buy_price_usd, 2)}</span>
                        <span className="secondary">{formatKrw(row.buy_price_krw)}</span>
                      </div>
                    </td>
                    <td style={{ textAlign: 'right', fontFeatureSettings: '"tnum"' }}>
                      <div className="dividend-dual-cell">
                        <span className="primary" style={{ color: '#38bdf8' }}>{formatUsd(row.buy_amount_usd, 2)}</span>
                        <span className="secondary" style={{ color: '#34d399' }}>{formatKrw(row.buy_amount_krw)}</span>
                      </div>
                    </td>
                    <td style={{ textAlign: 'right', fontFeatureSettings: '"tnum"', color: '#94a3b8' }}>
                      {Number(row.fx_rate || 0).toLocaleString('ko-KR')}원
                    </td>
                    <td style={{ textAlign: 'center' }}>
                      <span className="dividend-currency-badge" title={row.memo || ''}>
                        {SOURCE_LABELS[row.source] || row.source}
                      </span>
                    </td>
                    <td style={{ textAlign: 'center' }}>
                      <button
                        type="button"
                        className="btn-action dividend-delete-btn"
                        disabled={deletingId === row.id}
                        onClick={() => handleDelete(row.id)}
                        title="이 매수 내역 삭제"
                      >
                        {deletingId === row.id ? '...' : '삭제'}
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
