/** Small helpers shared by the HTTP endpoints. */
import type * as http from 'node:http';

export type RateBuckets = Map<string, { count: number; resetAt: number }>;

/**
 * Fixed-window per-key limiter shared by the lightweight HTTP probes. Returns
 * true when `key` has exceeded `max` hits in the current `windowMs`. Expired
 * buckets are evicted lazily (only once the map grows past a threshold) so it
 * can't leak memory under IP churn while staying allocation-free on the hot path.
 */
export function fixedWindowLimited(
  buckets: RateBuckets,
  key: string,
  now: number,
  windowMs: number,
  max: number,
): boolean {
  const bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    if (buckets.size > 5000) {
      for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
    }
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }
  bucket.count += 1;
  return bucket.count > max;
}

export function sendHttpJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** Baseline browser hardening for every HTTP response (static and JSON). */
export function setHttpSecurityHeaders(res: http.ServerResponse): void {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
  res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=()');
  // Google Identity Services uses a popup; this preserves opener isolation
  // without breaking that explicitly supported login flow.
  res.setHeader('cross-origin-opener-policy', 'same-origin-allow-popups');
  // Dynamic room/auth responses must never be cached by a browser or proxy.
  // streamFile overrides this with the asset-specific policy below.
  res.setHeader('cache-control', 'no-store');
}

/** Read a size-capped JSON request body (POST endpoints only). */
export function readJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolvePromise, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolvePromise(text.length > 0 ? JSON.parse(text) : {});
      } catch {
        reject(new Error('bad json'));
      }
    });
    req.on('error', reject);
  });
}

export function bearerToken(req: http.IncomingMessage): string | null {
  const h = req.headers.authorization;
  if (typeof h !== 'string') return null;
  const m = /^Bearer (.+)$/.exec(h);
  return m ? (m[1] ?? null) : null;
}

/** The request target as a URL, or null when it isn't one (`//` makes `URL` throw). */
export function parseRequestUrl(req: http.IncomingMessage): URL | null {
  try {
    return new URL(req.url ?? '/', 'http://localhost');
  } catch {
    return null;
  }
}
