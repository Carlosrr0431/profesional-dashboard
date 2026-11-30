const APPROVED = new Set([
  'approved',
  'paid',
  'accredited',
  'completed',
  'success',
  'succeeded',
]);

export function isPayperticApprovedStatus(payload) {
  return APPROVED.has(String(payload?.status || '').toLowerCase());
}

export function commissionAfterPayment({ currentPending, amount, resetPendingToZero }) {
  if (resetPendingToZero) return 0;
  const current = Number(currentPending) || 0;
  const normalized = Number(amount);
  return Math.max(0, Math.round((current - normalized) * 100) / 100);
}

export function payperticNotes(payperticId) {
  return payperticId ? `Pago online via Paypertic - ID: ${payperticId}` : 'Pago online via Paypertic';
}
