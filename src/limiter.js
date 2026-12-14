import { DurableObject } from 'cloudflare:workers';

// Rate limits for one client network (an IPv4 address or an IPv6 /64).
// Sliding windows of timestamps, kept in storage so they survive the
// object being evicted when idle, and deleted once every window has passed.
export class Limiter extends DurableObject {
  async recent(bucket, windowMs, now) {
    const list = (await this.ctx.storage.get(bucket)) || [];
    return list.filter((t) => now - t < windowMs);
  }

  async remember(bucket, list, windowMs) {
    await this.ctx.storage.put(bucket, list);
    const clearAt = Date.now() + windowMs + 1000;
    const current = await this.ctx.storage.getAlarm();
    if (!current || current < clearAt) await this.ctx.storage.setAlarm(clearAt);
  }

  // One request to start a session. Order matters:
  //  1. A network with too many wrong access codes is turned away before
  //     anything else, right code or not, so guessing stops for a while.
  //  2. A wrong code is counted.
  //  3. A right code still counts against the new-sessions limit.
  async admit({ accessOk, fails, rooms }) {
    const now = Date.now();
    const failed = await this.recent('access-fail', fails.windowMs, now);
    if (failed.length >= fails.limit) {
      return { ok: false, reason: 'access_locked', retryAfter: retryAfter(failed, fails.windowMs, now) };
    }
    if (!accessOk) {
      failed.push(now);
      await this.remember('access-fail', failed, fails.windowMs);
      return { ok: false, reason: 'access_denied' };
    }
    const made = await this.recent('rooms', rooms.windowMs, now);
    if (made.length >= rooms.limit) {
      return { ok: false, reason: 'rate_limited', retryAfter: retryAfter(made, rooms.windowMs, now) };
    }
    made.push(now);
    await this.remember('rooms', made, rooms.windowMs);
    return { ok: true };
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

function retryAfter(list, windowMs, now) {
  return Math.max(1, Math.ceil((list[0] + windowMs - now) / 1000));
}
