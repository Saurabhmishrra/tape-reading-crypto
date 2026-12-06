const STEP_MS = 1000;
const CAP_MS = 60_000;
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 6;

/**
 * Spacing for REST book snapshots: 1, 2, 4 ... 60 s between attempts, reset after 60 s of a stable link,
 * and never more than six requests in any 60 s. Both outcomes call for the next wait: a snapshot that
 * succeeds but then fails to bridge (a gap) must not be refetched at full speed either.
 */
export class SnapshotBackoff {
  private level = 0;
  private allowedAt = 0;
  private lastOk: number | null = null;
  private ends: number[] = [];

  /** Milliseconds until the next request is allowed (0 when it is allowed now). */
  next(now: number) {
    let at = this.allowedAt;
    const recent = this.ends.filter(t => t > now - WINDOW_MS);
    if (recent.length >= MAX_PER_WINDOW) at = Math.max(at, recent[recent.length - MAX_PER_WINDOW]! + WINDOW_MS);
    return Math.max(0, at - now);
  }

  /** A steady-poll success: counts toward the per-minute cap but never lengthens the wait. */
  settle(now: number) {
    this.ends = this.ends.filter(t => t > now - WINDOW_MS);
    this.ends.push(now);
    this.level = 0;
    this.allowedAt = now;
  }

  fail(now: number) { this.finish(now, false); }
  ok(now: number) { this.finish(now, true); }

  private finish(now: number, ok: boolean) {
    // A full minute since the last good snapshot means the link was stable: start the sequence again.
    if (this.lastOk !== null && now - this.lastOk >= CAP_MS) this.level = 0;
    if (ok) this.lastOk = now;
    this.ends = this.ends.filter(t => t > now - WINDOW_MS);
    this.ends.push(now);
    this.allowedAt = now + Math.min(CAP_MS, STEP_MS * 2 ** this.level);
    this.level++;
  }
}

/** A poll that runs every `steadyMs` while healthy and backs off like a snapshot retry after failures. */
export class SteadyPoll {
  private backoff = new SnapshotBackoff();
  private steadyAt = 0;
  constructor(private steadyMs: number) {}
  due(now: number) { return now >= this.steadyAt && this.backoff.next(now) === 0; }
  ok(now: number) { this.backoff.settle(now); this.steadyAt = now + this.steadyMs; }
  fail(now: number) { this.backoff.fail(now); this.steadyAt = 0; }
  wait(now: number) { return Math.max(this.steadyAt - now, this.backoff.next(now)); }
}

/**
 * Gap-triggered resubscribes (R23). A sequence gap on a websocket-snapshot venue clears the book and reconnects
 * to ask for a new snapshot, which is a snapshot request: spaced 1, 2, 4 ... 60 s, at most six a minute, and
 * restarting at 1 s after a stable minute. Requests that arrive while one is waiting merge into it.
 */
export class GapReconnect {
  private backoff = new SnapshotBackoff();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(private fire: () => void) {}

  request() {
    if (this.closed || this.timer !== undefined) return;
    const wait = this.backoff.next(Date.now());
    if (wait > 0) this.timer = setTimeout(() => { this.timer = undefined; this.go(); }, wait);
    else this.go();
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private go() {
    if (this.closed) return;
    this.backoff.ok(Date.now());
    this.fire();
  }
}
