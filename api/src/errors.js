/**
 * Operational HTTP errors mapped by the central Express error handler.
 */
export class AppError extends Error {
  /**
   * @param {number} statusCode
   * @param {string} code
   * @param {string} message
   * @param {unknown} [details]
   */
  constructor(statusCode, code, message, details) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export class ValidationError extends AppError {
  /**
   * @param {string} message
   * @param {unknown} [details]
   */
  constructor(message, details) {
    super(400, 'VALIDATION_ERROR', message, details);
  }
}

export class UnauthorizedError extends AppError {
  /** @param {string} [message] */
  constructor(message = 'Missing or invalid API key') {
    super(401, 'UNAUTHORIZED', message);
  }
}

export class ForbiddenError extends AppError {
  /** @param {string} [message] */
  constructor(message = 'Insufficient API key scope') {
    super(403, 'FORBIDDEN', message);
  }
}

export class NotFoundError extends AppError {
  /**
   * @param {string} [code]
   * @param {string} [message]
   */
  constructor(code = 'NOT_FOUND', message = 'Resource not found') {
    super(404, code, message);
  }
}

export class ConflictError extends AppError {
  /**
   * @param {string} code
   * @param {string} message
   * @param {unknown} [details]
   */
  constructor(code, message, details) {
    super(409, code, message, details);
  }
}

export class TooManyRequestsError extends AppError {
  /**
   * @param {number} retryAfterSec
   * @param {string} [message]
   */
  constructor(retryAfterSec, message = 'Rate limit exceeded') {
    super(429, 'RATE_LIMITED', message, { retry_after_seconds: retryAfterSec });
    this.retryAfterSec = retryAfterSec;
  }
}
