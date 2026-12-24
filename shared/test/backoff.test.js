import { describe, expect, it } from 'vitest';
import { calculateBackoffDelay } from '@flowforge/shared';

describe('calculateBackoffDelay', () => {
  it('grows exponentially and caps at maxDelayMs when jitter is disabled', () => {
    const opts = { baseDelayMs: 100, maxDelayMs: 500, jitter: false };
    expect(calculateBackoffDelay(1, opts)).toEqual({ delayMs: 100, capMs: 100 });
    expect(calculateBackoffDelay(2, opts)).toEqual({ delayMs: 200, capMs: 200 });
    expect(calculateBackoffDelay(3, opts)).toEqual({ delayMs: 400, capMs: 400 });
    expect(calculateBackoffDelay(4, opts)).toEqual({ delayMs: 500, capMs: 500 });
    expect(calculateBackoffDelay(10, opts)).toEqual({ delayMs: 500, capMs: 500 });
  });

  it('applies full jitter in [0, capMs]', () => {
    expect(calculateBackoffDelay(3, { baseDelayMs: 100, maxDelayMs: 1000, random: () => 0 })).toEqual({
      delayMs: 0,
      capMs: 400,
    });
    expect(calculateBackoffDelay(3, { baseDelayMs: 100, maxDelayMs: 1000, random: () => 0.5 })).toEqual({
      delayMs: 200,
      capMs: 400,
    });
    expect(calculateBackoffDelay(3, { baseDelayMs: 100, maxDelayMs: 1000, random: () => 0.9999 })).toEqual({
      delayMs: 400,
      capMs: 400,
    });
  });
});
