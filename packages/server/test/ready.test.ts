/**
 * "Valmis": between deals of a multi-human match the next deal starts once every
 * present human is ready, without waiting out the pause.
 */
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createServer, type HpServer } from '../src/index.js';
import { attachDriver, TestClient, waitForDealScored } from './helpers.js';

let server: HpServer;
let port: number;

beforeEach(async () => {
  server = createServer({
    port: 0,
    dbPath: ':memory:',
    heartbeatMs: null,
    // A pause no test could sit through: only readiness can end it.
    timers: { turnMs: 20_000, botDelayMs: [0, 1], nextDealDelayMs: 60_000, redealDelayMs: 5 },
  });
  port = await server.listen();
});

afterEach(async () => {
  await server.close();
});

async function scoredDeal(): Promise<{ a: TestClient; b: TestClient; dealIndex: number }> {
  const a = await TestClient.connect(port);
  await a.hello({ nickname: 'Anna', config: { players: 2 } });
  const b = await TestClient.connect(port);
  await b.hello({ nickname: 'Bert', roomCode: a.roomCode });
  attachDriver(a, { openBid: true });
  attachDriver(b);
  const scored = [waitForDealScored(a), waitForDealScored(b)];
  a.lobby({ type: 'startMatch' });
  await Promise.all(scored);
  return { a, b, dealIndex: a.lastView?.dealIndex ?? -1 };
}

const dealt = (c: TestClient, after: number) =>
  c.next((m) => m.t === 'update' && m.view.dealIndex > after, 5_000, 'next deal');

test('one ready player is shown to the others, and the last one starts the deal', async () => {
  const { a, b, dealIndex } = await scoredDeal();
  const shown = b.next((m) => m.t === 'room' && m.room.readySeats?.[0] === 0, 5_000, 'ready mark');
  a.lobby({ type: 'nextDeal' });
  await shown;
  expect(server.rooms.get(a.roomCode)?.match?.deal?.phase.name).toBe('scored');

  const next = dealt(a, dealIndex);
  b.lobby({ type: 'nextDeal' });
  const msg = await next;
  // The marks go away with the new deal.
  expect(msg.t === 'update' && msg.room?.readySeats).toBeUndefined();
  expect(server.rooms.get(a.roomCode)?.readySeats.size).toBe(0);
});

test('a player who drops out is not waited for', async () => {
  const { a, b, dealIndex } = await scoredDeal();
  const next = dealt(a, dealIndex);
  const shown = b.next((m) => m.t === 'room' && m.room.readySeats?.[0] === 0, 5_000, 'ready mark');
  a.lobby({ type: 'nextDeal' });
  await shown;
  b.terminate();
  await next;
});

test('leaving the table does not count as being ready', async () => {
  const { a, b } = await scoredDeal();
  const gone = a.next(
    (m) => m.t === 'update' && m.room?.seats[1]?.connected === false,
    5_000,
    'Bert offline',
  );
  b.terminate();
  await gone;
  expect(server.rooms.get(a.roomCode)?.match?.deal?.phase.name).toBe('scored');
});
