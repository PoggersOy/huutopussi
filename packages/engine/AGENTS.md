# @hp/engine — the rules

Pure, deterministic, event-sourced. **No dependencies, I/O, clock, randomness or `console`.**
`validateAction` returns a `RuleError` for a bad move; `applyEvent` throws only on impossible
states, which means an engine bug.

| File (`src/`) | What |
| --- | --- |
| `types.ts` | **Frozen.** State, event, action and view types; seat helpers. Start here. |
| `config.ts` | **Frozen.** `RuleConfig`: every rule variation is a field. Presets `DEFAULT_RULES` and `ILLISOFT_RULES`. The header records how ambiguous rules were settled. |
| `deck.ts` | **Frozen.** Deck, rank order, card points, trick winner. |
| `validate.ts` | `validateAction` (action → events or error), `allowedActions` (the hints), `expectedActor` |
| `legality.ts` | `legalPlays` (following, heading, trumping), `declarableSuits` |
| `reduce.ts` | `applyEvent`, `initialMatchState`, `nextDealEvent` |
| `scoring.ts` | `scoreDeal`: points, marriages, Porvoo, contract, rounding |
| `view.ts` | `redactViewFor`, `redactEventFor`: the only place hidden cards are removed |

Phases: `bidding → exchange* → lead ⇄ follow → scored`. Marriages are declared only in `lead`,
so trump never changes during a trick.

## Changing a rule

- **Should it be optional?** Add a `RuleConfig` field instead of changing behaviour for
  everyone: [Recipe A](../../docs/TASK-RECIPES.md).
- **Changing how a rule works:** bidding → `validate.ts`, card play → `legality.ts`, points →
  `scoring.ts`, phases → `reduce.ts`. Check that the other preset is unaffected.
- Settle what is right from [`huutopussin-saannot.md`](../../docs/huutopussin-saannot.md), or
  [`illisoft-saannot-spec.md`](../../docs/illisoft-saannot-spec.md) for the illisoft preset.

## Easy to get wrong

- The **10 outranks the king**: `A 10 K Q J 9 8 7 6`. Cards are suit + rank: `H10`, `SA`.
- Seats are `0..3`. In 4p the sides are 0+2 and 1+3; in 2–3p every seat is its own side. Use
  `sideOf`, `partnerOf`, `nextSeat`, `activeSeats`, not `% 2`.
- Rooms default to **`ILLISOFT_RULES`**, not `DEFAULT_RULES`; some tests pin one explicitly.

## Testing

```sh
pnpm --filter @hp/engine test
pnpm sim -- --games 500 --seed 42   # must report zero violations
```

One suite per concern in `test/`, through the public API. For card play, extend
`legality-matrix.test.ts` or `legality-oracle.test.ts`. A failing sim seed becomes a test in
`regressions.test.ts`: see [`TESTING.md`](../../docs/TESTING.md).
