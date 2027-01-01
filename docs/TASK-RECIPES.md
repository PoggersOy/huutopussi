# Recipes for changes that cross packages

Ordered checklists. Changes inside one package are described in that package's `AGENTS.md`.
Always finish with "Done means" in [`../AGENTS.md`](../AGENTS.md).

## Recipe A — Add a new rule *variation* (a `RuleConfig` field)

Use this when a rule should be **configurable** (a new preset toggle), not a
blanket change. Example: "add an option for a 15-point last-trick bonus."

1. **`packages/engine/src/config.ts`** — add the field to `RuleConfig` with a
   doc comment describing each value. Set its value in `DEFAULT_RULES` and
   `ILLISOFT_RULES` so both presets stay valid. (This file is frozen — a new
   *additive* field is the sanctioned way to extend it; confirm with the user if
   unsure.)
2. **The engine module that reads it** — wire the field into the logic:
   - bidding/auction → `validate.ts`
   - trick following → `legality.ts`
   - scoring/penalties/rounding → `scoring.ts`
   - phase transitions → `reduce.ts`
   Keep the default behavior identical when the field is at its default value.
3. **`packages/protocol/src/index.ts`** — if the host should set it from the
   lobby, add it to `configPatchSchema` with a zod bound. The compile-time drift
   guard forces the type to match `RuleConfig` (typecheck fails otherwise).
4. **`packages/client/src/screens/Lobby.tsx`** — add a control for it in the
   host rules panel, plus keys in both i18n files.
5. **Tests** — add cases in `packages/engine/test/` proving both values; if it
   affects illisoft, extend `illisoft-*.test.ts`.
6. Verify loop (engine changed → run the sim).

> The whole rules system is *config-first by design*: every documented variation
> in `huutopussin-saannot.md` §10 and `illisoft-saannot-spec.md` §11 is already a
> field. Match that pattern.

## Recipe C — Add or change a wire message / action

The protocol is **frozen** — do this only on explicit instruction. Order matters
because of the compile-time guards.

1. **`packages/engine/src/types.ts`** — if it's a new `PlayerAction`/`GameEvent`,
   add the variant here first.
2. **`packages/protocol/src/index.ts`** — mirror it in `playerActionSchema` /
   the `ServerMsg` union. The drift guards (`_PlayerActionSchemaMatchesEngine`,
   etc.) will fail typecheck until both sides agree.
3. **`packages/engine/src/validate.ts` + `reduce.ts`** — validate → emit events →
   reduce.
4. **`packages/server/src/server.ts`** — handle it (`handleMessage`, `handleLobby`).
5. **`packages/client/src/{socket.ts, store.ts, screens/**}`** — send/consume it.
6. Bump `PROTOCOL_VERSION` if the change is not backward-compatible.
7. Tests: server integration (`server/test/integration.test.ts`) + client
   (`client/test/socket.test.ts`). Verify loop.

## Recipe I — Support a new game mode (e.g. finish 3-player)

The engine is already mode-aware (`players: 2 | 3 | 4`, per-mode phases, talon,
dummy hand). Most of the machinery exists.

1. **`config.ts`** — a preset/patch for the mode (talon size, open talon…).
2. **`validate.ts` / `reduce.ts` / `scoring.ts`** — fill any mode-specific
   branches; the `DealPhase` union already has 2-3p phases (`exchangeDiscard`).
3. **`protocol` `configPatchSchema`** — expose `players`/`talonSize`/`openTalon`.
4. **Client** — `Lobby.tsx` mode selector; `Table.tsx`/overlays already handle
   "each seat is its own side" for 2-3p.
5. Tests: `engine/test/talon-modes.test.ts`, `server/test/modes.test.ts`, and a
   sim run across the mode. Verify loop.

See the "Backlog" in [`PROGRESS.md`](PROGRESS.md) for the intended scope.
