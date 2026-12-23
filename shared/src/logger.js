import { pino } from 'pino';

/** @typedef {import('pino').Logger} Logger */
/** @typedef {import('./config.js').LogLevel} LogLevel */

/**
 * @typedef {Object} CreateLoggerOptions
 * @property {string} service
 * @property {LogLevel} level
 * @property {boolean} [pretty] Human-friendly colored output for local dev. Requires `pino-pretty`.
 */

/**
 * Structured JSON logger. Every line carries `service` so logs from 5 processes can be
 * filtered apart; callers add `job_id`, `worker_id`, etc. via `logger.child({...})`.
 * @param {CreateLoggerOptions} options
 * @returns {Logger}
 */
export function createLogger({ service, level, pretty = false }) {
  /** @type {import('pino').LoggerOptions} */
  const options = {
    level,
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers["x-api-key"]',
        'password',
        '*.password',
        'apiKey',
        '*.apiKey',
      ],
      censor: '[REDACTED]',
    },
  };

  if (pretty) {
    return pino({
      ...options,
      transport: { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:HH:MM:ss.l' } },
    });
  }

  return pino({ ...options, formatters: { level: (label) => ({ level: label }) } });
}
