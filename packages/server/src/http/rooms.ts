/** Read-only HTTP endpoints about live rooms and daily activity. */
import type * as http from 'node:http';
import { activeSeats } from '@hp/engine';
import { clientIp } from '../clientIp.js';
import type { Db } from '../db.js';
import { ROOM_CODE_ALPHABET, type Room, type RoomStatus, sessionAtSeat } from '../rooms.js';
import type { Session } from '../sessions.js';
import { fixedWindowLimited, type RateBuckets, readJsonBody, sendHttpJson } from './util.js';

/** Room-code validator for the /api/rooms probe (single source: the alphabet). */
const ROOM_CODE_RE = new RegExp(`^[${ROOM_CODE_ALPHABET}]{5}$`);

/**
 * Epoch-ms of the most recent midnight in `timeZone`, derived from `nowMs`.
 * Reads the wall-clock time-of-day in that zone (via Intl, so DST is handled
 * for free) and subtracts it from `nowMs` — no offset table needed.
 */
function startOfDayMs(nowMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(nowMs));
  const field = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const msIntoDay =
    ((field('hour') * 60 + field('minute')) * 60 + field('second')) * 1000 + (nowMs % 1000);
  return nowMs - msIntoDay;
}

export interface RoomsApiDeps {
  db: Db;
  rooms: ReadonlyMap<string, Room>;
  sessionsByToken: ReadonlyMap<string, Session>;
  /** The matchmade room currently collecting players for a bucket, if any. */
  openMatchmadeRoom(players: 2 | 3 | 4, ranked: boolean): Room | undefined;
}

export function createRoomsApi(deps: RoomsApiDeps) {
  const { db, rooms, sessionsByToken, openMatchmadeRoom } = deps;

  // Strict per-IP limiter + 1-hour cache for GET /stats. The snapshot only
  // shifts with real activity, so an hourly recompute is plenty; the cache
  // keeps even the allowed hits off the db, and the low ceiling blocks floods
  // (the aggregate is cheap, but nothing should be hammering an admin probe).
  const statsRate: RateBuckets = new Map();
  const STATS_RATE_WINDOW_MS = 60_000;
  const STATS_RATE_MAX = 6; // per IP per minute — far below auth's 30
  const STATS_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
  let statsCache: { since: number; body: string; computedAt: number } | null = null;
  const roomProbeRate: RateBuckets = new Map();
  const ROOM_PROBE_WINDOW_MS = 60_000;
  const ROOM_PROBE_PER_IP_MAX = 30;
  const ROOM_PROBE_GLOBAL_MAX = 600;

  async function handleRoomProbe(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'text/plain' });
      res.end('method not allowed');
      return;
    }
    const now = Date.now();
    if (
      fixedWindowLimited(
        roomProbeRate,
        `ip:${clientIp(req)}`,
        now,
        ROOM_PROBE_WINDOW_MS,
        ROOM_PROBE_PER_IP_MAX,
      ) ||
      fixedWindowLimited(roomProbeRate, 'global', now, ROOM_PROBE_WINDOW_MS, ROOM_PROBE_GLOBAL_MAX)
    ) {
      sendHttpJson(res, 429, { error: 'rate_limited' });
      return;
    }
    let body: unknown;
    try {
      body = await readJsonBody(req, 4 * 1024);
    } catch {
      sendHttpJson(res, 400, { error: 'bad_request' });
      return;
    }
    const requested =
      typeof body === 'object' &&
      body !== null &&
      Array.isArray((body as { rooms?: unknown }).rooms)
        ? (body as { rooms: unknown[] }).rooms.slice(0, 8)
        : [];
    const seen = new Set<string>();
    const result: Array<{
      code: string;
      status: RoomStatus;
      seatsFilled: number;
      seatsTotal: number;
    }> = [];
    for (const raw of requested) {
      if (typeof raw !== 'object' || raw === null) continue;
      const codeRaw = (raw as { code?: unknown }).code;
      const token = (raw as { sessionToken?: unknown }).sessionToken;
      if (typeof codeRaw !== 'string' || typeof token !== 'string') continue;
      const code = codeRaw.trim().toUpperCase();
      if (seen.has(code) || !ROOM_CODE_RE.test(code)) continue;
      seen.add(code);
      const room = rooms.get(code);
      const session = sessionsByToken.get(token);
      if (!room || room.closed || !session || session.roomId !== room.id) continue;
      const seats = activeSeats(room.config.players);
      result.push({
        code,
        status: room.status,
        seatsFilled: seats.filter((seat) => sessionAtSeat(room, seat) !== null).length,
        seatsTotal: seats.length,
      });
    }
    sendHttpJson(res, 200, { rooms: result });
  }

  // Matchmaking waiting counts per bucket (players × ranked). Aggregate only —
  // no codes/nicknames — so this exposes activity without leaking any room.
  function handleMatchmakingCounts(res: http.ServerResponse): void {
    const buckets: Array<{ players: 2 | 3 | 4; ranked: boolean; waiting: number }> = [];
    for (const players of [2, 3, 4] as const) {
      for (const ranked of [false, true] as const) {
        const room = openMatchmadeRoom(players, ranked);
        let waiting = 0;
        if (room && !room.closed && room.status === 'lobby') {
          for (const s of room.sessions.values()) if (s.kind === 'human') waiting++;
        }
        buckets.push({ players, ranked, waiting });
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ buckets }));
  }

  // Admin activity snapshot: games + unique players today, and total sign-ups.
  // Aggregate counts only (no codes/nicknames), so — like /api/matchmaking —
  // it needs no auth. "Today" is a full local day in Europe/Helsinki, the
  // game's home timezone, so the numbers match what an operator there expects.
  // Strictly rate-limited and cached for an hour (see statsCache above).
  function handleStats(req: http.IncomingMessage, res: http.ServerResponse): void {
    const now = Date.now();
    if (fixedWindowLimited(statsRate, clientIp(req), now, STATS_RATE_WINDOW_MS, STATS_RATE_MAX)) {
      sendHttpJson(res, 429, { error: 'rate_limited' });
      return;
    }
    const timeZone = 'Europe/Helsinki';
    const since = startOfDayMs(now, timeZone);
    // Recompute only when the cache is empty, expired, or the local day has
    // rolled over (so a new day's zeros never linger behind a stale entry).
    if (
      statsCache === null ||
      statsCache.since !== since ||
      now - statsCache.computedAt >= STATS_CACHE_TTL_MS
    ) {
      const payload = { generatedAt: now, timezone: timeZone, since, ...db.adminStats(since) };
      statsCache = { since, body: JSON.stringify(payload), computedAt: now };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(statsCache.body);
  }

  return { handleRoomProbe, handleMatchmakingCounts, handleStats };
}
