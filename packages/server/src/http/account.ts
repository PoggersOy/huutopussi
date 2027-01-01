/**
 * HTTP API for signed-in players: Google sign-in, profile, saved rulesets, and
 * the GDPR export and erasure. Guests never need it.
 */
import { randomUUID } from 'node:crypto';
import type * as http from 'node:http';
import {
  counterProgress,
  earnedTitles,
  effectiveTitleId,
  type StatsContext,
} from '@hp/achievements';
import { ILLISOFT_RULES, type RuleConfig } from '@hp/engine';
import { configPatchSchema } from '@hp/protocol';
import { AUTH_TOKEN_TTL_MS, createGoogleVerifier, hashToken, mintToken } from '../auth.js';
import { clientIp } from '../clientIp.js';
import { type Db, MAX_RULE_CONFIGS, type UserRow } from '../db.js';
import { PROVISIONAL_GAMES } from '../elo.js';
import {
  bearerToken,
  fixedWindowLimited,
  type RateBuckets,
  readJsonBody,
  sendHttpJson,
} from './util.js';

/**
 * Validates a saved-rule-config request body `{ name, config }`. `name` is a
 * trimmed 1-40 char label; `config` is validated per-field via the wire schema
 * and completed onto the "Oletus" base into a full RuleConfig. Player-count
 * mode gating is intentionally skipped — a saved config is player-count-
 * agnostic; the lobby strips the incompatible fields when a room is created.
 * Also enforces the bid-bound relationships the per-field schema can't see.
 * Returns null on any validation failure.
 */
async function parseRuleConfigBody(
  req: http.IncomingMessage,
): Promise<{ name: string; config: RuleConfig } | null> {
  let body: unknown;
  try {
    body = await readJsonBody(req, 8 * 1024);
  } catch {
    return null;
  }
  if (typeof body !== 'object' || body === null) return null;
  const rawName = (body as { name?: unknown }).name;
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (name.length < 1 || name.length > 40) return null;
  const parsed = configPatchSchema.safeParse((body as { config?: unknown }).config);
  if (!parsed.success) return null;
  const config: RuleConfig = { ...ILLISOFT_RULES };
  const mut = config as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(parsed.data)) if (v !== undefined) mut[k] = v;
  if (config.maxBid !== null && config.minBid > config.maxBid) return null;
  if (config.minBid % config.bidStep !== 0) return null;
  if (config.maxBid !== null && config.maxBid % config.bidStep !== 0) return null;
  return { name, config };
}

/** The user's own account view returned by the auth/profile endpoints. */
function publicUser(u: UserRow) {
  return {
    id: u.id,
    name: u.name,
    picture: u.picture,
    rating: u.rating,
    gamesPlayed: u.gamesPlayed,
    wins: u.wins,
    losses: u.losses,
    winStreak: u.winStreak,
    bestStreak: u.bestStreak,
    provisional: u.gamesPlayed < PROVISIONAL_GAMES,
  };
}

export interface AccountApiDeps {
  db: Db;
  googleClientId: string | null;
  resolveAuth(token: string | undefined): UserRow | null;
  /** Detach live seats when the account is erased / the sign-in is revoked. */
  unlinkLiveUserSessions(userId: string): void;
  unlinkLiveAuthGrant(tokenHash: string): void;
}

export function isAccountPath(path: string): boolean {
  return (
    path === '/api/auth-config' ||
    path === '/api/profile' ||
    path === '/api/profile/title' ||
    path.startsWith('/api/profile/configs') ||
    path === '/api/account/export' ||
    path.startsWith('/auth/')
  );
}

/** Returns the handler for every `isAccountPath` request. It always responds. */
export function createAccountApi(deps: AccountApiDeps) {
  const { db, googleClientId, resolveAuth, unlinkLiveUserSessions, unlinkLiveAuthGrant } = deps;
  const verifyGoogle = createGoogleVerifier(googleClientId);

  const authRate: RateBuckets = new Map();
  const AUTH_RATE_WINDOW_MS = 60_000;
  const AUTH_RATE_MAX = 30; // per IP per minute across the auth endpoints

  /** Fixed-window per-IP limiter for the auth endpoints; true = over the cap. */
  function authRateLimited(req: http.IncomingMessage, now: number): boolean {
    return fixedWindowLimited(authRate, clientIp(req), now, AUTH_RATE_WINDOW_MS, AUTH_RATE_MAX);
  }

  /** Lifetime aggregates for counter-achievement progress (casual+rated). */
  function statsContextFor(u: UserRow): StatsContext {
    const agg = db.userMatchStats(u.id);
    return {
      totalGames: agg.totalGames,
      totalWins: agg.totalWins,
      ratedGames: u.gamesPlayed,
      rating: u.rating,
      bestStreak: u.bestStreak,
      lossStreak: db.currentLossStreak(u.id),
      playedPlayerCounts: agg.playedPlayerCounts,
    };
  }

  /** The full /api/profile body: account + rating history + achievements + title. */
  function profilePayload(u: UserRow) {
    const unlocked = db.getUserAchievements(u.id);
    const unlockedSet = new Set(unlocked.map((a) => a.achievementId));
    const provisional = u.gamesPlayed < PROVISIONAL_GAMES;
    return {
      user: publicUser(u),
      ratingEvents: db.getRatingEventsForUser(u.id, 50),
      achievements: {
        unlocked,
        progress: counterProgress(statsContextFor(u)),
      },
      title: {
        selectedId: u.selectedTitle,
        effectiveId: effectiveTitleId(u.selectedTitle, u.rating, provisional, unlockedSet),
      },
    };
  }

  /** Handles /api/auth-config, /auth/*, /api/profile. Always ends the response. */
  async function handleHttpAuth(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<void> {
    const now = Date.now();
    const path = url.pathname;

    // Public: tells the client which Google client id to use (null = no login).
    if (path === '/api/auth-config' && req.method === 'GET') {
      sendHttpJson(res, 200, { googleClientId });
      return;
    }

    if (authRateLimited(req, now)) {
      sendHttpJson(res, 429, { error: 'rate_limited' });
      return;
    }

    if (path === '/auth/google' && req.method === 'POST') {
      if (!verifyGoogle) {
        sendHttpJson(res, 503, { error: 'login_disabled' });
        return;
      }
      let body: unknown;
      try {
        body = await readJsonBody(req, 16 * 1024);
      } catch {
        sendHttpJson(res, 400, { error: 'bad_request' });
        return;
      }
      const credential =
        typeof body === 'object' && body !== null && 'credential' in body
          ? (body as { credential: unknown }).credential
          : null;
      if (typeof credential !== 'string' || credential.length === 0) {
        sendHttpJson(res, 400, { error: 'bad_request' });
        return;
      }
      const identity = await verifyGoogle(credential);
      if (!identity) {
        sendHttpJson(res, 401, { error: 'invalid_credential' });
        return;
      }
      const user = db.upsertUserByGoogleSub({
        id: randomUUID(),
        googleSub: identity.sub,
        name: identity.name,
        picture: identity.picture,
      });
      const rawToken = mintToken();
      // Keep the token table bounded even during a long-running deployment;
      // startup also performs the same maintenance pass.
      db.pruneExpiredTokens(now);
      db.createAuthToken(hashToken(rawToken), user.id, now + AUTH_TOKEN_TTL_MS);
      sendHttpJson(res, 200, { token: rawToken, user: publicUser(user) });
      return;
    }

    if (path === '/auth/me' && req.method === 'GET') {
      const user = resolveAuth(bearerToken(req) ?? undefined);
      if (!user) {
        sendHttpJson(res, 401, { error: 'unauthorized' });
        return;
      }
      sendHttpJson(res, 200, { user: publicUser(user) });
      return;
    }

    if (path === '/auth/logout' && req.method === 'POST') {
      const token = bearerToken(req);
      if (token) {
        const tokenHash = hashToken(token);
        db.deleteAuthToken(tokenHash);
        unlinkLiveAuthGrant(tokenHash);
      }
      res.writeHead(204);
      res.end();
      return;
    }

    if (path === '/api/profile' && req.method === 'GET') {
      const user = resolveAuth(bearerToken(req) ?? undefined);
      if (!user) {
        sendHttpJson(res, 401, { error: 'unauthorized' });
        return;
      }
      sendHttpJson(res, 200, profilePayload(user));
      return;
    }

    // Choose which earned title to display (or null to revert to the derived
    // rating title). Rejects a title the player has not earned.
    if (path === '/api/profile/title' && req.method === 'POST') {
      const user = resolveAuth(bearerToken(req) ?? undefined);
      if (!user) {
        sendHttpJson(res, 401, { error: 'unauthorized' });
        return;
      }
      let body: unknown;
      try {
        body = await readJsonBody(req, 4 * 1024);
      } catch {
        sendHttpJson(res, 400, { error: 'bad_request' });
        return;
      }
      const raw =
        typeof body === 'object' && body !== null && 'titleId' in body
          ? (body as { titleId: unknown }).titleId
          : undefined;
      if (raw !== null && typeof raw !== 'string') {
        sendHttpJson(res, 400, { error: 'bad_request' });
        return;
      }
      const titleId: string | null = raw;
      const provisional = user.gamesPlayed < PROVISIONAL_GAMES;
      const unlocked = db.unlockedAchievementIds(user.id);
      if (
        titleId !== null &&
        !earnedTitles(user.rating, provisional, unlocked).some((t) => t.id === titleId)
      ) {
        sendHttpJson(res, 400, { error: 'title_not_earned' });
        return;
      }
      db.setSelectedTitle(user.id, titleId);
      sendHttpJson(res, 200, {
        title: {
          selectedId: titleId,
          effectiveId: effectiveTitleId(titleId, user.rating, provisional, unlocked),
        },
      });
      return;
    }

    // Saved rule configurations (the lobby "Sääntömuoto" dropdown beyond the
    // built-in "Oletus"). Per-account, capped at MAX_RULE_CONFIGS.
    if (path === '/api/profile/configs' && req.method === 'GET') {
      const user = resolveAuth(bearerToken(req) ?? undefined);
      if (!user) {
        sendHttpJson(res, 401, { error: 'unauthorized' });
        return;
      }
      sendHttpJson(res, 200, {
        configs: db.listRuleConfigs(user.id),
        defaultConfigId: user.defaultConfigId,
      });
      return;
    }

    // Star which saved ruleset is auto-selected for new games (null/"" = the
    // built-in "Oletus"). Must precede the generic '/configs/:id' block below,
    // which would otherwise treat "default" as a config id.
    if (path === '/api/profile/configs/default' && req.method === 'PUT') {
      const user = resolveAuth(bearerToken(req) ?? undefined);
      if (!user) {
        sendHttpJson(res, 401, { error: 'unauthorized' });
        return;
      }
      let body: unknown;
      try {
        body = await readJsonBody(req, 4 * 1024);
      } catch {
        sendHttpJson(res, 400, { error: 'bad_request' });
        return;
      }
      const raw =
        typeof body === 'object' && body !== null && 'configId' in body
          ? (body as { configId: unknown }).configId
          : undefined;
      if (raw !== null && raw !== undefined && typeof raw !== 'string') {
        sendHttpJson(res, 400, { error: 'bad_request' });
        return;
      }
      const configId: string | null = typeof raw === 'string' && raw !== '' ? raw : null;
      // Only star a ruleset the account actually owns; "Oletus" (null) is always ok.
      if (configId !== null && !db.listRuleConfigs(user.id).some((c) => c.id === configId)) {
        sendHttpJson(res, 404, { error: 'not_found' });
        return;
      }
      db.setDefaultConfigId(user.id, configId);
      sendHttpJson(res, 200, { defaultConfigId: configId });
      return;
    }

    if (path === '/api/profile/configs' && req.method === 'POST') {
      const user = resolveAuth(bearerToken(req) ?? undefined);
      if (!user) {
        sendHttpJson(res, 401, { error: 'unauthorized' });
        return;
      }
      const parsed = await parseRuleConfigBody(req);
      if (!parsed) {
        sendHttpJson(res, 400, { error: 'bad_request' });
        return;
      }
      const created = db.createRuleConfig(user.id, randomUUID(), parsed.name, parsed.config, now);
      if (!created) {
        sendHttpJson(res, 409, { error: 'limit_reached', limit: MAX_RULE_CONFIGS });
        return;
      }
      sendHttpJson(res, 200, { config: created });
      return;
    }

    if (path.startsWith('/api/profile/configs/')) {
      const user = resolveAuth(bearerToken(req) ?? undefined);
      if (!user) {
        sendHttpJson(res, 401, { error: 'unauthorized' });
        return;
      }
      const id = decodeURIComponent(path.slice('/api/profile/configs/'.length));
      if (req.method === 'DELETE') {
        if (!db.deleteRuleConfig(user.id, id)) {
          sendHttpJson(res, 404, { error: 'not_found' });
          return;
        }
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === 'PUT') {
        const parsed = await parseRuleConfigBody(req);
        if (!parsed) {
          sendHttpJson(res, 400, { error: 'bad_request' });
          return;
        }
        if (!db.updateRuleConfig(user.id, id, parsed.name, parsed.config, now)) {
          sendHttpJson(res, 404, { error: 'not_found' });
          return;
        }
        sendHttpJson(res, 200, { config: { id, name: parsed.name, config: parsed.config } });
        return;
      }
      sendHttpJson(res, 404, { error: 'not_found' });
      return;
    }

    // GDPR art. 20 (portability): the signed-in user downloads everything we
    // hold about them as JSON. Reuses the same shapes the profile screen sees.
    if (path === '/api/account/export' && req.method === 'GET') {
      const user = resolveAuth(bearerToken(req) ?? undefined);
      if (!user) {
        sendHttpJson(res, 401, { error: 'unauthorized' });
        return;
      }
      sendHttpJson(res, 200, {
        exportedAt: now,
        account: {
          ...publicUser(user),
          googleId: user.googleSub,
          selectedTitle: user.selectedTitle,
        },
        matches: db.listMatchesForExport(user.id),
        // -1 = no limit. The match details (other players' names) stay out: the
        // user's own view of each match is in `matches`.
        ratingEvents: db
          .getRatingEventsForUser(user.id, -1)
          .map(({ match: _match, ...own }) => own),
        achievements: db.getUserAchievements(user.id),
        ruleConfigs: db.listRuleConfigs(user.id),
        defaultConfigId: user.defaultConfigId,
      });
      return;
    }

    // GDPR art. 17 (erasure): the signed-in user deletes their whole account.
    // deleteUserAccount also removes every auth token, so this token dies too.
    if (path === '/auth/account' && req.method === 'DELETE') {
      const user = resolveAuth(bearerToken(req) ?? undefined);
      if (!user) {
        sendHttpJson(res, 401, { error: 'unauthorized' });
        return;
      }
      db.deleteUserAccount(user.id);
      unlinkLiveUserSessions(user.id);
      res.writeHead(204);
      res.end();
      return;
    }

    sendHttpJson(res, 404, { error: 'not_found' });
  }

  return handleHttpAuth;
}
