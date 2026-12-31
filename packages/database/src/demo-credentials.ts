import { base32Encode, sha256Hex } from '@araf/security';

/**
 * PUBLISHED demo staff credentials. This password and the authenticator-secret formula below are in the
 * public repository, so anyone can rebuild them: they are only ever valid in local development and the
 * automated tests. Every other environment refuses them at sign-in (see the API's AuthService) and the seed
 * does not create demo staff there.
 */
export const SANDBOX_STAFF_PASSWORD = 'Sandbox-Pass-2026!';
export const SANDBOX_STAFF_DOMAIN = 'sandbox.altbank.example';

/** Deterministic, PUBLIC demo TOTP secret per email (local development and tests only). */
export function sandboxTotpSecret(email: string): string {
  return base32Encode(Buffer.from(sha256Hex(`araf-sandbox-totp:${email}`).slice(0, 40), 'hex'));
}

/** True when an authenticator secret is the public demo one for this email, so it must not be trusted. */
export function isPublishedTotpSecret(email: string, secret: string): boolean {
  return secret === sandboxTotpSecret(email.toLowerCase()) || secret === sandboxTotpSecret(email);
}

/** Database hosts that only exist on a developer's machine, in docker compose or in CI. */
const LOCAL_DATABASE_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'postgres', 'db']);

/** True when the connection string points at a database on this machine (or its docker network). */
export function isLocalDatabase(url: string | undefined): boolean {
  if (!url) return false;
  try {
    return LOCAL_DATABASE_HOSTS.has(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Whether the published demo credentials may be used. All three must hold, so a shared server that was set up
 * by copying .env.example (which says APP_ENV=local) still refuses them:
 *  - APP_ENV is local or test;
 *  - the database is on this machine (never Supabase, Render or any hosted database);
 *  - ALLOW_PUBLISHED_DEMO_CREDENTIALS is not 'false' (tests use that to check the refusal).
 */
export function demoCredentialsAllowed(env: Record<string, string | undefined> = process.env): boolean {
  return (env.APP_ENV === 'local' || env.APP_ENV === 'test') && isLocalDatabase(env.DATABASE_URL) && env.ALLOW_PUBLISHED_DEMO_CREDENTIALS !== 'false';
}
