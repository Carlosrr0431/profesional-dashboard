import { commissionAfterPayment, isPayperticApprovedStatus, payperticNotes } from '../../src/lib/cfWebhookPayments';

describe('pagos de comisión en Cloudflare', () => {
  test('acredita solo estados finales de Paypertic', () => {
    expect(isPayperticApprovedStatus({ status: 'approved' })).toBe(true);
    expect(isPayperticApprovedStatus({ status: 'pending' })).toBe(false);
  });

  test('el pago aprobado deja la deuda en cero', () => {
    expect(commissionAfterPayment({
      currentPending: 4800,
      amount: 4800,
      resetPendingToZero: true,
    })).toBe(0);
  });

  test('un pago parcial descuenta el monto', () => {
    expect(commissionAfterPayment({
      currentPending: 1000,
      amount: 400,
      resetPendingToZero: false,
    })).toBe(600);
  });

  test('la nota incluye el id externo', () => {
    expect(payperticNotes('abc')).toContain('abc');
  });
});
