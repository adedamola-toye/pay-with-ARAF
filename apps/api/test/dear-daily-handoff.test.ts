import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, drain, type Harness } from './harness';
import { cart, createCheckout, onboardPartner, type OnboardedPartner } from './flows';

/**
 * Dear & Daily → Pay with ARAF: the customer, already signed in at Dear & Daily, lands on their own checkout signed
 * in to Pay with ARAF (Dear & Daily sign-in, no Pay with ARAF sign-in or sign-up screen). Here a stand-in for Dear &
 * Daily's code-exchange endpoint returns the signed-in Dear & Daily user for each one-time code.
 */
const SECRET = 'dd-handoff-test-secret-0123456789abcdef';
const CLIENT_ID = 'pay-with-araf-checkout';
const CALLBACK = 'http://localhost:3001/api/customer/auth/dear-daily/callback';
const ddRef = (ddUserId: string) => createHash('sha256').update(`dd-customer:${ddUserId}`).digest('hex');

class FakeDearDaily {
  server!: Server;
  /** one-time code → the Dear & Daily user it was issued to */
  codes = new Map<string, { id: string; email: string; name: string }>();
  get url() {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async start() {
    this.server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const send = (status: number, json: unknown) => {
          res.statusCode = status;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(json));
        };
        if (req.headers.authorization !== `Bearer ${SECRET}`) return send(401, { error: 'unauthorized' });
        const { code } = JSON.parse(body) as { code: string };
        const user = this.codes.get(code);
        this.codes.delete(code); // single use, as Dear & Daily does
        if (!user) return send(400, { error: 'invalid_grant' });
        // `issuer` is deliberately odd: Pay with ARAF must not take the provider name from the response.
        return send(200, { issuer: 'something-else', subject: user.id, email: user.email, email_verified: true, full_name: user.name, phone: null, return_to: '/c/x' });
      });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
  }
}

const ENV = ['ARAF_DD_HANDOFF_EXCHANGE_URL', 'ARAF_DD_HANDOFF_SECRET', 'ARAF_DD_HANDOFF_CLIENT_ID', 'ARAF_DD_HANDOFF_CALLBACK_URL', 'CUSTOMER_FINANCING_ENABLED'] as const;

describe('Dear & Daily sign-in into the customer\'s own checkout', () => {
  let h: Harness;
  let dd: FakeDearDaily;
  let mall: OnboardedPartner;
  const saved: Record<string, string | undefined> = {};
  let n = 0;

  /** The browser of a Dear & Daily customer after the automatic Dear & Daily sign-in. */
  async function signedInAs(user: { id: string; email: string; name: string }) {
    const code = `code-${user.id}-${++n}-0123456789`;
    dd.codes.set(code, user);
    const agent = request.agent(h.http);
    const res = await agent
      .post('/api/customer/auth/dear-daily/exchange')
      .send({ code, state: 'state-0123456789abcdef', nonce: 'nonce-0123456789abcdef', redirect_uri: CALLBACK, client_id: CLIENT_ID });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return Object.assign(agent, { csrf: res.body.csrf_token as string });
  }

  beforeAll(async () => {
    dd = new FakeDearDaily();
    await dd.start();
    for (const k of ENV) saved[k] = process.env[k];
    Object.assign(process.env, { ARAF_DD_HANDOFF_EXCHANGE_URL: `${dd.url}/api/araf/handoff/exchange`, ARAF_DD_HANDOFF_SECRET: SECRET, ARAF_DD_HANDOFF_CLIENT_ID: CLIENT_ID, ARAF_DD_HANDOFF_CALLBACK_URL: CALLBACK, CUSTOMER_FINANCING_ENABLED: 'false' }); // the demo: no BVN, credit or ARAF
    h = await createHarness();
    mall = await onboardPartner(h, { name: 'Dear & Daily Test' });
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

  it('Mr A sees his own cart; Mr B and signed-out visitors see nothing', async () => {
    const mrA = { id: 'aaaaaaaa-0000-4000-8000-00000000000a', email: 'mr.a@example.com', name: 'Mr A' };
    const mrB = { id: 'bbbbbbbb-0000-4000-8000-00000000000b', email: 'mr.b@example.com', name: 'Mr B' };
    const order = `DD-${Date.now()}`;
    const created = await createCheckout(h, mall, { ...cart(order), customer_reference: ddRef(mrA.id) });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const path = `/api/checkout/sessions/${created.body.session_id}`;

    // Not signed in yet: the page is told to send the browser through Dear & Daily sign-in.
    const anon = await request(h.http).get(path);
    expect(anon.status).toBe(401);
    expect(anon.body.error.code).toBe('SIGN_IN_REQUIRED');
    expect(JSON.stringify(anon.body)).not.toContain(order);

    // ...but the checkout page's framing policy (no cookie) still learns which websites may show it in their
    // panel, and nothing else. Without this the Dear & Daily panel stayed blank (frame-ancestors 'none').
    const frame = await request(h.http).get(`${path}/embed-origins`);
    expect(frame.status).toBe(200);
    expect(frame.body).toEqual({ embed_origins: expect.arrayContaining([expect.stringMatching(/^https?:\/\//)]) });
    expect(JSON.stringify(frame.body)).not.toContain(order);
    expect((await request(h.http).get('/api/checkout/sessions/cs_test_doesnotexist000/embed-origins')).body).toEqual({ embed_origins: [] });

    // Mr A, signed in through Dear & Daily, sees the cart Dear & Daily sent.
    const a = await signedInAs(mrA);
    const mine = await a.get(path);
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    expect(mine.body.merchant_order_reference).toBe(order);
    expect(mine.body.items).toHaveLength(1);
    expect(mine.body.items[0].name).toBe('Sandbox Smartphone X');
    expect(mine.body.tracker_stage).toBe('SUBMITTED');
    expect(mine.body.financing_enabled).toBe(false);

    // First visit: the Pay with ARAF terms are shown and NOT yet accepted (Dear & Daily sign-in accepts nothing).
    expect(mine.body.portal_terms.required).toBe(true);
    expect(mine.body.portal_terms.terms.text).toMatch(/Pay with ARAF/);
    const account = () => h.prisma.customerPortalAccount.findFirstOrThrow({ where: { email: mrA.email } });
    expect((await account()).termsAcceptedAt).toBeNull();
    const accept = (body: object, csrf?: string) => {
      const r = a.post('/api/customer/terms/accept');
      return (csrf ? r.set('x-csrf-token', csrf) : r).send(body);
    };
    const current = { accept: true, terms_version: mine.body.portal_terms.terms.version, privacy_version: mine.body.portal_terms.privacy.version };
    expect((await accept(current)).body.error.code).toBe('CSRF_FAILED');
    expect((await accept({ ...current, terms_version: '2026-12.1' }, a.csrf)).status).toBe(409);
    expect((await account()).termsAcceptedAt).toBeNull();
    // Submitting needs the terms accepted first.
    const submit = (agent: typeof a) => agent.post(`${path}/submit`).set('x-csrf-token', agent.csrf).send({});
    const early = await submit(a);
    expect(early.status).toBe(403);
    expect(early.body.error.code).toBe('TERMS_REQUIRED');
    const ok = await accept(current, a.csrf);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const accepted = await account();
    expect(accepted.termsAcceptedAt).not.toBeNull();
    expect(accepted.termsVersion).toBe(current.terms_version);
    expect(accepted.privacyVersion).toBe(current.privacy_version);
    expect(await h.prisma.documentVersion.count({ where: { docType: { in: ['REGISTRATION_TERMS', 'PRIVACY_NOTICE'] }, version: current.terms_version } })).toBe(2);
    expect((await a.get(path)).body.portal_terms.required).toBe(false);

    // Submitted once: Dear & Daily receives exactly one signed application.submitted, however often the page asks.
    const submittedEvents = () => h.receiver.events('application.submitted').filter((e) => e.body.data.merchant_order_reference === order);
    const first = await submit(a);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.tracker_stage).toBe('SUBMITTED');
    await drain(h);
    expect(submittedEvents()).toHaveLength(1);
    expect(submittedEvents()[0].valid).toBe(true);
    expect(submittedEvents()[0].body.data.status).toBe('SUBMITTED');
    expect(submittedEvents()[0].body.data.application_reference).toBe(created.body.application_reference);
    expect((await submit(a)).status).toBe(200);
    await drain(h);
    expect(submittedEvents()).toHaveLength(1);
    expect((await a.get(path)).body.submitted_at).toBeTruthy();
    // The shopper was emailed when they chose Pay with ARAF, and once (only once) when it was submitted.
    const app = await h.prisma.financingApplication.findFirstOrThrow({ where: { reference: created.body.application_reference } });
    const emails = await h.prisma.notification.findMany({ where: { applicationId: app.id, audience: 'CUSTOMER' }, select: { templateCode: true } });
    expect(emails.filter((e) => e.templateCode === 'CHECKOUT_STARTED')).toHaveLength(1);
    expect(emails.filter((e) => e.templateCode === 'APPLICATION_SUBMITTED')).toHaveLength(1);
    // The application itself is not moved: there is no credit check or ARAF review in the demo.
    expect((await h.prisma.financingApplication.findFirstOrThrow({ where: { reference: created.body.application_reference } })).status).toBe('CREATED');


    // Mr B, signed in as himself, is refused and learns nothing about the order.
    const b = await signedInAs(mrB);
    const theirs = await b.get(path);
    expect(theirs.status).toBe(403);
    expect(theirs.body.error.code).toBe('CHECKOUT_OTHER_ACCOUNT');
    expect(JSON.stringify(theirs.body)).not.toContain(order);
    const bSubmit = await submit(b);
    expect(bSubmit.status).toBe(403);
    expect(bSubmit.body.error.code).toBe('CHECKOUT_OTHER_ACCOUNT');
    await drain(h);
    expect(submittedEvents()).toHaveLength(1);

    // Identities are stored under the fixed provider name, never the one the response claimed.
    const ids = await h.prisma.customerExternalIdentity.findMany({ where: { subject: { in: [mrA.id, mrB.id] } } });
    expect(ids.map((i) => i.provider)).toEqual(['dear-daily', 'dear-daily']);

    // Signing in again later finds the same Pay with ARAF account (no second account for the same person).
    const again = await signedInAs(mrA);
    expect((await again.get(path)).status).toBe(200);
    expect(await h.prisma.customerPortalAccount.count({ where: { email: mrA.email } })).toBe(1);
  });
});
