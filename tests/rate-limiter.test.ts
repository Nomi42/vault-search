import { describe, it, expect, afterEach } from 'vitest';
import { RateLimiter } from '../src/core/rate-limiter.js';

describe('RateLimiter', () => {
  let limiter: RateLimiter;

  afterEach(() => {
    limiter?.destroy();
  });

  it('allows requests within RPM', async () => {
    limiter = new RateLimiter({ rpm: 60 });
    const start = Date.now();
    await limiter.acquire(); // should be instant
    expect(Date.now() - start).toBeLessThan(100);
  });

  it('throttles when bucket is empty', async () => {
    limiter = new RateLimiter({ rpm: 60 }); // 1/sec
    // drain bucket
    await limiter.acquire();
    const start = Date.now();
    await limiter.acquire();
    expect(Date.now() - start).toBeGreaterThanOrEqual(900); // ~1 sec
  });

  it('priority requests bypass queue', async () => {
    limiter = new RateLimiter({ rpm: 60 });
    await limiter.acquire(); // drain

    const order: string[] = [];

    // Queue a normal request
    const normal = limiter.acquire().then(() => order.push('normal'));
    // Queue a priority request — should resolve before normal
    const priority = limiter.acquire({ priority: true }).then(() => order.push('priority'));

    await Promise.all([priority, normal]);
    expect(order[0]).toBe('priority');
  });

  it('reports backoff state after 429', () => {
    limiter = new RateLimiter({ rpm: 60 });
    limiter.recordError(429);
    expect(limiter.backoffMs).toBeGreaterThanOrEqual(30000);
    limiter.recordSuccess();
    expect(limiter.backoffMs).toBeLessThan(30000);
  });

  it('doubles backoff on repeated 429s up to ceiling', () => {
    limiter = new RateLimiter({ rpm: 60 });
    limiter.recordError(429); // 30s
    expect(limiter.backoffMs).toBe(30000);
    limiter.recordError(429); // 60s
    expect(limiter.backoffMs).toBe(60000);
    limiter.recordError(429); // 120s
    expect(limiter.backoffMs).toBe(120000);
    limiter.recordError(429); // 240s
    expect(limiter.backoffMs).toBe(240000);
    limiter.recordError(429); // 300s (ceiling)
    expect(limiter.backoffMs).toBe(300000);
    limiter.recordError(429); // still 300s
    expect(limiter.backoffMs).toBe(300000);
  });

  it('ignores non-429 errors for backoff', () => {
    limiter = new RateLimiter({ rpm: 60 });
    limiter.recordError(500);
    expect(limiter.backoffMs).toBe(0);
  });

  it('resets backoff to 0 when halved below initial', () => {
    limiter = new RateLimiter({ rpm: 60 });
    limiter.recordError(429); // 30s
    limiter.recordSuccess(); // 30/2 = 15 < 30 → 0
    expect(limiter.backoffMs).toBe(0);
  });
});
