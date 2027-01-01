# Why the bots bid the way they do

Read before changing how much bots open, raise or contest. The settings are in
`packages/bots/src/heuristic.ts`; how to measure is in
[`packages/bots/AGENTS.md`](../packages/bots/AGENTS.md).

Under the default illisoft rules an all-pass deal is played contract-less and every side
keeps its uncapped raw points, while a declarer is capped at its contract. Measured in the
arena, extra bidding (and bidding-up to bait an opponent) *loses* points at every tested
margin, so on pure expected value they would never OPEN — and until Dec 2026 they didn't (1
% of their chances in production), leaving every deal to the human or to nobody.

Now medium/hard/expert open like people do, when P(make the minimum bid) ≥ `openConfidence`
(0.93 in 4p) or `openConfidence3p` (0.75 in 2-3p). That deliberately costs strength: ~11
points/deal against the same bots without it, and about 6 points of match win rate to a
person in 4p. Judge changes with `pnpm --filter @hp/bots auction` (a simulated person at the
table), not the arena alone.

They also CONTEST like people do: when an opponent holds the bid, medium/hard/expert raise
while they'd probably make a contract at the next price (`contestConfidence`, with a
`contestDiscount` for the opponent's signalled strength; marriage halves count via the
calibrated estimate). That realism costs ~2 points/deal against an eager opener in the arena
— a deliberate product choice (the user wanted auctions to be contested), not an EV optimum.

3-player games use a lower bar (`contestConfidence3p` = 0.6): with no partner a half
completes only from the talon, and at the 4p bar the bots raised a human's 60 in ~43% of 3p
deals vs ~75% in 4p. At 0.6 it is ~60%, costing hard bots ~9 points/deal of their edge
against a 60-opener (measured, accepted for livelier auctions).
