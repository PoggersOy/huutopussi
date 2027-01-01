/** Costing a finished match's Elo and finding the accounts that took part. */
import { activeSeats, type MatchState, type Seat, sideCount, sideOf } from '@hp/engine';
import type { MatchRatingResult, SeatRatingResult } from '@hp/protocol';
import type { Db, RatingUpdate, UserRow } from './db.js';
import { computeRatingChanges, PROVISIONAL_GAMES, type SideInput } from './elo.js';
import { type Room, sessionAtSeat } from './rooms.js';
import type { Session } from './sessions.js';

/**
 * Result of costing a finished match's ratings: the wire payload, the durable
 * db updates, and the in-memory session-cache refreshes (kept separate so they
 * can be applied at the right moments — writes inside the txn, cache after it).
 */
export interface RatingPlan {
  result: MatchRatingResult;
  updates: RatingUpdate[];
  cache: Array<{ session: Session; rating: number; provisional: boolean }>;
}

/** Empty (unrated) plan — the common case (guest/bot present, or a tie seat). */
const UNRATED_PLAN: RatingPlan = {
  result: { rated: false, perSeat: [] },
  updates: [],
  cache: [],
};

/**
 * Cost the Elo of a just-finished match. Rated ONLY when every active seat is
 * a distinct signed-in human (no bots, no guests, no account twice); any other
 * shape returns the unrated plan (no rating/streak change). Pure reads +
 * computation — persistence and cache application happen in the caller.
 */
export function planMatchRating(
  db: Db,
  room: Room,
  matchId: string,
  finalState: MatchState,
  now: number,
): RatingPlan {
  const players = room.config.players;
  if (finalState.winnerSide === null) return UNRATED_PLAN;
  if (!room.ratingEligible) return UNRATED_PLAN;
  const seats = activeSeats(players);

  // Eligibility + gather each seat's account, keyed by seat.
  const userBySeat = new Map<Seat, UserRow>();
  const seenUsers = new Set<string>();
  for (const seat of seats) {
    const participant = room.matchRoster.find((p) => p.seat === seat);
    if (!participant || participant.kind !== 'human' || participant.userId === null) {
      return UNRATED_PLAN;
    }
    if (seenUsers.has(participant.userId)) return UNRATED_PLAN;
    seenUsers.add(participant.userId);
    const u = db.getUserById(participant.userId);
    if (!u) return UNRATED_PLAN;
    userBySeat.set(seat, u);
  }

  // Group seats into their sides (4p pairs; 2-3p one seat per side).
  const n = sideCount(room.config);
  const memberSeatsBySide: Seat[][] = Array.from({ length: n }, () => []);
  for (const seat of seats) {
    const bucket = memberSeatsBySide[sideOf(seat, players)];
    if (bucket) bucket.push(seat);
  }

  const sides: SideInput[] = memberSeatsBySide.map((memberSeats, side) => ({
    members: memberSeats.map((seat) => {
      const u = userBySeat.get(seat);
      if (!u) throw new Error('planMatchRating: missing user for seat');
      return { rating: u.rating, gamesPlayed: u.gamesPlayed, streakBefore: u.winStreak };
    }),
    finalScore: finalState.scores[side] ?? 0,
    isWinner: side === finalState.winnerSide,
  }));

  const changes = computeRatingChanges(sides);
  const updates: RatingUpdate[] = [];
  const perSeat: SeatRatingResult[] = [];
  const cache: RatingPlan['cache'] = [];
  memberSeatsBySide.forEach((memberSeats, side) => {
    const sideChanges = changes[side];
    memberSeats.forEach((seat, k) => {
      const u = userBySeat.get(seat);
      const r = sideChanges?.[k];
      const s = sessionAtSeat(room, seat);
      if (!u || !r) throw new Error('planMatchRating: change/seat mismatch');
      const isWin = side === finalState.winnerSide;
      updates.push({
        matchId,
        userId: u.id,
        seat,
        ratingBefore: u.rating,
        ratingAfter: r.newRating,
        delta: r.delta,
        newStreak: r.newStreak,
        isWin,
        createdAt: now,
      });
      perSeat.push({ seat, userId: u.id, before: u.rating, after: r.newRating, delta: r.delta });
      if (s?.userId === u.id) {
        cache.push({
          session: s,
          rating: r.newRating,
          provisional: u.gamesPlayed + 1 < PROVISIONAL_GAMES,
        });
      }
    });
  });
  return { result: { rated: true, perSeat }, updates, cache };
}

/** Applies a rating plan's in-memory session-cache refreshes (post-commit). */
export function applyRatingCache(plan: RatingPlan): void {
  for (const c of plan.cache) {
    c.session.rating = c.rating;
    c.session.provisional = c.provisional;
  }
}

/** Distinct signed-in humans captured when the match started. */
export function signedInParticipants(room: Room): Array<{ seat: Seat; userId: string }> {
  const out: Array<{ seat: Seat; userId: string }> = [];
  const counts = new Map<string, number>();
  for (const p of room.matchRoster) {
    if (p.kind === 'human' && p.userId !== null) {
      counts.set(p.userId, (counts.get(p.userId) ?? 0) + 1);
    }
  }
  for (const p of room.matchRoster) {
    if (p.kind === 'human' && p.userId !== null && counts.get(p.userId) === 1) {
      out.push({ seat: p.seat, userId: p.userId });
    }
  }
  return out;
}
