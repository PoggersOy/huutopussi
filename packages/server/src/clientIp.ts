/**
 * The address a request really comes from — the key of every per-IP limit.
 *
 * Production sits behind TWO proxies: player → Cloudflare → Fly → us. Fly sets
 * `fly-client-ip` to whoever connected to IT, i.e. a Cloudflare edge shared by
 * many players; keying limits on that made unrelated players share one quota.
 * Cloudflare names the player in `cf-connecting-ip`, but anyone can send that
 * header straight to the *.fly.dev hostname, so it is believed only when the
 * peer Fly saw is a Cloudflare address.
 */
import type { IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';

/** https://www.cloudflare.com/ips/ (checked 2026-12-27; changes very rarely). */
const CLOUDFLARE_RANGES = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
];

const cloudflare = new BlockList();
for (const range of CLOUDFLARE_RANGES) {
  const [net = '', bits] = range.split('/');
  cloudflare.addSubnet(net, Number(bits), isIP(net) === 6 ? 'ipv6' : 'ipv4');
}

function isCloudflare(ip: string): boolean {
  const family = isIP(ip);
  return family !== 0 && cloudflare.check(ip, family === 6 ? 'ipv6' : 'ipv4');
}

/**
 * One key per subscriber. An IPv6 customer gets at least a whole /64, so a full
 * address would let anyone dodge the limits by hopping within their own network;
 * IPv4-mapped addresses (`::ffff:a.b.c.d`) collapse to the plain IPv4 form.
 */
function limitKey(ip: string): string {
  const bare = ip.split('%')[0] ?? ip; // drop a link-local zone id
  if (isIP(bare) !== 6) return ip;
  // The URL parser yields the canonical form: lowercase hex, no dotted quad.
  const [head = '', tail] = new URL(`http://[${bare}]/`).hostname.slice(1, -1).split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  const groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  if (groups.slice(0, 5).every((g) => g === '0') && groups[5] === 'ffff') {
    return groups
      .slice(6)
      .map((g) => Number.parseInt(g, 16))
      .flatMap((n) => [n >> 8, n & 255])
      .join('.');
  }
  return `${groups.slice(0, 4).join(':')}::/64`;
}

/** Best-effort client key. Used only for rate limits and quotas, never stored. */
export function clientIp(req: Pick<IncomingMessage, 'headers' | 'socket'>): string {
  return limitKey(rawClientIp(req));
}

function rawClientIp(req: Pick<IncomingMessage, 'headers' | 'socket'>): string {
  const fly = req.headers['fly-client-ip'];
  if (typeof fly === 'string' && fly.length > 0) {
    const player = req.headers['cf-connecting-ip'];
    if (typeof player === 'string' && isIP(player) !== 0 && isCloudflare(fly)) return player;
    return fly;
  }
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.length > 0) return xff.split(',')[0]?.trim() ?? 'unknown';
  return req.socket.remoteAddress ?? 'unknown';
}
