/**
 * db.ts — better-sqlite3 persistence (plan §7 + P6).
 *
 * Tables: rooms, sessions, matches, deals (per-deal summary), deal_events
 * (append-only event log). Events are appended inside the same transaction
 * that accepts an action, so crash recovery is free: on boot, unfinished
 * matches are replayed from deal_events (server.ts), all seats marked
 * disconnected, and the reconnect flow does the rest. Finished matches keep
 * their summaries forever; their event logs are pruned after 30 days.
 *
 * Room codes are NOT unique in the db (historical rows); uniqueness among
 * live rooms is enforced by the in-memory registry.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DealResult, GameEvent, RuleConfig, Seat, Side } from '@hp/engine';
import type { MatchSummary } from '@hp/protocol';
import Database from 'better-sqlite3';
import { STARTING_RATING } from './elo.js';
import { shortenDisplayName } from './names.js';
import type { MatchRosterEntry, RoomTableSettings } from './rooms.js';
import type { SessionKind } from './sessions.js';

export const EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Guest nicknames are removed from match results after 12 months (privacy policy). */
export const GUEST_NAME_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
const GUEST_NAMES_CLEARED_KEY = 'guest_names_cleared_until';
/**
 * Rooms that are no longer recoverable (closed/lobby/finished after a process
 * restart) are retained briefly for diagnostics, then removed with their
 * session rows. Match/deal history is independent of the rooms table.
 */
export const INACTIVE_ROOM_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS rooms (
  id         TEXT PRIMARY KEY,
  code       TEXT NOT NULL,
  host_token TEXT,
  config     TEXT NOT NULL,
  status     TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  room_id    TEXT NOT NULL,
  seat       INTEGER,
  nickname   TEXT,
  kind       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_room ON sessions(room_id);
CREATE TABLE IF NOT EXISTS matches (
  id           TEXT PRIMARY KEY,
  room_id      TEXT NOT NULL,
  config       TEXT NOT NULL,       -- RuleConfig JSON (mode: players/talon/variants)
  first_dealer INTEGER NOT NULL,
  status       TEXT NOT NULL, -- active | finished | abandoned
  winner_side  INTEGER,
  final_scores TEXT,                -- JSON number[], one per side (2 or 3)
  names        TEXT,                -- JSON (string|null)[], seat-indexed, at match end
  deals        INTEGER NOT NULL DEFAULT 0,
  started_at   INTEGER NOT NULL,
  finished_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_matches_room ON matches(room_id, status);
CREATE TABLE IF NOT EXISTS match_roster (
  match_id        TEXT NOT NULL,
  seat            INTEGER NOT NULL,
  kind            TEXT NOT NULL,
  user_id         TEXT,
  participant_key TEXT NOT NULL,
  PRIMARY KEY (match_id, seat)
);
CREATE INDEX IF NOT EXISTS idx_match_roster_user ON match_roster(user_id);
CREATE TABLE IF NOT EXISTS deals (
  match_id    TEXT NOT NULL,
  deal_index  INTEGER NOT NULL,
  dealer      INTEGER NOT NULL,
  declarer    INTEGER,              -- null = contract-less (all-pass) deal
  contract    INTEGER,
  bid         INTEGER,
  made        INTEGER,
  result      TEXT NOT NULL,        -- full DealResult JSON (variable-length sides)
  finished_at INTEGER NOT NULL,
  PRIMARY KEY (match_id, deal_index)
);
CREATE TABLE IF NOT EXISTS deal_events (
  match_id   TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  event      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (match_id, seq)
);
-- Google-linked accounts and their Elo. Keyed on the Google 'sub' (stable),
-- never email (we don't store the email at all — data minimization). Guests
-- never get a row here. The name is stored already reduced to First L. form.
CREATE TABLE IF NOT EXISTS users (
  id           TEXT PRIMARY KEY,
  google_sub   TEXT NOT NULL UNIQUE,
  name         TEXT,
  picture      TEXT,
  rating       INTEGER NOT NULL,
  games_played INTEGER NOT NULL DEFAULT 0,
  wins         INTEGER NOT NULL DEFAULT 0,
  losses       INTEGER NOT NULL DEFAULT 0,
  win_streak   INTEGER NOT NULL DEFAULT 0,
  best_streak  INTEGER NOT NULL DEFAULT 0,
  selected_title TEXT,               -- chosen display title id (null = derived from rating)
  default_config_id TEXT,            -- starred saved ruleset, auto-selected for new games (null = built-in "Oletus")
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
-- Opaque app session tokens. Only the sha256 hash is stored, so a db leak
-- yields no usable tokens. Revocation = delete the row.
CREATE TABLE IF NOT EXISTS auth_tokens (
  token_hash   TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_user ON auth_tokens(user_id);
-- Durable per-match rating deltas (profile screen + reconnect-after-finish).
CREATE TABLE IF NOT EXISTS rating_events (
  match_id      TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  seat          INTEGER NOT NULL,
  rating_before INTEGER NOT NULL,
  rating_after  INTEGER NOT NULL,
  delta         INTEGER NOT NULL,
  streak_after  INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (match_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_rating_events_user ON rating_events(user_id, created_at);
-- Achievements a user has unlocked. INSERT OR IGNORE on the PK makes awarding
-- idempotent, so the historical backfill is always safe to re-run. match_id is
-- the match that earned it (null for counters / backfilled aggregates).
CREATE TABLE IF NOT EXISTS user_achievements (
  user_id        TEXT NOT NULL,
  achievement_id TEXT NOT NULL,
  unlocked_at    INTEGER NOT NULL,
  match_id       TEXT,
  PRIMARY KEY (user_id, achievement_id)
);
CREATE INDEX IF NOT EXISTS idx_user_achievements_user ON user_achievements(user_id);
-- One row per signed-in human per FINISHED match (any type: rated, casual, or
-- vs-bots). This is the durable user↔match link that lets casual/bot games
-- count toward achievements (rating_events only covers rated matches). The won
-- and players columns are denormalized so per-user counters are plain aggregates.
CREATE TABLE IF NOT EXISTS match_participants (
  match_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  seat     INTEGER NOT NULL,
  players  INTEGER NOT NULL,
  won      INTEGER NOT NULL,
  PRIMARY KEY (match_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_match_participants_user ON match_participants(user_id);
-- Per-user saved rule configurations (the lobby "Sääntömuoto" dropdown beyond
-- the built-in "Oletus"). config is a complete RuleConfig JSON; players is
-- nominal and overridden by the lobby's chosen player count at room creation.
-- Capped at 10 per user (enforced in createRuleConfig). Deleted on erasure.
CREATE TABLE IF NOT EXISTS user_rule_configs (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  name       TEXT NOT NULL,
  config     TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_rule_configs_user ON user_rule_configs(user_id, created_at);
-- Small key/value store (e.g. the one-time backfill marker).
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export interface SessionRow {
  token: string;
  roomId: string;
  seat: Seat | null;
  nickname: string | null;
  kind: SessionKind;
  /** Signed-in account behind this session, or null for a guest. */
  userId: string | null;
  /** Hash of the app-token grant behind userId; null for guests/bots. */
  authTokenHash?: string | null;
}

/** Max saved rule configurations per account (the lobby dropdown quota). */
export const MAX_RULE_CONFIGS = 10;

/** A saved rule configuration (camelCased). `config` is a complete RuleConfig. */
export interface RuleConfigRow {
  id: string;
  name: string;
  config: RuleConfig;
  createdAt: number;
  updatedAt: number;
}

/** A user account row (camelCased). */
export interface UserRow {
  id: string;
  googleSub: string;
  name: string | null;
  picture: string | null;
  rating: number;
  gamesPlayed: number;
  wins: number;
  losses: number;
  winStreak: number;
  bestStreak: number;
  /** Chosen display title id, or null when derived from rating. */
  selectedTitle: string | null;
  /** Starred saved ruleset id, auto-selected for new games; null = "Oletus". */
  defaultConfigId: string | null;
}

/**
 * Compact finished-match scorecard embedded in a profile rating event, so the
 * profile screen can show "who did I play, what was the final result" without a
 * second round-trip. Built from the `matches` row joined on `match_id`.
 */
export interface RatingMatchInfo {
  players: 2 | 3 | 4;
  /** 4p: 0|1 (pairs). 2-3p: side === seat. */
  winnerSide: Side;
  /** One total per side (length === sideCount). */
  finalScores: number[];
  /** Seat-indexed display names at match end (bots stored null); null = unknown. */
  names: (string | null)[] | null;
  deals: number;
}

/** One persisted per-match rating change for a user. */
export interface RatingEventRow {
  matchId: string;
  seat: Seat;
  ratingBefore: number;
  ratingAfter: number;
  delta: number;
  streakAfter: number;
  createdAt: number;
  /** Scorecard for the profile modal; null when the match row is gone or the
   *  match didn't finish normally (abandoned/legacy — no scores recorded). */
  match: RatingMatchInfo | null;
}

/** A single participant's rating outcome, written at match end. */
export interface RatingUpdate {
  matchId: string;
  userId: string;
  seat: Seat;
  ratingBefore: number;
  ratingAfter: number;
  delta: number;
  newStreak: number;
  isWin: boolean;
  createdAt: number;
}

/** One achievement a user has unlocked (profile screen). */
export interface AchievementUnlock {
  achievementId: string;
  unlockedAt: number;
  matchId: string | null;
}

/** An achievement to award (idempotent INSERT OR IGNORE). */
export interface AchievementAward {
  achievementId: string;
  unlockedAt: number;
  matchId: string | null;
}

/** A signed-in participant of a finished match. */
export interface MatchParticipant {
  userId: string;
  seat: Seat;
  players: number;
  won: boolean;
}

/** A rated match joined with its match row, for the achievement backfill. */
export interface BackfillMatchRow {
  matchId: string;
  seat: Seat;
  ratingBefore: number;
  ratingAfter: number;
  streakAfter: number;
  createdAt: number;
  winnerSide: Side | null;
  finalScores: number[] | null;
  config: RuleConfig | null;
  deals: number;
  finishedAt: number | null;
}

export interface RecoveredMatch {
  matchId: string;
  roomId: string;
  code: string;
  hostToken: string | null;
  roomConfig: RuleConfig;
  /** null for rooms created before the table-settings column existed. */
  tableSettings: RoomTableSettings | null;
  matchConfig: RuleConfig;
  firstDealer: Seat;
  startedAt: number;
  eventSeq: number;
  events: GameEvent[];
  sessions: SessionRow[];
  roster: MatchRosterEntry[];
  ratingEligible: boolean;
  /** Bot skill level persisted at match start; null = no bots / legacy row. */
  botDifficulty: string | null;
}

export class Db {
  readonly raw: Database.Database;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.raw = new Database(path);
    this.raw.pragma('journal_mode = WAL');
    this.raw.pragma('synchronous = NORMAL');
    this.raw.exec(SCHEMA);
    this.migrate();
  }

  /**
   * Idempotent schema migrations for databases created by an OLDER build.
   * `CREATE TABLE IF NOT EXISTS` never alters an existing table, so columns and
   * constraints added after a db was first created must be applied here, or
   * writes fail at runtime (e.g. an older `deals` table lacking the `bid`/
   * `result` columns threw at the first deal that reached scoring, stalling the
   * game on its last card). A migration must NEVER prevent boot — a throw here
   * would crash-loop the whole server and take the site down — so the body is
   * wrapped and failures are logged, not fatal. No-op on an up-to-date db.
   */
  private migrate(): void {
    try {
      this.raw.transaction(() => {
        this.addColumnIfMissing('matches', 'final_scores', 'TEXT');
        // Seat-indexed player names captured at match end (JSON (string|null)[]),
        // so the history deal-browser can label columns/declarer with the names
        // that played THAT match (live seats change between matches). Nullable:
        // pre-feature matches simply have no names.
        this.addColumnIfMissing('matches', 'names', 'TEXT');
        // Immutable match-start rating disposition. Legacy active matches default
        // conservatively to unrated instead of guessing from recovered sessions.
        this.addColumnIfMissing('matches', 'rating_eligible', 'INTEGER NOT NULL DEFAULT 0');
        // Bot skill level of matches that seat bots (null = no bots / legacy),
        // so bot strength can be measured per level and recovers on restart.
        this.addColumnIfMissing('matches', 'bot_difficulty', 'TEXT');
        // Turn pacing (autoplay + timeout); nullable so pre-feature rooms
        // recover with the server default (see activeMatches / server.ts).
        this.addColumnIfMissing('rooms', 'table_settings', 'TEXT');
        // Links a live session to a signed-in account; null = guest.
        this.addColumnIfMissing('sessions', 'user_id', 'TEXT');
        // Links an account-bound room session to the app-token grant that created
        // it so logout/expiry can revoke the derived WebSocket authentication.
        this.addColumnIfMissing('sessions', 'auth_token_hash', 'TEXT');
        // Chosen display title id (achievements feature); null = derived from rating.
        this.addColumnIfMissing('users', 'selected_title', 'TEXT');
        // Starred saved ruleset, auto-selected for new games; null = built-in "Oletus".
        this.addColumnIfMissing('users', 'default_config_id', 'TEXT');
        this.rebuildDealsIfDrifted();
        this.minimizeUserPii();
      })();
    } catch (err) {
      console.error('[db] schema migration failed (continuing without it):', err);
    }
    // Best-effort hard removal of the now-unused email column (separate from the
    // transaction above so a DROP COLUMN unsupported by an older SQLite can't
    // roll back the other migrations). No-op once the column is gone.
    this.dropEmailColumnIfPresent();
  }

  /**
   * Retro-fits the privacy posture onto accounts written by an OLDER build:
   *   - erases any stored email address (we no longer collect it at all), and
   *   - reduces every stored display name to "First L." (shortenDisplayName),
   * so a full surname or address left behind by a previous version is scrubbed
   * on the next boot. Idempotent: already-minimized rows are left untouched.
   */
  private minimizeUserPii(): void {
    if (this.columnsOf('users').some((c) => c.name === 'email')) {
      this.raw.exec('UPDATE users SET email = NULL WHERE email IS NOT NULL');
    }
    const rows = this.raw.prepare('SELECT id, name FROM users').all() as Array<{
      id: string;
      name: string | null;
    }>;
    const upd = this.raw.prepare('UPDATE users SET name = ? WHERE id = ?');
    for (const r of rows) {
      const short = shortenDisplayName(r.name);
      if (short !== r.name) upd.run(short, r.id);
    }
  }

  /** Drops the legacy `email` column if present (SQLite ≥3.35); tolerates any
   *  failure so it can never block boot — a nulled, unused column is harmless. */
  private dropEmailColumnIfPresent(): void {
    try {
      if (this.columnsOf('users').some((c) => c.name === 'email')) {
        this.raw.exec('ALTER TABLE users DROP COLUMN email');
      }
    } catch (err) {
      console.error('[db] could not drop legacy email column (nulled, ignoring):', err);
    }
  }

  private columnsOf(table: string): Array<{ name: string; notnull: number }> {
    return this.raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{
      name: string;
      notnull: number;
    }>;
  }

  private addColumnIfMissing(table: string, column: string, type: string): void {
    if (!this.columnsOf(table).some((c) => c.name === column)) {
      this.raw.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }

  /**
   * `deals` is a rebuildable per-deal SUMMARY only — crash recovery replays
   * `matches` + `deal_events`, never this table — so on ANY schema drift we
   * recreate it to the current shape rather than assume the legacy columns
   * (older builds variously lacked `bid`/`result` or declared declarer/
   * contract/made NOT NULL). Rows are copied only when every NOT NULL column is
   * present to source; otherwise the table starts empty. Losing legacy summary
   * rows only affects the history screen for pre-migration deals.
   */
  private rebuildDealsIfDrifted(): void {
    const cols = this.columnsOf('deals');
    const names = cols.map((c) => c.name);
    const CURRENT = [
      'match_id',
      'deal_index',
      'dealer',
      'declarer',
      'contract',
      'bid',
      'made',
      'result',
      'finished_at',
    ];
    const declarer = cols.find((c) => c.name === 'declarer');
    const upToDate =
      names.length === CURRENT.length &&
      CURRENT.every((c) => names.includes(c)) &&
      declarer?.notnull === 0; // current schema makes it nullable
    if (upToDate) return;

    // NOT NULL columns with no default: rows are only preservable if present.
    const required = ['match_id', 'deal_index', 'dealer', 'result', 'finished_at'];
    const canPreserve = required.every((c) => names.includes(c));

    this.raw.exec('ALTER TABLE deals RENAME TO deals_legacy;');
    this.raw.exec(`CREATE TABLE deals (
      match_id    TEXT NOT NULL,
      deal_index  INTEGER NOT NULL,
      dealer      INTEGER NOT NULL,
      declarer    INTEGER,
      contract    INTEGER,
      bid         INTEGER,
      made        INTEGER,
      result      TEXT NOT NULL,
      finished_at INTEGER NOT NULL,
      PRIMARY KEY (match_id, deal_index)
    );`);
    if (canPreserve) {
      const src = CURRENT.map((c) => (names.includes(c) ? c : 'NULL')).join(', ');
      this.raw.exec(`INSERT INTO deals (${CURRENT.join(', ')}) SELECT ${src} FROM deals_legacy;`);
    }
    this.raw.exec('DROP TABLE deals_legacy;');
  }

  transaction<T>(fn: () => T): T {
    return this.raw.transaction(fn)();
  }

  close(): void {
    this.raw.close();
  }

  // ── rooms ──────────────────────────────────────────────────────────────────

  createRoom(row: {
    id: string;
    code: string;
    hostToken: string | null;
    config: RuleConfig;
    tableSettings: RoomTableSettings;
  }): void {
    const now = Date.now();
    this.raw
      .prepare(
        `INSERT INTO rooms (id, code, host_token, config, table_settings, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'lobby', ?, ?)`,
      )
      .run(
        row.id,
        row.code,
        row.hostToken,
        JSON.stringify(row.config),
        JSON.stringify(row.tableSettings),
        now,
        now,
      );
  }

  setRoomStatus(id: string, status: string): void {
    this.raw
      .prepare('UPDATE rooms SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, Date.now(), id);
  }

  setRoomConfig(id: string, config: RuleConfig): void {
    this.raw
      .prepare('UPDATE rooms SET config = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(config), Date.now(), id);
  }

  setRoomTableSettings(id: string, tableSettings: RoomTableSettings): void {
    this.raw
      .prepare('UPDATE rooms SET table_settings = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(tableSettings), Date.now(), id);
  }

  setRoomHost(id: string, hostToken: string | null): void {
    this.raw
      .prepare('UPDATE rooms SET host_token = ?, updated_at = ? WHERE id = ?')
      .run(hostToken, Date.now(), id);
  }

  // ── sessions ───────────────────────────────────────────────────────────────

  saveSession(row: SessionRow): void {
    const now = Date.now();
    this.raw
      .prepare(
        `INSERT INTO sessions
           (token, room_id, seat, nickname, kind, user_id, auth_token_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(token) DO UPDATE
           SET seat = excluded.seat, nickname = excluded.nickname,
               user_id = excluded.user_id, auth_token_hash = excluded.auth_token_hash,
               updated_at = excluded.updated_at`,
      )
      .run(
        row.token,
        row.roomId,
        row.seat,
        row.nickname,
        row.kind,
        row.userId,
        row.authTokenHash ?? null,
        now,
        now,
      );
  }

  deleteSession(token: string): void {
    this.raw.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  }

  /** A closed room has no reconnectable sessions; remove their PII at once. */
  deleteSessionsForRoom(roomId: string): number {
    return this.raw.prepare('DELETE FROM sessions WHERE room_id = ?').run(roomId).changes;
  }

  /**
   * Prune old room registry rows that cannot be recovered. Active rooms stay
   * `playing` and are never selected; finished match rows remain intact and
   * continue to back profile/rating history.
   */
  pruneInactiveRooms(cutoffMs: number): { rooms: number; sessions: number } {
    return this.transaction(() => {
      const stale = this.raw
        .prepare("SELECT id FROM rooms WHERE status != 'playing' AND updated_at < ?")
        .all(cutoffMs) as Array<{ id: string }>;
      if (stale.length === 0) return { rooms: 0, sessions: 0 };
      const deleteSessions = this.raw.prepare('DELETE FROM sessions WHERE room_id = ?');
      const deleteRoom = this.raw.prepare('DELETE FROM rooms WHERE id = ?');
      let sessions = 0;
      let rooms = 0;
      for (const { id } of stale) {
        sessions += deleteSessions.run(id).changes;
        rooms += deleteRoom.run(id).changes;
      }
      return { rooms, sessions };
    });
  }

  // ── matches / deals / events ───────────────────────────────────────────────

  createMatch(row: {
    id: string;
    roomId: string;
    config: RuleConfig;
    firstDealer: Seat;
    roster?: MatchRosterEntry[];
    ratingEligible?: boolean;
    botDifficulty?: string | null;
  }): void {
    const insertMatch = this.raw.prepare(
      `INSERT INTO matches
         (id, room_id, config, first_dealer, rating_eligible, bot_difficulty, status, started_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`,
    );
    const insertRoster = this.raw.prepare(
      `INSERT INTO match_roster (match_id, seat, kind, user_id, participant_key)
       VALUES (?, ?, ?, ?, ?)`,
    );
    this.transaction(() => {
      insertMatch.run(
        row.id,
        row.roomId,
        JSON.stringify(row.config),
        row.firstDealer,
        row.ratingEligible ? 1 : 0,
        row.botDifficulty ?? null,
        Date.now(),
      );
      for (const p of row.roster ?? []) {
        insertRoster.run(row.id, p.seat, p.kind, p.userId, p.participantKey);
      }
    });
  }

  appendEvent(matchId: string, seq: number, event: GameEvent): void {
    this.raw
      .prepare('INSERT INTO deal_events (match_id, seq, event, created_at) VALUES (?, ?, ?, ?)')
      .run(matchId, seq, JSON.stringify(event), Date.now());
  }

  recordDealResult(matchId: string, dealIndex: number, dealer: Seat, result: DealResult): void {
    // The full DealResult (2 or 3 SideBreakdowns) goes in as JSON; the
    // queryable columns are duplicated out. declarer/contract/bid/made are
    // null for a contract-less (all-pass) deal.
    if (result.sides.length < 2) {
      throw new Error('recordDealResult: fewer than two sides in DealResult');
    }
    this.raw
      .prepare(
        `INSERT OR REPLACE INTO deals (
           match_id, deal_index, dealer, declarer, contract, bid, made, result, finished_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        matchId,
        dealIndex,
        dealer,
        result.declarer,
        result.contract,
        result.bid,
        result.made === null ? null : result.made ? 1 : 0,
        JSON.stringify(result),
        Date.now(),
      );
    this.raw.prepare('UPDATE matches SET deals = deals + 1 WHERE id = ?').run(matchId);
  }

  /**
   * `names` is the seat-indexed roster at match end (length === players), for
   * the history deal-browser; omit it (or pass null) for callers that don't
   * have it — the summary then falls back to generic seat/side labels.
   */
  finishMatch(
    id: string,
    winnerSide: Side,
    finalScores: number[],
    names?: (string | null)[] | null,
  ): void {
    this.raw
      .prepare(
        `UPDATE matches SET status = 'finished', winner_side = ?, final_scores = ?,
         names = ?, finished_at = ? WHERE id = ?`,
      )
      .run(
        winnerSide,
        JSON.stringify(finalScores),
        names == null ? null : JSON.stringify(names),
        Date.now(),
        id,
      );
  }

  abandonMatch(id: string): void {
    this.raw
      .prepare(`UPDATE matches SET status = 'abandoned', finished_at = ? WHERE id = ?`)
      .run(Date.now(), id);
  }

  /**
   * Aggregate activity counts for the admin `/stats` endpoint. `sinceMs` is the
   * start-of-today boundary (epoch ms) the caller computes in the desired
   * timezone. Every figure is a count only — no nicknames, room codes, or other
   * PII — so it is as safe to expose as the other aggregate probes.
   *
   *  - `gamesToday`: matches that STARTED on/after `sinceMs`, any status (a game
   *    played today counts whether it finished, is still running, or was left).
   *  - `registeredPlayersToday` / `guestPlayersToday`: distinct HUMAN players
   *    seated in a room whose match started today. Signed-in players dedupe by
   *    account (a user in two games counts once); guests have no cross-room
   *    identity, so they can only dedupe by session (one seat in one room).
   *  - `uniquePlayersToday`: the two above summed (registered ∪ guest).
   *  - `registeredUsersTotal`: all accounts ever created.
   */
  adminStats(sinceMs: number): {
    gamesToday: number;
    uniquePlayersToday: number;
    registeredPlayersToday: number;
    guestPlayersToday: number;
    registeredUsersTotal: number;
  } {
    const gamesToday = (
      this.raw.prepare('SELECT COUNT(*) AS n FROM matches WHERE started_at >= ?').get(sinceMs) as {
        n: number;
      }
    ).n;

    // Immutable match-start roster. Unlike live sessions, these rows survive
    // room closure and cannot be reassigned by rematches or reconnects.
    const players = this.raw
      .prepare(
        `SELECT r.user_id AS userId, r.participant_key AS participantKey
           FROM match_roster r
           JOIN matches m ON m.id = r.match_id
          WHERE r.kind = 'human' AND m.started_at >= ?
          GROUP BY r.participant_key`,
      )
      .all(sinceMs) as Array<{ userId: string | null; participantKey: string }>;
    const registered = new Set<string>();
    let guestPlayersToday = 0;
    for (const p of players) {
      if (p.userId !== null) registered.add(p.userId);
      else guestPlayersToday += 1;
    }

    const registeredUsersTotal = (
      this.raw.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }
    ).n;

    return {
      gamesToday,
      uniquePlayersToday: registered.size + guestPlayersToday,
      registeredPlayersToday: registered.size,
      guestPlayersToday,
      registeredUsersTotal,
    };
  }

  matchSummaries(roomId: string, limit = 25): MatchSummary[] {
    const rows = this.raw
      .prepare(
        `SELECT m.id, m.winner_side, m.final_scores, m.names, m.config,
                m.deals, m.finished_at, d.result
           FROM (
             SELECT id, winner_side, final_scores, names, config, deals, finished_at
               FROM matches
              WHERE room_id = ? AND status = 'finished'
              ORDER BY finished_at DESC
              LIMIT ?
           ) m
           LEFT JOIN deals d ON d.match_id = m.id
          ORDER BY m.finished_at ASC, d.deal_index ASC`,
      )
      .all(roomId, Math.max(1, Math.min(100, limit))) as Array<{
      id: string;
      winner_side: number;
      final_scores: string | null;
      names: string | null;
      config: string;
      deals: number;
      finished_at: number;
      result: string | null;
    }>;
    const summaries = new Map<string, MatchSummary>();
    for (const r of rows) {
      let summary = summaries.get(r.id);
      if (!summary) {
        const players = (JSON.parse(r.config) as RuleConfig).players;
        summary = {
          finishedAt: r.finished_at,
          winnerSide: (r.winner_side === 0 || r.winner_side === 1 || r.winner_side === 2
            ? r.winner_side
            : 0) as Side,
          finalScores: r.final_scores === null ? [] : (JSON.parse(r.final_scores) as number[]),
          deals: r.deals,
          players,
          dealResults: [],
          ...(r.names === null ? {} : { names: JSON.parse(r.names) as (string | null)[] }),
        };
        summaries.set(r.id, summary);
      }
      if (r.result !== null) summary.dealResults?.push(JSON.parse(r.result) as DealResult);
    }
    return [...summaries.values()];
  }

  /** All matches still marked active, newest first, with their full event logs. */
  activeMatches(): RecoveredMatch[] {
    const rows = this.raw
      .prepare(
        `SELECT m.id AS match_id, m.room_id, m.config AS match_config,
                m.first_dealer, m.started_at, m.rating_eligible, m.bot_difficulty,
                r.code, r.host_token, r.config AS room_config, r.table_settings
         FROM matches m JOIN rooms r ON r.id = m.room_id
         WHERE m.status = 'active' ORDER BY m.started_at DESC`,
      )
      .all() as Array<{
      match_id: string;
      room_id: string;
      match_config: string;
      first_dealer: number;
      started_at: number;
      rating_eligible: number;
      bot_difficulty: string | null;
      code: string;
      host_token: string | null;
      room_config: string;
      table_settings: string | null;
    }>;
    const eventStmt = this.raw.prepare(
      'SELECT seq, event FROM deal_events WHERE match_id = ? ORDER BY seq ASC',
    );
    const sessionStmt = this.raw.prepare(
      `SELECT token, room_id, seat, nickname, kind, user_id, auth_token_hash
         FROM sessions WHERE room_id = ?`,
    );
    const rosterStmt = this.raw.prepare(
      `SELECT seat, kind, user_id, participant_key
         FROM match_roster WHERE match_id = ? ORDER BY seat ASC`,
    );
    return rows.map((r) => {
      const eventRows = eventStmt.all(r.match_id) as Array<{ seq: number; event: string }>;
      const sessionRows = sessionStmt.all(r.room_id) as Array<{
        token: string;
        room_id: string;
        seat: number | null;
        nickname: string | null;
        kind: string;
        user_id: string | null;
        auth_token_hash: string | null;
      }>;
      const rosterRows = rosterStmt.all(r.match_id) as Array<{
        seat: number;
        kind: string;
        user_id: string | null;
        participant_key: string;
      }>;
      const last = eventRows[eventRows.length - 1];
      return {
        matchId: r.match_id,
        roomId: r.room_id,
        code: r.code,
        hostToken: r.host_token,
        roomConfig: JSON.parse(r.room_config) as RuleConfig,
        tableSettings:
          r.table_settings === null ? null : (JSON.parse(r.table_settings) as RoomTableSettings),
        matchConfig: JSON.parse(r.match_config) as RuleConfig,
        firstDealer: r.first_dealer as Seat,
        startedAt: r.started_at,
        eventSeq: last ? last.seq : 0,
        events: eventRows.map((e) => JSON.parse(e.event) as GameEvent),
        sessions: sessionRows.map((s) => ({
          token: s.token,
          roomId: s.room_id,
          seat: s.seat === null ? null : (s.seat as Seat),
          nickname: s.nickname,
          kind: s.kind === 'bot' ? 'bot' : 'human',
          userId: s.user_id,
          authTokenHash: s.auth_token_hash,
        })),
        roster: rosterRows.map((p) => ({
          seat: p.seat as Seat,
          kind: p.kind === 'bot' ? 'bot' : 'human',
          userId: p.user_id,
          participantKey: p.participant_key,
        })),
        ratingEligible: r.rating_eligible === 1,
        botDifficulty: r.bot_difficulty,
      };
    });
  }

  /** Prunes event logs of matches finished/abandoned before `cutoffMs`. */
  pruneOldEvents(cutoffMs: number): number {
    const res = this.raw
      .prepare(
        `DELETE FROM deal_events WHERE match_id IN (
           SELECT id FROM matches
           WHERE status != 'active' AND finished_at IS NOT NULL AND finished_at < ?
         )`,
      )
      .run(cutoffMs);
    return res.changes;
  }

  /**
   * Blank guests' names in matches that ended before `cutoffMs`; accounts and
   * bots keep theirs. Remembers how far it got, so each run only looks at newly
   * expired matches. Returns the number of matches changed.
   */
  clearOldGuestNames(cutoffMs: number): number {
    return this.transaction(() => {
      const clearedUntil = Number(this.metaGet(GUEST_NAMES_CLEARED_KEY) ?? 0);
      if (cutoffMs <= clearedUntil) return 0;
      const matches = this.raw
        .prepare(
          `SELECT id, names FROM matches
           WHERE names IS NOT NULL AND finished_at >= ? AND finished_at < ?`,
        )
        .all(clearedUntil, cutoffMs) as Array<{ id: string; names: string }>;
      const keptSeats = this.raw
        .prepare(
          `SELECT seat FROM match_roster WHERE match_id = ? AND (user_id IS NOT NULL OR kind = 'bot')
           UNION SELECT seat FROM match_participants WHERE match_id = ?
           UNION SELECT seat FROM rating_events WHERE match_id = ?`,
        )
        .pluck();
      const setNames = this.raw.prepare('UPDATE matches SET names = ? WHERE id = ?');
      let changed = 0;
      for (const m of matches) {
        const names = JSON.parse(m.names) as (string | null)[];
        const kept = new Set(keptSeats.all(m.id, m.id, m.id) as number[]);
        const next = JSON.stringify(names.map((name, seat) => (kept.has(seat) ? name : null)));
        if (next !== m.names) changed += setNames.run(next, m.id).changes;
      }
      this.metaSet(GUEST_NAMES_CLEARED_KEY, String(cutoffMs));
      return changed;
    });
  }

  // ── users / auth tokens / ratings ────────────────────────────────────────────

  /**
   * Insert a user (with the starting rating) on first sign-in, or refresh the
   * profile fields (name/picture) on a returning sign-in. Keyed on the Google
   * `sub`. `name` is expected already reduced to "First L." (see names.ts).
   * Returns the full current row.
   */
  upsertUserByGoogleSub(profile: {
    id: string;
    googleSub: string;
    name: string | null;
    picture: string | null;
  }): UserRow {
    const now = Date.now();
    this.raw
      .prepare(
        `INSERT INTO users (id, google_sub, name, picture, rating, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(google_sub) DO UPDATE
           SET name = excluded.name,
               picture = excluded.picture, updated_at = excluded.updated_at`,
      )
      .run(profile.id, profile.googleSub, profile.name, profile.picture, STARTING_RATING, now, now);
    const row = this.getUserByGoogleSub(profile.googleSub);
    if (!row) throw new Error('upsertUserByGoogleSub: row missing after upsert');
    return row;
  }

  getUserByGoogleSub(googleSub: string): UserRow | null {
    return this.mapUser(
      this.raw.prepare('SELECT * FROM users WHERE google_sub = ?').get(googleSub) as
        | UserDbRow
        | undefined,
    );
  }

  getUserById(id: string): UserRow | null {
    return this.mapUser(
      this.raw.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserDbRow | undefined,
    );
  }

  private mapUser(row: UserDbRow | undefined): UserRow | null {
    if (!row) return null;
    return {
      id: row.id,
      googleSub: row.google_sub,
      name: row.name,
      picture: row.picture,
      rating: row.rating,
      gamesPlayed: row.games_played,
      wins: row.wins,
      losses: row.losses,
      winStreak: row.win_streak,
      bestStreak: row.best_streak,
      selectedTitle: row.selected_title ?? null,
      defaultConfigId: row.default_config_id ?? null,
    };
  }

  createAuthToken(tokenHash: string, userId: string, expiresAt: number): void {
    this.raw
      .prepare(
        `INSERT INTO auth_tokens (token_hash, user_id, created_at, expires_at, last_used_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(tokenHash, userId, Date.now(), expiresAt, Date.now());
  }

  /** Resolve a token hash to its user id if present and unexpired; touches last_used_at. */
  resolveAuthToken(tokenHash: string, nowMs: number): string | null {
    const row = this.raw
      .prepare('SELECT user_id, expires_at FROM auth_tokens WHERE token_hash = ?')
      .get(tokenHash) as { user_id: string; expires_at: number } | undefined;
    if (!row || row.expires_at <= nowMs) return null;
    this.raw
      .prepare('UPDATE auth_tokens SET last_used_at = ? WHERE token_hash = ?')
      .run(nowMs, tokenHash);
    return row.user_id;
  }

  deleteAuthToken(tokenHash: string): void {
    this.raw.prepare('DELETE FROM auth_tokens WHERE token_hash = ?').run(tokenHash);
  }

  /** Removes expired auth tokens; returns the number deleted. */
  pruneExpiredTokens(nowMs: number): number {
    return this.raw.prepare('DELETE FROM auth_tokens WHERE expires_at <= ?').run(nowMs).changes;
  }

  /**
   * Erase a user account and every trace of it (GDPR art. 17 — right to
   * erasure). In one transaction we:
   *   1. anonymize the user's name out of the seat-indexed roster of each match
   *      they played (rating_events pins the exact match_id + seat, so only
   *      THEIR entry is nulled — other players' names in that match survive),
   *   2. delete their rating history, auth tokens, and the account row,
   *   3. unlink any live session (user_id → null → it becomes a nameless guest).
   * Historical match rows and Elo deltas of the OTHER participants are left
   * intact; only this user's identifying data is removed.
   */
  deleteUserAccount(userId: string): void {
    this.transaction(() => {
      // rating_events covers rated games; match_participants is the durable
      // link for casual and bot games. Both must feed roster anonymization or
      // deleting an account would leave its name in non-rated match history.
      const events = this.raw
        .prepare(
          `SELECT match_id, seat FROM rating_events WHERE user_id = ?
           UNION
           SELECT match_id, seat FROM match_participants WHERE user_id = ?
           UNION
           SELECT match_id, seat FROM match_roster WHERE user_id = ?`,
        )
        .all(userId, userId, userId) as Array<{ match_id: string; seat: number }>;
      const getNames = this.raw.prepare('SELECT names FROM matches WHERE id = ?');
      const setNames = this.raw.prepare('UPDATE matches SET names = ? WHERE id = ?');
      for (const ev of events) {
        const row = getNames.get(ev.match_id) as { names: string | null } | undefined;
        if (!row || row.names === null) continue;
        let names: (string | null)[];
        try {
          names = JSON.parse(row.names) as (string | null)[];
        } catch {
          continue;
        }
        if (ev.seat >= 0 && ev.seat < names.length) {
          names[ev.seat] = null; // null → the history screen falls back to a generic label
          setNames.run(JSON.stringify(names), ev.match_id);
        }
      }
      this.raw.prepare('DELETE FROM rating_events WHERE user_id = ?').run(userId);
      this.raw.prepare('DELETE FROM user_achievements WHERE user_id = ?').run(userId);
      this.raw.prepare('DELETE FROM match_participants WHERE user_id = ?').run(userId);
      this.raw.prepare('DELETE FROM auth_tokens WHERE user_id = ?').run(userId);
      this.raw.prepare('DELETE FROM user_rule_configs WHERE user_id = ?').run(userId);
      this.raw
        .prepare(
          'UPDATE sessions SET user_id = NULL, auth_token_hash = NULL, nickname = NULL WHERE user_id = ?',
        )
        .run(userId);
      // Remove the durable account link from immutable match-start rosters while
      // preserving an anonymous participant key for aggregate activity counts.
      this.raw
        .prepare(
          `UPDATE match_roster
              SET user_id = NULL,
                  participant_key = 'deleted:' || match_id || ':' || seat
            WHERE user_id = ?`,
        )
        .run(userId);
      this.raw.prepare('DELETE FROM users WHERE id = ?').run(userId);
    });
  }

  // ── user rule configs (saved lobby "Sääntömuoto" presets) ───────────────────

  /** A user's saved rule configurations, oldest first (creation order). */
  listRuleConfigs(userId: string): RuleConfigRow[] {
    const rows = this.raw
      .prepare(
        `SELECT id, name, config, created_at, updated_at
         FROM user_rule_configs WHERE user_id = ? ORDER BY created_at ASC`,
      )
      .all(userId) as Array<{
      id: string;
      name: string;
      config: string;
      created_at: number;
      updated_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      config: JSON.parse(r.config) as RuleConfig,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  /**
   * Inserts a saved configuration, enforcing the per-user cap inside the
   * transaction (count → insert) so two concurrent creates can't both slip past
   * the limit. Returns the new row, or null when the account is already at
   * MAX_RULE_CONFIGS.
   */
  createRuleConfig(
    userId: string,
    id: string,
    name: string,
    config: RuleConfig,
    now: number,
  ): RuleConfigRow | null {
    return this.transaction(() => {
      const { n } = this.raw
        .prepare('SELECT COUNT(*) AS n FROM user_rule_configs WHERE user_id = ?')
        .get(userId) as { n: number };
      if (n >= MAX_RULE_CONFIGS) return null;
      this.raw
        .prepare(
          `INSERT INTO user_rule_configs (id, user_id, name, config, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(id, userId, name, JSON.stringify(config), now, now);
      return { id, name, config, createdAt: now, updatedAt: now };
    });
  }

  /** Updates a saved configuration the user owns. Returns false if not found. */
  updateRuleConfig(
    userId: string,
    id: string,
    name: string,
    config: RuleConfig,
    now: number,
  ): boolean {
    const res = this.raw
      .prepare(
        `UPDATE user_rule_configs SET name = ?, config = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`,
      )
      .run(name, JSON.stringify(config), now, id, userId);
    return res.changes > 0;
  }

  /**
   * Deletes a saved configuration the user owns. Returns false if not found.
   * If it was the starred default, clears that too (same transaction) so the DB
   * never keeps a dangling default — the account falls back to built-in "Oletus".
   */
  deleteRuleConfig(userId: string, id: string): boolean {
    return this.transaction(() => {
      const res = this.raw
        .prepare('DELETE FROM user_rule_configs WHERE id = ? AND user_id = ?')
        .run(id, userId);
      if (res.changes === 0) return false;
      this.raw
        .prepare(
          'UPDATE users SET default_config_id = NULL, updated_at = ? WHERE id = ? AND default_config_id = ?',
        )
        .run(Date.now(), userId, id);
      return true;
    });
  }

  /**
   * Apply the rating outcomes of one finished, rated match: bump each user's
   * rating / games / W-L / streak and append an immutable rating_event. Call
   * inside the match-end transaction (better-sqlite3 is synchronous).
   */
  applyRatingResults(updates: RatingUpdate[]): void {
    const userStmt = this.raw.prepare(
      `UPDATE users
         SET rating = ?, games_played = games_played + 1,
             wins = wins + ?, losses = losses + ?,
             win_streak = ?, best_streak = MAX(best_streak, ?), updated_at = ?
       WHERE id = ?`,
    );
    const eventStmt = this.raw.prepare(
      `INSERT OR REPLACE INTO rating_events
         (match_id, user_id, seat, rating_before, rating_after, delta, streak_after, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const u of updates) {
      userStmt.run(
        u.ratingAfter,
        u.isWin ? 1 : 0,
        u.isWin ? 0 : 1,
        u.newStreak,
        u.newStreak,
        u.createdAt,
        u.userId,
      );
      eventStmt.run(
        u.matchId,
        u.userId,
        u.seat,
        u.ratingBefore,
        u.ratingAfter,
        u.delta,
        u.newStreak,
        u.createdAt,
      );
    }
  }

  /** A user's recent rating changes, newest first (for the profile screen). */
  getRatingEventsForUser(userId: string, limit: number): RatingEventRow[] {
    const rows = this.raw
      .prepare(
        `SELECT r.match_id, r.seat, r.rating_before, r.rating_after, r.delta,
                r.streak_after, r.created_at,
                m.winner_side  AS m_winner, m.final_scores AS m_scores,
                m.names        AS m_names,  m.config       AS m_config,
                m.deals        AS m_deals,  m.status       AS m_status
         FROM rating_events r
         LEFT JOIN matches m ON m.id = r.match_id
         WHERE r.user_id = ? ORDER BY r.created_at DESC LIMIT ?`,
      )
      .all(userId, limit) as Array<{
      match_id: string;
      seat: number;
      rating_before: number;
      rating_after: number;
      delta: number;
      streak_after: number;
      created_at: number;
      m_winner: number | null;
      m_scores: string | null;
      m_names: string | null;
      m_config: string | null;
      m_deals: number | null;
      m_status: string | null;
    }>;
    return rows.map((r) => {
      let match: RatingMatchInfo | null = null;
      // Only a normally-finished match has scores/winner to show a scorecard.
      if (
        r.m_status === 'finished' &&
        r.m_config !== null &&
        r.m_scores !== null &&
        r.m_winner !== null
      ) {
        match = {
          players: (JSON.parse(r.m_config) as RuleConfig).players,
          winnerSide: (r.m_winner === 1 || r.m_winner === 2 ? r.m_winner : 0) as Side,
          finalScores: JSON.parse(r.m_scores) as number[],
          names: r.m_names === null ? null : (JSON.parse(r.m_names) as (string | null)[]),
          deals: r.m_deals ?? 0,
        };
      }
      return {
        matchId: r.match_id,
        seat: r.seat as Seat,
        ratingBefore: r.rating_before,
        ratingAfter: r.rating_after,
        delta: r.delta,
        streakAfter: r.streak_after,
        createdAt: r.created_at,
        match,
      };
    });
  }

  // ── achievements / titles / participants ─────────────────────────────────────

  /** Ids of achievements this user has already unlocked. */
  unlockedAchievementIds(userId: string): Set<string> {
    const rows = this.raw
      .prepare('SELECT achievement_id FROM user_achievements WHERE user_id = ?')
      .all(userId) as Array<{ achievement_id: string }>;
    return new Set(rows.map((r) => r.achievement_id));
  }

  /** The user's full unlocked list, oldest first (for the profile screen). */
  getUserAchievements(userId: string): AchievementUnlock[] {
    const rows = this.raw
      .prepare(
        `SELECT achievement_id, unlocked_at, match_id FROM user_achievements
         WHERE user_id = ? ORDER BY unlocked_at ASC`,
      )
      .all(userId) as Array<{
      achievement_id: string;
      unlocked_at: number;
      match_id: string | null;
    }>;
    return rows.map((r) => ({
      achievementId: r.achievement_id,
      unlockedAt: r.unlocked_at,
      matchId: r.match_id,
    }));
  }

  /**
   * Award achievements idempotently (INSERT OR IGNORE on the PK). Ids the user
   * already has are left untouched — this is what makes the backfill safe to
   * re-run. Returns the ids that were actually newly inserted.
   */
  awardAchievements(userId: string, awards: AchievementAward[]): string[] {
    const stmt = this.raw.prepare(
      `INSERT OR IGNORE INTO user_achievements (user_id, achievement_id, unlocked_at, match_id)
       VALUES (?, ?, ?, ?)`,
    );
    const newIds: string[] = [];
    for (const a of awards) {
      const res = stmt.run(userId, a.achievementId, a.unlockedAt, a.matchId);
      if (res.changes > 0) newIds.push(a.achievementId);
    }
    return newIds;
  }

  /** Record the signed-in participants of a finished match (idempotent per user). */
  recordMatchParticipants(matchId: string, entries: MatchParticipant[]): void {
    const stmt = this.raw.prepare(
      `INSERT OR IGNORE INTO match_participants (match_id, user_id, seat, players, won)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const e of entries) stmt.run(matchId, e.userId, e.seat, e.players, e.won ? 1 : 0);
  }

  /**
   * Every match linked to the account, newest first, for the GDPR data export.
   * Only the user's own name is included, never the other players'.
   */
  listMatchesForExport(userId: string) {
    const rows = this.raw
      .prepare(
        `SELECT m.id, l.seat, m.status, m.winner_side, m.final_scores, m.names, m.deals,
                m.started_at, m.finished_at
         FROM (SELECT match_id, seat FROM match_roster WHERE user_id = ?
               UNION
               SELECT match_id, seat FROM match_participants WHERE user_id = ?) l
         JOIN matches m ON m.id = l.match_id
         ORDER BY m.started_at DESC`,
      )
      .all(userId, userId) as Array<{
      id: string;
      seat: number;
      status: string;
      winner_side: number | null;
      final_scores: string | null;
      names: string | null;
      deals: number;
      started_at: number;
      finished_at: number | null;
    }>;
    return rows.map((r) => ({
      matchId: r.id,
      seat: r.seat,
      name: r.names === null ? null : ((JSON.parse(r.names) as (string | null)[])[r.seat] ?? null),
      status: r.status,
      winnerSide: r.winner_side,
      finalScores: r.final_scores === null ? null : (JSON.parse(r.final_scores) as number[]),
      deals: r.deals,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
    }));
  }

  /** Per-user aggregates across ALL finished matches (rated + casual + vs-bots). */
  userMatchStats(userId: string): {
    totalGames: number;
    totalWins: number;
    playedPlayerCounts: number[];
  } {
    const agg = this.raw
      .prepare(
        `SELECT COUNT(*) AS games, COALESCE(SUM(won), 0) AS wins
         FROM match_participants WHERE user_id = ?`,
      )
      .get(userId) as { games: number; wins: number };
    const counts = this.raw
      .prepare('SELECT DISTINCT players FROM match_participants WHERE user_id = ?')
      .all(userId) as Array<{ players: number }>;
    return {
      totalGames: agg.games,
      totalWins: agg.wins,
      playedPlayerCounts: counts.map((c) => c.players),
    };
  }

  /**
   * Current consecutive rated losses: the count of the most-recent rating_events
   * whose `streak_after` is 0 (a win always leaves it > 0, a non-win leaves 0).
   */
  currentLossStreak(userId: string): number {
    // Walk the indexed history only as far back as the latest win, then count
    // the bounded suffix in SQLite instead of materializing a lifetime array.
    const row = this.raw
      .prepare(
        `WITH last_win AS (
           SELECT created_at, rowid
             FROM rating_events
            WHERE user_id = ? AND streak_after > 0
            ORDER BY created_at DESC, rowid DESC
            LIMIT 1
         )
         SELECT COUNT(*) AS n
           FROM rating_events r
          WHERE r.user_id = ? AND r.streak_after = 0
            AND (
              NOT EXISTS (SELECT 1 FROM last_win)
              OR r.created_at > (SELECT created_at FROM last_win)
              OR (r.created_at = (SELECT created_at FROM last_win)
                  AND r.rowid > (SELECT rowid FROM last_win))
            )`,
      )
      .get(userId, userId) as { n: number };
    return row.n;
  }

  getMatchDealResults(matchId: string): DealResult[] {
    const rows = this.raw
      .prepare('SELECT result FROM deals WHERE match_id = ? ORDER BY deal_index ASC')
      .all(matchId) as Array<{ result: string }>;
    return rows.map((r) => JSON.parse(r.result) as DealResult);
  }

  getMatchEvents(matchId: string): GameEvent[] {
    const rows = this.raw
      .prepare('SELECT event FROM deal_events WHERE match_id = ? ORDER BY seq ASC')
      .all(matchId) as Array<{ event: string }>;
    return rows.map((r) => JSON.parse(r.event) as GameEvent);
  }

  setSelectedTitle(userId: string, titleId: string | null): void {
    this.raw
      .prepare('UPDATE users SET selected_title = ?, updated_at = ? WHERE id = ?')
      .run(titleId, Date.now(), userId);
  }

  /** Star a saved ruleset as the auto-selected default (null = built-in "Oletus"). */
  setDefaultConfigId(userId: string, configId: string | null): void {
    this.raw
      .prepare('UPDATE users SET default_config_id = ?, updated_at = ? WHERE id = ?')
      .run(configId, Date.now(), userId);
  }

  /** All account ids (for the one-time backfill sweep). */
  allUserIds(): string[] {
    return (this.raw.prepare('SELECT id FROM users').all() as Array<{ id: string }>).map(
      (r) => r.id,
    );
  }

  /** A user's rated matches with the joined match row, oldest first (backfill). */
  ratedMatchHistory(userId: string): BackfillMatchRow[] {
    const rows = this.raw
      .prepare(
        `SELECT r.match_id, r.seat, r.rating_before, r.rating_after, r.streak_after, r.created_at,
                m.winner_side AS m_winner, m.final_scores AS m_scores,
                m.config AS m_config, m.deals AS m_deals, m.finished_at AS m_finished
         FROM rating_events r JOIN matches m ON m.id = r.match_id
         WHERE r.user_id = ? AND m.status = 'finished'
         ORDER BY r.created_at ASC`,
      )
      .all(userId) as Array<{
      match_id: string;
      seat: number;
      rating_before: number;
      rating_after: number;
      streak_after: number;
      created_at: number;
      m_winner: number | null;
      m_scores: string | null;
      m_config: string | null;
      m_deals: number | null;
      m_finished: number | null;
    }>;
    return rows.map((r) => ({
      matchId: r.match_id,
      seat: r.seat as Seat,
      ratingBefore: r.rating_before,
      ratingAfter: r.rating_after,
      streakAfter: r.streak_after,
      createdAt: r.created_at,
      winnerSide: r.m_winner as Side | null,
      finalScores: r.m_scores === null ? null : (JSON.parse(r.m_scores) as number[]),
      config: r.m_config === null ? null : (JSON.parse(r.m_config) as RuleConfig),
      deals: r.m_deals ?? 0,
      finishedAt: r.m_finished,
    }));
  }

  /** Opposing-side rating_before values for a match (for "beat a stronger foe"). */
  matchSeatRatingsBefore(matchId: string): Array<{ seat: Seat; ratingBefore: number }> {
    const rows = this.raw
      .prepare('SELECT seat, rating_before FROM rating_events WHERE match_id = ?')
      .all(matchId) as Array<{ seat: number; rating_before: number }>;
    return rows.map((r) => ({ seat: r.seat as Seat, ratingBefore: r.rating_before }));
  }

  metaGet(key: string): string | null {
    const row = this.raw.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  metaSet(key: string, value: string): void {
    this.raw
      .prepare(
        'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, value);
  }
}

/** Raw users-table row shape (snake_case) for internal mapping. */
interface UserDbRow {
  id: string;
  google_sub: string;
  name: string | null;
  picture: string | null;
  rating: number;
  games_played: number;
  wins: number;
  losses: number;
  win_streak: number;
  best_streak: number;
  selected_title: string | null;
  default_config_id: string | null;
  created_at: number;
  updated_at: number;
}
