import type { FastifyReply } from 'fastify';

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function getDayKey(date: Date): string {
  // Beijing timezone UTC+8
  const shanghaiMs = date.getTime() + 8 * 3600 * 1000;
  const d = new Date(shanghaiMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function ok<T>(reply: FastifyReply, now: Date, data: T, statusCode = 200) {
  return reply.code(statusCode).send({
    ok: true,
    serverTime: now.toISOString(),
    data,
  });
}

export function fail(reply: FastifyReply, err: unknown) {
  if (err instanceof AppError) {
    return reply.code(err.statusCode).send({
      ok: false,
      code: err.code,
      message: err.message,
    });
  }
  const anyErr = err as { name?: string; statusCode?: number; code?: string; message?: string };
  if (anyErr?.name === 'ZodError') {
    return reply.code(400).send({
      ok: false,
      code: 'VALIDATION_ERROR',
      message: anyErr.message || 'Invalid request payload',
    });
  }
  const status = anyErr?.statusCode && anyErr.statusCode >= 400 && anyErr.statusCode < 600 ? anyErr.statusCode : 500;
  return reply.code(status).send({
    ok: false,
    code: anyErr?.code || 'INTERNAL_ERROR',
    message: status >= 500 ? 'Internal server error' : anyErr?.message || 'Request failed',
  });
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
