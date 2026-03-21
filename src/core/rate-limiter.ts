/**
 * Token-bucket rate limiter with adaptive backoff for 429 responses.
 *
 * - Bucket capacity = RPM / 60 (tokens), refill = 1 token every 60/RPM seconds
 * - Priority queue: `acquire({ priority: true })` jumps ahead of normal requests
 * - Adaptive backoff: 30s initial on 429, 2x multiply, ceiling 5min, halve on success
 */

export interface RateLimiterOptions {
  rpm: number;
}

export interface AcquireOptions {
  priority?: boolean;
}

interface Waiter {
  resolve: () => void;
  priority: boolean;
}

export class RateLimiter {
  private readonly capacity: number;
  private readonly refillIntervalMs: number;
  private tokens: number;
  private lastRefill: number;
  private queue: Waiter[] = [];
  private _backoffMs = 0;
  private refillTimer: ReturnType<typeof setInterval> | null = null;

  private static readonly BACKOFF_INITIAL = 30_000;
  private static readonly BACKOFF_CEILING = 300_000; // 5 min
  private static readonly BACKOFF_MULTIPLIER = 2;

  constructor(opts: RateLimiterOptions) {
    this.capacity = Math.max(1, Math.floor(opts.rpm / 60));
    this.refillIntervalMs = (60 / opts.rpm) * 1000;
    this.tokens = this.capacity; // start full
    this.lastRefill = Date.now();

    // Refill tokens on an interval
    this.refillTimer = setInterval(() => this.refill(), this.refillIntervalMs);
    // Don't keep the process alive just for this timer
    if (this.refillTimer && typeof this.refillTimer === 'object' && 'unref' in this.refillTimer) {
      this.refillTimer.unref();
    }
  }

  /** Acquire a token, waiting if the bucket is empty. */
  async acquire(opts?: AcquireOptions): Promise<void> {
    // If in backoff, wait it out first
    if (this._backoffMs > 0) {
      await this.sleep(this._backoffMs);
    }

    this.refill();

    if (this.tokens >= 1) {
      this.tokens -= 1;
      return;
    }

    // No tokens available — enqueue and wait
    return new Promise<void>((resolve) => {
      const waiter: Waiter = { resolve, priority: opts?.priority ?? false };

      if (waiter.priority) {
        // Insert at front (after any other priority waiters)
        let insertIdx = 0;
        while (insertIdx < this.queue.length && this.queue[insertIdx]!.priority) {
          insertIdx++;
        }
        this.queue.splice(insertIdx, 0, waiter);
      } else {
        this.queue.push(waiter);
      }
    });
  }

  /** Record an HTTP error. Triggers/increases backoff on 429. */
  recordError(statusCode: number): void {
    if (statusCode === 429) {
      this._backoffMs =
        this._backoffMs === 0
          ? RateLimiter.BACKOFF_INITIAL
          : Math.min(this._backoffMs * RateLimiter.BACKOFF_MULTIPLIER, RateLimiter.BACKOFF_CEILING);
    }
  }

  /** Record a successful request. Halves backoff (resets if below initial). */
  recordSuccess(): void {
    if (this._backoffMs > 0) {
      this._backoffMs = Math.floor(this._backoffMs / 2);
      if (this._backoffMs < RateLimiter.BACKOFF_INITIAL) {
        this._backoffMs = 0;
      }
    }
  }

  /** Current backoff delay in ms. */
  get backoffMs(): number {
    return this._backoffMs;
  }

  /** Stop the refill timer (for clean shutdown / tests). */
  destroy(): void {
    if (this.refillTimer) {
      clearInterval(this.refillTimer);
      this.refillTimer = null;
    }
  }

  // --- internals ---

  private refill(): void {
    const now = Date.now();
    const elapsed = now - this.lastRefill;
    const newTokens = Math.floor(elapsed / this.refillIntervalMs);
    if (newTokens > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + newTokens);
      this.lastRefill += newTokens * this.refillIntervalMs;
      this.drain();
    }
  }

  /** Release queued waiters if tokens are available. */
  private drain(): void {
    while (this.tokens >= 1 && this.queue.length > 0) {
      this.tokens -= 1;
      const waiter = this.queue.shift()!;
      waiter.resolve();
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

// ── Singleton ────────────────────────────────────────────

let instance: RateLimiter | null = null;

export function initRateLimiter(rpm: number): void {
  if (instance) instance.destroy();
  instance = new RateLimiter({ rpm: rpm || Infinity });
}

export function getRateLimiter(): RateLimiter | null {
  return instance;
}
