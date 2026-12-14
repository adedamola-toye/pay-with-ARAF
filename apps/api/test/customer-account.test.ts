import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, drain, type Harness } from './harness';
import { acceptWithSignoff, cart, createCheckout, monoStatement, onboardPartner, openCheckout, verifyAccount, verifyIdentity, type CustomerAgent, type OnboardedPartner } from './flows';
import { AccountService } from '../src/customer-account/account.service';
import { CryptoService } from '../src/common/crypto.service';

const BVN = '22200000001';
const DOB = '1990-04-12';

/** ARAF customer registration, cross-merchant identity, dashboard access, sign-off and isolation. */
describe('ARAF customer accounts', () => {
  let h: Harness;
  let mallA: OnboardedPartner;
  let mallB: OnboardedPartner;
  let accounts: AccountService;

  beforeAll(async () => {
    h = await createHarness();
    mallA = await onboardPartner(h, { name: 'AcctMallA' });
    mallB = await onboardPartner(h, { name: 'AcctMallB' });
    accounts = h.app.get(AccountService);
  }, 240_000);
  afterAll(async () => h?.close());

  async function checkout(p: OnboardedPartner, order: string) {
    const created = await createCheckout(h, p, cart(order));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return { c: await openCheckout(h, created.body.session_id), ref: created.body.application_reference as string, sessionId: created.body.session_id as string };
  }

  async function toOfferPresented(c: CustomerAgent) {
    expect((await verifyAccount(c)).body.state).toBe('ACCOUNT_VERIFIED');
    expect((await c.post('/income-profile', { income_profile: 'SALARY_EARNER' })).body.state).toBe('STATEMENT_PENDING');
    expect((await monoStatement(h, c)).status).toBe(200);
    await drain(h, 1);
    expect((await c.state()).state).toBe('ELIGIBLE');
    const sel = await c.post('/offers/select', { tenor_months: 12 });
    expect(sel.status, JSON.stringify(sel.body)).toBe(200);
    return sel.body.offer.id as string;
  }

  let customerId: string;

  it('1 · a new customer registering through merchant A gets one ARAF account, attribution and signed registration evidence', async () => {
    const { c, ref } = await checkout(mallA, `ACC-${Date.now()}-A`);
    const otp = await verifyIdentity(h, c, BVN, DOB);
    expect(otp.status, JSON.stringify(otp.body)).toBe(200);
    const app = await h.prisma.financingApplication.findUniqueOrThrow({ where: { reference: ref } });
    customerId = app.customerId!;
    const cust = await h.prisma.customer.findUniqueOrThrow({ where: { id: customerId }, include: { acquisition: true, authProfile: true } });
    expect(cust.customerCode).toMatch(/^ARAF-C-[A-Z0-9]{10}$/);
    expect(cust.registeredAt).not.toBeNull();
    expect(cust.phoneEncrypted).toBeTruthy();
    expect(cust.acquisition?.partnerId).toBe(mallA.id);
    expect(cust.acquisition?.firstApplicationId).toBe(app.id);
    expect(cust.authProfile).not.toBeNull();
    const reg = await h.prisma.acceptanceRecord.findFirstOrThrow({ where: { customerId, acceptanceType: 'REGISTRATION' } });
    expect(reg.documentType).toBe('REGISTRATION_TERMS');
    expect(accounts.verifyAcceptanceRecord(reg)).toBe(true);
    // The welcome email is queued, with no BVN, password or code in it.
    await drain(h, 2);
    const welcome = await h.prisma.notification.findFirst({ where: { templateCode: 'CUSTOMER_WELCOME', applicationId: app.id } });
    expect(welcome).not.toBeNull();
    expect(JSON.stringify(welcome)).not.toContain(BVN);
  });

  it('3 · a repeat/duplicate registration never creates a second customer or a second registration record', async () => {
    const before = await h.prisma.customer.count({ where: { bvnLast4: BVN.slice(-4) } });
    const { c } = await checkout(mallA, `ACC-${Date.now()}-DUP`);
    expect((await verifyIdentity(h, c, BVN, DOB)).status).toBe(200);
    expect(await h.prisma.customer.count({ where: { bvnLast4: BVN.slice(-4) } })).toBe(before);
    expect(await h.prisma.acceptanceRecord.count({ where: { customerId, acceptanceType: 'REGISTRATION' } })).toBe(1);
    expect(await h.prisma.customerAcquisition.count({ where: { customerId } })).toBe(1);
  });

  it('3b · provisioning is race-safe: concurrent calls produce exactly one winner', async () => {
    const app = await h.prisma.financingApplication.findFirstOrThrow({ where: { customerId } });
    const cust = await h.prisma.customer.findUniqueOrThrow({ where: { id: customerId } });
    const actor = { type: 'SYSTEM' as const };
    const results = await Promise.all(
      Array.from({ length: 5 }, () => h.prisma.$transaction((tx) => accounts.provision(tx, app, { id: cust.id, firstName: cust.firstName, email: cust.email, registeredAt: cust.registeredAt }, null, { actor, authMethod: 'TEST' }))),
    );
    expect(results.filter((r) => r.created).length).toBe(0); // already registered: nobody "wins" again
    expect(await h.prisma.customerAcquisition.count({ where: { customerId } })).toBe(1);
  });

  it('2 · the same customer purchasing at a different merchant reuses the ARAF identity; acquisition is not overwritten', async () => {
    const { c, ref } = await checkout(mallB, `ACC-${Date.now()}-B`);
    expect((await verifyIdentity(h, c, BVN, DOB)).status).toBe(200);
    const app = await h.prisma.financingApplication.findUniqueOrThrow({ where: { reference: ref } });
    expect(app.customerId).toBe(customerId);
    const acq = await h.prisma.customerAcquisition.findUniqueOrThrow({ where: { customerId } });
    expect(acq.partnerId).toBe(mallA.id); // origin stays merchant A
    const links = await h.prisma.customerMerchantRelationship.findMany({ where: { customerId } });
    expect(links.map((l) => l.partnerId).sort()).toEqual([mallA.id, mallB.id].sort());
  });

  it('4 · merchant metrics are scoped to the merchant and expose no customer rows', async () => {
    const a = await accounts.partnerMetrics(mallA.id, 'SANDBOX');
    const b = await accounts.partnerMetrics(mallB.id, 'SANDBOX');
    expect(a.new_araf_registrations).toBeGreaterThanOrEqual(1);
    expect(b.new_araf_registrations).toBe(0);
    expect(b.returning_araf_customers).toBeGreaterThanOrEqual(1);
    const viaPortal = await mallB.portal.get('/api/partner-portal/customer-metrics');
    expect(viaPortal.status, JSON.stringify(viaPortal.body)).toBe(200);
    expect(JSON.stringify(viaPortal.body)).not.toMatch(/bvn|customerId|firstName/i);
  });

  describe('dashboard login (passwordless) and isolation', () => {
    const agent = () => request.agent(h.http);
    async function loginCode(): Promise<string> {
      const cust = await h.prisma.customer.findUniqueOrThrow({ where: { id: customerId } });
      const phone = h.app.get(CryptoService).decrypt(cust.phoneEncrypted!, `customer-phone:${customerId}`);
      const msg = await h.prisma.sandboxMessage.findFirstOrThrow({ where: { destination: phone, body: { contains: 'sign-in code' } }, orderBy: { createdAt: 'desc' } });
      return /code is (\d{6})/.exec(msg.body)![1];
    }

    it('5 · the OTP request answers identically for a registered and an unknown BVN (no enumeration)', async () => {
      const known = await request(h.http).post('/api/customer/auth/otp/request').send({ bvn: BVN });
      const unknown = await request(h.http).post('/api/customer/auth/otp/request').send({ bvn: '99999999999' });
      expect(known.status).toBe(200);
      expect(unknown.status).toBe(200);
      expect(known.body).toEqual(unknown.body);
    });

    it('6 · wrong code, then correct code signs in once; the code cannot be replayed; the dashboard needs the cookie', async () => {
      expect((await request(h.http).get('/api/customer/profile')).status).toBe(401);
      await request(h.http).post('/api/customer/auth/otp/request').send({ bvn: BVN });
      const code = await loginCode();
      const wrong = await request(h.http).post('/api/customer/auth/otp/verify').send({ bvn: BVN, code: code === '000000' ? '111111' : '000000' });
      expect(wrong.status).toBe(401);
      expect(wrong.body.error.code).toBe('CUSTOMER_AUTH_FAILED');
      const a = agent();
      const ok = await a.post('/api/customer/auth/otp/verify').send({ bvn: BVN, code });
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      const profile = await a.get('/api/customer/profile');
      expect(profile.status).toBe(200);
      expect(profile.body.customer_id).toMatch(/^ARAF-C-/);
      expect(JSON.stringify(profile.body)).not.toContain(BVN); // BVN is masked
      const replay = await agent().post('/api/customer/auth/otp/verify').send({ bvn: BVN, code });
      expect(replay.status).toBe(401);
      // Mutating calls need the CSRF token as well as the cookie.
      expect((await a.post('/api/customer/auth/logout').send({})).status).toBe(403);
      expect((await a.post('/api/customer/auth/logout').set('x-csrf-token', ok.body.csrf_token).send({})).status).toBe(200);
      expect((await a.get('/api/customer/profile')).status).toBe(401);
    });

    it('7 · a customer sees all their own applications across merchants, and a merchant API key cannot reach the dashboard', async () => {
      await request(h.http).post('/api/customer/auth/otp/request').send({ bvn: BVN });
      const a = agent();
      const ok = await a.post('/api/customer/auth/otp/verify').send({ bvn: BVN, code: await loginCode() });
      expect(ok.status).toBe(200);
      const apps = await a.get('/api/customer/applications');
      expect(apps.status).toBe(200);
      const merchants = new Set(apps.body.applications.map((x: { merchant: string }) => x.merchant));
      expect(merchants.size).toBeGreaterThanOrEqual(2);
      const viaKey = await request(h.http).get('/api/customer/applications').set('Authorization', `Bearer ${mallA.apiKey}`);
      expect(viaKey.status).toBe(401);
    });

    it('8 · another customer cannot read this customer’s acceptance record by guessing the reference (404, not 403)', async () => {
      const mine = await h.prisma.financingApplication.findFirstOrThrow({ where: { customerId } });
      const { c } = await checkout(mallA, `ACC-${Date.now()}-OTHER`);
      expect((await verifyIdentity(h, c, '22200000002', '1993-09-03')).status).toBeLessThan(500);
      const other = await h.prisma.financingApplication.findFirstOrThrow({ where: { checkoutSessionId: c.sessionId } });
      expect(other.customerId).not.toBe(customerId);
      const otherCustomer = await h.prisma.customer.findUniqueOrThrow({ where: { id: other.customerId! } });
      const phone = h.app.get(CryptoService).decrypt(otherCustomer.phoneEncrypted!, `customer-phone:${otherCustomer.id}`);
      await request(h.http).post('/api/customer/auth/otp/request').send({ bvn: '22200000002' });
      const msg = await h.prisma.sandboxMessage.findFirstOrThrow({ where: { destination: phone, body: { contains: 'sign-in code' } }, orderBy: { createdAt: 'desc' } });
      const a = agent();
      expect((await a.post('/api/customer/auth/otp/verify').send({ bvn: '22200000002', code: /code is (\d{6})/.exec(msg.body)![1] })).status).toBe(200);
      const res = await a.get(`/api/customer/applications/${mine.reference}/acceptance-record`);
      expect(res.status).toBe(404);
    });
  });

  describe('Stage D sign-off', () => {
    it('9 · confirming without the declaration or with a stale/forged hash is refused; the right hash records immutable evidence', async () => {
      const { c, ref } = await checkout(mallA, `ACC-${Date.now()}-SO`);
      expect((await verifyIdentity(h, c, BVN, DOB)).status).toBe(200);
      const offerId = await toOfferPresented(c);

      const noDecl = await c.post('/offers/accept', { offer_id: offerId, accept_terms: true });
      expect(noDecl.status).toBe(422);
      expect(noDecl.body.error.code).toBe('SIGNOFF_DECLARATION_REQUIRED');

      const forged = await c.post('/offers/accept', { offer_id: offerId, accept_terms: true, declaration_accepted: true, summary_hash: 'f'.repeat(64) });
      expect(forged.status).toBe(409);
      expect(forged.body.error.code).toBe('SIGNOFF_STALE');
      expect((await c.state()).state).toBe('OFFER_PRESENTED'); // nothing was submitted

      const so = await c.get(`/signoff?offer_id=${offerId}`);
      expect(so.body.summary.customer.bvn).toMatch(/^•+\d{4}$/);
      expect(so.body.summary.declaration.text).toContain('I confirm that the information provided is accurate');
      const ok = await acceptWithSignoff(c, offerId);
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);

      const app = await h.prisma.financingApplication.findUniqueOrThrow({ where: { reference: ref } });
      const rec = await h.prisma.acceptanceRecord.findFirstOrThrow({ where: { applicationId: app.id, acceptanceType: 'APPLICATION_SIGNOFF' } });
      expect(accounts.verifyAcceptanceRecord(rec)).toBe(true);
      expect(JSON.parse(rec.snapshot).application_reference).toBe(ref);

      // Evidence is immutable: the database refuses UPDATE and DELETE.
      await expect(h.prisma.acceptanceRecord.update({ where: { id: rec.id }, data: { status: 'REVOKED' } })).rejects.toThrow(/append-only/);
      await expect(h.prisma.acceptanceRecord.delete({ where: { id: rec.id } })).rejects.toThrow(/append-only/);
      // And a tampered copy no longer verifies.
      expect(accounts.verifyAcceptanceRecord({ ...rec, snapshot: rec.snapshot.replace('"tenor_months":12', '"tenor_months":6') })).toBe(false);
    });

    it('10 · a material change after review (different tenor) invalidates the earlier confirmation', async () => {
      const { c } = await checkout(mallA, `ACC-${Date.now()}-STALE`);
      expect((await verifyIdentity(h, c, BVN, DOB)).status).toBe(200);
      const offerId = await toOfferPresented(c);
      const before = (await c.get(`/signoff?offer_id=${offerId}`)).body.summary_hash as string;
      const sel6 = await c.post('/offers/select', { tenor_months: 6 });
      expect(sel6.status, JSON.stringify(sel6.body)).toBe(200);
      const newOffer = sel6.body.offer.id as string;
      const after = (await c.get(`/signoff?offer_id=${newOffer}`)).body.summary_hash as string;
      expect(after).not.toBe(before);
      const stale = await c.post('/offers/accept', { offer_id: newOffer, accept_terms: true, declaration_accepted: true, summary_hash: before });
      expect(stale.body.error.code).toBe('SIGNOFF_STALE');
    });
  });

  it('11 · registration terms are required: identity cannot start without them', async () => {
    const { c } = await checkout(mallA, `ACC-${Date.now()}-NOTERMS`);
    const missing = await c.post('/consents', { consents: ['IDENTITY_VERIFICATION', 'CREDIT_ASSESSMENT', 'APPLICATION_PROCESSING'] });
    expect(missing.status).toBe(422);
    expect(missing.body.error.code).toBe('CONSENT_REQUIRED');
  });

  it('12 · the checkout hands over to the dashboard with a single-use token', async () => {
    const { c } = await checkout(mallA, `ACC-${Date.now()}-HAND`);
    expect((await verifyIdentity(h, c, BVN, DOB)).status).toBe(200);
    const issued = await c.post('/dashboard-session');
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    const token = issued.body.handoff_token as string;
    const a = request.agent(h.http);
    const first = await a.post('/api/customer/auth/handoff').send({ token });
    expect(first.status).toBe(200);
    expect((await a.get('/api/customer/profile')).status).toBe(200);
    expect((await request(h.http).post('/api/customer/auth/handoff').send({ token })).status).toBe(401); // replay
  });

  it('13 · admin acquisition metrics are aggregate-only and every metric is defined', async () => {
    const m = await accounts.adminMetrics({});
    expect(m.total_registered_customers).toBeGreaterThanOrEqual(2);
    expect(Object.keys(m.definitions).length).toBeGreaterThan(5);
    expect(JSON.stringify(m)).not.toMatch(/bvn|firstName/i);
  });
});
