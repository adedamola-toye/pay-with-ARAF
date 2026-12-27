import type { AddressInfo } from 'node:net';
import Redis from 'ioredis';
import { simpleParser } from 'mailparser';
import { SMTPServer } from 'smtp-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { createHarness, drain, type Harness } from './harness';
import { acceptWithSignoff, cart, createCheckout, monoStatement, onboardPartner, openCheckout, verifyAccount, type OnboardedPartner } from './flows';

/**
 * Email over SMTP (e.g. Brevo): a local SMTP server receives what Pay with ARAF sends — the checkout code
 * (sandbox: to the shopper's merchant email), "approved" and "declined".
 */
type Mail = { to: string; subject: string; text: string; user?: string };

describe('Customer email over SMTP', () => {
  let h: Harness;
  let smtp: SMTPServer;
  let mall: OnboardedPartner;
  const inbox: Mail[] = [];
  const KEYS = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'EMAIL_FROM', 'SANDBOX_OTP_VIA_MERCHANT_EMAIL', 'SANDBOX_DEMO_FINANCING', 'SANDBOX_DEMO_STEP_DELAY_MS', 'NODE_TLS_REJECT_UNAUTHORIZED'] as const;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    // Local test server only: STARTTLS with its built-in self-signed certificate, and a login check.
    smtp = new SMTPServer({
      authOptional: false,
      onAuth: (auth, _s, cb) => (auth.username === 'brevo-login@example.com' && auth.password === 'smtp-key-for-tests' ? cb(null, { user: auth.username }) : cb(new Error('Invalid login'))),
      onData: (stream, session, cb) => {
        simpleParser(stream).then((m) => {
          inbox.push({ to: (session.envelope.rcptTo[0]?.address ?? '').toLowerCase(), subject: m.subject ?? '', text: m.text ?? '', user: session.user as string });
          cb();
        }, cb);
      },
    });
    await new Promise<void>((r) => smtp.listen(0, '127.0.0.1', r));
    for (const k of KEYS) saved[k] = process.env[k];
    Object.assign(process.env, {
      SMTP_HOST: '127.0.0.1', SMTP_PORT: '587', SMTP_USER: 'brevo-login@example.com', SMTP_PASS: 'smtp-key-for-tests', EMAIL_FROM: 'Pay with ARAF <no-reply@example.com>',
      SANDBOX_OTP_VIA_MERCHANT_EMAIL: 'true', SANDBOX_DEMO_FINANCING: 'true', SANDBOX_DEMO_STEP_DELAY_MS: '0',
      NODE_TLS_REJECT_UNAUTHORIZED: '0', // the local test server's self-signed certificate
    });
    h = await createHarness();
    // Point the mailer at the random local port (config only allows 587/465 for real services).
    const port = (smtp.server.address() as AddressInfo).port;
    const mailer = (h.app.get((await import('../src/common/providers.service')).ProvidersService) as any).for('SANDBOX').notifications.email.transport;
    mailer.transporter.options.port = port;
    mall = await onboardPartner(h, { name: 'Email Demo Store' });
    const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
    const keys = [...(await redis.keys('rl:idv-bvn:*')), ...(await redis.keys('rl:idv-ip:*'))];
    if (keys.length) await redis.del(...keys);
    await redis.quit();
  }, 180_000);

  afterAll(async () => {
    await h?.close();
    await new Promise<void>((r) => smtp?.close(() => r()));
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  async function until(pred: () => Mail | undefined, rounds = 15) {
    for (let i = 0; i < rounds; i++) {
      const m = pred();
      if (m) return m;
      await drain(h, 1);
      await new Promise((r) => setTimeout(r, 100));
    }
    return pred();
  }

  async function toCredit(email: string, bvn: string, dob: string) {
    const created = await createCheckout(h, mall, { ...cart(`EMAIL-${Date.now()}-${bvn}`, 100_000), customer: { email, phone: '+2348000000000' } });
    // The moment the shopper chooses Pay with ARAF (checkout created): "You chose Pay with ARAF for order …".
    const started = await until(() => inbox.find((m) => m.to === email && /you chose pay with araf/i.test(m.subject)));
    expect(started?.text).toMatch(/Nothing is approved yet/);
    expect(started?.text).toMatch(/₦100,000\.00/);
    const c = await openCheckout(h, created.body.session_id as string);
    await c.post('/consents', { consents: ['ARAF_REGISTRATION_TERMS', 'ARAF_PRIVACY_NOTICE', 'IDENTITY_VERIFICATION', 'CREDIT_ASSESSMENT', 'APPLICATION_PROCESSING'] });
    c.bvn = bvn;
    expect((await c.post('/identity', { bvn, date_of_birth: dob })).status).toBe(200);
    // 1. The checkout code arrives by email (sandbox demo), not on the sandbox SMS inbox.
    const otpMail = await until(() => inbox.find((m) => m.to === email && /verification code/i.test(m.subject)));
    expect(otpMail?.subject).toMatch(/verification code/i);
    expect(otpMail?.user).toBe('brevo-login@example.com');
    const code = /\b(\d{6})\b/.exec(otpMail!.text)![1];
    expect((await c.post('/identity/otp', { code })).status).toBe(200);
    return { c, reference: created.body.application_reference as string };
  }

  it('emails the checkout code and "declined"', async () => {
    const email = 'poor.credit.shopper@example.com';
    await toCredit(email, '22200000005', '1991-11-11'); // test BVN: poor credit → declined
    const declined = await until(() => inbox.find((m) => m.to === email && /update on your financing/i.test(m.subject)));
    expect(declined?.text).toMatch(/unable to offer financing/i);
  }, 120_000);

  it('emails the checkout code and "approved"', async () => {
    const email = 'good.credit.shopper@example.com';
    const { c } = await toCredit(email, '22200000019', '1990-01-19');
    await verifyAccount(c);
    await c.post('/income-profile', { income_profile: 'SALARY_EARNER' });
    await monoStatement(h, c);
    await drain(h, 2);
    const sel = await c.post('/offers/select', { tenor_months: 6 });
    expect(sel.status, JSON.stringify(sel.body)).toBe(200);
    expect((await acceptWithSignoff(c, sel.body.offer.id)).status).toBe(200);
    // The demo officer approves at ARAF; the customer gets the approval email.
    const approved = await until(() => inbox.find((m) => m.to === email && /financing approved/i.test(m.subject)), 25);
    expect(approved?.text).toMatch(/has been approved/i);
  }, 120_000);

  it('the SMTP settings are all-or-nothing and need a sender', () => {
    const base = { ...process.env, SMTP_HOST: undefined, SMTP_USER: undefined, SMTP_PASS: undefined, EMAIL_FROM: undefined, RESEND_API_KEY: undefined };
    expect(() => loadConfig({ ...base, SMTP_HOST: 'smtp-relay.brevo.com' })).toThrow(/SMTP_HOST, SMTP_USER and SMTP_PASS/);
    expect(() => loadConfig({ ...base, SMTP_HOST: 'smtp-relay.brevo.com', SMTP_USER: 'me@example.com', SMTP_PASS: 'x'.repeat(12) })).toThrow(/EMAIL_FROM is required/);
    // Both set: Resend is used and the SMTP settings are ignored (even half-filled ones), so the server still starts.
    expect(() => loadConfig({ ...base, SMTP_HOST: 'smtp-relay.brevo.com', SMTP_USER: 'me@example.com', SMTP_PASS: 'x'.repeat(12), EMAIL_FROM: 'a@b.co', RESEND_API_KEY: 're_x' })).not.toThrow();
    expect(() => loadConfig({ ...base, SMTP_HOST: 'smtp-relay.brevo.com', EMAIL_FROM: 'a@b.co', RESEND_API_KEY: 're_x' })).not.toThrow();
    expect(() => loadConfig({ ...base, SMTP_HOST: 'smtp-relay.brevo.com', SMTP_USER: 'me@example.com', SMTP_PASS: 'x'.repeat(12), EMAIL_FROM: 'a@b.co', SMTP_PORT: '25' })).toThrow(/SMTP_PORT/);
    expect(loadConfig({ ...base, SMTP_HOST: 'smtp-relay.brevo.com', SMTP_USER: 'me@example.com', SMTP_PASS: 'x'.repeat(12), EMAIL_FROM: 'Dear & Daily <no-reply@example.com>' }).SMTP_PORT).toBe(587);
  });
});
