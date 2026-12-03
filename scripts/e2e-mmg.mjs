// End-to-end check of the MMG payment path against the local emulators and
// the MMG mock (scripts/mmg-mock) — no MMG credentials needed. Drives the
// same calls the app makes, then clicks through the mock's checkout page
// and follows its redirect into the real mmgReturn function, the way a
// customer's browser would.
//
// Run with `npm run test:mmg` — it generates the mock's keys, starts the
// emulators, seeds them, runs this, and shuts everything down.

import { readFileSync } from 'node:fs'
import { publicEncrypt, constants } from 'node:crypto'
import { initializeApp } from 'firebase/app'
import { getAuth, connectAuthEmulator, signInWithEmailAndPassword, signOut } from 'firebase/auth'
import { getFirestore, connectFirestoreEmulator, doc, getDoc } from 'firebase/firestore'
import { getFunctions, connectFunctionsEmulator, httpsCallable } from 'firebase/functions'
import { startMmgMock, TEST_OTP } from './mmg-mock/server.mjs'

const mockServer = await startMmgMock({ quiet: true })
const mock = JSON.parse(readFileSync(new URL('./mmg-mock/mock.local', import.meta.url), 'utf8'))

const app = initializeApp({ apiKey: 'demo-api-key', projectId: 'demo-surama' })
const auth = getAuth(app)
const db = getFirestore(app)
const functions = getFunctions(app)
connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true })
connectFirestoreEmulator(db, '127.0.0.1', 8080)
connectFunctionsEmulator(functions, '127.0.0.1', 5001)

const createPaymentSession = httpsCallable(functions, 'createPaymentSession')
const listPaymentMethods = httpsCallable(functions, 'listPaymentMethods')

let failures = 0
function check(label, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok || !detail ? '' : ` — ${detail}`}`)
  if (!ok) failures++
}
const read = async (path) => (await getDoc(doc(db, path))).data()

// The browser's part: open the checkout page, submit a decision, and follow
// MMG's redirect into mmgReturn. Returns where the customer ends up.
async function checkout(redirectUrl, decision, otp = TEST_OTP) {
  const pageRes = await fetch(redirectUrl)
  const html = await pageRes.text()
  const u = new URL(redirectUrl)
  const form = new URLSearchParams({
    token: u.searchParams.get('token'), merchantId: u.searchParams.get('merchantId'),
    clientId: u.searchParams.get('X-Client-ID'), decision, otp, msisdn: '592-600-0000',
  })
  const decide = await fetch(new URL('/checkout/decide', redirectUrl), { method: 'POST', body: form, redirect: 'manual' })
  if (decide.status !== 302) return { html, decideStatus: decide.status, decideHtml: await decide.text() }
  const callbackUrl = decide.headers.get('location')
  const landing = await fetch(callbackUrl, { redirect: 'manual' })
  return { html, callbackUrl, landing: landing.headers.get('location') }
}

async function startMmg(requestId) {
  const { data } = await createPaymentSession({ requestId, type: 'deposit', pluginId: 'mmg' })
  return data
}

await signInAs('consumer')
async function signInAs(role) { return signInWithEmailAndPassword(auth, `${role}@test.local`, 'password123') }

// ── Offered to testers, in GYD ─────────────────────────────────────────────
{
  const { data } = await listPaymentMethods()
  check('a payment tester is offered MMG (sandbox)', data.some((m) => m.id === 'mmg' && m.mode === 'sandbox'), JSON.stringify(data))
}

// ── Approve ────────────────────────────────────────────────────────────────
{
  const session = await startMmg('test-req-deposit')
  check('MMG session redirects to the MMG checkout', session.redirectUrl.startsWith('http://127.0.0.1:9300/checkout?'), session.redirectUrl)
  const payment = await read(`payments/${session.paymentId}`)
  check('MMG charges in GYD with no conversion', payment.amount === 5000 && payment.currency === 'GYD' && payment.chargedCurrency == null,
    `${payment.amount} ${payment.currency} / charged ${payment.chargedCurrency}`)

  const wrongPin = await checkout(session.redirectUrl, 'approve', '000000')
  check('the checkout page shows the amount in GYD', wrongPin.html.includes('GYD 5,000.00'))
  check('a wrong PIN is refused on the checkout page', wrongPin.decideStatus === 200 && wrongPin.decideHtml.includes('Incorrect PIN'))
  check('a wrong PIN leaves the payment pending', (await read(`payments/${session.paymentId}`)).status === 'pending')

  const result = await checkout(session.redirectUrl, 'approve')
  check('approving returns the customer to the success page', result.landing === 'http://localhost:5173/pay/result?status=succeeded', result.landing)
  check('payment is marked succeeded', (await read(`payments/${session.paymentId}`)).status === 'succeeded')
  check('request moves to deposit_paid', (await read('requests/test-req-deposit')).paymentStatus === 'deposit_paid')

  const replay = await fetch(result.callbackUrl, { redirect: 'manual' })
  check('replaying the same MMG result changes nothing', replay.headers.get('location')?.endsWith('status=succeeded')
    && (await read('requests/test-req-deposit')).paymentStatus === 'deposit_paid')
}

// ── Decline, then cancel ───────────────────────────────────────────────────
for (const decision of ['decline', 'cancel']) {
  const session = await startMmg('test-req-settings')
  const result = await checkout(session.redirectUrl, decision)
  check(`${decision === 'decline' ? 'a declined' : 'a cancelled'} payment returns to the failure page`,
    result.landing === 'http://localhost:5173/pay/result?status=failed', result.landing)
  check(`${decision === 'decline' ? 'declined' : 'cancelled'} payment is marked failed`, (await read(`payments/${session.paymentId}`)).status === 'failed')
  check(`request rolls back to unpaid after ${decision === 'decline' ? 'a decline' : 'a cancel'}`,
    (await read('requests/test-req-settings')).paymentStatus === 'unpaid')
}

// ── Tampering ──────────────────────────────────────────────────────────────
{
  const garbage = await fetch('http://127.0.0.1:5001/demo-surama/us-central1/mmgReturn?token=not-a-real-token', { redirect: 'manual' })
  check('a garbage MMG result is treated as failed', garbage.headers.get('location')?.endsWith('status=failed'))

  // A validly encrypted result that names a real pending payment but not
  // the transaction MMG was actually given for it.
  const session = await startMmg('test-req-settings')
  const forged = { merchantTransactionId: `${session.paymentId}-0-forged`, transactionId: '1234567890', resultCode: 0 }
  const token = publicEncrypt({ key: mock.merchantPublicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    Buffer.from(JSON.stringify(forged))).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const res = await fetch(`http://127.0.0.1:5001/demo-surama/us-central1/mmgReturn?token=${token}`, { redirect: 'manual' })
  check('a forged result for the wrong transaction is refused', res.headers.get('location')?.endsWith('status=failed')
    && (await read(`payments/${session.paymentId}`)).status === 'pending')

  const tampered = new URL(session.redirectUrl)
  tampered.searchParams.set('token', tampered.searchParams.get('token').slice(0, -8) + 'AAAAAAAA')
  check('MMG rejects a tampered checkout link', (await fetch(tampered)).status === 400)
}

await signOut(auth)
mockServer.close()
console.log(failures ? `\n${failures} check(s) failed.` : '\nAll MMG checks passed.')
process.exit(failures ? 1 : 0)
