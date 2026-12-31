/**
 * Security incident 31 Dec 2026: on a shared server the demo staff domain (sandbox.altbank.example) is not a staff
 * domain, so an account on it cannot sign in or keep a session, even with its own (random) authenticator.
 */
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { generateTotpSecret, hashPassword, totpAt } from '@araf/security';
import { CryptoService } from '../src/common/crypto.service';
import { csrfFrom, createHarness, type Harness } from './harness';

const PASSWORD = 'Domain-Test-Pass-2026!x';
let h: Harness | undefined;
afterAll(async () => {
  delete process.env.ALLOW_PUBLISHED_DEMO_CREDENTIALS;
  await h?.close();
});

function cookies(...rs: request.Response[]) {
  const jar = new Map<string, string>();
  for (const r of rs) for (const c of (r.headers['set-cookie'] as unknown as string[]) ?? []) {
    const [pair] = c.split(';');
    jar.set(pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1));
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
}

describe('demo staff domain on a shared server', () => {
  it('an open session on the demo domain is ended, and a new sign-in cannot complete', async () => {
    const before = await createHarness();
    const email = `domain.${Date.now().toString(36)}@sandbox.altbank.example`;
    const secret = generateTotpSecret();
    const user = await before.prisma.user.create({ data: { email, fullName: 'Domain Test', type: 'STAFF', status: 'ACTIVE', passwordHash: await hashPassword(PASSWORD) } });
    const role = await before.prisma.role.findUniqueOrThrow({ where: { code: 'INTERNAL_AUDITOR' } });
    await before.prisma.userRole.create({ data: { userId: user.id, roleId: role.id } });
    await before.prisma.mfaCredential.create({ data: { userId: user.id, type: 'TOTP', secretEncrypted: before.app.get(CryptoService).encrypt(secret, `mfa:${user.id}`), verifiedAt: new Date() } });
    const login = await request(before.http).post('/api/auth/admin/login').send({ email, password: PASSWORD });
    const mfa = await request(before.http).post('/api/auth/admin/mfa').set('Cookie', cookies(login)).set('x-csrf-token', csrfFrom(login, 'araf_csrf_admin')).send({ code: totpAt(secret, Date.now()) });
    expect(mfa.status).toBe(200);
    const open = cookies(login, mfa);
    await before.close();

    process.env.ALLOW_PUBLISHED_DEMO_CREDENTIALS = 'false';
    h = await createHarness();
    expect((await request(h.http).get('/api/auth/admin/me').set('Cookie', open)).status).toBe(401);
    expect(await h.prisma.session.count({ where: { userId: user.id, revokedReason: 'STAFF_DOMAIN_NOT_ALLOWED' } })).toBe(1);

    await h.prisma.mfaCredential.updateMany({ where: { userId: user.id }, data: { lastUsedStep: null } });
    const login2 = await request(h.http).post('/api/auth/admin/login').send({ email, password: PASSWORD });
    if (login2.status === 200) {
      const mfa2 = await request(h.http).post('/api/auth/admin/mfa').set('Cookie', cookies(login2)).set('x-csrf-token', csrfFrom(login2, 'araf_csrf_admin')).send({ code: totpAt(secret, Date.now()) });
      expect(mfa2.status).toBe(401);
    } else {
      expect(login2.status).toBe(401);
    }
  });
});
