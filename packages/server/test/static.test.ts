/**
 * Static serving: the crawler-facing assets (robots.txt, sitemap.xml,
 * og-image.png), their MIME types, and the SPA fallback for room links. Uses a
 * throwaway staticDir so the test doesn't depend on a built client.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createServer, type HpServer } from '../src/index.js';

let server: HpServer;
let port: number;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hp-static-'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Huutopussi</title>');
  writeFileSync(
    join(dir, 'robots.txt'),
    'User-agent: *\nDisallow: /r/\n\nSitemap: https://huutopussi.online/sitemap.xml\n',
  );
  writeFileSync(join(dir, 'sitemap.xml'), '<?xml version="1.0"?><urlset></urlset>');
  mkdirSync(join(dir, 'saannot'));
  writeFileSync(
    join(dir, 'saannot', 'index.html'),
    '<!doctype html><title>Huutopussin säännöt</title><h1>Huutopussin säännöt</h1>',
  );
  mkdirSync(join(dir, 'opettele'));
  writeFileSync(
    join(dir, 'opettele', 'index.html'),
    '<!doctype html><title>Opettele Huutopussi</title><h1>Opettele Huutopussia</h1>',
  );
  writeFileSync(join(dir, 'og-image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(dir, 'sw.js'), '/* service worker */');
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'assets', 'index-abc123.js'), 'console.log(1)');
  mkdirSync(join(dir, 'home'));
  writeFileSync(
    join(dir, 'home', 'index.html'),
    '<!doctype html><title>Huutopussi</title><h1>Huutopussi</h1>',
  );
  mkdirSync(join(dir, 'en', 'rules'), { recursive: true });
  writeFileSync(join(dir, 'en', 'index.html'), '<!doctype html><h1>English home</h1>');
  writeFileSync(join(dir, 'en', 'rules', 'index.html'), '<!doctype html><h1>English rules</h1>');
  server = createServer({
    port: 0,
    dbPath: ':memory:',
    heartbeatMs: null,
    staticDir: dir,
    canonicalOrigin: 'https://huutopussi.online',
    aliasHosts: ['www.huutopussi.online'],
  });
  port = await server.listen();
});

afterAll(async () => {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

test('robots.txt is served as text/plain and points at the sitemap', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/robots.txt`);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/plain');
  const body = await res.text();
  expect(body).toContain('Sitemap: https://huutopussi.online/sitemap.xml');
  expect(body).toContain('Disallow: /r/');
});

test('sitemap.xml is served with an XML content-type', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/sitemap.xml`);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('application/xml');
  expect(await res.text()).toContain('<urlset');
});

test('the og-image is served as image/png', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/og-image.png`);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('image/png');
});

test('/ serves the SPA shell as HTML', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/`);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/html');
  expect(await res.text()).toContain('<title>Huutopussi</title>');
});

test('HTTP responses carry browser hardening headers and live APIs are not cached', async () => {
  const page = await fetch(`http://127.0.0.1:${port}/`);
  expect(page.headers.get('x-content-type-options')).toBe('nosniff');
  expect(page.headers.get('x-frame-options')).toBe('DENY');
  expect(page.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
  expect(page.headers.get('permissions-policy')).toContain('camera=()');
  expect(page.headers.get('cross-origin-opener-policy')).toBe('same-origin-allow-popups');

  const live = await fetch(`http://127.0.0.1:${port}/api/matchmaking`);
  expect(live.headers.get('cache-control')).toBe('no-store');
});

test('a room deep-link falls back to the SPA shell (crawlable, no 404)', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/r/ABCDE`);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/html');
});

test('search landing pages serve their own pre-rendered HTML', async () => {
  const rules = await fetch(`http://127.0.0.1:${port}/saannot`);
  expect(rules.status).toBe(200);
  expect(await rules.text()).toContain('<h1>Huutopussin säännöt</h1>');

  const learn = await fetch(`http://127.0.0.1:${port}/opettele`);
  expect(learn.status).toBe(200);
  expect(await learn.text()).toContain('<h1>Opettele Huutopussia</h1>');

  for (const [path, heading] of [
    ['/', 'Huutopussi'],
    ['/en', 'English home'],
    ['/en/rules', 'English rules'],
  ]) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`);
    expect(res.status, path).toBe(200);
    expect(await res.text(), path).toContain(`<h1>${heading}</h1>`);
  }
});

test('room links get the bare shell, not the pre-rendered home page', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/r/AB2CD`);
  expect(await res.text()).not.toContain('<h1>');
});

/** fetch() won't send a custom Host header. */
function getAs(
  host: string,
  path: string,
): Promise<{ status: number; location?: string; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path, headers: { host } }, (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            ...(res.headers.location ? { location: res.headers.location } : {}),
            body,
          }),
        );
      })
      .on('error', reject);
  });
}

test('pages on an alias host redirect to the one public address', async () => {
  const www = 'www.huutopussi.online';
  expect(await getAs(www, '/saannot?x=1')).toMatchObject({
    status: 301,
    location: 'https://huutopussi.online/saannot?x=1',
  });
  // The redirect target is fixed; a path can't point it at another site.
  expect((await getAs(www, '//evil.example/')).location ?? '').toMatch(
    /^https:\/\/huutopussi\.online\/|^$/,
  );
  // Health checks and the assets of pages that are still open keep working.
  expect((await getAs(www, '/healthz')).status).toBe(200);
  expect((await getAs(www, '/assets/index-abc123.js')).status).toBe(200);
  // An installed copy is retired, or its cached pages would never redirect.
  expect((await getAs(www, '/sw.js')).body).toContain('unregister');
  expect((await getAs('huutopussi.online', '/sw.js')).body).toBe('/* service worker */');
  expect((await getAs('huutopussi.online', '/')).status).toBe(200);
});

test('legacy and trailing-slash SEO routes redirect to their canonical URLs', async () => {
  for (const [path, location] of [
    ['/rules', '/saannot'],
    ['/rules/', '/saannot'],
    ['/learn', '/opettele'],
    ['/learn/tutorial', '/opettele/tutorial'],
    ['/saannot/', '/saannot'],
    ['/opettele/', '/opettele'],
    ['/en/', '/en'],
    ['/en/rules/', '/en/rules'],
  ]) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { redirect: 'manual' });
    expect(res.status, path).toBe(308);
    expect(res.headers.get('location'), path).toBe(location);
  }
});

test('other app-screen deep-links fall back to the SPA shell', async () => {
  for (const path of ['/privacy', '/profile', '/history', '/opettele/tutorial']) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`);
    expect(res.status, path).toBe(200);
    expect(res.headers.get('content-type'), path).toContain('text/html');
  }
});

test('an unknown asset is a 404', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/nope.js`);
  expect(res.status).toBe(404);
});

test('an unknown app route serves the SPA shell with a 404 status (client 404 page)', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/does-not-exist`);
  expect(res.status).toBe(404);
  expect(res.headers.get('content-type')).toContain('text/html');
  expect(await res.text()).toContain('<title>Huutopussi</title>');
});

test('/stats reports aggregate activity counts as JSON', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/stats`);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('application/json');
  const body = (await res.json()) as Record<string, unknown>;
  expect(body).toMatchObject({
    gamesToday: 0,
    uniquePlayersToday: 0,
    registeredPlayersToday: 0,
    guestPlayersToday: 0,
    registeredUsersTotal: 0,
    timezone: 'Europe/Helsinki',
  });
  expect(typeof body.generatedAt).toBe('number');
  expect(typeof body.since).toBe('number');
  // Local midnight is at or before now, and within the last 24h + DST slack.
  expect(body.since as number).toBeLessThanOrEqual(body.generatedAt as number);
  expect((body.generatedAt as number) - (body.since as number)).toBeLessThan(25 * 60 * 60 * 1000);
});

// A fresh server per test → the per-IP /stats bucket starts empty, so these
// don't interfere with each other or the shared-server test above.
test('/stats is strictly rate-limited (429 past the per-minute cap)', async () => {
  const s = createServer({ port: 0, dbPath: ':memory:', heartbeatMs: null, staticDir: dir });
  const p = await s.listen();
  try {
    const codes: number[] = [];
    for (let i = 0; i < 9; i++) codes.push((await fetch(`http://127.0.0.1:${p}/stats`)).status);
    // The cap is 6/min; the first six pass, everything after is refused.
    expect(codes).toEqual([200, 200, 200, 200, 200, 200, 429, 429, 429]);
    const refused = await fetch(`http://127.0.0.1:${p}/stats`);
    expect(await refused.json()).toEqual({ error: 'rate_limited' });
  } finally {
    await s.close();
  }
});

test('/stats is cached: repeat reads return the same snapshot (no recompute)', async () => {
  const s = createServer({ port: 0, dbPath: ':memory:', heartbeatMs: null, staticDir: dir });
  const p = await s.listen();
  try {
    const first = (await (await fetch(`http://127.0.0.1:${p}/stats`)).json()) as {
      generatedAt: number;
    };
    const second = (await (await fetch(`http://127.0.0.1:${p}/stats`)).json()) as {
      generatedAt: number;
    };
    // Same generatedAt ⇒ the second read came from the 1h cache, not a re-run.
    expect(second.generatedAt).toBe(first.generatedAt);
  } finally {
    await s.close();
  }
});

// Cache-Control drives PWA update propagation: sw.js and the shell must always
// revalidate (else the CDN pins a stale service worker), while content-hashed
// build output is safe to cache forever.
test('sw.js is served no-cache so new deploys are always detected', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/sw.js`);
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('no-cache');
});

test('the SPA shell is served no-cache (both / and the fallback)', async () => {
  const root = await fetch(`http://127.0.0.1:${port}/`);
  expect(root.headers.get('cache-control')).toBe('no-cache');
  const deep = await fetch(`http://127.0.0.1:${port}/r/ABCDE`);
  expect(deep.headers.get('cache-control')).toBe('no-cache');
});

test('content-hashed /assets/* are cached forever and immutable', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/assets/index-abc123.js`);
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
});

test('other static files revalidate daily', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/og-image.png`);
  expect(res.headers.get('cache-control')).toBe('public, max-age=86400');
});

/** Sends a raw request line: fetch would normalise these targets away. */
function rawRequest(target: string, headers = ''): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = netConnect(port, '127.0.0.1', () => {
      sock.write(`GET ${target} HTTP/1.1\r\nHost: x\r\n${headers || 'Connection: close\r\n'}\r\n`);
    });
    let out = '';
    sock.on('data', (d) => {
      out += String(d);
    });
    sock.on('close', () => resolve(out));
    sock.on('error', reject);
  });
}

test('malformed request targets never take the server down', async () => {
  expect(await rawRequest('//')).toMatch(/^HTTP\/1\.1 400/);
  await rawRequest('//', 'Connection: Upgrade\r\nUpgrade: websocket\r\n');
  for (const path of ['%E2%82%AC', '%0a', '%0d%0aX-Evil:1']) {
    const reply = await rawRequest(`/learn/${path}`);
    expect(reply, path).toMatch(/^HTTP\/1\.1 308/);
    expect(reply, path).toContain(`location: /opettele/${path}\r\n`);
  }
  expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
});
