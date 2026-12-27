/**
 * Solo-vs-bots pause: nobody waits on the only human, so leaving stops the game
 * where it stands (no fill-in bot, no 15-min reaper) until they return with
 * their session token — while a room cap may still evict a paused match.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expectedActor } from '@hp/engine';
import { afterEach, expect, test } from 'vitest';
import { createServer, type HpServer, type ServerOpts } from '../src/index.js';
import type { Room } from '../src/rooms.js';
import { scriptedAction, sleep, TestClient } from './helpers.js';

const timers = {
  turnMs: 20_000,
  graceMs: 60,
  idleCloseMs: 80,
  redealDelayMs: 10, // a pair holding four sixes redeals ~10 % of 4p deals
  botDelayMs: [1, 2] as [number, number],
};

let server: HpServer;

async function boot(opts: Partial<ServerOpts> = {}): Promise<number> {
  server = createServer({ port: 0, dbPath: ':memory:', heartbeatMs: null, timers, ...opts });
  return server.listen();
}

afterEach(async () => {
  await server.close();
});

/** Pikapeli: one human + bots, waiting on the human's turn. */
async function startSolo(port: number): Promise<{ host: TestClient; room: Room }> {
  const host = await TestClient.connect(port);
  await host.hello({ nickname: 'solo' });
  host.lobby({ type: 'fillBotsAndStart' });
  const room = server.rooms.get(host.roomCode);
  if (!room) throw new Error('room missing');
  await waitFor(() => room.match !== null && expectedActor(room.match) === 0);
  return { host, room };
}

async function waitFor(cond: () => boolean): Promise<void> {
  const end = Date.now() + 5_000;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await sleep(5);
  }
}

test('leaving mid-turn pauses the match; the token resumes the very same turn', async () => {
  const port = await boot();
  const { host, room } = await startSolo(port);
  const before = room.match;
  const seq = room.eventSeq;

  host.terminate();
  await waitFor(() => room.emptySince !== null);
  await sleep(300); // far past graceMs and idleCloseMs
  expect(room.closed).toBe(false);
  expect(room.eventSeq).toBe(seq);
  expect(room.match).toBe(before);
  expect(room.turnDeadline).toBeNull();

  const back = await TestClient.connect(port);
  const w = await back.hello({ sessionToken: host.token, roomCode: host.roomCode });
  expect(w.t === 'welcome' && w.seat).toBe(0);
  expect(room.emptySince).toBeNull();
  const { lastView, lastTurn } = back;
  if (!lastView || !lastTurn?.hints) throw new Error('expected live hints on resume');
  back.action(scriptedAction(lastView, lastTurn.hints));
  await waitFor(() => room.eventSeq > seq);
  back.close();
});

test('an autoplay-on solo match stops the fill-in bot on leave and re-arms on return', async () => {
  // A 60 ms budget: the seat is handed to a (slow) bot while still connected.
  const port = await boot({ timers: { ...timers, turnMs: 60, botDelayMs: [250, 250] } });
  const host = await TestClient.connect(port);
  await host.hello({ nickname: 'solo' });
  host.lobby({ type: 'fillBotsAndStart' });
  const room = server.rooms.get(host.roomCode);
  if (!room) throw new Error('room missing');
  host.lobby({ type: 'setTableSettings', patch: { autoplay: true } });
  const me = [...room.sessions.values()].find((s) => s.kind === 'human');
  await waitFor(() => me?.botControlled === true);
  const seq = room.eventSeq;

  host.terminate();
  await waitFor(() => room.emptySince !== null);
  expect(me?.botControlled).toBe(false);
  await sleep(400); // the bot's pending move must have been cancelled
  expect(room.eventSeq).toBe(seq);

  const back = await TestClient.connect(port);
  await back.hello({ sessionToken: host.token, roomCode: host.roomCode });
  expect(room.turnDeadline).not.toBeNull();
  back.close();
});

test('a paused match survives a server restart, still paused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hp-solo-pause-'));
  const dbPath = join(dir, 'hp.db');
  try {
    let port = await boot({ dbPath });
    const { host, room } = await startSolo(port);
    const seq = room.eventSeq;
    host.terminate();
    await server.close();

    port = await boot({ dbPath });
    await sleep(200);
    const recovered = server.rooms.get(host.roomCode);
    expect(recovered?.eventSeq).toBe(seq);
    const back = await TestClient.connect(port);
    const w = await back.hello({ sessionToken: host.token, roomCode: host.roomCode });
    expect(w.t === 'welcome' && w.seat).toBe(0);
    back.close();
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([
  ['per-IP', { maxRoomsPerIp: 1 }],
  ['global', { maxRooms: 1 }],
])('a paused match yields its place when the %s room cap is hit', async (_name, caps) => {
  const port = await boot(caps);
  const { host, room } = await startSolo(port);

  // While its player is present the match is never evicted.
  const early = await TestClient.connect(port);
  const refused = await early.hello({ nickname: 'early' });
  expect(refused.t === 'error' && refused.code).toBe('error.serverBusy');

  host.terminate();
  await waitFor(() => room.emptySince !== null);
  await sleep(120); // past idleCloseMs
  const next = await TestClient.connect(port);
  expect((await next.hello({ nickname: 'next' })).t).toBe('welcome');
  expect(room.closed).toBe(true);
  early.close();
  next.close();
});

test('a refused request never evicts someone else’s paused match', async () => {
  const port = await boot({ maxRooms: 2, maxRoomsPerIp: 1 });
  const { host, room } = await startSolo(port);
  host.terminate();
  await waitFor(() => room.emptySince !== null);
  await sleep(120); // evictable

  const from = async (ip: string): Promise<TestClient> =>
    TestClient.connect(port, { 'fly-client-ip': ip });
  // Another address uses its whole quota (the global cap is now reached too).
  const other = await from('203.0.113.7');
  expect((await other.hello({ nickname: 'other' })).t).toBe('welcome');
  const greedy = await from('203.0.113.7');
  expect((await greedy.hello({ nickname: 'greedy' })).t).toBe('error');
  // An invalid config is refused before anything is evicted.
  const invalid = await from('203.0.113.8');
  expect((await invalid.hello({ config: { players: 4, talonSize: 3 } })).t).toBe('error');
  expect(room.closed).toBe(false);

  other.close();
  greedy.close();
  invalid.close();
});
