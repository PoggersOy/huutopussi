# @hp/client — the React PWA

React, Vite, zustand, i18next. Designed for a phone held upright (about 390×844); landscape
phones and desktop must also work.

- **What can be played comes only from `ActionHint`s.** Never work out legality here.
- **No optimistic moves.** Show a pending state until the server's `update` arrives. Only the
  socket layer writes the store's `server` slice, and it replaces the whole snapshot.
- **Every text is an i18n key, in both `fi.json` and `en.json`.** A test checks that they match.

| Where (`src/`) | What |
| --- | --- |
| `App.tsx`, `screens/Room.tsx` | Routes; lobby or table by room status |
| `socket.ts`, `store.ts`, `api.ts` | WebSocket with reconnect; state; HTTP calls |
| `sessionToken.ts`, `resume.ts` | The seat's token per tab; continuing a game later |
| `screens/` | One file per screen: Home, Lobby, Table, History, Profile, Rules, Learn… |
| `screens/table/` | Table parts: sheets, overlays, hand fan, points guide |
| `components/` | Shared parts: cards, toasts, sign-in, match list |
| `history.ts`, `feedback.ts` | Recent rooms and matches, sound and vibration (localStorage) |
| `localMatch.ts`, `scenarios.ts` | The practice games under Learn |
| `pwa.ts`, `install.ts` | Updates (never reload during a game), install prompt |
| `styles/` | `tokens.css` → `base.css` → `table.css` |
| `i18n/` | All texts, including the server's `error.*` and `event.*` codes |

## Common changes

- **Text:** add the key to both language files with real Finnish. Keep game words such as
  *Porvoo* and *läpäri* as they are.
- **Screen or sheet:** render from the deal phase and hints. Touch targets at least 44 px.
- **Anything that moves:** read [`docs/MOTION.md`](../../docs/MOTION.md) first. Animate only
  `transform`, `opacity` and `filter`, and support `prefers-reduced-motion`.
- **Unplayable cards:** grey them with a `filter`, never `opacity`; the fan overlaps and would
  show through.
- **New route:** also add it to `isKnownAppRoute` in `server/src/http/static.ts`.
- **New public page for search engines:** keep `seo-pages.json`, `scripts/prerender-seo.mjs`,
  the sitemap and `PRERENDERED_PAGES` (`server/src/http/static.ts`) in step.
- **New data in the browser:** mention it in the privacy policy (`privacy.cookiesB`).

```sh
pnpm --filter @hp/client dev      # needs the server running too
pnpm --filter @hp/client test
pnpm --filter @hp/client build    # also pre-renders the public pages
```
