/**
 * Auction CLI — what a person sitting down against the bots experiences.
 *
 *   pnpm --filter @hp/bots auction -- --level medium --players 4 --deals 2000
 *   pnpm --filter @hp/bots auction -- --level hard --tune openConfidence=0.97
 *   pnpm --filter @hp/bots auction -- --level hard --matches 500   (adds the win rate)
 *
 * The arena (arena.ts) pits bot levels against each other, but bots alone never
 * show how lively the bidding feels to a human, who opens far more often. Here
 * seat 0 is a stand-in for a person — card play of a `medium` bot, bidding set
 * to the rates measured in production (opens ~75 % of chances, answers ~80 % of
 * raises) — and every other seat plays `level`. Reported: who declares, how
 * often the bots open/raise and make their contracts, and the stand-in's points.
 */
import { parseArgs } from 'node:util';
import {
  activeSeats,
  allowedActions,
  applyEvent,
  expectedActor,
  ILLISOFT_RULES,
  initialMatchState,
  isRuleError,
  type MatchState,
  makeDeck,
  nextDealEvent,
  type RuleConfig,
  redactViewFor,
  type Seat,
  sideOf,
  validateAction,
} from '@hp/engine';
import { type BotDifficulty, HeuristicBot, type SkillProfile } from './heuristic.js';
import { mulberry32, shuffle } from './prng.js';

const PERSON: Seat = 0;
/** Bidding of the stand-in; chosen to reproduce the production rates above. */
const PERSON_BIDDING: Record<2 | 3 | 4, Partial<SkillProfile>> = {
  2: { openConfidence3p: 0.55, contestConfidence: 0.4 },
  3: { openConfidence3p: 0.52, contestConfidence3p: 0.4 },
  4: { openConfidence: 0.78, contestConfidence: 0.65 },
};

export interface AuctionReport {
  deals: number;
  /** Share of deals declared by the person / their partner / opponents / nobody. */
  person: number;
  partner: number;
  opponents: number;
  nobody: number;
  personOpens: number;
  personAnswersRaise: number;
  botOpens: number;
  botRaises: number;
  botMade: number;
  personMade: number;
  /** Person's side minus the mean of the others, per deal. */
  delta: number;
  ci: number;
  /** Matches won by the person's side (matches mode only). */
  winRate: number | null;
}

const rate = ([hit, n]: [number, number]): number => (n === 0 ? 0 : hit / n);

export function auction(opts: {
  level: BotDifficulty;
  players: 2 | 3 | 4;
  deals: number;
  seed: number;
  /** Play `deals` whole matches instead of single deals, for `winRate`. */
  matches?: boolean;
  tune?: Partial<SkillProfile>;
  person?: Partial<SkillProfile>;
}): AuctionReport {
  const { players } = opts;
  const config: RuleConfig =
    players === 4
      ? { ...ILLISOFT_RULES, players }
      : { ...ILLISOFT_RULES, players, talonSize: 3, openTalon: true };
  const seats = activeSeats(players);
  const mySide = sideOf(PERSON, players);
  const declared = { person: 0, partner: 0, opponents: 0, nobody: 0 };
  const personOpens: [number, number] = [0, 0];
  const personAnswers: [number, number] = [0, 0];
  const botOpens: [number, number] = [0, 0];
  const botRaises: [number, number] = [0, 0];
  const botMade: [number, number] = [0, 0];
  const personMade: [number, number] = [0, 0];
  const deltas: number[] = [];
  let wins = 0;

  for (let i = 0; i < opts.deals; i++) {
    const seed = opts.seed * 100_003 + i;
    const deckRng = mulberry32(seed);
    const bots = seats.map((s) => {
      const rng = mulberry32(seed * 7919 + s);
      return s === PERSON
        ? new HeuristicBot(rng, 'medium', { ...PERSON_BIDDING[players], ...opts.person })
        : new HeuristicBot(rng, opts.level, opts.tune ?? {});
    });
    let state: MatchState = initialMatchState(config, (i % players) as Seat);
    for (let guard = 0; guard < 40_000; guard++) {
      if (state.winnerSide !== null) {
        if (state.winnerSide === mySide) wins++;
        break;
      }
      const deal = state.deal;
      if (deal?.phase.name === 'scored') {
        const { result } = deal.phase;
        const others = result.sides.filter((_, k) => k !== mySide);
        deltas.push(
          (result.sides[mySide]?.scoreDelta ?? 0) -
            others.reduce((sum, x) => sum + x.scoreDelta, 0) / others.length,
        );
        const who = result.declarer;
        if (who === null) declared.nobody++;
        else if (who === PERSON) declared.person++;
        else if (sideOf(who, players) === mySide) declared.partner++;
        else declared.opponents++;
        if (who !== null) {
          const made = who === PERSON ? personMade : botMade;
          made[1]++;
          if (result.made) made[0]++;
        }
        if (!opts.matches) break;
      }
      const actor = expectedActor(state);
      if (actor === null) {
        state = applyEvent(state, nextDealEvent(state, shuffle(deckRng, makeDeck())));
        continue;
      }
      for (const s of seats) if (s !== actor) bots[s]?.observe(redactViewFor(state, s));
      const action = (bots[actor] as HeuristicBot).onTurn(
        redactViewFor(state, actor),
        allowedActions(state, actor),
      );
      if (deal?.phase.name === 'bidding' && (action.type === 'bid' || action.type === 'pass')) {
        const high = deal.phase.highBid;
        const facesOpponent =
          high !== null && sideOf(high.seat, players) !== sideOf(actor, players);
        const tally =
          high === null
            ? actor === PERSON
              ? personOpens
              : botOpens
            : facesOpponent
              ? actor === PERSON
                ? personAnswers
                : botRaises
              : null;
        if (tally !== null) {
          tally[1]++;
          if (action.type === 'bid') tally[0]++;
        }
      }
      const res = validateAction(state, actor, action);
      if (isRuleError(res)) throw new Error(`auction: rejected (${res.code})`);
      for (const ev of res) state = applyEvent(state, ev);
    }
  }
  const n = deltas.length;
  const mean = deltas.reduce((a, b) => a + b, 0) / n;
  const variance = deltas.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1);
  return {
    deals: n,
    person: declared.person / n,
    partner: declared.partner / n,
    opponents: declared.opponents / n,
    nobody: declared.nobody / n,
    personOpens: rate(personOpens),
    personAnswersRaise: rate(personAnswers),
    botOpens: rate(botOpens),
    botRaises: rate(botRaises),
    botMade: rate(botMade),
    personMade: rate(personMade),
    delta: mean,
    ci: 1.96 * Math.sqrt(variance / n),
    winRate: opts.matches ? wins / opts.deals : null,
  };
}

function parseTune(raw: string | undefined): Partial<SkillProfile> {
  if (raw === undefined) return {};
  return Object.fromEntries(
    raw.split(',').map((kv) => {
      const [k, v] = kv.split('=');
      const n = Number(v);
      return [k, Number.isNaN(n) ? v : n];
    }),
  ) as Partial<SkillProfile>;
}

function main(): void {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((x) => x !== '--'),
    options: {
      level: { type: 'string' },
      players: { type: 'string' },
      deals: { type: 'string' },
      matches: { type: 'string' },
      seed: { type: 'string' },
      tune: { type: 'string' },
      person: { type: 'string' },
    },
  });
  const level = (values.level ?? 'medium') as BotDifficulty;
  const players = Number(values.players ?? 4) as 2 | 3 | 4;
  const r = auction({
    level,
    players,
    deals: Number(values.matches ?? values.deals ?? 2000),
    matches: values.matches !== undefined,
    seed: Number(values.seed ?? 1),
    tune: parseTune(values.tune),
    person: parseTune(values.person),
  });
  const pct = (x: number): string => `${(100 * x).toFixed(0)}%`;
  console.log(
    `[auction] ${players}p ${level} ${values.tune ?? 'as shipped'} (n=${r.deals}): ` +
      `declares person ${pct(r.person)} partner ${pct(r.partner)} opponents ${pct(r.opponents)} ` +
      `nobody ${pct(r.nobody)} | person opens ${pct(r.personOpens)} answers ${pct(r.personAnswersRaise)} ` +
      `made ${pct(r.personMade)} | bots open ${pct(r.botOpens)} raise ${pct(r.botRaises)} ` +
      `made ${pct(r.botMade)} | person ${r.delta.toFixed(1)} ± ${r.ci.toFixed(1)}/deal` +
      (r.winRate === null ? '' : `, wins ${(100 * r.winRate).toFixed(1)}% of matches`),
  );
}

if (process.argv[1]?.endsWith('auction.ts')) main();
