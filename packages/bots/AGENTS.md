# @hp/bots — bots, fuzzing, measurement

**A bot sees only `PlayerView` and `ActionHint[]`**, never `MatchState`. Bots are deterministic
given their injected PRNG, and search budgets are sample counts, never time.

| File (`src/`) | What |
| --- | --- |
| `actor.ts` | The `Actor` interface: `onTurn(view, hints)`, optional `observe(view)` |
| `heuristic.ts` | `HeuristicBot` and the levels `easy < medium < hard < expert` (`SkillProfile`) |
| `play.ts` | Card play from medium up |
| `memory.ts` | What a seat can infer: played cards, voids, known holdings |
| `evaluate.ts`, `calibration.ts` | Bidding value models; `calibration.ts` is **generated** |
| `search.ts` | Expert: Monte Carlo over hands consistent with the view |
| `random.ts`, `prng.ts` | Random legal bot for fuzzing; seeded randomness |
| `sim.ts` | `pnpm sim`: plays whole games and checks the engine's invariants |
| `arena.ts`, `auction.ts`, `calibrate.ts` | Level vs level; what a person meets in bidding; model fitting |

## Changing how bots play

1. Every level must stay measurably stronger than the one below.
2. Changed card play, features or default rules? Refit and commit the result (about 6 min):
   `pnpm --filter @hp/bots calibrate -- --deals 60000 --seed 7`
3. Measure, don't guess:
   - Strength: `pnpm --filter @hp/bots arena -- --a hard --b medium --players 4 --deals 3000`
     (`--mode matches --games 300` for match wins, `--tune k=v,…` to sweep a setting)
   - Bidding as a person sees it: `pnpm --filter @hp/bots auction`
4. Add a test in `test/`, then run `pnpm sim -- --games 500 --seed 42`.

**Before making bots bid more or less, read [`docs/BOT-BIDDING.md`](../../docs/BOT-BIDDING.md).**
Passing is optimal under the default rules; bots bid anyway, by design.
