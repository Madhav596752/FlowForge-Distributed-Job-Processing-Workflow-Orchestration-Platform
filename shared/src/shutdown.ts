import type { Logger } from './logger.js';

export type ShutdownResult = 'clean' | 'hook_failed' | 'timed_out';

interface ShutdownHook {
  name: string;
  fn: () => Promise<void> | void;
}

/**
 * Graceful shutdown coordinator.
 *
 * Analogy: closing a restaurant at night. Lock the front door first (stop taking new orders),
 * let the chefs finish the dishes on the stove, THEN switch off the gas and lights.
 * Hooks therefore run in REVERSE registration order (LIFO): the thing opened last
 * (HTTP server / worker loop) is closed first, the thing opened first (DB pool) is closed last.
 */
export class ShutdownManager {
  private readonly hooks: ShutdownHook[] = [];
  private inFlight: Promise<ShutdownResult> | null = null;

  constructor(
    private readonly logger: Logger,
    private readonly timeoutMs: number,
  ) {}

  register(name: string, fn: () => Promise<void> | void): void {
    this.hooks.push({ name, fn });
  }

  get isShuttingDown(): boolean {
    return this.inFlight !== null;
  }

  /** Idempotent: calling it twice (e.g. SIGTERM then SIGINT) returns the same promise. */
  shutdown(reason: string): Promise<ShutdownResult> {
    this.inFlight ??= this.run(reason);
    return this.inFlight;
  }

  private async run(reason: string): Promise<ShutdownResult> {
    this.logger.info({ reason, timeoutMs: this.timeoutMs }, 'graceful shutdown started');

    let hookFailed = false;
    const runHooks = async (): Promise<void> => {
      for (const hook of [...this.hooks].reverse()) {
        const startedAt = performance.now();
        try {
          await hook.fn();
          this.logger.info(
            { hook: hook.name, durationMs: Math.round(performance.now() - startedAt) },
            'shutdown hook finished',
          );
        } catch (err) {
          // Keep going: one broken hook must not prevent closing the DB pool.
          hookFailed = true;
          this.logger.error({ err, hook: hook.name }, 'shutdown hook failed');
        }
      }
    };

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timed_out'>((resolve) => {
      timer = setTimeout(() => resolve('timed_out'), this.timeoutMs);
    });

    const outcome = await Promise.race([runHooks().then(() => 'done' as const), timeout]);
    clearTimeout(timer);

    if (outcome === 'timed_out') {
      this.logger.error({ timeoutMs: this.timeoutMs }, 'graceful shutdown timed out');
      return 'timed_out';
    }
    const result: ShutdownResult = hookFailed ? 'hook_failed' : 'clean';
    this.logger.info({ result }, 'graceful shutdown finished');
    return result;
  }

  /**
   * Wire OS signals + fatal errors to shutdown. A second Ctrl+C forces immediate exit.
   * `exit` is injectable so tests never kill the test runner.
   */
  installProcessHandlers(exit: (code: number) => void = (code) => process.exit(code)): void {
    let signalCount = 0;
    const onSignal = (signal: NodeJS.Signals): void => {
      signalCount += 1;
      if (signalCount > 1) {
        this.logger.warn({ signal }, 'second signal received, forcing exit');
        exit(1);
        return;
      }
      void this.shutdown(signal).then((result) => exit(result === 'clean' ? 0 : 1));
    };
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);

    const onFatal = (err: unknown, kind: string): void => {
      this.logger.fatal({ err, kind }, 'fatal error, shutting down');
      void this.shutdown(kind).then(() => exit(1));
    };
    process.on('uncaughtException', (err) => onFatal(err, 'uncaughtException'));
    process.on('unhandledRejection', (reason) => onFatal(reason, 'unhandledRejection'));
  }
}
