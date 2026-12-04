const { getFirestore, FieldValue } = require('firebase-admin/firestore')

// What each leg moves the request to when it succeeds, and the statuses
// the request can be in for that success to still apply. If the request is
// anywhere else, that leg was already paid by another attempt.
const LEG = {
  deposit: { paid: 'deposit_paid', from: ['unpaid', 'deposit_pending'], before: 'unpaid' },
  balance: { paid: 'paid', from: ['deposit_paid', 'balance_pending'], before: 'deposit_paid' },
  full: { paid: 'paid', from: ['unpaid', 'full_pending'], before: 'unpaid' },
}

// Resolves a payment to succeeded/failed/cancelled and reflects it onto the
// parent request — the one place this happens, so confirmTestPayment
// (client-driven) and the PayPal/MMG return/webhook handlers
// (server-driven) can't drift apart on what "succeeded" actually updates.
//
// Idempotent: a no-op (returns false) once the payment is resolved —
// PayPal's return-redirect capture and its webhook can both try to resolve
// the same payment, and a webhook can be delivered more than once.
//
// A payment that timed out ('expired', see payments.js) can still succeed:
// the consumer may finish on PayPal/MMG after we stopped waiting. That
// money is real, so it's recorded. If the consumer has meanwhile paid the
// same leg through a newer attempt, the payment is flagged needsRefund for
// an admin instead of counting twice.
async function applyPaymentOutcome(paymentRef, outcome) {
  const db = getFirestore()
  return db.runTransaction(async (tx) => {
    const paymentSnap = await tx.get(paymentRef)
    if (!paymentSnap.exists) return false
    const payment = paymentSnap.data()
    const late = payment.status === 'expired'
    if (payment.status !== 'pending' && !(late && outcome === 'succeeded')) return false

    const reqRef = db.doc(`requests/${payment.requestId}`)
    const req = (await tx.get(reqRef)).data() ?? {}
    const leg = LEG[payment.type]
    // Only the request's current attempt may move it — a stale attempt
    // failing must not undo a newer one that's still in progress.
    const isCurrent = req.pendingPaymentId === payment.id || req.pendingPaymentId === paymentRef.id
    const clearPending = { pendingPaymentId: FieldValue.delete(), paymentStartedAt: FieldValue.delete() }

    if (outcome === 'succeeded') {
      const applies = leg.from.includes(req.paymentStatus ?? 'unpaid')
      tx.update(paymentRef, {
        status: 'succeeded',
        confirmedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        ...(late ? { lateAfterExpiry: true } : {}),
        ...(applies ? {} : { needsRefund: true }),
      })
      if (applies) {
        tx.update(reqRef, {
          paymentStatus: leg.paid,
          ...(payment.type === 'full' ? { paymentPlan: 'full' } : {}),
          ...(isCurrent || late ? clearPending : {}),
        })
      }
    } else {
      tx.update(paymentRef, { status: outcome, updatedAt: FieldValue.serverTimestamp() })
      // Failed/cancelled — fall back to the state before this attempt so
      // the consumer can retry.
      if (isCurrent) {
        tx.update(reqRef, {
          paymentStatus: leg.before,
          ...(payment.type === 'full' ? { paymentPlan: FieldValue.delete() } : {}),
          ...clearPending,
        })
      }
    }

    return true
  })
}

module.exports = { applyPaymentOutcome, LEG }
