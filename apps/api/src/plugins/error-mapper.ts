import {
  PAYLOAD_TOO_LARGE,
  RETRY_AFTER_HEADER,
  type PayloadTooLargeDetails,
} from '@orbit/contracts';
import { UnavailableError, isAppError, type SerializedAppError } from '@orbit/core';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';

import { mapInfrastructureError } from './infra-errors.js';

/**
 * AppError → HTTP eşlemesi (CLAUDE.md "Mimari kurallar"). Domain katmanı HTTP bilmez;
 * tek çeviri noktası burasıdır. Beklenmeyen hatalar loglanır ve 500 ile *sızdırılmadan* döner.
 */

/** AppError kodları + Fastify'ın kendi 4xx'lerinden türetilen HTTP kodları (K-34; bugün yalnız 413). */
export type ErrorResponseCode = SerializedAppError['code'] | typeof PAYLOAD_TOO_LARGE;

export interface ErrorResponse {
  error: Omit<SerializedAppError, 'code'> & { code: ErrorResponseCode; requestId: string };
}

/** Fastify 4xx → gövde kodu ve `details` (K-34: 413 kendi kodunu taşır; 415/406/400 BL-136 ile). */
function fastifyClientError(
  error: FastifyError,
  request: FastifyRequest,
): Pick<ErrorResponse['error'], 'code' | 'details'> {
  if (error.statusCode === 404) return { code: 'NOT_FOUND', details: undefined };
  // BL-140: route'un FİİLİ sınırı (toplu uçta 512 KiB, diğerlerinde global 256 KiB) — istemci gövdeyi bölebilsin
  if (error.statusCode === 413) {
    const details: PayloadTooLargeDetails = { limitBytes: request.routeOptions.bodyLimit };
    return { code: PAYLOAD_TOO_LARGE, details };
  }
  return { code: 'VALIDATION', details: 'validation' in error ? error.validation : undefined };
}

function isFastifyError(error: unknown): error is FastifyError {
  return typeof error === 'object' && error !== null && 'code' in error && 'statusCode' in error;
}

async function errorMapperPlugin(app: FastifyInstance): Promise<void> {
  app.setErrorHandler((error: unknown, request: FastifyRequest, reply: FastifyReply) => {
    const requestId = String(request.id);

    // altyapı hatası (statement_timeout 57014, bağlantı kopması) → UnavailableError 503 (ADR-0005 E6); tek AppError dalı
    const mapped = mapInfrastructureError(error) ?? error;
    if (isAppError(mapped)) {
      if (mapped instanceof UnavailableError) {
        // geçici: warn + Retry-After; `err` ham hata (sürücü kodu logda, gövdede değil)
        request.log.warn(
          { code: mapped.code, reason: mapped.details, requestId, err: error },
          mapped.message,
        );
        reply.header(RETRY_AFTER_HEADER, String(mapped.retryAfterSeconds));
      } else if (mapped.httpStatus >= 500) {
        // iç hata: mesaj/details yalnızca logda (sürücü metni, kısıt adı sızmasın); gövde sabit
        request.log.error({ err: mapped, requestId }, mapped.message);
        const body: ErrorResponse = {
          error: { code: mapped.code, message: 'Internal Server Error', requestId },
        };
        return reply.status(mapped.httpStatus).send(body);
      } else {
        request.log.info({ code: mapped.code, requestId }, mapped.message);
      }

      const body: ErrorResponse = { error: { ...mapped.toJSON(), requestId } };
      return reply.status(mapped.httpStatus).send(body);
    }

    // Fastify'ın kendi hataları: JSON schema doğrulaması (400), payload çok büyük (413), vb.
    if (isFastifyError(error) && typeof error.statusCode === 'number' && error.statusCode < 500) {
      request.log.info({ code: error.code, requestId }, error.message);
      const body: ErrorResponse = {
        error: { ...fastifyClientError(error, request), message: error.message, requestId },
      };
      return reply.status(error.statusCode).send(body);
    }

    request.log.error({ err: error, requestId }, 'unhandled error');
    const body: ErrorResponse = {
      error: { code: 'INTERNAL', message: 'Internal Server Error', requestId },
    };
    return reply.status(500).send(body);
  });

  app.setNotFoundHandler((request: FastifyRequest, reply: FastifyReply) => {
    const body: ErrorResponse = {
      error: {
        code: 'NOT_FOUND',
        message: `Route ${request.method} ${request.url} not found`,
        requestId: String(request.id),
      },
    };
    return reply.status(404).send(body);
  });
}

export const errorMapper = fp(errorMapperPlugin, { name: 'error-mapper' });
