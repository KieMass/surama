const { onCall, HttpsError } = require('firebase-functions/v2/https')
const { getFirestore, FieldValue } = require('firebase-admin/firestore')
const PLUGINS = require('./plugins')
const { applyPaymentOutcome } = require('./paymentOutcome')

const DEFAULT_SETTINGS = {
  depositPercent: 25,
  commissionPercent: 10,
  // GYD-per-1-USD rate for plugins that can't charge in GYD directly
  // (PayPal doesn't support it). Admins keep this current from the admin
  // Payments page (settings/payments); this value is only the fallback
  // until someone saves one there.
  gydUsdRate: 209,
}

// Same ranges firestore.rules enforces on the admin page's writes. Checked
// again here because a console or Admin SDK edit bypasses the rules, and a
// bad value (a 0 FX rate, a 100% deposit) would break every new payment —
// an out-of-range or non-numeric field falls back to its default instead.
const SETTING_RANGES = {
  depositPercent: (v) => v >= 1 && v <= 99,
  commissionPercent: (v) => v >= 0 && v <= 50,
  gydUsdRate: (v) => v > 0,
}

// Cloud Functions 2nd gen HTTP endpoints get this URL shape by default.
// Plugins that redirect the browser back to us (PayPal, MMG) build their
// return/cancel/webhook URLs from this rather than trusting anything the
// client passes in — letting the client dictate a redirect target would be
// an open redirect.
const FUNCTIONS_BASE_URL = `https://${process.env.FUNCTION_REGION || 'us-central1'}-${process.env.GCLOUD_PROJECT}.cloudfunctions.net`

// How long a payment attempt may stay "processing" before the consumer can
// start a fresh one. Someone who closes the PayPal/MMG page without
// finishing never sends us a return or cancel, so without this the request
// would stay pending forever. Long enough for a slow MMG OTP or PayPal
// login; a late result for the old attempt is still handled (see
// paymentOutcome.js).
const PAYMENT_TIMEOUT_MS = 30 * 60 * 1000

// The paymentStatus each leg rolls back to when its attempt doesn't go
// through (failed, cancelled or timed out).
const STATUS_BEFORE = { deposit: 'unpaid', balance: 'deposit_paid', full: 'unpaid' }

function roundMoney(n) {
  return Math.round(n * 100) / 100
}

async function getPaymentSettings(db) {
  const snap = await db.doc('settings/payments').get()
  const stored = snap.exists ? snap.data() : {}
  const settings = { ...DEFAULT_SETTINGS }
  for (const [key, inRange] of Object.entries(SETTING_RANGES)) {
    const v = stored[key]
    if (typeof v === 'number' && Number.isFinite(v) && inRange(v)) settings[key] = v
    else if (v !== undefined) console.warn(`settings/payments.${key} is invalid (${v}); using default ${DEFAULT_SETTINGS[key]}`)
  }
  return settings
}

// The plugins this user may pay with: configured ones in live mode for
// everyone, plus sandbox ones (no real money) for accounts an admin has
// marked as payment testers — see plugins/index.js for why.
async function availablePluginIds(db, uid) {
  const statuses = Object.entries(PLUGINS).map(([id, plugin]) => [id, plugin.status()])
  const needsTesterCheck = statuses.some(([, s]) => s.configured && s.mode !== 'live')
  const isTester = needsTesterCheck && (await db.doc(`users/${uid}`).get()).data()?.paymentTester === true
  return statuses
    .filter(([, s]) => s.configured && (s.mode === 'live' || isTester))
    .map(([id]) => id)
}

// What the checkout offers the signed-in user: [{ id, mode }].
exports.listPaymentMethods = onCall(async (callReq) => {
  const uid = callReq.auth?.uid
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in required.')
  const ids = await availablePluginIds(getFirestore(), uid)
  return ids.map((id) => ({ id, mode: PLUGINS[id].status().mode }))
})

// Creates a payment session for one leg of a request: 'deposit' (once the
// provider accepts), 'balance' (once the job is marked complete and the
// deposit is paid), or 'full' (the whole price at once — for a job marked
// complete without the deposit ever being paid, which the provider is free
// to do).
// Reads + validates + stakes out the request's payment state inside a
// transaction so two concurrent calls can't both start a payment for the
// same leg. The actual session (and its redirect, and any currency
// conversion a plugin needs — see paypal.js) comes from the plugin;
// everything about splitting the commission out is plugin-agnostic.
exports.createPaymentSession = onCall(async (callReq) => {
  const uid = callReq.auth?.uid
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in required.')

  const { requestId, type, pluginId } = callReq.data || {}
  if (!requestId || !['deposit', 'balance', 'full'].includes(type) || !pluginId) {
    throw new HttpsError('invalid-argument', 'requestId, type, and pluginId are required.')
  }
  const plugin = PLUGINS[pluginId]
  if (!plugin) throw new HttpsError('invalid-argument', `Unknown payment plugin "${pluginId}".`)

  const db = getFirestore()
  if (!(await availablePluginIds(db, uid)).includes(pluginId)) {
    throw new HttpsError('permission-denied', 'That payment method isn’t available yet.')
  }
  const settings = await getPaymentSettings(db)
  const reqRef = db.doc(`requests/${requestId}`)
  const paymentRef = db.collection('payments').doc()

  const { amount, currency } = await db.runTransaction(async (tx) => {
    const reqSnap = await tx.get(reqRef)
    if (!reqSnap.exists) throw new HttpsError('not-found', 'Request not found.')
    const reqData = { ...reqSnap.data() }

    if (reqData.consumerId !== uid) {
      throw new HttpsError('permission-denied', 'Only the consumer on this request can pay.')
    }

    // An attempt still "processing" blocks a new one until it times out;
    // after that it's expired and the request rolls back so this call can
    // start over. (Queried rather than read from pendingPaymentId so
    // requests that got stuck before that field existed are covered too.)
    const updates = {}
    const expired = []
    if (reqData.paymentStatus?.endsWith('_pending')) {
      const pendingSnap = await tx.get(
        db.collection('payments').where('requestId', '==', requestId).where('status', '==', 'pending'),
      )
      const now = Date.now()
      const live = pendingSnap.docs.filter((d) => now - (d.data().createdAt?.toMillis?.() ?? 0) < PAYMENT_TIMEOUT_MS)
      if (live.length) {
        const waitMin = Math.ceil((PAYMENT_TIMEOUT_MS - (now - live[0].data().createdAt.toMillis())) / 60000)
        throw new HttpsError('failed-precondition',
          `A payment for this job is still processing. If you closed the payment page, you can try again in ${waitMin} minute${waitMin === 1 ? '' : 's'}.`)
      }
      expired.push(...pendingSnap.docs)
      const lastType = pendingSnap.docs[0]?.data().type
      reqData.paymentStatus = STATUS_BEFORE[lastType] ?? (reqData.paymentStatus === 'balance_pending' ? 'deposit_paid' : 'unpaid')
      if (reqData.paymentStatus === 'unpaid') reqData.paymentPlan = null
    }
    if (typeof reqData.price !== 'number') {
      throw new HttpsError('failed-precondition', 'This request has no price set yet.')
    }

    let { depositAmount, balanceAmount } = reqData
    // Split is computed once per request and then reused for both legs, so
    // an admin changing the platform rate mid-booking can't shift what a
    // request already in flight owes.
    if (depositAmount == null || balanceAmount == null) {
      depositAmount = roundMoney((reqData.price * settings.depositPercent) / 100)
      balanceAmount = roundMoney(reqData.price - depositAmount)
      updates.depositAmount = depositAmount
      updates.balanceAmount = balanceAmount
      updates.depositPercent = settings.depositPercent
    }
    // Commission is locked the same way, so both legs of a job are charged
    // the same rate. Checked separately from the split so a request already
    // mid-booking when this lock was introduced (split stored, no
    // commissionPercent) still gets one on its next leg.
    let { commissionPercent } = reqData
    if (commissionPercent == null) {
      commissionPercent = settings.commissionPercent
      updates.commissionPercent = commissionPercent
    }

    if (type === 'deposit') {
      if (reqData.status !== 'accepted') {
        throw new HttpsError('failed-precondition', 'The provider needs to accept this request before the deposit can be paid.')
      }
      if (reqData.paymentStatus && reqData.paymentStatus !== 'unpaid') {
        throw new HttpsError('failed-precondition', 'A deposit payment has already been started or completed.')
      }
      updates.paymentStatus = 'deposit_pending'
    } else if (type === 'balance') {
      if (!['pending_completion', 'completed'].includes(reqData.status)) {
        throw new HttpsError('failed-precondition', 'The job needs to be marked complete before the balance can be paid.')
      }
      if (reqData.paymentStatus !== 'deposit_paid') {
        throw new HttpsError('failed-precondition', 'The deposit must be paid before the balance.')
      }
      updates.paymentStatus = 'balance_pending'
    } else {
      if (!['pending_completion', 'completed'].includes(reqData.status)) {
        throw new HttpsError('failed-precondition', 'The job needs to be marked complete before it can be paid in full.')
      }
      if (reqData.paymentStatus && reqData.paymentStatus !== 'unpaid') {
        throw new HttpsError('failed-precondition', 'A payment has already been started or completed for this job — pay the balance instead.')
      }
      updates.paymentStatus = 'full_pending'
    }
    // 'full' lets both sides' views show one payment rather than a
    // deposit + balance that never happened.
    updates.paymentPlan = type === 'full' ? 'full' : (reqData.paymentPlan ?? FieldValue.delete())
    updates.pendingPaymentId = paymentRef.id
    updates.paymentStartedAt = FieldValue.serverTimestamp()

    // The payment doc is written here, in the same transaction that marks
    // the request as processing, so a pending request always has a payment
    // to time out (see the expiry check above).
    const amount = type === 'deposit' ? depositAmount : type === 'balance' ? balanceAmount : reqData.price
    const commissionAmount = roundMoney((amount * commissionPercent) / 100)
    tx.set(paymentRef, {
      requestId,
      consumerId: uid,
      providerId: reqData.providerId,
      type,
      pluginId,
      amount,
      currency: reqData.currency || 'GYD',
      commissionPercent,
      commissionAmount,
      providerAmount: roundMoney(amount - commissionAmount),
      status: 'pending',
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    })

    for (const d of expired) {
      tx.update(d.ref, { status: 'expired', expiredAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() })
    }
    tx.update(reqRef, updates)

    return { amount, currency: reqData.currency || 'GYD' }
  })

  let session
  try {
    session = await plugin.createSession({
    paymentId: paymentRef.id,
    amount,
    currency,
    settings,
    // Convention: a plugin that redirects the browser back to us defines
    // HTTP functions named <pluginId>Return / <pluginId>Cancel (see
    // http.js) — paypalReturn/paypalCancel for PayPal, etc. Plugins that
    // don't need a browser round-trip (Test) just ignore these.
    returnUrl: `${FUNCTIONS_BASE_URL}/${pluginId}Return?paymentId=${paymentRef.id}`,
    cancelUrl: `${FUNCTIONS_BASE_URL}/${pluginId}Cancel?paymentId=${paymentRef.id}`,
    })
  } catch (err) {
    // The provider's checkout couldn't even be opened — undo straight away
    // rather than leaving the request "processing" until it times out.
    console.error(`createSession failed for ${pluginId}`, err)
    await applyPaymentOutcome(paymentRef, 'failed')
    throw new HttpsError('unavailable', 'Couldn’t open the payment page. Please try again.')
  }

  await paymentRef.update({
    mode: session.mode ?? 'sandbox',
    // Set only by plugins that must convert to a currency they actually
    // support (PayPal doesn't support GYD) — the consumer's real charge,
    // distinct from the GYD-denominated amount/commission bookkeeping
    // above which stays consistent across every plugin.
    chargedAmount: session.chargedAmount ?? null,
    chargedCurrency: session.chargedCurrency ?? null,
    fxRate: session.fxRate ?? null,
    externalSessionId: session.externalSessionId ?? null,
    redirectUrl: session.redirectUrl,
    updatedAt: FieldValue.serverTimestamp(),
  })

  return { paymentId: paymentRef.id, redirectUrl: session.redirectUrl }
})

// Resolves a *test-plugin* payment directly from the client, standing in
// for the webhook a real plugin would receive instead. Hard-restricted to
// pluginId "test" — a real plugin's payment can only move to "succeeded"
// via its own return/webhook path (see http.js for PayPal's), never this
// callable.
exports.confirmTestPayment = onCall(async (callReq) => {
  const uid = callReq.auth?.uid
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in required.')

  const { paymentId, outcome } = callReq.data || {}
  if (!paymentId || !['succeeded', 'failed', 'cancelled'].includes(outcome)) {
    throw new HttpsError('invalid-argument', 'paymentId and a valid outcome are required.')
  }

  const db = getFirestore()
  const paymentRef = db.doc(`payments/${paymentId}`)
  const paymentSnap = await paymentRef.get()
  if (!paymentSnap.exists) throw new HttpsError('not-found', 'Payment not found.')
  const payment = paymentSnap.data()

  if (payment.pluginId !== 'test') {
    throw new HttpsError('permission-denied', 'Only test payments can be confirmed this way.')
  }
  if (payment.consumerId !== uid) {
    throw new HttpsError('permission-denied', 'Not your payment.')
  }

  const applied = await applyPaymentOutcome(paymentRef, outcome)
  if (!applied) throw new HttpsError('failed-precondition', 'This payment has already been resolved.')

  return { status: outcome }
})
