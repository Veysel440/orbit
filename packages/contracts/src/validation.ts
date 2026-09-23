import { ValidationError, type ValidationIssue } from '@orbit/core';
import type { z } from 'zod';

/**
 * `ValidationError.details.reason` kanalı: şema `ctx.addIssue({ params: { reason } })` ile işaretler,
 * `parseOrThrow` `details`'e taşır. Emsal: `pagination.ts` `CURSOR_INVALID`.
 */
export type ValidationReason = 'CURSOR_INVALID' | 'CONDITION_TOO_LARGE';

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
  const issues = zodIssues(result.error);
  const reason = reasonOf(result.error);
  // `details.reason` yalnızca şema açıkça işaretlediğinde (emsal: `cursorInvalidError`) — genel doğrulama
  // hataları sebep kodu taşımaz, istemci `issues` ile konuşur.
  return failValidation(message, issues, reason);
}

function failValidation(
  message: string,
  issues: ValidationIssue[],
  reason?: ValidationReason,
): never {
  throw reason === undefined
    ? new ValidationError(message, issues)
    : new ValidationError(message, issues, { details: { reason, issues } });
}

/**
 * Şemanın `ctx.addIssue({ params: { reason } })` ile işaretlediği **ilk** sebep kodu (zod issue sırası);
 * birden çok işaretli issue varsa ilki kazanır — istemci ayrıntı için `details.issues`'a bakar.
 */
function reasonOf(error: z.ZodError): ValidationReason | undefined {
  for (const issue of error.issues) {
    const params = (issue as { params?: Record<string, unknown> }).params;
    const reason = params?.['reason'];
    if (typeof reason === 'string') return reason as ValidationReason;
  }
  return undefined;
}

export function zodIssues(error: z.ZodError): ValidationIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    message: issue.message,
    code: issue.code,
  }));
}
