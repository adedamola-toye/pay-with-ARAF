/**
 * Security incident 31 Dec 2026. Which credential opened a session is not stored on it, so checking an account's
 * current authenticator cannot prove how an older session was opened. PORTAL_SESSIONS_VALID_AFTER ends every admin
 * and partner portal session created before a given time, however it was opened. Also: the published demo
 * credentials are never allowed against a hosted database, whatever APP_ENV says.
 */
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { generateTotpSecret, hashPassword, totpAt } from '@araf/security';
import { demoCredentialsAllowed, isLocalDatabase } from '@araf/database';
import { loadConfig } from '../src/config';
import { CryptoService } from '../src/common/crypto.service';
import { csrfFrom, createHarness, type Harness } from './harness';

const PASSWORD = 'Cutoff-Test-Pass-2026!x';
let h: Harness | undefined;

afterAll(async () => {
  delete process.env.PORTAL_SESSIONS_VALID_AFTER;
  await h?.close();
});

async function signIn(hh: Harness, email: string, secret: string) {
  const login = await request(hh.http).post('/api/auth/admin/login').send({ email, password: PASSWORD });
  const c1 = (login.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
  const mfa = await request(hh.http).post('/api/auth/admin/mfa').set('Cookie', c1).set('x-csrf-token', csrfFrom(login, 'araf_csrf_admin')).send({ code: totpAt(secret, Date.now()) });
  expect(mfa.status, JSON.stringify(mfa.body)).toBe(200);
  const jar = new Map<string, string>();
  for (const c of [...(login.headers['set-cookie'] as unknown as string[]), ...(mfa.headers['set-cookie'] as unknown as string[])]) {
    const [pair] = c.split(';');
    jar.set(pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1));
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
}

describe('session cutoff', () => {
  it('sessions created before PORTAL_SESSIONS_VALID_AFTER end on their next request; new sign-ins work', async () => {
    const before = await createHarness();
    const email = `cutoff.${Date.now().toString(36)}@altbank.ng`;
    const secret = generateTotpSecret();
    const user = await before.prisma.user.create({ data: { email, fullName: 'Cutoff Test', type: 'STAFF', status: 'ACTIVE', passwordHash: await hashPassword(PASSWORD) } });
    const role = await before.prisma.role.findUniqueOrThrow({ where: { code: 'INTERNAL_AUDITOR' } });
    await before.prisma.userRole.create({ data: { userId: user.id, roleId: role.id } });
    await before.prisma.mfaCredential.create({ data: { userId: user.id, type: 'TOTP', secretEncrypted: before.app.get(CryptoService).encrypt(secret, `mfa:${user.id}`), verifiedAt: new Date() } });
    const oldCookie = await signIn(before, email, secret);
    expect((await request(before.http).get('/api/auth/admin/me').set('Cookie', oldCookie)).status).toBe(200);
    await before.close();

    await new Promise((r) => setTimeout(r, 20));
    process.env.PORTAL_SESSIONS_VALID_AFTER = new Date().toISOString();
    h = await createHarness();
    expect((await request(h.http).get('/api/auth/admin/me').set('Cookie', oldCookie)).status).toBe(401);
    const ended = await h.prisma.session.findMany({ where: { userId: user.id, revokedReason: 'SESSION_PREDATES_CUTOFF' } });
    expect(ended.length).toBe(1); // kept as evidence, marked revoked

    await h.prisma.mfaCredential.updateMany({ where: { userId: user.id }, data: { lastUsedStep: null } });
    const fresh = await signIn(h, email, secret);
    expect((await request(h.http).get('/api/auth/admin/me').set('Cookie', fresh)).status).toBe(200);
  });

  it('a cutoff in the future is refused at start-up', () => {
    expect(() => loadConfig({ ...process.env, PORTAL_SESSIONS_VALID_AFTER: new Date(Date.now() + 3600_000).toISOString() })).toThrow(/PORTAL_SESSIONS_VALID_AFTER/);
  });
});

describe('the published demo credentials need a local database', () => {
  const hosted = 'postgresql://u:p@aws-0-eu-west-2.pooler.supabase.com:6543/postgres';
  it('APP_ENV=local against a hosted database still refuses them', () => {
    expect(isLocalDatabase(hosted)).toBe(false);
    expect(demoCredentialsAllowed({ APP_ENV: 'local', DATABASE_URL: hosted })).toBe(false);
    const cfg = loadConfig({ ...process.env, APP_ENV: 'local', DATABASE_URL: hosted, CUSTOMER_FINANCING_ENABLED: 'false' });
    expect(cfg.publishedDemoCredentialsAllowed).toBe(false);
    expect(cfg.staffEmailDomains).not.toContain('sandbox.altbank.example');
  });
  it('a developer machine and the test suite still allow them', () => {
    expect(demoCredentialsAllowed({ APP_ENV: 'local', DATABASE_URL: 'postgresql://u:p@localhost:5432/araf' })).toBe(true);
    expect(demoCredentialsAllowed({ APP_ENV: 'local', DATABASE_URL: 'postgresql://u:p@postgres:5432/araf' })).toBe(true);
    expect(demoCredentialsAllowed({ APP_ENV: 'sandbox', DATABASE_URL: 'postgresql://u:p@localhost:5432/araf' })).toBe(false);
  });
});
