/**
 * Error thrown by job handlers or the worker executor with structured metadata.
 */
export class JobExecutionError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ retryable?: boolean, cause?: unknown, response?: Record<string, unknown> | null }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'JobExecutionError';
    this.code = code;
    this.retryable = options.retryable ?? true;
    this.response = options.response ?? null;
  }
}

/**
 * @typedef {Object} HandlerContext
 * @property {string} jobId
 * @property {string} tenantId
 * @property {string} queue
 * @property {string} type
 * @property {number} attempt
 * @property {number} leaseVersion
 * @property {string} workerId
 * @property {AbortSignal} signal
 * @property {import('@flowforge/shared').Logger} logger
 */

/** @typedef {(payload: Record<string, unknown>, ctx: HandlerContext) => Promise<Record<string, unknown>>} JobHandler */

export class HandlerRegistry {
  /** @type {Map<string, JobHandler>} */
  #handlers = new Map();

  /**
   * Register a handler for a job type.
   * @param {string} type
   * @param {JobHandler} handler
   * @returns {this}
   */
  register(type, handler) {
    if (!type || typeof handler !== 'function') {
      throw new Error('HandlerRegistry.register requires a non-empty type and a handler function');
    }
    this.#handlers.set(type, handler);
    return this;
  }

  /**
   * @param {string} type
   * @returns {JobHandler | undefined}
   */
  get(type) {
    return this.#handlers.get(type);
  }

  /**
   * @param {string} type
   * @returns {boolean}
   */
  has(type) {
    return this.#handlers.has(type);
  }

  /** @returns {string[]} */
  types() {
    return [...this.#handlers.keys()];
  }
}
