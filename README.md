# React + Vite

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the ESLint configuration

If you are developing a production application, we recommend using TypeScript with type-aware lint rules enabled. Check out the [TS template](https://github.com/vitejs/vite/tree/main/packages/create-vite/template-react-ts) for information on how to integrate TypeScript and [`typescript-eslint`](https://typescript-eslint.io) in your project.

## Testing payments locally

Payments run through Cloud Functions, so local testing uses the Firebase
Emulator Suite under the offline `demo-surama` project — nothing touches the
real `surama-app` data. Requires Java 21+ (for the Firestore emulator).

**Automated check** — starts the emulators, seeds them, runs every payment
scenario (deposit, failed/cancelled/successful balance, guard rails), then
shuts down:

    npm run test:payments

**Clicking through in the browser** — three terminals:

    npm run emulators      # Emulator UI at http://127.0.0.1:4000
    npm run seed           # once the emulators are up; re-run to reset
    npm run dev:emulator   # app at http://localhost:5173

Sign in with password `password123` as `consumer@test.local`,
`provider@test.local` or `admin@test.local`. The consumer's requests are
seeded at each payment stage: one awaiting provider acceptance, one ready for
the deposit, and one ready for the balance. Payments use the Test plugin
(simulate success / failure / cancel); PayPal stays gated until its sandbox
credentials are in `functions/.env`.

### MMG without MMG credentials

`scripts/mmg-mock/` is a local stand-in for MMG's hosted checkout: it decrypts
the app's payment request, shows an approval page (test PIN `123456`), and
sends an encrypted result back to the real `mmgReturn` function, as MMG does.
It is never deployed.

    npm run test:mmg       # automated: approve, decline, cancel, wrong PIN, forged results

To click through it, run `npm run mmg-mock` in a fourth terminal alongside
the three above, then pay with MMG as the seeded consumer.

`npm run emulators` generates throwaway keys for the mock into
`functions/.env.local` (emulator-only, gitignored) the first time; delete
that file and `scripts/mmg-mock/mock.local` to regenerate. The mock needs
4096-bit RSA keys: the request the app encrypts is ~230 bytes, more than a
2048-bit key can hold with RSA-OAEP-SHA256. Check MMG's real key size when
their credentials arrive.
