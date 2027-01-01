# Huutopussi Online

Online multiplayer version of the Finnish card game *Huutopussi* for mobile browsers.
TypeScript monorepo (pnpm workspaces), live at huutopussi.online. A pure rules engine, an
authoritative WebSocket server, a React PWA client, and bots that see only what a human sees.

This file holds what applies everywhere. **Each package has its own `AGENTS.md`** with its
file map, rules and how-tos: read the one for the package you are changing, not all of them.
(`CLAUDE.md` files only import the `AGENTS.md` beside them; edit `AGENTS.md`.)

## Where things are

| Directory | What | Depends on |
| --- | --- | --- |
| [`packages/engine`](packages/engine/AGENTS.md) | Rules: bidding, legality, scoring, redaction | nothing |
| [`packages/protocol`](packages/protocol/AGENTS.md) | WebSocket message schemas (zod) | engine |
| [`packages/achievements`](packages/achievements/AGENTS.md) | Achievement and title catalogue | engine |
| [`packages/bots`](packages/bots/AGENTS.md) | Bots, fuzz harness, strength measurement | engine |
| [`packages/server`](packages/server/AGENTS.md) | Rooms, sessions, timers, accounts, SQLite, HTTP | all of the above |
| [`packages/client`](packages/client/AGENTS.md) | Mobile-first React PWA, all translations | engine, protocol, achievements |
| [`e2e`](e2e/AGENTS.md) | Playwright tests against the production build | – |

Dependencies go one way only, as listed.

Open these only when the task needs them:

- A change that crosses packages (new rule option, new message, new game mode):
  [`docs/TASK-RECIPES.md`](docs/TASK-RECIPES.md)
- How one action travels through the system, deploy topology: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- A Finnish or game term: [`docs/GLOSSARY.md`](docs/GLOSSARY.md)
- What the rules are: [`docs/huutopussin-saannot.md`](docs/huutopussin-saannot.md) settles disputes
- Everything else: [`docs/README.md`](docs/README.md)

## Rules that hold everywhere

1. **Frozen contracts.** Don't change exported types or signatures in
   `packages/engine/src/{types,config,deck}.ts` or `packages/protocol/src/index.ts` without an
   explicit instruction. If one looks wrong, say so in your final message.
2. **The engine is pure.** No dependencies, I/O, clock or randomness; the shuffle arrives as
   event data. Rule violations are returned as `RuleError`, never thrown.
3. **The server decides what is legal.** The client and bots act only on the `ActionHint[]`
   they are sent. Never work out legal moves in the client.
4. **Hidden cards leave the server only through `packages/engine/src/view.ts`.** Clients and
   bots get a redacted `PlayerView`, never `MatchState`; hints go only to the acting seat.
5. **No user-facing text in the engine or server.** They emit i18n keys; the texts are in
   `packages/client/src/i18n/{fi,en}.json`. Finnish is the fallback.
6. **Personal data.** If you store, log or send something new about players, or change how long
   it is kept, update the privacy policy texts (`privacy.*` in both i18n files), the account
   export and the account erasure in the same change.
7. **Git:** commit straight to `main`, no branches or PRs, and only when the user asks.
   A push deploys to production once CI is green.

## Commands

Node 24 and pnpm 10.

```sh
pnpm --filter @hp/<package> test      # one package, seconds; use while working
pnpm --filter @hp/<package> typecheck
pnpm typecheck && pnpm lint && pnpm test   # everything, before finishing
pnpm lint:fix                         # Biome formatting and safe fixes
pnpm sim -- --games 500 --seed 42     # after any engine change: zero violations
pnpm test:e2e                         # about 3 min; core flows, routing, PWA, dependencies
```

Dev servers, in two terminals: `pnpm --filter @hp/server dev` and `pnpm --filter @hp/client dev`.

## Done means

- Typecheck, lint and tests pass, and a test covers the behaviour you changed.
- Engine changes also pass the sim.
- The doc describing the changed behaviour is updated. A wrong doc costs more than a missing one.

## Keeping context small

- Search first, then read the lines you need. Large files: `server/src/server.ts`,
  `server/src/db.ts`, `client/src/screens/Table.tsx`, `client/src/styles/*.css`.
- Don't read these whole: `pnpm-lock.yaml`, `docs/PROGRESS.md` (history),
  `docs/lahteet/` (source material), `packages/bots/src/calibration.ts` (generated).
- Send long test output to a file and read only the failures.
