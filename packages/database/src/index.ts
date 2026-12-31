import { PrismaClient } from '@prisma/client';

export * from '@prisma/client';

export function createPrismaClient(url?: string): PrismaClient {
  return new PrismaClient({
    datasources: url ? { db: { url } } : undefined,
    log: [{ emit: 'event', level: 'warn' }, { emit: 'event', level: 'error' }],
  });
}

export const POLICY_CODE = 'RETAIL_ASSET_FINANCING';

export { SANDBOX_STAFF_PASSWORD, SANDBOX_STAFF_DOMAIN, sandboxTotpSecret, isPublishedTotpSecret, demoCredentialsAllowed, isLocalDatabase } from './demo-credentials';
