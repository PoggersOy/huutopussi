# e2e — Playwright

Runs the production build (`run-server.mjs` builds, then serves on port 8197 with a temporary
database) in Chromium as an iPhone 14. `pnpm test:e2e` takes about 3 minutes; CI runs it too.

- One worker on purpose: the tests share a server and bots play in real time. Don't parallelise.
- One spec: `pnpm test:e2e e2e/reconnect.spec.ts`.
- Drive games with `helpers.ts`. It taps only what the interface enables, so it follows the
  server's hints. Don't hard-code cards.
- The app starts in Finnish, and the tests switch to English with `gotoEnglish`.
- Add a spec only for a core flow that unit tests can't cover.
- Running the app outside the tests: Google sign-in works only on the production address.
