/** Per-IP limits must key on the player, not on the proxy in front of them. */
import type { IncomingMessage } from 'node:http';
import { expect, test } from 'vitest';
import { clientIp } from '../src/clientIp.js';
import { createServer } from '../src/index.js';
import { TestClient } from './helpers.js';

const ip = (headers: Record<string, string>): string =>
  clientIp({ headers, socket: { remoteAddress: '10.0.0.1' } } as unknown as IncomingMessage);

test('resolves the player behind Cloudflare, over IPv4 and IPv6', () => {
  const player = { 'cf-connecting-ip': '198.51.100.7' };
  expect(ip({ 'fly-client-ip': '172.68.1.2', ...player })).toBe('198.51.100.7');
  expect(ip({ 'fly-client-ip': '2400:cb00:12::1', ...player })).toBe('198.51.100.7');
});

test('ignores a cf-connecting-ip that did not come through Cloudflare', () => {
  expect(ip({ 'fly-client-ip': '203.0.113.9', 'cf-connecting-ip': '1.2.3.4' })).toBe('203.0.113.9');
  expect(ip({ 'cf-connecting-ip': '1.2.3.4' })).toBe('10.0.0.1');
  expect(ip({ 'fly-client-ip': '172.68.1.2', 'cf-connecting-ip': 'junk' })).toBe('172.68.1.2');
});

test('IPv6 addresses in one /64 share a key; mapped IPv4 is plain IPv4', () => {
  const via = (player: string) => ip({ 'fly-client-ip': '172.68.1.2', 'cf-connecting-ip': player });
  expect(via('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
  expect(via('2001:DB8:1:2:ffff:eeee:dddd:cccc')).toBe('2001:db8:1:2::/64');
  expect(via('2001:db8:1:3::1')).not.toBe(via('2001:db8:1:2::1'));
  expect(via('::ffff:198.51.100.7')).toBe('198.51.100.7');
  // The same holds without Cloudflare, and for the bare socket address.
  expect(ip({ 'fly-client-ip': '2001:db8::5' })).toBe('2001:db8:0:0::/64');
  expect(clientIp({ headers: {}, socket: { remoteAddress: '::1' } } as never)).toBe('0:0:0:0::/64');
});

test('two players behind one Cloudflare edge have separate room quotas', async () => {
  const server = createServer({
    port: 0,
    dbPath: ':memory:',
    heartbeatMs: null,
    maxRoomsPerIp: 1,
  });
  const port = await server.listen();
  try {
    for (const player of ['198.51.100.7', '198.51.100.8']) {
      const c = await TestClient.connect(port, {
        'fly-client-ip': '172.68.1.2',
        'cf-connecting-ip': player,
      });
      expect((await c.hello({ nickname: player })).t).toBe('welcome');
    }
  } finally {
    await server.close();
  }
});
