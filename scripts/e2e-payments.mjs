// End-to-end check of the payment flow against the local emulators, driven
// through the same client SDK calls the app makes (src/lib/payments.js) —
// so it exercises the real Cloud Functions, Firestore rules and
// transactions, not mocks.
//
// Run with `npm run test:payments` — it starts the emulators, seeds them,
// runs this, and shuts everything down.

import { initializeApp } from 'firebase/app'
import { getAuth, connectAuthEmulator, signInWithEmailAndPassword, signOut } from 'firebase/auth'
import { getFirestore, connectFirestoreEmulator, collection, doc, getDoc, addDoc, updateDoc, setDoc, deleteDoc, serverTimestamp } from 'firebase/firestore'
import { getFunctions, connectFunctionsEmulator, httpsCallable } from 'firebase/functions'

const app = initializeApp({ apiKey: 'demo-api-key', projectId: 'demo-surama' })
const auth = getAuth(app)
const db = getFirestore(app)
const functions = getFunctions(app)
connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true })
connectFirestoreEmulator(db, '127.0.0.1', 8080)
connectFunctionsEmulator(functions, '127.0.0.1', 5001)

const createPaymentSession = httpsCallable(functions, 'createPaymentSession')
const confirmTestPayment = httpsCallable(functions, 'confirmTestPayment')

let failures = 0
function check(label, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok || !detail ? '' : ` — ${detail}`}`)
  if (!ok) failures++
}

async function expectError(label, promise, code) {
  try {
    await promise
    check(label, false, 'expected an error, call succeeded')
  } catch (err) {
    check(label, err.code === code, `got ${err.code}`)
  }
}

const signInAs = (role) => signInWithEmailAndPassword(auth, `${role}@test.local`, 'password123')
const read = async (path) => (await getDoc(doc(db, path))).data()

async function pay(requestId, type, outcome) {
  const { data } = await createPaymentSession({ requestId, type, pluginId: 'test' })
  await confirmTestPayment({ paymentId: data.paymentId, outcome })
  return data.paymentId
}

// ── Full payment (job marked complete without a deposit) ────────────────────
await signInAs('consumer')
await expectError('the balance cannot be paid without a deposit',
  createPaymentSession({ requestId: 'test-req-full', type: 'balance', pluginId: 'test' }), 'functions/failed-precondition')
await expectError('the full price cannot be paid before the job is marked complete',
  createPaymentSession({ requestId: 'test-req-deposit', type: 'full', pluginId: 'test' }), 'functions/failed-precondition')

await pay('test-req-full', 'full', 'cancelled')
{
  const req = await read('requests/test-req-full')
  check('cancelled full payment rolls back to unpaid', req.paymentStatus === 'unpaid' && req.paymentPlan === undefined,
    `${req.paymentStatus} / ${req.paymentPlan}`)
}
{
  const paymentId = await pay('test-req-full', 'full', 'succeeded')
  const payment = await read(`payments/${paymentId}`)
  check('full payment charges the whole price', payment.amount === 20000 && payment.commissionAmount === 2000,
    `${payment.amount} / ${payment.commissionAmount}`)
  const req = await read('requests/test-req-full')
  check('request is paid in full in one payment', req.paymentStatus === 'paid' && req.paymentPlan === 'full',
    `${req.paymentStatus} / ${req.paymentPlan}`)
}
await signOut(auth)

// ── Timed-out attempts ─────────────────────────────────────────────────────
await signInAs('consumer')
{
  const { data } = await createPaymentSession({ requestId: 'test-req-stuck', type: 'deposit', pluginId: 'test' })
  check('a deposit stuck past the timeout can be retried', !!data.paymentId)
  check('the abandoned attempt is marked expired', (await read('payments/test-pay-stuck')).status === 'expired')
  const req = await read('requests/test-req-stuck')
  check('the request tracks the new attempt', req.paymentStatus === 'deposit_pending' && req.pendingPaymentId === data.paymentId,
    `${req.paymentStatus} / ${req.pendingPaymentId}`)

  await expectError('an expired attempt cannot later fail the new one',
    confirmTestPayment({ paymentId: 'test-pay-stuck', outcome: 'failed' }), 'functions/failed-precondition')

  // The consumer finishes the old checkout after all: that money is real.
  await confirmTestPayment({ paymentId: 'test-pay-stuck', outcome: 'succeeded' })
  const late = await read('payments/test-pay-stuck')
  check('a late success of an expired attempt is recorded', late.status === 'succeeded' && late.lateAfterExpiry === true && !late.needsRefund)
  check('…and pays the deposit', (await read('requests/test-req-stuck')).paymentStatus === 'deposit_paid')

  // Then the retry succeeds too — the deposit was already paid, so this
  // one is flagged for a refund rather than counted twice.
  await confirmTestPayment({ paymentId: data.paymentId, outcome: 'succeeded' })
  check('a second payment for the same leg is flagged for refund', (await read(`payments/${data.paymentId}`)).needsRefund === true)
  check('…and does not move the request', (await read('requests/test-req-stuck')).paymentStatus === 'deposit_paid')
}
await signOut(auth)

// ── Deposit leg ────────────────────────────────────────────────────────────
await signInAs('consumer')

{
  const { data } = await createPaymentSession({ requestId: 'test-req-deposit', type: 'deposit', pluginId: 'test' })
  check('deposit session redirects to the in-app test checkout', data.redirectUrl === `/pay/test/${data.paymentId}`)

  const reqPending = await read('requests/test-req-deposit')
  check('request moves to deposit_pending', reqPending.paymentStatus === 'deposit_pending', reqPending.paymentStatus)
  check('deposit is 25% of the price', reqPending.depositAmount === 5000 && reqPending.balanceAmount === 15000,
    `${reqPending.depositAmount}/${reqPending.balanceAmount}`)

  await expectError('a second deposit session is rejected while one is pending',
    createPaymentSession({ requestId: 'test-req-deposit', type: 'deposit', pluginId: 'test' }), 'functions/failed-precondition')

  await confirmTestPayment({ paymentId: data.paymentId, outcome: 'succeeded' })
  const payment = await read(`payments/${data.paymentId}`)
  check('payment marked succeeded', payment.status === 'succeeded', payment.status)
  check('commission is 10% of the deposit', payment.commissionAmount === 500 && payment.providerAmount === 4500,
    `${payment.commissionAmount}/${payment.providerAmount}`)
  check('the 10% commission is locked onto the request', reqPending.commissionPercent === 10, reqPending.commissionPercent)
  check('request moves to deposit_paid', (await read('requests/test-req-deposit')).paymentStatus === 'deposit_paid')

  await expectError('confirming the same payment twice is rejected',
    confirmTestPayment({ paymentId: data.paymentId, outcome: 'succeeded' }), 'functions/failed-precondition')
}

// ── Balance leg: failed attempt, then a retry that succeeds ────────────────
await pay('test-req-balance', 'balance', 'failed')
check('failed balance payment rolls back to deposit_paid',
  (await read('requests/test-req-balance')).paymentStatus === 'deposit_paid')

await pay('test-req-balance', 'balance', 'cancelled')
check('cancelled balance payment rolls back to deposit_paid',
  (await read('requests/test-req-balance')).paymentStatus === 'deposit_paid')

await expectError('the full price cannot be paid once the deposit is paid',
  createPaymentSession({ requestId: 'test-req-balance', type: 'full', pluginId: 'test' }), 'functions/failed-precondition')

const balancePaymentId = await pay('test-req-balance', 'balance', 'succeeded')
check('balance payment charges the remaining 75%', (await read(`payments/${balancePaymentId}`)).amount === 15000)
check('request is paid in full', (await read('requests/test-req-balance')).paymentStatus === 'paid')

// ── Guard rails ────────────────────────────────────────────────────────────
await expectError('deposit cannot be paid before the provider accepts',
  createPaymentSession({ requestId: 'test-req-pending', type: 'deposit', pluginId: 'test' }), 'functions/failed-precondition')

await expectError('consumer cannot write paymentStatus directly',
  updateDoc(doc(db, 'requests', 'test-req-pending'), { paymentStatus: 'paid' }), 'permission-denied')

{
  const newRequest = { consumerId: auth.currentUser.uid, providerId: 'someone-else', price: 1000, message: '' }
  await expectError('a request cannot be created already paid',
    addDoc(collection(db, 'requests'), { ...newRequest, paymentStatus: 'paid' }), 'permission-denied')
  await expectError('a request cannot be created with its own commission rate',
    addDoc(collection(db, 'requests'), { ...newRequest, commissionPercent: 0 }), 'permission-denied')
  // Control: the same request without payment fields is allowed, so the
  // two denials above are down to those fields and nothing else.
  try {
    await addDoc(collection(db, 'requests'), newRequest)
    check('a request without payment fields can be created', true)
  } catch (err) {
    check('a request without payment fields can be created', false, err.code)
  }
}

await signOut(auth)
await signInAs('provider')
await expectError('provider cannot pay on the consumer\'s behalf',
  createPaymentSession({ requestId: 'test-req-pending', type: 'deposit', pluginId: 'test' }), 'functions/permission-denied')

await signOut(auth)
await expectError('signed-out callers are rejected',
  createPaymentSession({ requestId: 'test-req-deposit', type: 'deposit', pluginId: 'test' }), 'functions/unauthenticated')

// ── Payment testers ────────────────────────────────────────────────────────
// The Test plugin never moves real money, so only accounts an admin has
// marked as payment testers may use it (the seeded consumer is one).
const listPaymentMethods = httpsCallable(functions, 'listPaymentMethods')

await signInAs('consumer')
{
  const { data } = await listPaymentMethods()
  check('a payment tester is offered the Test plugin', data.some((m) => m.id === 'test' && m.mode === 'sandbox'), JSON.stringify(data))
  await expectError('a consumer cannot make themselves a payment tester',
    updateDoc(doc(db, 'users', auth.currentUser.uid), { paymentTester: false }), 'permission-denied')
}
await signOut(auth)

await signInAs('admin')
await expectError('admin cannot set paymentTester to a non-boolean',
  updateDoc(doc(db, 'users', 'test-consumer'), { paymentTester: 'yes' }), 'permission-denied')
await updateDoc(doc(db, 'users', 'test-consumer'), { paymentTester: false })
check('admin can turn payment testing off for a user', (await read('users/test-consumer')).paymentTester === false)
await signOut(auth)

await signInAs('consumer')
{
  const { data } = await listPaymentMethods()
  check('a non-tester is offered no sandbox methods', !data.some((m) => m.mode === 'sandbox'), JSON.stringify(data))
  await expectError('a non-tester cannot pay with the Test plugin',
    createPaymentSession({ requestId: 'test-req-settings', type: 'deposit', pluginId: 'test' }), 'functions/permission-denied')
  check('the refused attempt left the request untouched',
    (await read('requests/test-req-settings')).paymentStatus === 'unpaid')
}
await signOut(auth)

await signInAs('admin')
await updateDoc(doc(db, 'users', 'test-consumer'), { paymentTester: true })
await signOut(auth)

// ── Admin payment settings ─────────────────────────────────────────────────
// Same write the admin Payments page makes (src/lib/admin.js).
const writeSettings = (fields) => setDoc(doc(db, 'settings', 'payments'), {
  depositPercent: 30,
  commissionPercent: 12,
  gydUsdRate: 210,
  updatedAt: serverTimestamp(),
  updatedBy: auth.currentUser?.uid ?? null,
  ...fields,
})

await signInAs('consumer')
await expectError('consumer cannot read payment settings',
  getDoc(doc(db, 'settings', 'payments')), 'permission-denied')
await expectError('consumer cannot write payment settings',
  writeSettings({}), 'permission-denied')

await signOut(auth)
await signInAs('admin')
await expectError('a 0 GYD/USD rate is rejected', writeSettings({ gydUsdRate: 0 }), 'permission-denied')
await expectError('a 100% deposit is rejected', writeSettings({ depositPercent: 100 }), 'permission-denied')
await expectError('a non-numeric commission is rejected', writeSettings({ commissionPercent: '12' }), 'permission-denied')
await expectError('unknown fields are rejected', writeSettings({ livePlugins: ['paypal'] }), 'permission-denied')
await expectError('payment settings cannot be deleted', deleteDoc(doc(db, 'settings', 'payments')), 'permission-denied')

try {
  await writeSettings({})
  check('admin can save valid payment settings', true)
} catch (err) {
  check('admin can save valid payment settings', false, err.code)
}

await signOut(auth)
await signInAs('consumer')
{
  const paymentId = await pay('test-req-settings', 'deposit', 'succeeded')
  const req = await read('requests/test-req-settings')
  check('new deposit uses the saved 30%', req.depositAmount === 6000 && req.depositPercent === 30,
    `${req.depositAmount} @ ${req.depositPercent}%`)
  const payment = await read(`payments/${paymentId}`)
  check('new payment uses the saved 12% commission', payment.commissionAmount === 720 && payment.commissionPercent === 12,
    `${payment.commissionAmount} @ ${payment.commissionPercent}%`)
}
{
  const paymentId = await pay('test-req-locked', 'balance', 'succeeded')
  const payment = await read(`payments/${paymentId}`)
  check('a job already paying keeps its locked 10% commission', payment.commissionAmount === 1500 && payment.commissionPercent === 10,
    `${payment.commissionAmount} @ ${payment.commissionPercent}%`)
}
await signOut(auth)

console.log(failures ? `\n${failures} check(s) failed.` : '\nAll payment checks passed.')
process.exit(failures ? 1 : 0)
