/** Serves the built client: pages, assets, redirects to the canonical addresses. */
import * as fs from 'node:fs';
import type * as http from 'node:http';
import { basename, extname, join, normalize, resolve, sep } from 'node:path';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

/**
 * Pages with pre-rendered HTML (client/scripts/prerender-seo.mjs) → directory in
 * the client build. If one is missing, the plain SPA shell is served instead.
 */
const PRERENDERED_PAGES = new Map([
  ['/', 'home'],
  ['/saannot', 'saannot'],
  ['/opettele', 'opettele'],
  ['/en', 'en'],
  ['/en/rules', 'en/rules'],
]);

/**
 * Served as /sw.js on alias hosts. Browsers that installed the app there run it
 * from a service-worker cache and would never see the redirect; this worker
 * replaces the old one and removes itself, so their next page load does. It
 * leaves open pages alone — someone may be in the middle of a game.
 */
const RETIRE_SERVICE_WORKER = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.map((key) => caches.delete(key))))
      .then(() => self.registration.unregister()),
  );
});
`;

/**
 * The client-side routes React Router knows how to render (mirror of
 * client/src/App.tsx). A known route falls back to the SPA shell with a 200;
 * an unknown one still serves the shell — so the client shows its NotFound
 * screen — but with a 404 status. If this drifts from App.tsx the only cost is
 * a real route reporting 404 while still rendering; functionality is unaffected.
 */
function isKnownAppRoute(pathname: string): boolean {
  return (
    pathname === '/' ||
    pathname === '/history' ||
    pathname === '/saannot' ||
    pathname === '/rules' ||
    pathname === '/privacy' ||
    pathname === '/profile' ||
    pathname === '/opettele' ||
    pathname === '/en' ||
    pathname === '/en/rules' ||
    pathname === '/learn' ||
    pathname.startsWith('/r/') ||
    pathname.startsWith('/opettele/') ||
    pathname.startsWith('/learn/')
  );
}

/**
 * `Cache-Control` for a static asset. Critical for PWA update propagation: if
 * the origin sends no header, the CDN (Cloudflare) invents `max-age=14400`,
 * which pins a *stale service worker* for 4h so new deploys are never even
 * detected. So we send explicit, correct policies:
 *
 *  - `sw.js` / `registerSW.js` / the app shell / the manifest → `no-cache`
 *    (may be stored, but MUST be revalidated before use). These gate every
 *    update, so they must always reflect the latest deploy.
 *  - content-hashed build output (`/assets/*`, `workbox-<hash>.js`) → cache
 *    forever + `immutable`: the filename changes when the bytes change, so a
 *    given URL is safe to keep indefinitely.
 *  - everything else (icons, logo, favicon) → revalidate daily.
 *
 * (Cloudflare must also be told to honour these — Browser Cache TTL "Respect
 * Existing Headers", and a rule to bypass the edge cache for `/sw.js`.)
 */
function cacheControlFor(filePath: string): string {
  const base = basename(filePath);
  if (
    base === 'sw.js' ||
    base === 'registerSW.js' ||
    base === 'index.html' ||
    base.endsWith('.webmanifest')
  ) {
    return 'no-cache';
  }
  if (filePath.includes(`${sep}assets${sep}`) || /^workbox-[\w-]+\.js$/.test(base)) {
    return 'public, max-age=31536000, immutable';
  }
  return 'public, max-age=86400';
}

/** Host header without its port, lower-cased. */
function requestHost(req: http.IncomingMessage): string {
  return (req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
}

export interface StaticSiteOpts {
  /** Directory of the built client; null = no static serving. */
  staticDir: string | null;
  canonicalOrigin: string | null;
  aliasHosts: ReadonlySet<string>;
}

/** Returns the handler for GET/HEAD requests that no API endpoint claimed. */
export function createStaticSite(opts: StaticSiteOpts) {
  const { staticDir, canonicalOrigin, aliasHosts } = opts;

  function serveStatic(pathname: string, res: http.ServerResponse): void {
    if (!staticDir) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    const dir = resolve(staticDir);
    const safe = normalize(pathname).replace(/^(\.\.(\/|\\|$))+/, '');
    let filePath = join(dir, safe);
    if (!filePath.startsWith(dir)) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    const page = PRERENDERED_PAGES.get(pathname);
    if (page !== undefined) filePath = join(dir, page, 'index.html');
    fs.stat(filePath, (err, st) => {
      if (!err && st.isFile()) {
        streamFile(filePath, res);
        return;
      }
      const indexHtml = join(dir, 'index.html');
      // SPA fallback: root, room links (/r/CODE) and app screens serve index.html
      // with a 200 — these are real routes the React router renders.
      if (isKnownAppRoute(pathname)) {
        streamFile(indexHtml, res);
        return;
      }
      // Any OTHER extension-less path is an app route that doesn't exist: still
      // serve the SPA shell (so the client renders its localized NotFound
      // screen) but with a 404 status, so crawlers and probes see the truth.
      // Missing paths that look like a file (they have an extension) stay a
      // plain 404 — a bad asset URL should not masquerade as the app.
      if (extname(pathname) === '') {
        streamFile(indexHtml, res, 404);
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    });
  }

  function streamFile(filePath: string, res: http.ServerResponse, status = 200): void {
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      res.writeHead(status, {
        'content-type': MIME[extname(filePath)] ?? 'application/octet-stream',
        'cache-control': cacheControlFor(filePath),
      });
      res.end(data);
    });
  }

  return (req: http.IncomingMessage, res: http.ServerResponse, url: URL): void => {
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      // A lone/incomplete percent-escape (e.g. `/%`, `/%zz`, `/foo%`) makes
      // decodeURIComponent throw URIError synchronously here. Left uncaught it
      // takes down the whole process (Node default on uncaughtException), so a
      // single unauthenticated `GET /%` could drop every live room. 400 it.
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('bad request');
      return;
    }
    if (pathname.includes('\0')) {
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('bad request');
      return;
    }
    if (canonicalOrigin !== null && aliasHosts.has(requestHost(req))) {
      if (pathname === '/sw.js') {
        res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-cache' });
        res.end(RETIRE_SERVICE_WORKER);
        return;
      }
      // Pages only: a page still open on the alias keeps loading its assets.
      if (extname(pathname) === '') {
        res.writeHead(301, {
          location: `${canonicalOrigin}${url.pathname}${url.search}`,
          'cache-control': 'public, max-age=3600',
        });
        res.end();
        return;
      }
    }
    const canonicalRedirect =
      pathname === '/rules' || pathname === '/rules/'
        ? '/saannot'
        : pathname === '/learn' || pathname === '/learn/'
          ? '/opettele'
          : pathname.startsWith('/learn/')
            ? // Still percent-encoded: decoded characters can be illegal in a header.
              `/opettele/${url.pathname.split('/').slice(2).join('/')}`
            : pathname === '/saannot/'
              ? '/saannot'
              : pathname === '/opettele/'
                ? '/opettele'
                : pathname === '/en/'
                  ? '/en'
                  : pathname === '/en/rules/'
                    ? '/en/rules'
                    : null;
    if (canonicalRedirect !== null) {
      res.writeHead(308, {
        location: `${canonicalRedirect}${url.search}`,
        'cache-control': 'public, max-age=86400',
      });
      res.end();
      return;
    }
    try {
      serveStatic(pathname, res);
    } catch {
      // Filesystem APIs can reject invalid decoded representations
      // synchronously before their callback is registered.
      if (!res.headersSent) {
        res.writeHead(400, { 'content-type': 'text/plain' });
        res.end('bad request');
      }
    }
  };
}
