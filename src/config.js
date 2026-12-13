import 'dotenv/config';
import { z } from 'zod';
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DB_HOST: z.string().min(1).default('localhost'),
  DB_PORT: z.coerce.number().int().min(1).max(65535).default(1433),
  DB_NAME: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_]{0,127}$/)
    .default('orders'),
  DB_USER: z.string().min(1),
  DB_PASSWORD: z.string().min(1),
  DB_TRUST_SERVER_CERTIFICATE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  JWT_SECRET: z.string().min(32),
  CORS_ORIGINS: z.string().default('http://localhost:3000'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'silent']).default('info'),
});
export const config = schema.parse(process.env);
if (/replace-with|local-development/i.test(config.JWT_SECRET))
  throw new Error('Set a unique random JWT_SECRET');
