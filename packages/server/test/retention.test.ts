/**
 * The privacy policy promises that event logs go 30 days after a match ends.
 * That must hold for a process that runs for months, not only at boot.
 */
import { DEFAULT_RULES } from '@hp/engine';
import { afterEach, expect, test, vi } from 'vitest';
import { Db, EVENT_RETENTION_MS } from '../src/db.js';
import { createServer } from '../src/index.js';

afterEach(() => {
  vi.useRealTimers();
});

test('event logs past their retention are pruned daily while the server runs', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const server = createServer({ dbPath: ':memory:', heartbeatMs: null });
  const { raw } = server.db;
  for (const id of ['old', 'recent']) {
    server.db.createMatch({ id, roomId: 'r', config: DEFAULT_RULES, firstDealer: 0 });
    server.db.finishMatch(id, 0, [500, 0], [null, null, null, null]);
    raw
      .prepare('INSERT INTO deal_events (match_id, seq, event, created_at) VALUES (?, 0, ?, 0)')
      .run(id, '{}');
  }
  raw
    .prepare("UPDATE matches SET finished_at = ? WHERE id = 'old'")
    .run(Date.now() - EVENT_RETENTION_MS);

  vi.advanceTimersByTime(24 * 60 * 60 * 1000 + 1);

  expect(raw.prepare('SELECT match_id FROM deal_events').all()).toEqual([{ match_id: 'recent' }]);
  await server.close();
});

test('old guest names are cleared; accounts, bots and recent matches keep theirs', () => {
  const db = new Db(':memory:');
  const roster = (['human', 'human', 'bot', 'human'] as const).map((kind, i) => ({
    seat: i as 0 | 1 | 2 | 3,
    kind,
    userId: i === 0 ? 'u1' : null,
    participantKey: `p${i}`,
  }));
  const played: (string | null)[] = ['Account', 'Guest', 'Bot', 'Guest 2'];
  const finish = (id: string, at: number) => {
    db.createMatch({ id, roomId: 'r', config: DEFAULT_RULES, firstDealer: 0, roster });
    db.finishMatch(id, 0, [500, 0], played);
    db.raw.prepare('UPDATE matches SET finished_at = ? WHERE id = ?').run(at, id);
  };
  const names = (id: string) =>
    JSON.parse(db.raw.prepare('SELECT names FROM matches WHERE id = ?').pluck().get(id) as string);
  finish('old', 100);
  finish('recent', 200);

  expect(db.clearOldGuestNames(150)).toBe(1);
  expect(names('old')).toEqual(['Account', null, 'Bot', null]);
  expect(names('recent')).toEqual(played);

  // A seat kept because of its account is cleared when that account is erased.
  db.upsertUserByGoogleSub({ id: 'u1', googleSub: 's1', name: 'Account', picture: null });
  db.deleteUserAccount('u1');
  expect(names('old')).toEqual([null, null, 'Bot', null]);
  played[0] = null;

  // A later run picks up where the previous one stopped.
  expect(db.clearOldGuestNames(250)).toBe(1);
  expect(names('recent')).toEqual([null, null, 'Bot', null]);
  db.close();
});
