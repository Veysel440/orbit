import { isAppError, type SerializedAppError } from '@orbit/core';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';

/**
 * AppError → HTTP eşlemesi (CLAUDE.md "Mimari kurallar"). Domain katmanı HTTP bilmez;
 * tek çeviri noktası burasıdır. Beklenmeyen hatalar loglanır ve 500 ile *sızdırılmadan* döner.
 */

export interface ErrorResponse {
  error: SerializedAppError & { requestId: string };
}

function isFastifyError(error: unknown): error is FastifyError {
  return typeof error === 'object' && error !== null && 'code' in error && 'statusCode' in error;
}

async function errorMapperPlugin(app: FastifyInstance): Promise<void> {
  app.setErrorHandler((error: unknown, request: FastifyRequest, reply: FastifyReply) => {
    const requestId = String(request.id);

    if (isAppError(error)) {
      if (error.httpStatus >= 500) request.log.error({ err: error, requestId }, error.message);
      else request.log.info({ code: error.code, requestId }, error.message);

      const body: ErrorResponse = { error: { ...error.toJSON(), requestId } };
      return reply.status(error.httpStatus).send(body);
    }

    // Fastify'ın kendi hataları: JSON schema doğrulaması (400), payload çok büyük (413), vb.
    if (isFastifyError(error) && typeof error.statusCode === 'number' && error.statusCode < 500) {
      request.log.info({ code: error.code, requestId }, error.message);
      const body: ErrorResponse = {
        error: {
          code: error.statusCode === 404 ? 'NOT_FOUND' : 'VALIDATION',
          message: error.message,
          details: 'validation' in error ? error.validation : undefined,
          requestId,
        },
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
