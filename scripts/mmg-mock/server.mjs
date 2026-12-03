// A local stand-in for MMG's hosted checkout, for testing the MMG payment
// path end to end without MMG credentials. Runs on http://127.0.0.1:9300
// next to the Firebase emulators; never deployed.
//
// It plays MMG's part as functions/plugins/mmg.js expects it:
//   GET  /checkout?token=…&merchantId=…&X-Client-ID=…
//        decrypts the request with "MMG's" private key, checks merchant
//        ID, client ID and secret key, and shows an approval page;
//   POST /checkout/decide
//        approve (with the test OTP), decline or cancel — then redirects
//        the browser to the merchant's Response URL (mmgReturn) with an
//        encrypted result, as MMG does;
//   GET  /e-merchant-initiated-transactions/lookup?transactionId=…
//        the Merchant Initiated API lookup mmgReturn uses to corroborate.
//
// Start it with `npm run mmg-mock`; `npm run test:mmg` starts it itself.

import { createServer } from 'node:http'
import { privateDecrypt, publicEncrypt, constants, randomInt } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { setupMmgMock } from './setup.mjs'

export const TEST_OTP = '123456'

const RESULT = { approve: [0, 'Approved'], decline: [2, 'Declined - insufficient funds'], cancel: [6, 'Cancelled by customer'] }
const MAX_REQUEST_AGE_MS = 30 * 60 * 1000

const b64urlDecode = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
const b64urlEncode = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const oaep = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

function page(title, body, status = 200) {
  return {
    status,
    html: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
  body{font-family:system-ui,sans-serif;background:#f3f4f6;margin:0;padding:24px;color:#111827}
  .card{max-width:420px;margin:24px auto;background:#fff;border-radius:16px;box-shadow:0 1px 3px #0002;padding:24px}
  .banner{background:#fef3c7;color:#92400e;font-size:12px;font-weight:600;padding:8px 12px;border-radius:8px;margin-bottom:16px}
  h1{font-size:18px;margin:0 0 4px} .muted{color:#6b7280;font-size:13px} .amount{font-size:32px;font-weight:800;margin:16px 0}
  label{display:block;font-size:13px;font-weight:600;margin:12px 0 4px} input{width:100%;box-sizing:border-box;padding:10px;border:1px solid #d1d5db;border-radius:8px;font-size:15px}
  .row{display:flex;gap:8px;margin-top:16px} button{flex:1;padding:11px;border-radius:8px;border:0;font-weight:700;font-size:14px;cursor:pointer}
  .ok{background:#059669;color:#fff} .no{background:#fee2e2;color:#b91c1c} .cancel{background:#e5e7eb;color:#374151}
  .err{background:#fee2e2;color:#b91c1c;padding:10px;border-radius:8px;font-size:13px;margin-top:12px}
</style></head><body><div class="card"><div class="banner">LOCAL TEST MOCK — not MMG. No real money moves.</div>${body}</div></body></html>`,
  }
}

const errorPage = (message) => page('Checkout error', `<h1>Checkout error</h1><p class="muted">${esc(message)}</p>`, 400)

export function startMmgMock({ port, quiet = false } = {}) {
  const mock = setupMmgMock()
  const transactions = new Map() // transactionId -> { request, resultCode }

  // Decrypts and validates a checkout request the way MMG would.
  function readRequest(token, merchantId, clientId) {
    if (!token) throw new Error('Missing token.')
    if (merchantId !== mock.merchantId) throw new Error('Unknown merchant ID.')
    if (clientId !== mock.clientId) throw new Error('Invalid X-Client-ID.')
    let req
    try {
      req = JSON.parse(privateDecrypt({ key: mock.mmgPrivateKey, ...oaep }, b64urlDecode(token)).toString('latin1'))
    } catch {
      throw new Error('Token could not be decrypted (wrong public key or corrupted token).')
    }
    if (req.secretKey !== mock.secretKey) throw new Error('Invalid secret key.')
    if (req.merchantId !== mock.merchantId) throw new Error('Merchant ID in token does not match.')
    if (!(Number(req.amount) > 0)) throw new Error('Invalid amount.')
    if (Date.now() - Number(req.requestInitiationTime) > MAX_REQUEST_AGE_MS) throw new Error('This checkout link has expired.')
    return req
  }

  function checkoutPage(token, query, req, error = '') {
    return page('Approve payment', `
      <h1>${esc(req.merchantName)}</h1>
      <p class="muted">${esc(req.productDescription)}</p>
      <div class="amount">GYD ${Number(req.amount).toLocaleString('en-US', { minimumFractionDigits: 2 })}</div>
      <form method="post" action="/checkout/decide">
        <input type="hidden" name="token" value="${esc(token)}">
        <input type="hidden" name="merchantId" value="${esc(query.merchantId)}">
        <input type="hidden" name="clientId" value="${esc(query.clientId)}">
        <label>MMG phone number</label><input name="msisdn" value="592-600-0000">
        <label>One-time PIN (test PIN: ${TEST_OTP})</label><input name="otp" inputmode="numeric" autocomplete="one-time-code">
        ${error ? `<div class="err">${esc(error)}</div>` : ''}
        <div class="row">
          <button class="ok" name="decision" value="approve">Approve</button>
          <button class="no" name="decision" value="decline">Decline</button>
        </div>
        <div class="row"><button class="cancel" name="decision" value="cancel">Cancel and return</button></div>
      </form>`)
  }

  const server = createServer(async (httpReq, res) => {
    const url = new URL(httpReq.url, `http://${httpReq.headers.host}`)
    const send = ({ status, html }) => { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html) }

    try {
      if (httpReq.method === 'GET' && url.pathname === '/checkout') {
        const query = { merchantId: url.searchParams.get('merchantId'), clientId: url.searchParams.get('X-Client-ID') }
        const token = url.searchParams.get('token')
        let req
        try { req = readRequest(token, query.merchantId, query.clientId) } catch (err) { return send(errorPage(err.message)) }
        return send(checkoutPage(token, query, req))
      }

      if (httpReq.method === 'POST' && url.pathname === '/checkout/decide') {
        let raw = ''
        for await (const chunk of httpReq) raw += chunk
        const form = new URLSearchParams(raw)
        const token = form.get('token')
        const query = { merchantId: form.get('merchantId'), clientId: form.get('clientId') }
        let req
        try { req = readRequest(token, query.merchantId, query.clientId) } catch (err) { return send(errorPage(err.message)) }

        const decision = form.get('decision')
        if (!RESULT[decision]) return send(errorPage('Unknown decision.'))
        if (decision === 'approve' && form.get('otp') !== TEST_OTP) {
          return send(checkoutPage(token, query, req, `Incorrect PIN — use ${TEST_OTP}.`))
        }

        const [resultCode, resultMessage] = RESULT[decision]
        const transactionId = String(randomInt(1e9, 1e10))
        transactions.set(transactionId, { request: req, resultCode })
        const result = { merchantTransactionId: req.merchantTransactionId, transactionId, resultCode, resultMessage }
        const callbackToken = b64urlEncode(publicEncrypt({ key: mock.merchantPublicKey, ...oaep }, Buffer.from(JSON.stringify(result), 'latin1')))
        if (!quiet) console.log(`[mmg-mock] ${decision} GYD ${req.amount} (${req.merchantTransactionId}) → callback`)
        res.writeHead(302, { Location: `${mock.callbackUrl}?token=${callbackToken}` })
        return res.end()
      }

      if (httpReq.method === 'GET' && url.pathname === '/e-merchant-initiated-transactions/lookup') {
        const h = httpReq.headers
        const authorised = h['x-wss-mid'] === mock.wss.mid && h['x-wss-mkey'] === mock.wss.mkey
          && h['x-wss-msecret'] === mock.wss.msecret && h['x-api-key'] === mock.wss.apiKey
        res.setHeader('Content-Type', 'application/json')
        if (!authorised) { res.writeHead(401); return res.end(JSON.stringify({ error: 'unauthorised' })) }
        const tx = transactions.get(url.searchParams.get('transactionId'))
        if (!tx) { res.writeHead(404); return res.end(JSON.stringify({ error: 'not found' })) }
        res.writeHead(200)
        return res.end(JSON.stringify({
          transactionId: url.searchParams.get('transactionId'),
          merchantTransactionId: tx.request.merchantTransactionId,
          amount: tx.request.amount,
          resultCode: tx.resultCode,
        }))
      }

      send(page('MMG mock', '<h1>MMG mock is running</h1><p class="muted">Start a payment with MMG from the app (running against the emulators) to see the checkout page.</p>'))
    } catch (err) {
      send(errorPage(`Mock error: ${err.message}`))
    }
  })

  return new Promise((resolve) => {
    server.listen(port ?? mock.port, '127.0.0.1', () => {
      if (!quiet) console.log(`MMG mock listening on http://127.0.0.1:${port ?? mock.port} (test PIN ${TEST_OTP})`)
      resolve(server)
    })
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) startMmgMock()
