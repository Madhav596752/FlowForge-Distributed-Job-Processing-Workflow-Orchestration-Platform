import type { DbPool } from './db/pool.js';
import type { Redis } from './redis.js';

export type DependencyStatus = 'up' | 'down';

export interface ReadinessReport {
  ready: boolean;
  checks: Record<string, { status: DependencyStatus; latencyMs: number; error?: string }>;
}

export type DependencyCheck = () => Promise<void>;

async function withTimeout(check: DependencyCheck, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      check(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run all dependency checks in parallel, each with its own timeout.
 * A hung dependency must make /ready answer "not ready" quickly, not hang the probe.
 */
export async function checkReadiness(
  checks: Record<string, DependencyCheck>,
  timeoutMs = 2_000,
): Promise<ReadinessReport> {
  const entries = await Promise.all(
    Object.entries(checks).map(async ([name, check]) => {
      const startedAt = performance.now();
      try {
        await withTimeout(check, timeoutMs);
        return [name, { status: 'up' as const, latencyMs: Math.round(performance.now() - startedAt) }] as const;
      } catch (err) {
        return [
          name,
          {
            status: 'down' as const,
            latencyMs: Math.round(performance.now() - startedAt),
            error: err instanceof Error ? err.message : String(err),
          },
        ] as const;
      }
    }),
  );
  const result = Object.fromEntries(entries) as ReadinessReport['checks'];
  return { ready: Object.values(result).every((c) => c.status === 'up'), checks: result };
}

export function postgresCheck(db: DbPool): DependencyCheck {
  return async () => {
    await db.query('SELECT 1');
  };
}

export function redisCheck(redis: Redis): DependencyCheck {
  return async () => {
    const reply: string = await redis.ping();
    if (reply !== 'PONG') throw new Error(`unexpected PING reply: ${reply}`);
  };
}
