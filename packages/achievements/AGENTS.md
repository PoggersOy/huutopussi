# @hp/achievements — achievements and titles

Pure and deterministic like the engine: no I/O, no clock. The server uses it to award
achievements and the client to show them.

| File (`src/`) | What |
| --- | --- |
| `catalogue.ts` | Every achievement: id, category, condition |
| `predicates.ts` | Conditions evaluated from one finished match |
| `evaluate.ts` | Which achievements a match unlocks; progress of the counters |
| `titles.ts` | Titles from rating and achievements, and which one is shown |
| `context.ts`, `types.ts` | What a finished match looks like to the predicates; shared types |

**Adding one:** catalogue entry and predicate here with a test → name and description in both
`packages/client/src/i18n/{fi,en}.json`. The server (`server/src/achievements.ts`) picks it up
at match end. Never rename an existing id: ids are stored in users' rows.

```sh
pnpm --filter @hp/achievements test
```
