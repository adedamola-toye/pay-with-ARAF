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

/**
 * Whether the published demo credentials may be used: only for APP_ENV local or test, and never when
 * ALLOW_PUBLISHED_DEMO_CREDENTIALS=false (tests use that to check the refusal).
 */
export function demoCredentialsAllowed(env: Record<string, string | undefined> = process.env): boolean {
  return (env.APP_ENV === 'local' || env.APP_ENV === 'test') && env.ALLOW_PUBLISHED_DEMO_CREDENTIALS !== 'false';
}
