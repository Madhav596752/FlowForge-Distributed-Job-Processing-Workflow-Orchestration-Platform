/** @typedef {import('./logger.js').Logger} Logger */
/** @typedef {'clean' | 'hook_failed' | 'timed_out'} ShutdownResult */

/**
 * Graceful shutdown coordinator.
 *
 * Analogy: closing a restaurant at night. Lock the front door first (stop taking new orders),
 * let the chefs finish the dishes on the stove, THEN switch off the gas and lights.
 * Hooks therefore run in REVERSE registration order (LIFO): the thing opened last
 * (HTTP server / worker loop) is closed first, the thing opened first (DB pool) is closed last.
 */
export class ShutdownManager {
  /** @type {Array<{ name: string, fn: () => Promise<void> | void }>} */
  #hooks = [];
  /** @type {Promise<ShutdownResult> | null} */
  #inFlight = null;
  /** @type {Logger} */
  #logger;
  /** @type {number} */
  #timeoutMs;

  /**
   * @param {Logger} logger
   * @param {number} timeoutMs
   */
  constructor(logger, timeoutMs) {
    this.#logger = logger;
    this.#timeoutMs = timeoutMs;
  }

  /**
   * Register a cleanup hook to run during shutdown.
   * @param {string} name
   * @param {() => Promise<void> | void} fn
   */
  register(name, fn) {
    this.#hooks.push({ name, fn });
  }

  /** @returns {boolean} */
  get isShuttingDown() {
    return this.#inFlight !== null;
  }

  /**
   * Idempotent: calling it twice (e.g. SIGTERM then SIGINT) returns the same promise.
   * @param {string} reason
   * @returns {Promise<ShutdownResult>}
   */
  shutdown(reason) {
    this.#inFlight ??= this.#run(reason);
    return this.#inFlight;
  }

  /**
   * @param {string} reason
   * @returns {Promise<ShutdownResult>}
   */
  async #run(reason) {
    this.#logger.info({ reason, timeoutMs: this.#timeoutMs }, 'graceful shutdown started');

    let hookFailed = false;
    const runHooks = async () => {
      for (const hook of [...this.#hooks].reverse()) {
        const startedAt = performance.now();
        try {
          await hook.fn();
          this.#logger.info(
            { hook: hook.name, durationMs: Math.round(performance.now() - startedAt) },
            'shutdown hook finished',
          );
        } catch (err) {
          // Keep going: one broken hook must not prevent closing the DB pool.
          hookFailed = true;
          this.#logger.error({ err, hook: hook.name }, 'shutdown hook failed');
        }
      }
    };

    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve('timed_out'), this.#timeoutMs);
    });

    const outcome = await Promise.race([runHooks().then(() => 'done'), timeout]);
    clearTimeout(timer);

    if (outcome === 'timed_out') {
      this.#logger.error({ timeoutMs: this.#timeoutMs }, 'graceful shutdown timed out');
      return 'timed_out';
    }
    const result = hookFailed ? 'hook_failed' : 'clean';
    this.#logger.info({ result }, 'graceful shutdown finished');
    return result;
  }

  /**
   * Wire OS signals + fatal errors to shutdown. A second Ctrl+C forces immediate exit.
   * `exit` is injectable so tests never kill the test runner.
   * @param {(code: number) => void} [exit]
   */
  installProcessHandlers(exit = (code) => process.exit(code)) {
    let signalCount = 0;
    /** @param {NodeJS.Signals} signal */
    const onSignal = (signal) => {
      signalCount += 1;
      if (signalCount > 1) {
        this.#logger.warn({ signal }, 'second signal received, forcing exit');
        exit(1);
        return;
      }
      void this.shutdown(signal).then((result) => exit(result === 'clean' ? 0 : 1));
    };
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);

    /**
     * @param {unknown} err
     * @param {string} kind
     */
    const onFatal = (err, kind) => {
      this.#logger.fatal({ err, kind }, 'fatal error, shutting down');
      void this.shutdown(kind).then(() => exit(1));
    };
    process.on('uncaughtException', (err) => onFatal(err, 'uncaughtException'));
    process.on('unhandledRejection', (reason) => onFatal(reason, 'unhandledRejection'));
  }
}
