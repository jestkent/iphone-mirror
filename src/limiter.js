import { DurableObject } from 'cloudflare:workers';

// Sliding-window request counter, one instance per client IP.
// Memory only: if the object is evicted the window simply resets, which is
// fine for its job (slowing down floods of new rooms from one address).
export class Limiter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.hits = new Map();
  }

  async hit(bucket, limit, windowMs) {
    const now = Date.now();
    const recent = (this.hits.get(bucket) || []).filter((t) => now - t < windowMs);
    if (recent.length >= limit) {
      this.hits.set(bucket, recent);
      return { ok: false, retryAfter: Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000)) };
    }
    recent.push(now);
    this.hits.set(bucket, recent);
    return { ok: true };
  }
}
