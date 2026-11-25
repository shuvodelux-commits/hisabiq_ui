import type { Context, Next } from 'hono';
import type { WorkerEnv } from '../env.ts';
import { verifyAccessToken, type AccessTokenClaims } from '../auth/jwt.ts';
import { DomainError } from './envelope.ts';

export interface AuthContextVariables {
  auth: AccessTokenClaims;
}

export function requireJwtSecret(env: WorkerEnv): string {
  const secret = env.JWT_SECRET;
  if (typeof secret !== 'string' || new TextEncoder().encode(secret).length < 32) {
    throw new DomainError('AUTH_CONFIG_ERROR', 'Authentication signing key is not configured', 500);
  }
  return secret;
}

export async function requireAuth(
  c: Context<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>,
  next: Next,
): Promise<void> {
  const header = c.req.header('Authorization');
  if (!header || !header.startsWith('Bearer ')) {
    throw new DomainError('UNAUTHORIZED', 'Missing or invalid authorization token', 401);
  }
  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    throw new DomainError('UNAUTHORIZED', 'Missing or invalid authorization token', 401);
  }
  const secret = requireJwtSecret(c.env);
  const claims = await verifyAccessToken(token, secret);
  if (!claims) {
    throw new DomainError('UNAUTHORIZED', 'Invalid or expired access token', 401);
  }
  c.set('auth', claims);
  await next();
}
