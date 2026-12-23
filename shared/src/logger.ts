import { pino, type Logger, type LoggerOptions } from 'pino';
import type { LogLevel } from './config.js';

export type { Logger };

export interface CreateLoggerOptions {
  service: string;
  level: LogLevel;
  /** Human-friendly colored output for local dev. Requires the `pino-pretty` dev dependency. */
  pretty?: boolean;
}

/**
 * Structured JSON logger. Every line carries `service` so logs from 5 processes can be
 * filtered apart; callers add `job_id`, `worker_id`, etc. via `logger.child({...})`.
 */
export function createLogger({ service, level, pretty = false }: CreateLoggerOptions): Logger {
  const options: LoggerOptions = {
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
