# @hp/protocol — the WebSocket contract

One file, `src/index.ts`, **frozen**: change message shapes only on explicit instruction, then
follow [Recipe C](../../docs/TASK-RECIPES.md).

- Client → server messages are untrusted and parsed with `clientMsgSchema`.
- Server → client messages are trusted, so they are types only (`ServerMsg`).
- Every change sends the recipient a full redacted `PlayerView`, and the client replaces its
  state. There is no event replay in the client.
- `TurnInfo.hints` reveal the hand, so they go only to the acting seat.
- `configPatchSchema` lists the rules a host may change.
- Type guards in the file fail `pnpm typecheck` if the schemas drift from the engine's
  `PlayerAction` or `RuleConfig`. Fix the schema, not the guard.
- Bump `PROTOCOL_VERSION` only for changes that break older clients; optional fields don't.
