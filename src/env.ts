import 'dotenv/config';
import { z } from 'zod';

const EnvSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3180),
  HOST: z.string().default('127.0.0.1'),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DATABASE_URL: z.string().min(1).default('file:./dev.db'),
  JWT_SECRET: z.string().min(16).default('dev-local-jwt-secret-please-change-12345'),
  WX_APP_ID: z.string().default('wxbfcbf6f8f1e56ec6'),
  WX_APP_SECRET: z.string().default(''),
  ENABLE_DEV_LOGIN: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1' || v === undefined),
  CORS_ORIGIN: z.string().default('*'),
});

export type AppEnv = z.infer<typeof EnvSchema>;

export function loadEnv(overrides?: Partial<Record<string, string>>): AppEnv {
  const merged = { ...process.env, ...overrides };
  const parsed = EnvSchema.parse(merged);
  if (parsed.NODE_ENV === 'production' && parsed.JWT_SECRET.startsWith('dev-local-')) {
    throw new Error('Production environment requires a strong JWT_SECRET');
  }
  return parsed;
}
