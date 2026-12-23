import { ValidationError } from '../errors.js';

/**
 * Parse data with a Zod schema, converting Zod issues into a clean 400 ValidationError.
 * @template {import('zod').ZodType} S
 * @param {S} schema
 * @param {unknown} input
 * @param {string} [label]
 * @returns {import('zod').z.infer<S>}
 */
export function parseWithSchema(schema, input, label = 'Request validation failed') {
  const result = schema.safeParse(input);
  if (!result.success) {
    const details = result.error.issues.map((issue) => ({
      path: issue.path.join('.') || '(root)',
      message: issue.message,
    }));
    throw new ValidationError(label, details);
  }
  return result.data;
}
