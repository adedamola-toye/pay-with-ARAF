import { Inject, Injectable } from '@nestjs/common';
import type { Response } from 'express';
import { generateNumericOtp, hashOtp, maskEmail, maskPhone, randomBase62, randomToken, sha256Hex, verifyOtp } from '@araf/security';
import type { Environment, FinancingApplication } from '@araf/database';
import { CONFIG, type AppConfig } from '../config';
import { AppError } from '../common/errors';
import { CryptoService } from '../common/crypto.service';
import { PrismaService, type Tx } from '../common/prisma.service';
import { AuditService, RateLimitService, ReferenceService, canonicalJson, type Actor } from '../common/core.services';
import { ProvidersService } from '../common/providers.service';
import { NotificationsService } from '../notifications/notifications.service';
import { customerStatus, n } from '../applications/presenters';

export const CUSTOMER_PORTAL_COOKIE = 'araf_customer_session';
export const PORTAL_IDLE_MS = 15 * 60_000;
export const PORTAL_ABSOLUTE_MS = 12 * 3600_000;
const LOGIN_OTP_TTL_MS = 5 * 60_000;
const LOGIN_MAX_ATTEMPTS = 5;

/**
 * Document texts that customers accept. Versioned and stored immutably in `document_versions` the first time they are
 * used, so an acceptance can always be tied to the exact words shown. The wording is PROPOSED and must be approved by
 * Legal and Compliance before production (see PRODUCTION_READINESS.md); changing text requires a new version string.
 */
export const DOCUMENTS = {
  REGISTRATION_TERMS: {
    version: '2026-12.1',
    text: 'By creating an ARAF account, I agree to the applicable ARAF Terms and Conditions and acknowledge the Privacy Notice.',
  },
  PRIVACY_NOTICE: {
    version: '2026-12.1',
    text: 'The Alternative Bank will process my personal information to operate my ARAF account and to assess and administer financing requests, as described in the Privacy Notice.',
  },
  APPLICATION_DECLARATION: {
    version: '2026-12.1',
    text: 'I confirm that the information provided is accurate and that I wish to submit this financing application to The Alternative Bank through ARAF. I understand that the financing request remains subject to the Bank’s approval and applicable contractual requirements.',
  },
} as const;
export type DocumentType = keyof typeof DOCUMENTS;

const APPROVED_STATES = ['FINANCING_APPROVED', 'DOCUMENTATION_PENDING', 'MANDATE_PENDING', 'BOOKING_PENDING', 'FINANCING_BOOKED', 'VENDOR_PAYMENT_PENDING', 'VENDOR_PAYMENT_CONFIRMED', 'RELEASE_AUTHORIZED', 'GOODS_DISPATCHED', 'GOODS_DELIVERED', 'COMPLETED'] as const;
const BOOKED_STATES = ['FINANCING_BOOKED', 'VENDOR_PAYMENT_PENDING', 'VENDOR_PAYMENT_CONFIRMED', 'RELEASE_AUTHORIZED', 'GOODS_DISPATCHED', 'GOODS_DELIVERED', 'COMPLETED'] as const;

export interface PortalContext {
  sessionId: string;
  customerId: string;
  environment: Environment;
  authMethod: string;
}

type Db = Tx | PrismaService;

@Injectable()
export class AccountService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
    private readonly rateLimit: RateLimitService,
    private readonly refs: ReferenceService,
    private readonly providers: ProvidersService,
    private readonly notifications: NotificationsService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  // ------------------------------------------------------------------------------------------------
  // Documents & immutable acceptance evidence
  // ------------------------------------------------------------------------------------------------

  /** Return (creating on first use) the immutable stored version of a document. */
  async documentVersion(db: Db, type: DocumentType) {
    const d = DOCUMENTS[type];
    const hash = sha256Hex(d.text);
    const existing = await db.documentVersion.findUnique({ where: { docType_version: { docType: type, version: d.version } } });
    if (existing) {
      // Published text can never be silently replaced: a different body under the same version is refused.
      if (existing.contentHash !== hash) throw new AppError('INTERNAL_ERROR', { reason: 'DOCUMENT_VERSION_CONTENT_CHANGED', doc: type });
      return existing;
    }
    return db.documentVersion.upsert({
      where: { docType_version: { docType: type, version: d.version } },
      create: { docType: type, version: d.version, content: d.text, contentHash: hash },
      update: {},
    });
  }

  recordHashOf(r: {
    reference: string; customerId: string; applicationId: string | null; acceptanceType: string; documentType: string; documentVersion: string;
    documentHash: string; snapshot: string; authMethod: string; otpReference: string | null; sessionRef: string | null; policyVersion: string | null; acceptedAt: Date;
  }): string {
    return sha256Hex(
      canonicalJson({
        reference: r.reference, customerId: r.customerId, applicationId: r.applicationId, acceptanceType: r.acceptanceType, documentType: r.documentType,
        documentVersion: r.documentVersion, documentHash: r.documentHash, snapshotHash: sha256Hex(r.snapshot), authMethod: r.authMethod,
        otpReference: r.otpReference, sessionRef: r.sessionRef, policyVersion: r.policyVersion, acceptedAt: r.acceptedAt.toISOString(),
      }),
    );
  }

  async recordAcceptance(
    tx: Tx,
    input: {
      environment: Environment; customerId: string; applicationId?: string | null; checkoutSessionId?: string | null;
      acceptanceType: 'REGISTRATION' | 'APPLICATION_SIGNOFF'; documentType: DocumentType;
      /** Defaults to the document text; sign-off passes the exact application summary the customer reviewed. */
      snapshot?: string; authMethod: string; sessionRef?: string | null; policyVersion?: string | null; ip?: string; userAgent?: string;
    },
  ) {
    const doc = await this.documentVersion(tx, input.documentType);
    const reference = await this.refs.next('ACC', { yearly: true, pad: 6, tx });
    const acceptedAt = new Date();
    const snapshot = input.snapshot ?? doc.content;
    const otp = input.applicationId
      ? await tx.otpChallenge.findFirst({ where: { applicationId: input.applicationId, purpose: { in: ['IDENTITY', 'RESUME'] }, consumedAt: { not: null } }, orderBy: { consumedAt: 'desc' }, select: { id: true } })
      : null;
    const base = {
      reference, customerId: input.customerId, applicationId: input.applicationId ?? null, acceptanceType: input.acceptanceType, documentType: input.documentType,
      documentVersion: doc.version, documentHash: sha256Hex(snapshot), snapshot, authMethod: input.authMethod, otpReference: otp?.id ?? null,
      sessionRef: input.sessionRef ?? null, policyVersion: input.policyVersion ?? null, acceptedAt,
    };
    return tx.acceptanceRecord.create({
      data: {
        ...base,
        environment: input.environment,
        checkoutSessionId: input.checkoutSessionId ?? null,
        status: 'ACCEPTED',
        ipAddress: input.ip ?? null,
        userAgent: input.userAgent?.slice(0, 300) ?? null,
        recordHash: this.recordHashOf(base),
      },
    });
  }

  verifyAcceptanceRecord(r: Parameters<AccountService['recordHashOf']>[0] & { recordHash: string }): boolean {
    return this.recordHashOf(r) === r.recordHash;
  }

  // ------------------------------------------------------------------------------------------------
  // Account provisioning (idempotent)
  // ------------------------------------------------------------------------------------------------

  /** True when this BVN already has a registered ARAF account (used only after the BVN-phone OTP has proved ownership). */
  async isRegistered(environment: Environment, bvnHash: string): Promise<boolean> {
    const c = await this.prisma.customer.findUnique({ where: { environment_bvnHash: { environment, bvnHash } }, select: { registeredAt: true } });
    return !!c?.registeredAt;
  }

  /**
   * Make a verified customer a complete ARAF customer. Safe to call any number of times (refresh, retry, return from
   * an interrupted journey): the first caller to flip `registeredAt` from NULL wins and performs the one-time work;
   * everyone else only refreshes the merchant relationship. Never creates a second customer — uniqueness is enforced
   * by the (environment, bvnHash) unique index and by the conditional update below.
   */
  async provision(
    tx: Tx,
    app: Pick<FinancingApplication, 'id' | 'partnerId' | 'environment' | 'checkoutSessionId' | 'reference'>,
    customer: { id: string; firstName: string; email: string | null; registeredAt: Date | null },
    phone: string | null,
    ctx: { actor: Actor; authMethod: string; sessionRef?: string; ip?: string; userAgent?: string },
  ): Promise<{ created: boolean }> {
    if (phone) {
      await tx.customer.update({ where: { id: customer.id }, data: { phoneEncrypted: this.crypto.encrypt(phone, `customer-phone:${customer.id}`) } });
    }
    // Compare-and-set: exactly one concurrent request observes count === 1 and performs the one-time work.
    const won = await tx.customer.updateMany({ where: { id: customer.id, registeredAt: null }, data: { registeredAt: new Date() } });
    const created = won.count === 1;
    // Legacy rows backfilled by the migration already carry a code; only fill it when absent.
    await tx.customer.updateMany({ where: { id: customer.id, customerCode: null }, data: { customerCode: `ARAF-C-${randomBase62(10).toUpperCase()}` } });
    if (created) {
      await tx.customerAuthProfile.upsert({ where: { customerId: customer.id }, create: { customerId: customer.id }, update: {} });
      await tx.customerAcquisition.create({
        data: { customerId: customer.id, environment: app.environment, partnerId: app.partnerId, originCheckoutSessionId: app.checkoutSessionId, channel: 'MERCHANT_CHECKOUT', firstApplicationId: app.id },
      });
      await this.recordAcceptance(tx, {
        environment: app.environment, customerId: customer.id, applicationId: app.id, checkoutSessionId: app.checkoutSessionId, acceptanceType: 'REGISTRATION',
        documentType: 'REGISTRATION_TERMS', authMethod: ctx.authMethod, sessionRef: ctx.sessionRef, ip: ctx.ip, userAgent: ctx.userAgent,
      });
      await this.audit.record(ctx.actor, { action: 'customer.account_created', resourceType: 'CUSTOMER', resourceId: customer.id, partnerId: app.partnerId, after: { origin_partner: app.partnerId, application: app.reference } }, tx);
      const session = await tx.checkoutSession.findUniqueOrThrow({ where: { id: app.checkoutSessionId }, include: { order: true } });
      const email = session.order.customerEmail ?? customer.email;
      if (email) {
        await this.notifications.enqueue(tx, {
          environment: app.environment, audience: 'CUSTOMER', channel: 'EMAIL', templateCode: 'CUSTOMER_WELCOME', destination: email, applicationId: app.id, applicationReference: app.reference,
          vars: { first_name: customer.firstName, dashboard_url: `${this.config.CHECKOUT_BASE_URL.replace(/\/$/, '')}/account` },
        });
      }
    }
    // Every purchase links the customer to the merchant; the original acquisition source is never overwritten.
    await tx.customerMerchantRelationship.upsert({
      where: { customerId_partnerId_environment: { customerId: customer.id, partnerId: app.partnerId, environment: app.environment } },
      create: { customerId: customer.id, partnerId: app.partnerId, environment: app.environment, firstApplicationId: app.id },
      update: { lastSeenAt: new Date() },
    });
    return { created };
  }

  // ------------------------------------------------------------------------------------------------
  // Dashboard sessions & passwordless login
  // ------------------------------------------------------------------------------------------------

  async createPortalSession(customerId: string, authMethod: string, res: Response): Promise<{ csrf_token: string }> {
    const token = randomToken('', 48);
    const csrf = randomToken('', 32);
    await this.prisma.$transaction(async (tx) => {
      // Session identifiers are always rotated on authentication; older sessions for this customer are retired.
      await tx.customerPortalSession.updateMany({ where: { customerId, revokedAt: null }, data: { revokedAt: new Date() } });
      await tx.customerPortalSession.create({
        data: { customerId, tokenHash: this.crypto.tokenHash(token), csrfTokenHash: this.crypto.tokenHash(csrf), authMethod, expiresAt: new Date(Date.now() + PORTAL_ABSOLUTE_MS) },
      });
      await tx.customerAuthProfile.upsert({ where: { customerId }, create: { customerId, lastLoginAt: new Date() }, update: { lastLoginAt: new Date(), failedAttempts: 0 } });
    });
    res.cookie(CUSTOMER_PORTAL_COOKIE, token, { httpOnly: true, secure: this.config.COOKIE_SECURE, sameSite: 'lax', path: '/', maxAge: PORTAL_ABSOLUTE_MS });
    return { csrf_token: csrf };
  }

  /**
   * Hand a verified checkout over to the dashboard. The checkout cookie lives in the merchant's iframe, so the dashboard
   * (a top-level page) cannot reuse it: the OTP-verified checkout gets a random, single-use token valid for two minutes,
   * which the dashboard redeems for its own session cookie. The token carries no identity data (it is only a lookup key).
   */
  async issueHandoff(customerId: string): Promise<{ handoff_token: string; expires_in_seconds: number }> {
    const token = randomToken('', 32);
    await this.rateLimit.kvSet(`cust-handoff:${sha256Hex(token)}`, customerId, 120);
    return { handoff_token: token, expires_in_seconds: 120 };
  }

  async redeemHandoff(token: string, res: Response, req: { ip?: string; actor: Actor }) {
    await this.rateLimit.hit(`handoff-ip:${req.ip}`, 30, 600);
    const key = sha256Hex(token);
    const customerId = await this.rateLimit.kvGet(`cust-handoff:${key}`);
    if (!customerId) throw new AppError('CUSTOMER_AUTH_FAILED');
    // Single use: the first redeemer claims it; a concurrent or later replay is refused.
    if ((await this.rateLimit.kvSetNx(`cust-handoff-used:${key}`, '1', 300)) !== true) throw new AppError('CUSTOMER_AUTH_FAILED');
    await this.rateLimit.kvDel(`cust-handoff:${key}`);
    const c = await this.prisma.customer.findUnique({ where: { id: customerId }, select: { accountStatus: true, environment: true } });
    if (!c || c.accountStatus !== 'ACTIVE' || c.environment !== this.config.PLATFORM_ENVIRONMENT) throw new AppError('CUSTOMER_AUTH_FAILED');
    const session = await this.createPortalSession(customerId, 'CHECKOUT_OTP', res);
    await this.audit.record({ ...req.actor, type: 'CUSTOMER', id: customerId }, { action: 'customer.login', resourceType: 'CUSTOMER', resourceId: customerId, after: { method: 'CHECKOUT_OTP' } });
    return session;
  }

  async revokePortalSession(sessionId: string, res: Response) {
    await this.prisma.customerPortalSession.update({ where: { id: sessionId }, data: { revokedAt: new Date() } });
    res.clearCookie(CUSTOMER_PORTAL_COOKIE, { path: '/' });
  }

  private identifierHash(bvn: string) {
    return this.crypto.bvnIndex(bvn);
  }

  /**
   * Step 1 of dashboard login: the customer gives their BVN. A code is sent to the phone linked to the BVN record
   * (never to a number the caller supplies). The response is identical whether or not an account exists.
   */
  async requestLoginOtp(bvn: string, req: { ip?: string; actor: Actor }) {
    const generic = { message: 'If an ARAF account exists for these details, a code has been sent to the phone linked to your BVN.', expires_in_seconds: LOGIN_OTP_TTL_MS / 1000 };
    if (!/^\d{11}$/.test(bvn)) return generic;
    const environment = this.config.PLATFORM_ENVIRONMENT;
    const hash = this.identifierHash(bvn);
    await this.rateLimit.hit(`login-ip:${req.ip}`, 20, 3600);
    await this.rateLimit.hit(`login-bvn:${hash}`, 6, 3600);
    const customer = await this.prisma.customer.findUnique({ where: { environment_bvnHash: { environment, bvnHash: hash } } });
    const usable = !!customer && !!customer.registeredAt && customer.accountStatus === 'ACTIVE' && !!customer.phoneEncrypted;
    const id = crypto.randomUUID();
    const code = generateNumericOtp(6);
    await this.prisma.customerLoginChallenge.updateMany({ where: { identifierHash: hash, consumedAt: null }, data: { consumedAt: new Date() } });
    await this.prisma.customerLoginChallenge.create({
      data: { id, environment, customerId: usable ? customer!.id : null, identifierHash: hash, codeHash: hashOtp(code, id, this.config.OTP_PEPPER), expiresAt: new Date(Date.now() + LOGIN_OTP_TTL_MS) },
    });
    if (usable) {
      const phone = this.crypto.decrypt(customer!.phoneEncrypted!, `customer-phone:${customer!.id}`);
      await this.providers
        .for(environment)
        .notifications.send(
          { channel: 'SMS', destination: phone, subject: 'ARAF sign-in code', body: `Your ARAF sign-in code is ${code}. It expires in 5 minutes. Never share this code.` },
          { correlationId: req.actor.correlationId ?? `login-${id}` },
        )
        .catch(() => undefined); // delivery failures must not reveal account existence
      await this.audit.record(req.actor, { action: 'customer.login_otp_sent', resourceType: 'CUSTOMER', resourceId: customer!.id, after: { destination: maskPhone(phone) } });
    }
    return generic;
  }

  /** Step 2: verify the code and open a dashboard session. Every failure returns the same error. */
  async verifyLoginOtp(bvn: string, code: string, res: Response, req: { ip?: string; actor: Actor }) {
    const environment = this.config.PLATFORM_ENVIRONMENT;
    const hash = this.identifierHash(bvn);
    await this.rateLimit.hit(`login-verify:${hash}`, 20, 3600);
    const ch = await this.prisma.customerLoginChallenge.findFirst({ where: { identifierHash: hash, environment, consumedAt: null }, orderBy: { createdAt: 'desc' } });
    const bad = () => new AppError('CUSTOMER_AUTH_FAILED');
    if (!ch || ch.expiresAt.getTime() < Date.now() || ch.attempts >= LOGIN_MAX_ATTEMPTS) throw bad();
    const ok = verifyOtp(code, ch.id, this.config.OTP_PEPPER, ch.codeHash);
    if (!ok || !ch.customerId) {
      await this.prisma.customerLoginChallenge.update({ where: { id: ch.id }, data: { attempts: { increment: 1 } } });
      throw bad();
    }
    // Single use (replay prevention): consume atomically; a concurrent replay loses the race.
    const consumed = await this.prisma.customerLoginChallenge.updateMany({ where: { id: ch.id, consumedAt: null }, data: { consumedAt: new Date() } });
    if (consumed.count !== 1) throw bad();
    const profile = await this.prisma.customerAuthProfile.findUnique({ where: { customerId: ch.customerId } });
    if (profile?.lockedUntil && profile.lockedUntil.getTime() > Date.now()) throw new AppError('ACCOUNT_LOCKED');
    const session = await this.createPortalSession(ch.customerId, 'LOGIN_OTP', res);
    await this.audit.record({ ...req.actor, type: 'CUSTOMER', id: ch.customerId }, { action: 'customer.login', resourceType: 'CUSTOMER', resourceId: ch.customerId, after: { method: 'LOGIN_OTP' } });
    return session;
  }

  // ------------------------------------------------------------------------------------------------
  // Application sign-off summary
  // ------------------------------------------------------------------------------------------------

  /**
   * Everything the customer must review before submitting. `summary_hash` binds the customer's confirmation to this exact
   * content: if anything material changes (amount, tenor, schedule, account, vendor) the hash changes and the earlier
   * confirmation is rejected (SIGNOFF_STALE).
   */
  async signoffSummary(db: Db, applicationId: string, offerId?: string) {
    const app = await db.financingApplication.findUniqueOrThrow({ where: { id: applicationId } });
    const offer = await db.financingOffer.findFirst({
      where: { applicationId, ...(offerId ? { id: offerId } : { status: 'PRESENTED' }) },
      include: { instalments: { orderBy: { number: 'asc' } } },
      orderBy: { createdAt: 'desc' },
    });
    if (!offer) throw new AppError('NOT_FOUND');
    const [customer, partner, items, account, vendor] = await Promise.all([
      app.customerId ? db.customer.findUnique({ where: { id: app.customerId } }) : null,
      db.partner.findUniqueOrThrow({ where: { id: app.partnerId }, select: { tradingName: true } }),
      db.orderItem.findMany({ where: { orderId: app.orderId }, orderBy: { sku: 'asc' } }),
      app.selectedAccountId ? db.customerAccount.findUnique({ where: { id: app.selectedAccountId } }) : null,
      db.vendor.findUnique({ where: { id: app.vendorId }, select: { name: true } }),
    ]);
    const order = await db.merchantOrder.findUniqueOrThrow({ where: { id: app.orderId }, select: { merchantOrderReference: true } });
    const doc = DOCUMENTS.APPLICATION_DECLARATION;
    const summary = {
      application_reference: app.reference,
      customer: customer ? { name: `${customer.firstName} ${customer.lastName}`, bvn: `•••••••${customer.bvnLast4}` } : null,
      merchant: partner.tradingName,
      vendor: vendor?.name ?? null,
      merchant_order_reference: order.merchantOrderReference,
      items: items.map((i) => ({ sku: i.sku, name: i.name, quantity: i.quantity, line_amount: n(i.lineAmountKobo) })),
      purchase_amount: n(offer.purchaseAmountKobo),
      customer_contribution: n(offer.contributionKobo),
      financing_amount: n(offer.financingAmountKobo),
      tenor_months: offer.tenorMonths,
      annual_profit_rate_percent: offer.annualProfitRateBps / 100,
      profit: n(offer.profitKobo),
      total_deferred_sale_price: n(offer.deferredSalePriceKobo),
      monthly_repayment: n(offer.monthlyRepaymentKobo),
      fees: n(offer.feesKobo),
      schedule: offer.instalments.map((i) => ({ number: i.number, due_date: i.dueDate, amount: n(i.amountKobo) })),
      repayment_account: account ? { account_number: account.accountNumberMasked, account_name: account.accountName, product: account.productName } : null,
      offer: { id: offer.id, reference: offer.reference, terms_version: offer.termsVersion },
      declaration: { version: doc.version, text: doc.text },
      disclaimer: 'This is an indicative offer. Financing remains subject to the Bank’s final approval and the execution of the final financing agreement.',
    };
    return { summary, summaryHash: sha256Hex(canonicalJson(summary)), offer, app };
  }

  // ------------------------------------------------------------------------------------------------
  // Dashboard queries — every query is scoped by the authenticated customerId from the session, never from input
  // ------------------------------------------------------------------------------------------------

  async profile(customerId: string) {
    const c = await this.prisma.customer.findUniqueOrThrow({ where: { id: customerId }, include: { accounts: true } });
    const phone = c.phoneEncrypted ? maskPhone(this.crypto.decrypt(c.phoneEncrypted, `customer-phone:${c.id}`)) : c.phoneMasked;
    return {
      customer_id: c.customerCode,
      first_name: c.firstName,
      last_name: c.lastName,
      bvn: `•••••••${c.bvnLast4}`,
      phone,
      email: c.email ? maskEmail(c.email) : null,
      status: c.accountStatus,
      registered_at: c.registeredAt,
      altbank_accounts: c.accounts.map((a) => ({ account_number: a.accountNumberMasked, account_name: a.accountName, product: a.productName, status: a.status })),
      profile_completion_percent: Math.round(([!!c.email, !!phone, c.accounts.length > 0].filter(Boolean).length / 3) * 100),
    };
  }

  async applications(customerId: string) {
    const apps = await this.prisma.financingApplication.findMany({ where: { customerId }, orderBy: { createdAt: 'desc' }, take: 100 });
    if (!apps.length) return { applications: [] };
    const partners = await this.prisma.partner.findMany({ where: { id: { in: [...new Set(apps.map((a) => a.partnerId))] } }, select: { id: true, tradingName: true } });
    const items = await this.prisma.orderItem.findMany({ where: { orderId: { in: apps.map((a) => a.orderId) } }, select: { orderId: true, name: true } });
    const history = await this.prisma.stateTransition.findMany({ where: { applicationId: { in: apps.map((a) => a.id) }, machine: 'APPLICATION' }, orderBy: { createdAt: 'asc' } });
    return {
      applications: apps.map((a) => ({
        reference: a.reference,
        merchant: partners.find((p) => p.id === a.partnerId)?.tradingName ?? null,
        product: items.filter((i) => i.orderId === a.orderId).map((i) => i.name).join(', ') || null,
        requested_amount: n(a.financingAmountKobo ?? a.purchaseAmountKobo),
        purchase_amount: n(a.purchaseAmountKobo),
        applied_at: a.createdAt,
        status: customerStatus(a.status),
        // Customer-safe timeline: only the customer-facing status at each step, never internal reasons.
        timeline: history.filter((h) => h.applicationId === a.id).map((h) => ({ status: customerStatus(h.toState), at: h.createdAt })),
        resumable: ['CREATED', 'IDENTITY_PENDING', 'IDENTITY_VERIFIED'].includes(a.status) && a.expiresAt.getTime() > Date.now(),
      })),
    };
  }

  async financing(customerId: string) {
    const bookings = await this.prisma.financingApplication.findMany({ where: { customerId, status: { notIn: ['CREATED', 'IDENTITY_PENDING', 'DECLINED', 'CANCELLED', 'EXPIRED'] } }, orderBy: { createdAt: 'desc' } });
    const out = [];
    for (const a of bookings) {
      const offer = await this.prisma.financingOffer.findFirst({ where: { applicationId: a.id, status: 'ACCEPTED' }, include: { instalments: { orderBy: { number: 'asc' } } } });
      if (!offer) continue;
      const booking = await this.prisma.bookingRecord.findUnique({ where: { applicationId: a.id } });
      const docs = await this.prisma.financingDocument.findMany({ where: { applicationId: a.id, status: { not: 'VOID' } }, select: { id: true, docType: true, signedAt: true } });
      out.push({
        application_reference: a.reference,
        financing_amount: n(offer.financingAmountKobo),
        agreed_profit: n(offer.profitKobo),
        total_deferred_sale_price: n(offer.deferredSalePriceKobo),
        tenor_months: offer.tenorMonths,
        monthly_repayment: n(offer.monthlyRepaymentKobo),
        schedule: offer.instalments.map((i) => ({ number: i.number, due_date: i.dueDate, amount: n(i.amountKobo) })),
        // Only booked facilities are "approved and booked". Repaid / outstanding balances come from core banking, which
        // is not connected in this build, so they are reported as unavailable rather than estimated.
        facility_status: booking?.status === 'BOOKED' ? 'BOOKED' : customerStatus(a.status),
        amount_repaid: null,
        outstanding_amount: null,
        balances_source: 'CORE_BANKING_NOT_CONNECTED',
        documents: docs.map((d) => ({ id: d.id, type: d.docType, signed_at: d.signedAt })),
      });
    }
    return { financing: out };
  }

  async purchases(customerId: string) {
    const apps = await this.prisma.financingApplication.findMany({ where: { customerId, status: { notIn: ['CREATED', 'IDENTITY_PENDING'] } }, orderBy: { createdAt: 'desc' }, take: 100 });
    const rows = [];
    for (const a of apps) {
      const [partner, order, items, payment, release, fulfil] = await Promise.all([
        this.prisma.partner.findUnique({ where: { id: a.partnerId }, select: { tradingName: true } }),
        this.prisma.merchantOrder.findUnique({ where: { id: a.orderId }, select: { merchantOrderReference: true } }),
        this.prisma.orderItem.findMany({ where: { orderId: a.orderId }, select: { name: true, quantity: true } }),
        this.prisma.vendorPaymentInstruction.findFirst({ where: { applicationId: a.id }, orderBy: { createdAt: 'desc' }, select: { status: true } }),
        this.prisma.releaseAuthorization.findUnique({ where: { applicationId: a.id }, select: { status: true } }),
        this.prisma.fulfilmentRecord.findMany({ where: { applicationId: a.id }, orderBy: { createdAt: 'desc' }, select: { status: true } }),
      ]);
      rows.push({
        merchant: partner?.tradingName ?? null,
        order_reference: order?.merchantOrderReference ?? null,
        application_reference: a.reference,
        product: items.map((i) => `${i.quantity} × ${i.name}`).join(', '),
        purchase_amount: n(a.purchaseAmountKobo),
        vendor_payment_status: payment?.status ?? null,
        goods_release_status: release?.status ?? null,
        dispatch_status: fulfil.find((f) => f.status === 'DISPATCHED')?.status ?? null,
        delivery_status: fulfil.find((f) => f.status === 'DELIVERED')?.status ?? null,
      });
    }
    return { purchases: rows };
  }

  async documents(customerId: string) {
    const apps = await this.prisma.financingApplication.findMany({ where: { customerId }, select: { id: true, reference: true } });
    const ids = apps.map((a) => a.id);
    const [acceptances, docs, offers] = await Promise.all([
      this.prisma.acceptanceRecord.findMany({ where: { customerId }, orderBy: { acceptedAt: 'desc' }, select: { reference: true, acceptanceType: true, documentVersion: true, acceptedAt: true, applicationId: true } }),
      this.prisma.financingDocument.findMany({ where: { applicationId: { in: ids }, status: { not: 'VOID' } }, select: { id: true, docType: true, applicationId: true, signedAt: true } }),
      this.prisma.financingOffer.findMany({ where: { applicationId: { in: ids }, status: 'ACCEPTED' }, select: { id: true, reference: true, applicationId: true } }),
    ]);
    const refOf = (id: string | null) => apps.find((a) => a.id === id)?.reference ?? null;
    return {
      acknowledgements: acceptances.map((a) => ({ acceptance_reference: a.reference, type: a.acceptanceType, version: a.documentVersion, accepted_at: a.acceptedAt, application_reference: refOf(a.applicationId) })),
      accepted_offers: offers.map((o) => ({ offer_id: o.id, reference: o.reference, application_reference: refOf(o.applicationId) })),
      financing_documents: docs.map((d) => ({ id: d.id, type: d.docType, signed_at: d.signedAt, application_reference: refOf(d.applicationId) })),
    };
  }

  /** Ownership-checked application lookup for any customer-scoped route (prevents IDOR by reference). */
  async ownedApplication(customerId: string, reference: string) {
    const app = await this.prisma.financingApplication.findFirst({ where: { reference, customerId } });
    if (!app) throw new AppError('NOT_FOUND'); // same response for "does not exist" and "belongs to someone else"
    return app;
  }

  db(): PrismaService {
    return this.prisma;
  }

  async customerIdOfApplication(applicationId: string): Promise<string | null> {
    return (await this.prisma.financingApplication.findUnique({ where: { id: applicationId }, select: { customerId: true } }))?.customerId ?? null;
  }

  async acceptedOfferId(applicationId: string): Promise<string | null> {
    return (await this.prisma.financingOffer.findFirst({ where: { applicationId, status: 'ACCEPTED' }, select: { id: true } }))?.id ?? null;
  }

  async acceptanceRecords(customerId: string, reference: string) {
    const app = await this.ownedApplication(customerId, reference);
    const rows = await this.prisma.acceptanceRecord.findMany({ where: { applicationId: app.id, customerId }, orderBy: { acceptedAt: 'asc' } });
    return {
      acceptance_records: rows.map((r) => ({
        reference: r.reference, type: r.acceptanceType, document_type: r.documentType, document_version: r.documentVersion, document_hash: r.documentHash,
        accepted_at: r.acceptedAt, auth_method: r.authMethod, status: r.status, integrity_verified: this.verifyAcceptanceRecord(r), snapshot: r.snapshot,
      })),
    };
  }

  // ------------------------------------------------------------------------------------------------
  // Reporting (database-backed; each metric counts distinct customers or applications once)
  // ------------------------------------------------------------------------------------------------

  /** Bank-wide acquisition metrics. Aggregates only — no customer-level fields. */
  async adminMetrics(filter: { from?: Date; to?: Date; partnerId?: string }) {
    const env = this.config.PLATFORM_ENVIRONMENT;
    const range = { ...(filter.from ? { gte: filter.from } : {}), ...(filter.to ? { lte: filter.to } : {}) };
    const hasRange = !!(filter.from || filter.to);
    const acqWhere = { environment: env, ...(filter.partnerId ? { partnerId: filter.partnerId } : {}), ...(hasRange ? { registeredAt: range } : {}) };
    const appWhere = { environment: env, ...(filter.partnerId ? { partnerId: filter.partnerId } : {}), ...(hasRange ? { createdAt: range } : {}) };
    const [totalCustomers, registrations, byPartner, incomplete, submitted, approved, booked, repeat, returning, accountsOpened, registeredWhoApplied] = await Promise.all([
      this.prisma.customer.count({ where: { environment: env, registeredAt: { not: null } } }),
      this.prisma.customerAcquisition.count({ where: acqWhere }),
      this.prisma.customerAcquisition.groupBy({ by: ['partnerId'], where: acqWhere, _count: { _all: true } }),
      this.prisma.financingApplication.count({ where: { ...appWhere, customerId: null, status: { in: ['CREATED', 'IDENTITY_PENDING'] } } }),
      this.prisma.financingApplication.count({ where: { ...appWhere, submittedAt: { not: null } } }),
      this.prisma.financingApplication.count({ where: { ...appWhere, status: { in: [...APPROVED_STATES] } } }),
      this.prisma.financingApplication.count({ where: { ...appWhere, status: { in: [...BOOKED_STATES] } } }),
      this.prisma.$queryRawUnsafe<Array<{ c: bigint }>>(
        `SELECT COUNT(*)::bigint AS c FROM (SELECT "customerId" FROM financing_applications WHERE environment = $1::"Environment" AND "customerId" IS NOT NULL AND "submittedAt" IS NOT NULL GROUP BY "customerId" HAVING COUNT(*) > 1) t`,
        env,
      ),
      // A "returning cross-merchant" customer is counted once per merchant they use that is not where they registered.
      this.prisma.$queryRawUnsafe<Array<{ c: bigint }>>(
        `SELECT COUNT(*)::bigint AS c FROM customer_merchant_relationships r JOIN customer_acquisitions a ON a."customerId" = r."customerId"
         WHERE r.environment = $1::"Environment" AND r."partnerId" <> a."partnerId" AND ($2::text IS NULL OR r."partnerId" = $2)`,
        env, filter.partnerId ?? null,
      ),
      this.prisma.customerAccount.count({ where: { source: 'NEWLY_OPENED', customer: { is: { environment: env, acquisition: { isNot: null } } } } }),
      this.prisma.$queryRawUnsafe<Array<{ c: bigint }>>(
        `SELECT COUNT(DISTINCT a."customerId")::bigint AS c FROM customer_acquisitions a
         WHERE a.environment = $1::"Environment" AND ($2::text IS NULL OR a."partnerId" = $2)
           AND EXISTS (SELECT 1 FROM financing_applications f WHERE f."customerId" = a."customerId" AND f."submittedAt" IS NOT NULL)`,
        env, filter.partnerId ?? null,
      ),
    ]);
    const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : null);
    return {
      definitions: {
        total_registered_customers: 'Distinct customers with a registeredAt timestamp.',
        new_registrations: 'Customer acquisitions created in the period (one row per customer, ever).',
        verified_registrations: 'Same as new registrations: an account is only created after BVN identity and OTP verification.',
        incomplete_registrations: 'Applications in the period that have not yet produced a verified customer.',
        returning_cross_merchant_customers: 'Merchant relationships where the merchant differs from the customer’s acquisition merchant (one per customer per merchant).',
        repeat_financing_customers: 'Distinct customers with more than one submitted application.',
        registration_to_application_conversion_percent: 'Registered customers (acquired in scope) who have submitted at least one application ÷ registrations.',
        application_to_approval_conversion_percent: 'Applications at or past approval ÷ submitted applications.',
        application_to_booking_conversion_percent: 'Applications at or past booking ÷ submitted applications.',
      },
      total_registered_customers: totalCustomers,
      new_registrations: registrations,
      verified_registrations: registrations,
      incomplete_registrations: incomplete,
      registrations_by_partner: byPartner.map((r) => ({ partner_id: r.partnerId, registrations: r._count._all })),
      returning_cross_merchant_customers: Number(returning[0]?.c ?? 0),
      repeat_financing_customers: Number(repeat[0]?.c ?? 0),
      newly_opened_altbank_accounts: accountsOpened,
      registration_to_application_conversion_percent: pct(Number(registeredWhoApplied[0]?.c ?? 0), registrations),
      application_to_approval_conversion_percent: pct(approved, submitted),
      application_to_booking_conversion_percent: pct(booked, submitted),
    };
  }

  /** Merchant-scoped aggregates. Filters on partnerId from the credential/session only; never returns customer rows. */
  async partnerMetrics(partnerId: string, environment: Environment) {
    const where = { partnerId, environment };
    const [initiated, registrations, returning, submitted, approved, paid, completed] = await Promise.all([
      this.prisma.checkoutSession.count({ where: { ...where, status: { not: 'CREATED' } } }),
      this.prisma.customerAcquisition.count({ where }),
      this.prisma.$queryRawUnsafe<Array<{ c: bigint }>>(
        `SELECT COUNT(*)::bigint AS c FROM customer_merchant_relationships r JOIN customer_acquisitions a ON a."customerId" = r."customerId"
         WHERE r."partnerId" = $1 AND r.environment = $2::"Environment" AND a."partnerId" <> $1`,
        partnerId, environment,
      ),
      this.prisma.financingApplication.count({ where: { ...where, submittedAt: { not: null } } }),
      this.prisma.financingApplication.count({ where: { ...where, status: { in: [...APPROVED_STATES] } } }),
      this.prisma.vendorPaymentInstruction.count({ where: { ...where, status: 'CONFIRMED' } }),
      this.prisma.financingApplication.count({ where: { ...where, status: 'COMPLETED' } }),
    ]);
    return {
      customers_initiating_checkout: initiated,
      new_araf_registrations: registrations,
      returning_araf_customers: Number(returning[0]?.c ?? 0),
      completed_financing_applications: submitted,
      approved_financing_applications: approved,
      confirmed_vendor_payments: paid,
      completed_purchases: completed,
      checkout_conversion_rate_percent: initiated ? Math.round((submitted / initiated) * 1000) / 10 : null,
    };
  }
}
