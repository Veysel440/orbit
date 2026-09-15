import { ValidationError, type ValidationIssue } from '@orbit/core';
import type { z } from 'zod';

/**
 * Tüm modüllerin ortak zod → AppError köprüsü (ilke #6: dış girdi zod ile doğrulanır).
 * Başarısız parse `ValidationError` (422) fırlatır; issue path'leri `a.b[0]` biçimindedir.
 */
export function parseOrThrow<T extends z.ZodType>(
  schema: T,
  input: unknown,
  message = 'Validation failed',
): z.output<T> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  throw new ValidationError(message, zodIssues(result.error));
}

export function zodIssues(error: z.ZodError): ValidationIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    message: issue.message,
    code: issue.code,
  }));
}
