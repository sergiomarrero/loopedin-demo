// In-memory token-bucket rate limiter for abuse-prone endpoints (OTP request/
// verify). Per-process on purpose: it needs no infrastructure and is the right
// size for a single Render instance. Known limit: with N instances each one
// keeps its own buckets, so the effective ceiling is N× the configured one —
// move to a shared store (Postgres row or Redis) before scaling out.

interface Bucket { tokens: number; updatedAt: number }

export interface Limiter {
  // Try to consume one token for `key`. Returns null when allowed, otherwise
  // the number of seconds until a token is available (for Retry-After).
  take(key: string): number | null;
}

export function tokenBucket(opts: { capacity: number; windowMs: number }): Limiter {
  const { capacity, windowMs } = opts;
  const refillPerMs = capacity / windowMs;
  const buckets = new Map<string, Bucket>();

  // Sweep idle buckets so a scan of random phones can't grow memory forever.
  // A bucket idle for a full window is back at capacity anyway.
  const sweep = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [k, b] of buckets) if (b.updatedAt < cutoff) buckets.delete(k);
  }, Math.min(windowMs, 60_000));
  sweep.unref?.();

  return {
    take(key: string) {
      const now = Date.now();
      const b = buckets.get(key) ?? { tokens: capacity, updatedAt: now };
      b.tokens = Math.min(capacity, b.tokens + (now - b.updatedAt) * refillPerMs);
      b.updatedAt = now;
      if (b.tokens >= 1) {
        b.tokens -= 1;
        buckets.set(key, b);
        return null;
      }
      buckets.set(key, b);
      return Math.max(1, Math.ceil((1 - b.tokens) / refillPerMs / 1000));
    },
  };
}
