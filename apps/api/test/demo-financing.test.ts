import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Redis from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { createHarness, drain, type Harness } from './harness';
import { acceptWithSignoff, cart, createCheckout, latestOtp, linkBackupCard, monoStatement, onboardPartner, openCheckout, verifyAccount, type CustomerAgent, type OnboardedPartner } from './flows';

/**
 * SANDBOX_DEMO_FINANCING: a Dear & Daily shopper goes through the whole simulated financing journey with a test BVN,
 * and the demo officer in the worker does the Bank staff steps. The order ends with a verified goods-release
 * authorisation (simulated vendor payment, no money) — the event Dear & Daily marks as paid.
 */
const SECRET = 'dd-handoff-test-secret-0123456789abcdef';
const CLIENT_ID = 'pay-with-araf-checkout';
const CALLBACK = 'http://localhost:3001/api/customer/auth/dear-daily/callback';
const ddRef = (ddUserId: string) => createHash('sha256').update(`dd-customer:${ddUserId}`).digest('hex');
const GOOD = { bvn: '22200000001', dob: '1990-04-12' };
const GOOD_NEW = { bvn: '22200000002' };
// Dear & Daily's purchase-token keys (the live server checks every Dear & Daily order with them at offer acceptance).
const { privateKey: ddPrivate, publicKey: ddPublic } = generateKeyPairSync('ed25519');
const DD_PUBLIC_DER_B64 = ddPublic.export({ type: 'spki', format: 'der' }).toString('base64');
const DD_PURCHASE_SECRET = 'dd-purchase-secret-0123456789abcdef0123';

class FakeDearDaily {
  server!: Server;
  codes = new Map<string, { id: string; email: string; name: string }>();
  orders = new Map<string, { order: string; userId: string; amountKobo: number }>();
  get url() {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async start() {
    this.server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        const url = new URL(req.url ?? '/', 'http://dd');
        if (req.method === 'GET' && url.pathname === '/api/araf/purchase/token') {
          // Dear & Daily signs a fresh purchase token for its own order (as src/app/api/araf/purchase/token does).
          if (req.headers['x-araf-handoff-secret'] !== DD_PURCHASE_SECRET) return void ((res.statusCode = 401), res.end('{}'));
          const o = this.orders.get(url.searchParams.get('order_reference') ?? '');
          if (!o) return void ((res.statusCode = 404), res.end('{}'));
          const iat = Math.floor(Date.now() / 1000);
          const claims = { iss: 'dear-daily', aud: 'pay-with-araf', merchant_id: 'dear-daily', customer_ref: ddRef(o.userId), order_reference: o.order, amount_kobo: o.amountKobo, currency: 'NGN', transaction_id: `dd-order-${o.order}-${Date.now()}`, iat, exp: iat + 600 };
          const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
          return void res.end(JSON.stringify({ token: `${payload}.${sign(null, Buffer.from(payload), ddPrivate).toString('base64url')}` }));
        }
        if (req.headers.authorization !== `Bearer ${SECRET}`) return void ((res.statusCode = 401), res.end('{}'));
        const user = this.codes.get((JSON.parse(body) as { code: string }).code);
        if (!user) return void ((res.statusCode = 400), res.end('{"error":"invalid_grant"}'));
        res.end(JSON.stringify({ subject: user.id, email: user.email, email_verified: true, full_name: user.name, phone: null, return_to: '/c/x' }));
      });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
  }
}

const ENV = ['ARAF_DD_HANDOFF_EXCHANGE_URL', 'ARAF_DD_HANDOFF_SECRET', 'ARAF_DD_HANDOFF_CLIENT_ID', 'ARAF_DD_HANDOFF_CALLBACK_URL', 'CUSTOMER_FINANCING_ENABLED', 'SANDBOX_DEMO_FINANCING', 'SANDBOX_DEMO_STEP_DELAY_MS', 'DD_APP_URL', 'DD_ARAF_HANDOFF_SECRET', 'DD_ARAF_HANDOFF_PUBLIC_KEY', 'REPAYMENT_MANDATE_PROVIDER'] as const;

describe('Sandbox demo financing: Dear & Daily order to a simulated, verified release', () => {
  let h: Harness;
  let dd: FakeDearDaily;
  let mall: OnboardedPartner;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    dd = new FakeDearDaily();
    await dd.start();
    for (const k of ENV) saved[k] = process.env[k];
    // Only the demo switch: financing itself is NOT switched on separately.
    Object.assign(process.env, { ARAF_DD_HANDOFF_EXCHANGE_URL: `${dd.url}/api/araf/handoff/exchange`, ARAF_DD_HANDOFF_SECRET: SECRET, ARAF_DD_HANDOFF_CLIENT_ID: CLIENT_ID, ARAF_DD_HANDOFF_CALLBACK_URL: CALLBACK, CUSTOMER_FINANCING_ENABLED: 'false', SANDBOX_DEMO_FINANCING: 'true', SANDBOX_DEMO_STEP_DELAY_MS: '0', DD_APP_URL: dd.url, DD_ARAF_HANDOFF_SECRET: DD_PURCHASE_SECRET, DD_ARAF_HANDOFF_PUBLIC_KEY: DD_PUBLIC_DER_B64, REPAYMENT_MANDATE_PROVIDER: 'ALTBANK' });
    h = await createHarness();
    mall = await onboardPartner(h, { name: 'Dear & Daily Demo' });
    const wh = await mall.portal.post('/api/partner-portal/webhooks', { url: h.receiver.url, events: [] });
    h.receiver.secret = wh.body.signing_secret;
  }, 180_000);

  afterAll(async () => {
    await h?.close();
    dd?.server.close();
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  /** A Dear & Daily shopper signed in through Dear & Daily, on a new order of their own, with the checkout open. */
  let n = 0;
  async function shopperCheckout(user: { id: string; email: string; name: string }) {
    const order = `DD-DEMO-${Date.now()}-${++n}`;
    const created = await createCheckout(h, mall, { ...cart(order, 100_000), customer_reference: ddRef(user.id) });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    dd.orders.set(order, { order, userId: user.id, amountKobo: 100_000 * 100 });
    const sessionId = created.body.session_id as string;
    const base = `/api/checkout/sessions/${sessionId}`;
    const code = `code-${user.id}-${n}-0123456789`;
    dd.codes.set(code, user);
    const agent = request.agent(h.http);
    expect((await agent.post('/api/customer/auth/dear-daily/exchange').send({ code, state: 'state-0123456789abcdef', nonce: 'nonce-0123456789abcdef', redirect_uri: CALLBACK, client_id: CLIENT_ID })).status).toBe(200);
    const open = await agent.post(`${base}/open`);
    expect(open.status, JSON.stringify(open.body)).toBe(200);
    const csrf = open.body.csrf_token as string;
    const c: CustomerAgent = {
      sessionId,
      post: (path, body) => agent.post(`${base}${path}`).set('x-csrf-token', csrf).send(body as object),
      get: (path) => agent.get(`${base}${path}`),
      state: async () => (await agent.get(`${base}/state`)).body,
    };
    expect((await c.post('/consents', { consents: ['ARAF_REGISTRATION_TERMS', 'ARAF_PRIVACY_NOTICE', 'IDENTITY_VERIFICATION', 'CREDIT_ASSESSMENT', 'APPLICATION_PROCESSING'] })).status).toBe(200);
    return { c, sessionId };
  }
  async function verifyBvn(x: { c: CustomerAgent; sessionId: string }, bvn: string, dob: string) {
    expect((await x.c.post('/identity', { bvn, date_of_birth: dob })).status).toBe(200);
    return x.c.post('/identity/otp', { code: await latestOtp(h, x.sessionId) });
  }

  it('runs from the test BVN to a goods release Dear & Daily can verify', async () => {
    const user = { id: 'cccccccc-0000-4000-8000-00000000000c', email: 'demo.shopper@example.com', name: 'Demo Shopper' };
    const order = `DD-DEMO-${Date.now()}`;
    const created = await createCheckout(h, mall, { ...cart(order, 100_000), customer_reference: ddRef(user.id) });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const sessionId = created.body.session_id as string;
    const reference = created.body.application_reference as string;
    const base = `/api/checkout/sessions/${sessionId}`;
    dd.orders.set(order, { order, userId: user.id, amountKobo: 100_000 * 100 });

    // Signed in through Dear & Daily, as the real panel is.
    dd.codes.set('code-demo-0123456789', user);
    const agent = request.agent(h.http);
    const ex = await agent.post('/api/customer/auth/dear-daily/exchange').send({ code: 'code-demo-0123456789', state: 'state-0123456789abcdef', nonce: 'nonce-0123456789abcdef', redirect_uri: CALLBACK, client_id: CLIENT_ID });
    expect(ex.status, JSON.stringify(ex.body)).toBe(200);
    const summary = await agent.get(base);
    expect(summary.status, JSON.stringify(summary.body)).toBe(200);
    expect(summary.body.financing_enabled).toBe(true);
    expect(summary.body.sandbox).toBe(true);

    const open = await agent.post(`${base}/open`);
    expect(open.status, JSON.stringify(open.body)).toBe(200);
    const csrf = open.body.csrf_token as string;
    const c: CustomerAgent = {
      sessionId,
      post: (path, body) => agent.post(`${base}${path}`).set('x-csrf-token', csrf).send(body as object),
      get: (path) => agent.get(`${base}${path}`),
      state: async () => (await agent.get(`${base}/state`)).body,
    };

    // A BVN that is not a sandbox test identity is refused: the demo never verifies a real person.
    expect((await c.post('/consents', { consents: ['ARAF_REGISTRATION_TERMS', 'ARAF_PRIVACY_NOTICE', 'IDENTITY_VERIFICATION', 'CREDIT_ASSESSMENT', 'APPLICATION_PROCESSING'] })).status).toBe(200);
    const unknown = await c.post('/identity', { bvn: '22412345678', date_of_birth: '1990-01-01', gender: 'female' });
    expect(unknown.body.error?.code, JSON.stringify(unknown.body)).toBe('IDENTITY_MISMATCH');

    // Customer steps (the demo officer never does these).
    c.bvn = GOOD.bvn;
    expect((await c.post('/identity', { bvn: GOOD.bvn, date_of_birth: GOOD.dob })).status).toBe(200);
    const otp = await c.post('/identity/otp', { code: await latestOtp(h, sessionId) });
    expect(otp.body.state, JSON.stringify(otp.body)).toBe('ACCOUNT_VERIFICATION_PENDING');
    expect((await verifyAccount(c)).body.state).toBe('ACCOUNT_VERIFIED');
    expect((await c.post('/income-profile', { income_profile: 'SALARY_EARNER' })).body.state).toBe('STATEMENT_PENDING');
    expect((await monoStatement(h, c)).status).toBe(200);
    await drain(h, 1);
    expect((await c.state()).state).toBe('ELIGIBLE');
    const sel = await c.post('/offers/select', { tenor_months: 6 });
    expect(sel.status, JSON.stringify(sel.body)).toBe(200);
    const acc = await acceptWithSignoff(c, sel.body.offer.id);
    expect(acc.status, JSON.stringify(acc.body)).toBe(200);
    // Dear & Daily's signed purchase token was fetched, verified against the linked account, and used once.
    const tokens = await h.prisma.$queryRaw<Array<{ consumedAt: Date | null }>>`SELECT "consumedAt" FROM "dd_purchase_handoff_tokens" WHERE "orderReference" = ${order}`;
    expect(tokens.length).toBe(1);
    expect(tokens[0].consumedAt).not.toBeNull();

    // The demo officer takes the ARAF review through to approval (officer recommends, a different approver approves).
    await drain(h, 8);
    const app = () => h.prisma.financingApplication.findUniqueOrThrow({ where: { reference } });
    expect((await app()).status).toBe('DOCUMENTATION_PENDING');
    const simCase = await h.prisma.simArafCase.findFirstOrThrow({ where: { applicationRef: reference }, include: { actions: true } });
    expect(simCase.stage).toBe('APPROVED');
    const recommend = simCase.actions.find((a) => a.action === 'RECOMMEND_APPROVAL')!;
    const approve = simCase.actions.find((a) => a.action === 'APPROVE')!;
    expect(recommend.actorName).toMatch(/simulated/i);
    expect(approve.actorName).toMatch(/simulated/i);
    expect(approve.actorId).not.toBe(recommend.actorId);

    // Customer signs, sets up the mandate and the backup card.
    await c.post('/documents/otp', { purpose: 'DOCUMENT_SIGNING' });
    expect((await c.post('/documents/sign', { code: await latestOtp(h, sessionId) })).body.state).toBe('MANDATE_PENDING');
    // Repayments: a standing debit on the customer's own AltBank account, authorised with a code. No Remita.
    expect((await c.state()).mandate.provider).toBe('ALTBANK');
    expect((await c.post('/mandate/start')).body.error.code).toBe('INVALID_STATE');
    expect((await c.post('/mandate/authorise', { code: '000000' })).status).toBeGreaterThanOrEqual(400); // no code issued yet
    await c.post('/documents/otp', { purpose: 'MANDATE_AUTHORISATION' });
    const wrong = await c.post('/mandate/authorise', { code: '000001' });
    expect(wrong.status).toBeGreaterThanOrEqual(400);
    await c.post('/documents/otp', { purpose: 'MANDATE_AUTHORISATION' });
    const authorised = await c.post('/mandate/authorise', { code: await latestOtp(h, sessionId) });
    expect(authorised.body.mandate).toMatchObject({ status: 'ACTIVE', provider: 'ALTBANK' });
    expect(authorised.body.mandate.reference).toMatch(/^ALTDD-SBX-/);
    expect(authorised.body.state).toBe('MANDATE_PENDING'); // the backup card is still required
    expect((await c.post('/documents/otp', { purpose: 'MANDATE_AUTHORISATION' })).body.error.code).toBe('INVALID_STATE');
    const mrow = await h.prisma.repaymentMandate.findUniqueOrThrow({ where: { applicationId: (await app()).id } });
    expect(mrow.provider).toBe('ALTBANK');
    const hist = await h.prisma.stateTransition.findMany({ where: { machine: 'MANDATE', entityId: mrow.id }, orderBy: { createdAt: 'asc' } });
    expect(hist.map((t) => t.toState)).toEqual(['INITIATED', 'AWAITING_AUTHORIZATION', 'ACTIVE']);
    expect((await linkBackupCard(h, c)).body.state).toBe('BOOKING_PENDING');

    // The demo officer books, raises the payment, the approver approves it, the simulator "pays", possession recorded.
    for (let i = 0; i < 12 && (await app()).status !== 'VENDOR_PAYMENT_CONFIRMED'; i++) await drain(h, 1);
    await drain(h, 3);
    expect((await app()).status).toBe('VENDOR_PAYMENT_CONFIRMED');
    const appId = (await app()).id;
    const ins = await h.prisma.vendorPaymentInstruction.findFirstOrThrow({ where: { applicationId: appId, status: 'CONFIRMED' } });
    expect(ins.isSimulated).toBe(true);
    expect(ins.initiatedById).toBe('demo-officer');
    expect(ins.approvedById).toBe('demo-approver');
    const possession = await h.prisma.contractualCondition.findFirstOrThrow({ where: { applicationId: appId, code: 'POSSESSION_EVIDENCED' } });
    expect(possession.status).toBe('SATISFIED');
    // Not released yet: the customer has not executed the sale.
    expect(await h.prisma.releaseAuthorization.count({ where: { applicationId: appId } })).toBe(0);

    // Customer executes the sale contract → the release gate authorises the release.
    await c.post('/documents/otp', { purpose: 'SALE_CONTRACT' });
    const sale = await c.post('/sale-contract/sign', { code: await latestOtp(h, sessionId) });
    expect(sale.status, JSON.stringify(sale.body)).toBe(200);
    expect((await app()).status).toBe('RELEASE_AUTHORIZED');
    await drain(h);
    const released = h.receiver.events('goods.release_authorized').find((e) => e.body.data.merchant_order_reference === order);
    expect(released?.valid).toBe(true);
    expect(released!.body.data).toMatchObject({ application_reference: reference, payment_status: 'CONFIRMED', release_authorized: true, simulated: true });

    // What Dear & Daily checks before marking the order paid: the authoritative, simulated, not-live release record.
    const rel = await request(h.http).get(`/api/v1/releases/${released!.body.data.release_reference}`).set('Authorization', `Bearer ${mall.apiKey}`);
    expect(rel.body).toMatchObject({ status: 'AUTHORIZED', release_authorized: true, payment_status: 'CONFIRMED', simulated: true, livemode: false, merchant_order_reference: order });
  }, 180_000);

  it('one account per BVN: a BVN already on another account, or a second BVN on one account, is refused', async () => {
    const first = { id: 'dddddddd-0000-4000-8000-00000000000d', email: 'first@example.com', name: 'First Tester' };
    const second = { id: 'eeeeeeee-0000-4000-8000-00000000000e', email: 'second@example.com', name: 'Second Tester' };
    // First account takes the new-customer test BVN.
    const a = await verifyBvn(await shopperCheckout(first), GOOD_NEW.bvn, '1993-09-03');
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    // Another account, even with the right code for that BVN, cannot use it.
    const b = await verifyBvn(await shopperCheckout(second), GOOD_NEW.bvn, '1993-09-03');
    expect(b.status).toBe(409);
    expect(b.body.error.code).toBe('BVN_LINKED_TO_OTHER_ACCOUNT');
    // The first account cannot switch to a different BVN on a later order (GOOD.bvn belongs to the demo shopper).
    const third = { id: 'ffffffff-0000-4000-8000-00000000000f', email: 'third@example.com', name: 'Third Tester' };
    expect((await verifyBvn(await shopperCheckout(third), '22200000003', '1988-01-22')).status).toBe(200);
    const again = await verifyBvn(await shopperCheckout(third), '22200000004', '1985-06-30');
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ACCOUNT_HAS_OTHER_BVN');
    // The same account with its own BVN is fine on every order.
    expect((await verifyBvn(await shopperCheckout(first), GOOD_NEW.bvn, '1993-09-03')).status).toBe(200);
    const linked = await h.prisma.customerPortalAccount.findFirstOrThrow({ where: { email: first.email } });
    expect(linked.customerId).toBeTruthy();
  }, 120_000);

  it('the demo switch is refused outside a sandbox deployment, with live operations, or with real providers', () => {
    const base = { ...process.env, SANDBOX_DEMO_FINANCING: 'true', CUSTOMER_FINANCING_ENABLED: 'false' };
    expect(loadConfig({ ...base, APP_ENV: 'sandbox', PLATFORM_ENVIRONMENT: 'SANDBOX', ARAF_MODE: 'simulator' }).CUSTOMER_FINANCING_ENABLED).toBe(true);
    expect(() => loadConfig({ ...base, APP_ENV: 'sandbox', ARAF_MODE: 'connected', ARAF_BASE_URL: 'https://araf.example.com', ARAF_INTEGRATION_SECRET: 'x'.repeat(40) })).toThrow(/ARAF_MODE=simulator/);
    // SeedFi staging may be connected (only dummy answers are accepted, see the SeedFi adapter tests); Periculum may not.
    expect(loadConfig({ ...base, APP_ENV: 'sandbox', SEEDFI_MODE: 'connected', SEEDFI_BASE_URL: 'https://stg-loan-engine.theseedfi.com', SEEDFI_API_KEY: 'k'.repeat(20) }).SEEDFI_MODE).toBe('connected');
    expect(() => loadConfig({ ...base, APP_ENV: 'sandbox', PERICULUM_MODE: 'connected', PERICULUM_CLIENT_ID: 'id', PERICULUM_CLIENT_SECRET: 's'.repeat(20) })).toThrow(/PERICULUM_MODE/);
    expect(() => loadConfig({ ...base, APP_ENV: 'sandbox', PAYSTACK_MODE: 'connected', PAYSTACK_SECRET_KEY: 'sk_live_' + 'x'.repeat(20) })).toThrow(/TEST secret key/);
    expect(() => loadConfig({ ...base, APP_ENV: 'production', PLATFORM_ENVIRONMENT: 'PRODUCTION' })).toThrow(/only allowed in a sandbox/);
    // Without the switch, financing still needs the real connection outside tests.
    expect(() => loadConfig({ ...base, APP_ENV: 'sandbox', SANDBOX_DEMO_FINANCING: 'false', CUSTOMER_FINANCING_ENABLED: 'true' })).toThrow(/approved ARAF connection/);
  });
});

/** SeedFi STAGING connected in the demo: the test-BVN checkout is scored by SeedFi (dummy data), not the simulator. */
describe('Sandbox demo financing with the SeedFi staging key', () => {
  let h: Harness;
  let seedfi: Server;
  let mall: OnboardedPartner;
  const calls: Array<{ bvn?: string; key?: string }> = [];
  let answerDummy = true;
  const KEYS = ['SANDBOX_DEMO_FINANCING', 'SANDBOX_DEMO_STEP_DELAY_MS', 'CUSTOMER_FINANCING_ENABLED', 'SEEDFI_MODE', 'SEEDFI_BASE_URL', 'SEEDFI_API_KEY'] as const;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    seedfi = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        calls.push({ bvn: (JSON.parse(body || '{}') as { bvn?: string }).bvn, key: req.headers['x-api-key'] as string });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ credit_score: { overall_seedfi_score: 705, reviewed_seedfi_score: 701.8, user_has_credit_history: true, ...(answerDummy ? { is_dummy_data: true } : {}) } }));
      });
    });
    await new Promise<void>((r) => seedfi.listen(0, '127.0.0.1', r));
    for (const k of KEYS) saved[k] = process.env[k];
    Object.assign(process.env, { SANDBOX_DEMO_FINANCING: 'true', SANDBOX_DEMO_STEP_DELAY_MS: '0', CUSTOMER_FINANCING_ENABLED: 'false', SEEDFI_MODE: 'connected', SEEDFI_BASE_URL: `http://127.0.0.1:${(seedfi.address() as AddressInfo).port}`, SEEDFI_API_KEY: 'seedfi-staging-test-key' });
    h = await createHarness();
    mall = await onboardPartner(h, { name: 'SeedFi Staging Demo' });
    // All test files share one database per run: expire any earlier score for these two test BVNs so that
    // SeedFi is asked again (a still-valid score is otherwise correctly reused).
    const earlier = await h.prisma.customer.findMany({ where: { environment: 'SANDBOX', bvnLast4: { in: ['0017', '0018'] } }, select: { id: true } });
    await h.prisma.creditAssessment.updateMany({ where: { customerId: { in: earlier.map((x) => x.id) } }, data: { validUntil: new Date(0) } });
    // The per-BVN daily identity limit lives in the shared local Redis; repeated local runs of the whole suite
    // can use it up for these test BVNs. Reset only those counters so this file stands on its own.
    const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
    const keys = [...(await redis.keys('rl:idv-bvn:*')), ...(await redis.keys('rl:idv-ip:*'))];
    if (keys.length) await redis.del(...keys);
    await redis.quit();
  }, 180_000);

  afterAll(async () => {
    await h?.close();
    seedfi?.close();
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  async function toCreditCheck(order: string, who: { bvn: string; dob: string }) {
    const created = await createCheckout(h, mall, cart(order, 100_000));
    const c = await openCheckout(h, created.body.session_id as string);
    await c.post('/consents', { consents: ['ARAF_REGISTRATION_TERMS', 'ARAF_PRIVACY_NOTICE', 'IDENTITY_VERIFICATION', 'CREDIT_ASSESSMENT', 'APPLICATION_PROCESSING'] });
    c.bvn = who.bvn;
    await c.post('/identity', { bvn: who.bvn, date_of_birth: who.dob });
    await c.post('/identity/otp', { code: await latestOtp(h, c.sessionId) });
    await verifyAccount(c);
    await c.post('/income-profile', { income_profile: 'SALARY_EARNER' });
    await monoStatement(h, c);
    await drain(h, 2);
    const app = await h.prisma.financingApplication.findUniqueOrThrow({ where: { reference: created.body.application_reference } });
    return { c, app };
  }

  it('scores the test BVN with SeedFi staging and continues', async () => {
    // Fresh test BVNs: a customer's still-valid score is reused instead of calling SeedFi again.
    const { c, app } = await toCreditCheck(`SEEDFI-STG-${Date.now()}`, { bvn: '22200000017', dob: '1990-01-17' });
    expect(calls.at(-1), `app ${app.status}; ${JSON.stringify(await h.prisma.identityVerification.findMany({ where: { applicationId: app.id }, select: { status: true } }))}`).toMatchObject({ bvn: '22200000017', key: 'seedfi-staging-test-key' });
    const a = await h.prisma.creditAssessment.findFirstOrThrow({ where: { applicationId: app.id }, orderBy: { createdAt: 'desc' } });
    expect(a.score).toBe(701); // the reviewed score from SeedFi, rounded down (the simulator would have said 720)
    expect((await c.state()).state).toBe('ELIGIBLE');
  }, 120_000);

  it('refuses a live (non-dummy) SeedFi answer in the demo', async () => {
    answerDummy = false;
    const { app } = await toCreditCheck(`SEEDFI-LIVE-${Date.now()}`, { bvn: '22200000018', dob: '1990-01-18' });
    expect(calls.at(-1)?.bvn).toBe('22200000018');
    answerDummy = true;
    expect(await h.prisma.creditAssessment.count({ where: { applicationId: app.id, score: { not: null } } })).toBe(0);
    expect(app.status).not.toBe('ELIGIBLE');
  }, 120_000);
});
