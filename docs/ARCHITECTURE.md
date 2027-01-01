# Architecture

How the system fits together and what happens when a player acts. The rules to follow are in
[`../AGENTS.md`](../AGENTS.md); the original reasoning is in [`plan.md`](plan.md).

---

## 1. The shape of the system

```
                 ┌─────────────────────────────────────────────┐
   phone/browser │  client (React PWA)                         │
   ┌───────────┐ │  renders PlayerView, enables moves from     │
   │  Table UI │◄┼─ ActionHints, sends PlayerActions over WS    │
   └───────────┘ │                                             │
        ▲   │    └─────────────────────────────────────────────┘
        │   │ WebSocket (JSON, zod-validated inbound)
   update│   │action
        │   ▼
   ┌────────────────────────────────────────────────────────────┐
   │  server (Node ws)  — AUTHORITATIVE                          │
│  rooms · sessions · auth/Elo · achievements · timers · SQLite│
   │                                                            │
   │   validateAction ─► [GameEvent…] ─► applyEvent ─► MatchState│
   │        (engine)          │             (engine)             │
   │                          ▼                                  │
   │              persist events (one txn)                       │
   │                          │                                  │
   │        redactViewFor / redactEventFor  (engine)             │
   │        allowedActions → hints (acting seat only)            │
   └────────────────────────────────────────────────────────────┘
              engine = pure, deterministic, zero-dep
```

Everything authoritative happens on the server, computed by the **pure engine**.
Clients and bots are thin: they render a redacted view and submit actions.

---

## 2. The journey of one action (read this once)

This is the single most useful flow to understand. A player taps a card:

1. **Client** (`client/src/screens/Table.tsx` → `socket.ts`) sends
   `{ t: 'action', actionId, knownSeq, action: { type: 'playCard', card } }`.
   `actionId` is a uuid; the action was only *offered* because it was in the
   server's `ActionHint[]`.
2. **Server** (`server/src/server.ts`) `zod`-parses the message
   (`clientMsgSchema`), then:
   - **Idempotency:** if this `actionId` was already processed for the session,
     replay the original response verbatim (`sessions.ts` LRU) — safe resend
     after a dropped socket.
   - **`validateAction(state, seat, action)`** (`engine/src/validate.ts`) →
     either a `RuleError` (i18n code, sent back as `{ t: 'error', code }`) or an
     array of `GameEvent`s. The engine, not the server, knows the rules.
   - **`applyEvent(state, event)`** (`engine/src/reduce.ts`) folds each event
     into a new `MatchState` (immutably). Events are the *only* way state
     changes.
   - **Persist:** the events are appended to `deal_events` in the *same* SQLite
     transaction that accepts the action (`db.ts`) → crash recovery is free.
3. **Fan-out:** for every recipient (each seated player + spectators) the server
   sends exactly one `{ t: 'update', seq, view, event, turn }`:
   - `view` = `redactViewFor(state, seat)` — that seat's `PlayerView` (others'
     hands are counts).
   - `event` = `redactEventFor(event, seat)` — the triggering event with any
     hidden cards stripped (used for animations/toasts), or `null`.
   - `turn.hints` = `allowedActions(state, actingSeat)` — **only** in the message
     to the acting seat; everyone else gets `hints: null`.
4. **Client** (`socket.ts` → `store.ts`) replaces its snapshot **wholesale**
   (no optimistic mutation, no client-side replay). Components re-render from the
   new `view`; the acting seat's UI enables moves from the new `hints`.

If it's now a **bot's** turn, `botRunner.ts` computes the bot's action from the
same redacted view + hints and submits it through the **same** pipeline (step 2).

Timers (`timers.ts`): a present player who doesn't act within the room's turn
timeout (or a disconnected player after a short grace) is marked "away" and the
bot plays their seat until they reclaim it at a turn boundary.

---

## 3. File maps

Each package's `AGENTS.md` lists its files: [engine](../packages/engine/AGENTS.md),
[protocol](../packages/protocol/AGENTS.md), [achievements](../packages/achievements/AGENTS.md),
[bots](../packages/bots/AGENTS.md), [server](../packages/server/AGENTS.md),
[client](../packages/client/AGENTS.md).

New WebSockets must identify with `hello` within 10 seconds and each socket has
an inbound message flood cap. HTTP responses carry no-sniff/frame/referrer/
permissions/COOP hardening headers; dynamic JSON is `no-store`.

---

## 4. Cross-cutting design invariants (don't break these)

- **Determinism / event sourcing.** Every state change is a `GameEvent`;
  `applyEvent` is a pure fold. Replaying the event log reproduces byte-identical
  state (a fuzz invariant, and the basis of crash recovery).
- **Single redaction choke point.** `view.ts` only. A fuzz invariant regexes
  every serialized view/event for foreign cards.
- **Server-authoritative legality.** UI legality = server `ActionHint`s, always.
- **Trump is constant within a trick.** Declarations happen only between tricks.
- **Contract drift is a compile error.** The `protocol` package's type guards
  fail typecheck if its schemas diverge from the engine contract.
- **i18n keys, not English,** in engine/server outputs.

---

## 5. Deploy / runtime topology

One Docker image (multi-stage `Dockerfile`): the Node server serves the built
client and speaks WebSocket on the **same origin** (no CORS). SQLite lives on a
Fly volume → keep **exactly one machine** (`fly.toml`: `min_machines_running=1`,
`auto_stop_machines=false`). In-flight matches survive deploys/crashes (events
persisted per action, replayed on boot; clients resync on reconnect). Health:
`GET /healthz`. Full runbook (domain, certs, secrets) is in [`../README.md`](../README.md).

The client `postbuild` step derives `dist/{home,saannot,opettele,en,en/rules}/index.html`
from the built SPA shell (`home/` is served at `/`; the shell itself stays bare). Those files contain the
route-specific title, description, canonical, social metadata, JSON-LD and
guide content before JavaScript runs; React then replaces the static
body with the interactive screen. Requests on `ALIAS_HOSTS` (www, fly.dev) redirect
to `CANONICAL_ORIGIN` (both in `fly.toml`). Keep `client/src/seo-pages.json`, the public
sitemap and the server's exact-route mapping in sync when adding another public
search landing page.
