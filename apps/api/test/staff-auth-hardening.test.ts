/**
 * Security incident 31 Dec 2026: the demo staff password and authenticator formula are published, and they were
 * used to sign in as Super Admins and send invitations. These tests run the API as a shared server would
 * (ALLOW_PUBLISHED_DEMO_CREDENTIALS=false) and check that:
 *  - the published password and authenticator no longer sign anyone in, and no code is emailed for them;
 *  - a session opened earlier with them is ended on its next request;
 *  - staff who enrolled their own authenticator still sign in and work normally;
 *  - granting Super Admin needs a second person, sensitive actions need a recent sign-in;
 *  - invitations cannot take over an existing account, old links stop working, and links are not copied
 *    into the shared sandbox inbox;
 *  - emailed codes and open sessions per account are capped.
 */
import Redis from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateTotpSecret, hashPassword, totpAt } from '@araf/security';
import { CryptoService } from '../src/common/crypto.service';
import { PartnersService } from '../src/partners/partners.service';
import { csrfFrom, createHarness, STAFF_PASSWORD, staffEmail, type Harness } from './harness';

const DEMO_ADMIN = staffEmail('superadmin');
const REAL_PASSWORD = 'Real-Staff-Pass-2026!x';

function cookieHeader(...responses: request.Response[]): string {
  const jar = new Map<string, string>();
  for (const r of responses) {
    const set = r.headers['set-cookie'] as unknown as string[] | undefined;
    for (const c of set ?? []) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
}

/** Sign in with password and an authenticator code; returns the cookie header and CSRF token of the session. */
async function signIn(h: Harness, email: string, password: string, secret: string, stepOffset = 0) {
  const login = await request(h.http).post('/api/auth/admin/login').send({ email, password });
  if (login.status !== 200) return { login };
  const cookies1 = cookieHeader(login);
  const code = totpAt(secret, Date.now() + stepOffset * 30_000);
  const mfa = await request(h.http).post('/api/auth/admin/mfa').set('Cookie', cookies1).set('x-csrf-token', csrfFrom(login, 'araf_csrf_admin')).send({ code });
  return { login, mfa, cookie: cookieHeader(login, mfa), csrf: mfa.body.csrf_token as string };
}

let h: Harness;
let demoSession: { cookie: string; csrf: string };
let realAdmin: { id: string; email: string; secret: string };
let secondAdmin: { id: string; email: string; secret: string };

async function createRealStaff(email: string, roles: string[]) {
  const crypto = h.app.get(CryptoService);
  const secret = generateTotpSecret();
  const user = await h.prisma.user.create({ data: { email, fullName: 'Real Staff', type: 'STAFF', status: 'ACTIVE', passwordHash: await hashPassword(REAL_PASSWORD) } });
  for (const code of roles) {
    const role = await h.prisma.role.findUniqueOrThrow({ where: { code } });
    await h.prisma.userRole.create({ data: { userId: user.id, roleId: role.id } });
  }
  await h.prisma.mfaCredential.create({ data: { userId: user.id, type: 'TOTP', secretEncrypted: crypto.encrypt(secret, `mfa:${user.id}`), verifiedAt: new Date() } });
  return { id: user.id, email, secret };
}

async function signInReal(who: { id?: string; email: string; secret: string }) {
  // Replay protection refuses a reused authenticator step; tests sign in many times a minute, so clear it.
  await h.prisma.mfaCredential.updateMany({ where: { user: { email: who.email } }, data: { lastUsedStep: null } });
  const r = await signIn(h, who.email, REAL_PASSWORD, who.secret, 0);
  expect(r.mfa?.status, JSON.stringify(r.mfa?.body ?? r.login.body)).toBe(200);
  return { cookie: r.cookie!, csrf: r.csrf! };
}

const post = (s: { cookie: string; csrf: string }, path: string, body: unknown) => request(h.http).post(path).set('Cookie', s.cookie).set('x-csrf-token', s.csrf).send(body as object);
const get = (s: { cookie: string }, path: string) => request(h.http).get(path).set('Cookie', s.cookie);

beforeAll(async () => {
  // 1. As before the fix (local/test rules): the demo Super Admin signs in with the published credentials.
  const before = await createHarness();
  const { sandboxTotpSecret } = await import('@araf/database');
  // Other test files sign in as this account too; clear its last-used step so this code is not seen as a replay.
  await before.prisma.mfaCredential.updateMany({ where: { user: { email: DEMO_ADMIN } }, data: { lastUsedStep: null } });
  const r = await signIn(before, DEMO_ADMIN, STAFF_PASSWORD, sandboxTotpSecret(DEMO_ADMIN), 0);
  expect(r.mfa?.status).toBe(200);
  demoSession = { cookie: r.cookie!, csrf: r.csrf! };
  await before.close();

  // 2. Restart with the shared-server rules.
  process.env.ALLOW_PUBLISHED_DEMO_CREDENTIALS = 'false';
  process.env.ALLOW_SANDBOX_STAFF_DOMAIN = 'true'; // keep the demo domain so the authenticator check itself is exercised
  process.env.SUPER_ADMIN_GRANT_REQUIRES_SECOND_APPROVER = 'true'; // proposed D-039 change, switched on for its test
  h = await createHarness();
  const tag = Date.now().toString(36);
  realAdmin = await createRealStaff(`real.admin.${tag}@altbank.ng`, ['SUPER_ADMIN']);
  secondAdmin = await createRealStaff(`second.admin.${tag}@altbank.ng`, ['SUPER_ADMIN']);
});

afterAll(async () => {
  delete process.env.ALLOW_PUBLISHED_DEMO_CREDENTIALS;
  delete process.env.ALLOW_SANDBOX_STAFF_DOMAIN;
  delete process.env.SUPER_ADMIN_GRANT_REQUIRES_SECOND_APPROVER;
  await h?.close();
});

describe('published demo credentials on a shared server', () => {
  it('a session opened earlier with the published authenticator is ended on its next request', async () => {
    const me = await get(demoSession, '/api/auth/admin/me');
    expect(me.status).toBe(401);
    expect(me.body.error?.code ?? me.body.code).toBe('MFA_RESET_REQUIRED');
    const ended = await h.prisma.session.findMany({ where: { user: { email: DEMO_ADMIN }, revokedReason: 'PUBLISHED_AUTHENTICATOR' } });
    expect(ended.length).toBeGreaterThan(0);
    expect(ended.every((s) => s.revokedAt)).toBe(true);
    // Once ended it stays ended.
    expect((await get(demoSession, '/api/auth/admin/me')).status).toBe(401);
    const audit = await h.prisma.auditLog.findFirst({ where: { action: 'auth.session_revoked', actorLabel: DEMO_ADMIN }, orderBy: { sequence: 'desc' } });
    expect(audit?.reason).toBe('PUBLISHED_AUTHENTICATOR');
    // Evidence is kept: the session rows still exist, only marked revoked.
  });

  it('the published password no longer signs in, and no code is emailed', async () => {
    const emailsBefore = await h.prisma.notification.count({ where: { recipientRef: DEMO_ADMIN } }).catch(() => 0);
    const login = await request(h.http).post('/api/auth/admin/login').send({ email: DEMO_ADMIN, password: STAFF_PASSWORD });
    expect(login.status).toBe(401);
    expect(login.body.error?.code ?? login.body.code).toBe('MFA_RESET_REQUIRED');
    const emailsAfter = await h.prisma.notification.count({ where: { recipientRef: DEMO_ADMIN } }).catch(() => 0);
    expect(emailsAfter).toBe(emailsBefore);
    const denied = await h.prisma.auditLog.findFirst({ where: { action: 'auth.login', actorLabel: DEMO_ADMIN, outcome: 'DENIED' }, orderBy: { sequence: 'desc' } });
    expect(denied?.reason).toBe('PUBLISHED_PASSWORD');
  });

  it('a real account whose authenticator is the published one cannot sign in, even with its own password', async () => {
    const email = `published.totp.${Date.now().toString(36)}@altbank.ng`;
    const { sandboxTotpSecret } = await import('@araf/database');
    const crypto = h.app.get(CryptoService);
    const user = await h.prisma.user.create({ data: { email, fullName: 'Old Seeded Admin', type: 'STAFF', status: 'ACTIVE', passwordHash: await hashPassword(REAL_PASSWORD) } });
    await h.prisma.mfaCredential.create({ data: { userId: user.id, type: 'TOTP', secretEncrypted: crypto.encrypt(sandboxTotpSecret(email), `mfa:${user.id}`), verifiedAt: new Date() } });
    const login = await request(h.http).post('/api/auth/admin/login').send({ email, password: REAL_PASSWORD });
    expect(login.status).toBe(401);
    expect(login.body.error?.code ?? login.body.code).toBe('MFA_RESET_REQUIRED');
  });
});

describe('legitimate staff', () => {
  it('staff with their own authenticator sign in and use the portal', async () => {
    const s = await signInReal(realAdmin);
    const me = await get(s, '/api/auth/admin/me');
    expect(me.status).toBe(200);
    expect(me.body.email ?? me.body.user?.email).toBe(realAdmin.email);
  });

  it('a newly invited staff member enrols their own authenticator, signs in, and the link cannot be used again', async () => {
    const crypto = h.app.get(CryptoService);
    const token = `inv_test_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
    const email = `new.staff.${Date.now().toString(36)}@altbank.ng`;
    await h.prisma.userInvitation.create({
      data: { email, fullName: 'New Staff', type: 'STAFF', roleCodes: ['INTERNAL_AUDITOR'], tokenHash: crypto.tokenHash(token), invitedById: realAdmin.id, expiresAt: new Date(Date.now() + 3600_000) },
    });
    const accept = await request(h.http).post(`/api/auth/invitations/${token}/accept`).send({ password: REAL_PASSWORD });
    expect(accept.status, JSON.stringify(accept.body)).toBe(200);
    const secret = accept.body.totp_secret as string;
    const { sandboxTotpSecret } = await import('@araf/database');
    expect(secret).not.toBe(sandboxTotpSecret(email)); // random, not the published formula
    const activate = await request(h.http).post(`/api/auth/invitations/${token}/activate`).send({ code: totpAt(secret, Date.now()) });
    expect(activate.status, JSON.stringify(activate.body)).toBe(200);
    expect((await request(h.http).post(`/api/auth/invitations/${token}/accept`).send({ password: REAL_PASSWORD })).status).toBe(404);
    const s = await signInReal({ email, secret });
    expect((await get(s, '/api/auth/admin/me')).status).toBe(200);
  });

  it('an invitation a staff member created cannot replace an existing account\'s password and authenticator', async () => {
    const crypto = h.app.get(CryptoService);
    const victim = await createRealStaff(`pending.${Date.now().toString(36)}@altbank.ng`, ['INTERNAL_AUDITOR']);
    await h.prisma.user.update({ where: { id: victim.id }, data: { status: 'PENDING_MFA' } });
    const token = `inv_test_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
    await h.prisma.userInvitation.create({
      data: { email: victim.email, fullName: 'Victim', type: 'STAFF', roleCodes: ['SUPER_ADMIN'], tokenHash: crypto.tokenHash(token), invitedById: realAdmin.id, expiresAt: new Date(Date.now() + 3600_000) },
    });
    const r = await request(h.http).post(`/api/auth/invitations/${token}/accept`).send({ password: 'Attacker-Chosen-2026!x' });
    expect(r.status).toBe(409);
    const roles = await h.prisma.userRole.findMany({ where: { userId: victim.id }, include: { role: true } });
    expect(roles.map((x) => x.role.code)).toEqual(['INTERNAL_AUDITOR']);
  });

  it('account recovery: a system reset invitation re-enrols an existing account, ends its sessions and keeps its identity', async () => {
    const crypto = h.app.get(CryptoService);
    const locked = await createRealStaff(`recover.${Date.now().toString(36)}@altbank.ng`, ['INTERNAL_AUDITOR']);
    const before = await signInReal(locked);
    // What the host's reset does: sessions ended, authenticator removed, PENDING_MFA, system invitation (no inviter).
    await h.prisma.mfaCredential.deleteMany({ where: { userId: locked.id } });
    await h.prisma.user.update({ where: { id: locked.id }, data: { status: 'PENDING_MFA' } });
    const token = `inv_test_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
    await h.prisma.userInvitation.create({ data: { email: locked.email, fullName: 'Recover', type: 'STAFF', roleCodes: ['INTERNAL_AUDITOR'], tokenHash: crypto.tokenHash(token), invitedById: null, expiresAt: new Date(Date.now() + 3600_000) } });
    expect((await get(before, '/api/auth/admin/me')).status).toBe(401); // locked while pending
    const accept = await request(h.http).post(`/api/auth/invitations/${token}/accept`).send({ password: 'Recovered-Pass-2026!x' });
    expect(accept.status, JSON.stringify(accept.body)).toBe(200);
    expect(await h.prisma.session.count({ where: { userId: locked.id, revokedAt: null } })).toBe(0);
    const activate = await request(h.http).post(`/api/auth/invitations/${token}/activate`).send({ code: totpAt(accept.body.totp_secret, Date.now()) });
    expect(activate.status).toBe(200);
    const u = await h.prisma.user.findUniqueOrThrow({ where: { id: locked.id } });
    expect(u.status).toBe('ACTIVE');
    expect(u.email).toBe(locked.email); // same account, same id
    const login = await request(h.http).post('/api/auth/admin/login').send({ email: locked.email, password: 'Recovered-Pass-2026!x' });
    expect(login.status).toBe(200);
  });

  it('a wrong authenticator code is still refused', async () => {
    const r = await signIn(h, realAdmin.email, REAL_PASSWORD, generateTotpSecret(), 0);
    expect(r.mfa?.status).toBe(401);
  });
});

describe('roles and invitations', () => {
  it('with the proposed D-039 switch on, granting Super Admin waits for a second person', async () => {
    const s = await signInReal(realAdmin);
    const r = await post(s, '/api/admin/users/role-requests', { email: `new.sa.${Date.now().toString(36)}@altbank.ng`, full_name: 'New Super Admin', roles: ['SUPER_ADMIN'], reason: 'incident test: needs second approver' });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    const approval = await h.prisma.approvalRequest.findFirst({ where: { type: 'ROLE_ASSIGNMENT' }, orderBy: { createdAt: 'desc' } });
    expect(approval?.status).toBe('PENDING');
    expect(await h.prisma.userInvitation.count({ where: { email: (approval!.payload as { email: string }).email } })).toBe(0);
  });

  it('an invitation cannot be sent to an address that already has an account', async () => {
    const s = await signInReal(realAdmin);
    const r = await post(s, '/api/admin/users/role-requests', { email: secondAdmin.email, full_name: 'Second Admin', roles: ['INTERNAL_AUDITOR'], reason: 'incident test: existing account' });
    expect(r.status).toBe(422);
  });

  it('sensitive actions need a sign-in from the last 15 minutes', async () => {
    const s = await signInReal(realAdmin);
    await h.prisma.session.updateMany({ where: { userId: realAdmin.id, revokedAt: null }, data: { createdAt: new Date(Date.now() - 20 * 60_000), lastSeenAt: new Date() } });
    const r = await post(s, '/api/admin/users/role-requests', { email: `late.${Date.now().toString(36)}@altbank.ng`, full_name: 'Late Request', roles: ['INTERNAL_AUDITOR'], reason: 'incident test: step-up' });
    expect(r.status).toBe(401);
    expect(r.body.error?.code ?? r.body.code).toBe('MFA_STEP_UP_REQUIRED');
  });

  it('a new invitation cancels older ones, links are not copied to the shared inbox, and repeats are capped', async () => {
    const partners = h.app.get(PartnersService);
    const email = `invitee.${Date.now().toString(36)}@altbank.ng`;
    const actor = { id: realAdmin.id, type: 'STAFF', label: realAdmin.email } as never;
    const send = () => h.prisma.$transaction((tx) => partners.createInvitation(tx as never, { email, fullName: 'Invitee', type: 'STAFF', roleCodes: ['INTERNAL_AUDITOR'] }, actor));
    await send();
    await send();
    const invites = await h.prisma.userInvitation.findMany({ where: { email }, orderBy: { createdAt: 'asc' } });
    expect(invites).toHaveLength(2);
    expect(invites[0].revokedAt).not.toBeNull();
    expect(invites[1].revokedAt).toBeNull();
    expect(await h.prisma.sandboxMessage.count({ where: { destination: email } })).toBe(0);
    await send();
    await expect(send()).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('the sandbox message inbox needs the user-management permission', async () => {
    const auditor = await createRealStaff(`auditor.${Date.now().toString(36)}@altbank.ng`, ['INTERNAL_AUDITOR']);
    const s = await signInReal(auditor);
    const r = await get(s, '/api/sandbox/inbox');
    expect(r.status).toBe(403);
  });
});

describe('caps', () => {
  it('no more than 5 sessions stay open per account', async () => {
    for (let i = 0; i < 6; i++) await signInReal(secondAdmin);
    const open = await h.prisma.session.count({ where: { userId: secondAdmin.id, revokedAt: null, mfaVerified: true } });
    expect(open).toBe(5);
    const limited = await h.prisma.session.count({ where: { userId: secondAdmin.id, revokedReason: 'TOO_MANY_SESSIONS' } });
    expect(limited).toBeGreaterThanOrEqual(1);
  });

  it('sign-in codes stop being emailed once the hourly cap is reached; the authenticator still works', async () => {
    const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
    const multiplier = Number(process.env.RATE_LIMIT_MULTIPLIER ?? 1);
    await redis.set(`rl:mfa-email:${realAdmin.id}`, String(6 * multiplier), 'EX', 3600);
    await redis.quit();
    const login = await request(h.http).post('/api/auth/admin/login').send({ email: realAdmin.email, password: REAL_PASSWORD });
    expect(login.status).toBe(200);
    expect(login.body.method).toBe('TOTP');
    expect(login.body.email_delivery_failed).toBe(true);
    const capped = await h.prisma.auditLog.findFirst({ where: { action: 'auth.mfa_code_sent', resourceId: realAdmin.id, outcome: 'DENIED' }, orderBy: { sequence: 'desc' } });
    expect(capped?.reason).toBe('EMAIL_LIMIT');
    const s = await signInReal(realAdmin);
    expect((await get(s, '/api/auth/admin/me')).status).toBe(200);
  });
});
