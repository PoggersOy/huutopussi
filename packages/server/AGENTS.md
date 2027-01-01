# @hp/server — the authoritative server

An accepted action goes: zod parse → repeat check (`actionId`) → `validateAction` →
`applyEvent`, saved in one transaction → one redacted `update` per recipient.

| File (`src/`) | What |
| --- | --- |
| `server.ts` | `createServer`: shared state, broadcasts, turns, game flow, lobby commands, hello and matchmaking, socket lifecycle, recovery at boot. Large: `grep -n "^  // ──"` lists its sections. |
| `http/account.ts` | Sign-in, profile, saved rulesets, data export and erasure |
| `http/rooms.ts` | `/api/rooms`, `/api/matchmaking`, `/stats` |
| `http/static.ts` | Client files, pre-rendered pages, redirects, cache headers |
| `http/util.ts` | JSON and rate limit helpers, security headers |
| `configPatch.ts` | A host's rule changes and their cross-field checks |
| `matchRating.ts`, `elo.ts` | Who is rated and what changes; the Elo maths |
| `achievements.ts` | Awards at match end |
| `rooms.ts`, `sessions.ts` | Room and session state; tokens, one live socket per seat |
| `timers.ts` | Turn limits, disconnect grace, idle rooms, pausing solo games |
| `botRunner.ts` | Bot turns, through the same path as players' actions |
| `db.ts` | SQLite: schema, migrations, all queries, retention |
| `auth.ts`, `names.ts`, `clientIp.ts` | Google tokens; names cut to "First L."; the player's real IP |

New HTTP endpoints go in `http/`, not `server.ts`.

## Keep in mind

- Only redacted views leave the server, and hints go only to the acting seat.
- Turn limits are **table settings** (`TableSettings`), not `RuleConfig`. The engine has no clock.
- Rooms live in memory and the database is a local file: exactly one machine, never scale out.
- `CREATE TABLE IF NOT EXISTS` doesn't alter existing tables. New columns also need
  `addColumnIfMissing` in `migrate()`, and a migration must never stop the server from starting.
- **Retention runs at boot and daily** (`pruneExpiredData`): event logs, closed rooms and
  expired tokens 30/30/90 days, guests' names in results 12 months. The privacy policy promises these.
- An account is linked to a match in three tables: `match_roster`, `match_participants` and
  `rating_events`. Erasure, export and retention must cover all three.
- IP addresses are for limits in memory only. Never store or log them.
- Any request can be hostile: an uncaught throw in a handler takes down every live game.

Accounts and Elo in depth: [`docs/AUTH-ELO.md`](../../docs/AUTH-ELO.md).

## Testing

```sh
pnpm --filter @hp/server test
pnpm --filter @hp/server exec vitest run test/reconnect.test.ts   # one suite
```

Tests start a real server on a free port with an in-memory database; use `test/helpers.ts`.
