// 체결 수량은 브로커 누적값만 인정한다. 수량 0은 체결 증거가 아니다.
export function confirmedQuantity(result) {
  const qty = Number(result?.filledQty ?? result?.filled_qty);
  return Number.isFinite(qty) && qty > 0 ? qty : 0;
}

export function needsReconciliation(result) {
  return !result || result.isPendingFill || result.status === 'CANCEL_UNCERTAIN'
    || result.orderStatus === 'CANCEL_UNCERTAIN'
    || (result.success !== false && !confirmedQuantity(result));
}

export function fillDetails(result) {
  const avg = Number(result?.executionPriceRaw);
  return {
    filledQty: confirmedQuantity(result) || null,
    avgFillPrice: Number.isFinite(avg) && avg > 0 ? avg : null,
  };
}
