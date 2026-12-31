import { z } from 'zod';
import { isLocalDatabase } from '@araf/database';

const appEnvs = ['local', 'test', 'sandbox', 'uat', 'staging', 'production'] as const;

const schema = z.object({
  APP_ENV: z.enum(appEnvs),
  /** Reverse-proxy hops in front of the API (araf.ng: edge proxy + web app = 2). Proxies must overwrite X-Forwarded-For. */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(1),
  PLATFORM_ENVIRONMENT: z.enum(['SANDBOX', 'PRODUCTION']),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  /** API listen port. Defaults to PORT (Render/Heroku-style hosts), then 4000. */
  API_PORT: z.coerce.number().int().optional(),
  PORT: z.coerce.number().int().optional(),
  PUBLIC_API_URL: z.string().url(),
  CHECKOUT_BASE_URL: z.string().url(),
  PARTNER_PORTAL_URL: z.string().url(),
  ADMIN_PORTAL_URL: z.string().url(),
  DEVELOPER_PORTAL_URL: z.string().url(),
  ENCRYPTION_KEYS: z.string().transform((s, ctx) => {
    try {
      return z.record(z.string(), z.string()).parse(JSON.parse(s));
    } catch {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'ENCRYPTION_KEYS must be a JSON object' });
      return z.NEVER;
    }
  }),
  ENCRYPTION_ACTIVE_KEY: z.string().min(1),
  BLIND_INDEX_KEY: z.string().min(32),
  API_KEY_PEPPER: z.string().min(32),
  OTP_PEPPER: z.string().min(32),
  STATE_TOKEN_KEY: z.string().min(32),
  INTERNAL_CALLBACK_SECRET: z.string().min(32),
  /** Resend (email) — set both to deliver EMAIL notifications/OTP through Resend instead of the sandbox inbox. */
  RESEND_API_KEY: z.string().min(1).optional(),
  /** A verified Resend sender, e.g. `no-reply@araf.ng` or `Pay with ARAF <no-reply@araf.ng>`. */
  EMAIL_FROM: z.string().min(3).optional(),
  /** SMTP (e.g. Brevo smtp-relay.brevo.com) — an alternative to Resend for EMAIL notifications/OTP. Uses EMAIL_FROM. */
  SMTP_HOST: z.string().min(3).optional(),
  SMTP_PORT: z.coerce.number().int().refine((p) => p === 587 || p === 465, 'SMTP_PORT must be 587 or 465').default(587),
  SMTP_USER: z.string().min(3).optional(),
  SMTP_PASS: z.string().min(8).optional(),
  STORAGE_DIR: z.string().default('./storage'),
  COOKIE_SECURE: z.enum(['true', 'false']).transform((v) => v === 'true'),
  WEBHOOK_ALLOW_PRIVATE_NETWORKS: z.enum(['true', 'false']).transform((v) => v === 'true'),
  SANDBOX_ASYNC_DELAY_MS: z.coerce.number().int().min(0).default(1500),
  LIVE_OPERATIONS_ENABLED: z.enum(['true', 'false']).transform((v) => v === 'true'),
  /**
   * Connection to the AltBank Retail Asset Factory (ARAF), a separate application.
   *  - simulator: the built-in sandbox workflow simulator (default)
   *  - connected: applications are submitted to the real ARAF over its signed integration API,
   *    ARAF's decisions come back as signed callbacks, and execution reports are sent to it.
   */
  ARAF_MODE: z.enum(['simulator', 'connected']).default('simulator'),
  ARAF_BASE_URL: z.string().url().optional(),
  /** Shared HMAC secret for the ARAF integration (both directions). From the secrets manager. */
  ARAF_INTEGRATION_SECRET: z.string().min(32).optional(),
  /** Bank staff sign in to the admin portal with their ARAF (@altbank.ng) account. */
  ARAF_SSO_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  /** Comma-separated email domains allowed for Bank staff (e.g. altbank.ng). */
  STAFF_EMAIL_DOMAINS: z.string().default('altbank.ng,sandbox.altbank.example'),
  /**
   * SANDBOX ONLY, for demo deployments without an SMS gateway: send customer one-time codes to the email the
   * merchant supplied instead of the BVN-linked phone. Never allowed for production records — the code sent
   * to the BVN-linked phone is what proves the shopper holds the BVN.
   */
  /**
   * SeedFi Seed Score (API v2.0). simulator = built-in sandbox simulator; connected = the real SeedFi for both
   * environments (point SANDBOX deployments at SeedFi staging, production at loanengine.theseedfi.com).
   */
  SEEDFI_MODE: z.enum(['simulator', 'connected']).default('simulator'),
  SEEDFI_BASE_URL: z.string().url().optional(),
  SEEDFI_API_KEY: z.string().min(8).optional(),
  SEEDFI_ASSESS_PATH: z.string().startsWith('/').default('/scoring/api/v1/seed-score/calculate'),
  SEEDFI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(30000),
  /** Periculum Insights statement analysis. connected = the real Periculum for both environments (PDF statements). */
  PERICULUM_MODE: z.enum(['simulator', 'connected']).default('simulator'),
  PERICULUM_BASE_URL: z.string().url().default('https://api.insights-periculum.io'),
  PERICULUM_AUTH_URL: z.string().url().default('https://insightsb2b.auth-periculum.app/realms/prod/protocol/openid-connect/token'),
  PERICULUM_CLIENT_ID: z.string().min(1).optional(),
  PERICULUM_CLIENT_SECRET: z.string().min(1).optional(),
  PERICULUM_TIMEOUT_MS: z.coerce.number().int().min(1000).max(180000).default(60000),
  /**
   * Backup repayment card (any bank) through Paystack. simulator = sandbox stand-in; connected = real Paystack
   * for both environments (test secret key for sandbox, live key for production).
   */
  PAYSTACK_MODE: z.enum(['simulator', 'connected']).default('simulator'),
  PAYSTACK_SECRET_KEY: z.string().min(10).optional(),
  PAYSTACK_BASE_URL: z.string().url().default('https://api.paystack.co'),
  /** Card check charged (and refunded) to save the card: ₦50 by default. */
  CARD_CHECK_AMOUNT_KOBO: z.coerce.number().int().min(5000).max(100000).default(5000),
  /** Customers must add a backup card before booking (true) or may skip it (false). */
  BACKUP_CARD_REQUIRED: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  /**
   * How repayments are collected. ALTBANK (default): a standing debit on the customer's own Alternative Bank account,
   * authorised in the checkout with a one-time code (the repayment account is always an AltBank account).
   * REMITA: an e-mandate authorised on Remita's page (for collecting from other banks).
   */
  REPAYMENT_MANDATE_PROVIDER: z.enum(['ALTBANK', 'REMITA']).default('ALTBANK'),
  /** Enables BVN/credit/financing steps only after the approved ARAF integration is ready. */
  CUSTOMER_FINANCING_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  /** Checkout sessions must carry a customer reference and link-token hash, so only the owner can open them. */
  CHECKOUT_CUSTOMER_LINK_REQUIRED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  SANDBOX_OTP_VIA_MERCHANT_EMAIL: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  /**
   * CAC business checks (VAS Validation API). simulator = fixed fake businesses (sandbox only); connected = real CAC.
   * Sandbox deployments may point at CAC staging (vasapp.oasisproducts.ng); production only at vasapp.cac.gov.ng.
   */
  CAC_MODE: z.enum(['simulator', 'connected']).default('simulator'),
  CAC_BASE_URL: z.string().url().optional(),
  /** From the CAC/Oasis VAS portal. Set in the host's secret settings only — never in code, chat or logs. */
  CAC_API_KEY: z.string().min(8).optional(),
  CAC_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30000).default(8000),
  /**
   * Sandbox demo of the whole financing journey without the Bank connection: the customer steps run against the
   * simulators (test BVNs only), and a simulated "demo officer" in the worker does the Bank staff steps (ARAF
   * approval, booking, vendor payment, possession). The vendor payment is the sandbox payment simulator: no money
   * moves. Refused anywhere but a sandbox deployment with every financial provider on its simulator.
   */
  SANDBOX_DEMO_FINANCING: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  /** How long the demo officer waits before each staff step, so the customer can watch the stages change. */
  SANDBOX_DEMO_STEP_DELAY_MS: z.coerce.number().int().min(0).max(600_000).default(15_000),
  /**
   * The demo staff password and authenticator formula are PUBLISHED in the repository. They are honoured only
   * for APP_ENV local or test; set this to false to refuse them there too (used by the security tests).
   */
  ALLOW_PUBLISHED_DEMO_CREDENTIALS: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  /** Staff sign-ins from the demo domain (sandbox.altbank.example) outside local/test. Off unless set to true. */
  ALLOW_SANDBOX_STAFF_DOMAIN: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  // Security incident 31 Dec 2026. PROPOSED change to D-039, off until management approves it: when true, granting
  // the Super Admin role always waits for a second approver, even when a Super Admin asks.
  SUPER_ADMIN_GRANT_REQUIRES_SECOND_APPROVER: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  // Admin and partner portal sessions created before this time are ended on their next request (ISO 8601).
  // Set it to the deployment time to end every session that may have been opened with the published credentials.
  PORTAL_SESSIONS_VALID_AFTER: z.string().datetime({ offset: true }).optional(),
});

export type AppConfig = z.infer<typeof schema> & {
  API_PORT: number;
  isSandbox: boolean;
  sandboxToolsEnabled: boolean;
  staffEmailDomains: string[];
  /** True only in local development and tests: the published demo staff credentials may be used. */
  publishedDemoCredentialsAllowed: boolean;
  portalSessionsValidAfter: Date | null;
};

/**
 * Load configuration. Production FAILS CLOSED on any unsafe setting rather than
 * degrading silently (spec §52, §68).
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`Invalid configuration: ${fields}`);
  }
  const c = parsed.data;
  const apiPort = c.API_PORT ?? c.PORT ?? 4000;
  const isProd = c.APP_ENV === 'production';
  const problems: string[] = [];
  if (isProd) {
    if (c.PLATFORM_ENVIRONMENT !== 'PRODUCTION') problems.push('production deployments must serve PRODUCTION records');
    if (!c.COOKIE_SECURE) problems.push('COOKIE_SECURE must be true');
    if (!c.CHECKOUT_CUSTOMER_LINK_REQUIRED) problems.push('CHECKOUT_CUSTOMER_LINK_REQUIRED must be true in production');
    if (c.WEBHOOK_ALLOW_PRIVATE_NETWORKS) problems.push('WEBHOOK_ALLOW_PRIVATE_NETWORKS must be false');
    if (Number(env.RATE_LIMIT_MULTIPLIER ?? 1) !== 1) problems.push('RATE_LIMIT_MULTIPLIER must not be set in production');
    for (const url of [c.PUBLIC_API_URL, c.CHECKOUT_BASE_URL, c.PARTNER_PORTAL_URL, c.ADMIN_PORTAL_URL]) {
      if (!url.startsWith('https://')) problems.push(`${url} must use https`);
    }
  }
  if (c.PLATFORM_ENVIRONMENT === 'PRODUCTION' && !isProd) problems.push('PRODUCTION records may only be served by APP_ENV=production');
  if (c.LIVE_OPERATIONS_ENABLED && !isProd) problems.push('LIVE_OPERATIONS_ENABLED is only valid in production');
  if (!(c.ENCRYPTION_ACTIVE_KEY in c.ENCRYPTION_KEYS)) problems.push('ENCRYPTION_ACTIVE_KEY not present in ENCRYPTION_KEYS');
  // Resend wins when both email services are configured: the SMTP settings are then ignored (with a warning)
  // rather than stopping the server, so a leftover SMTP setting can never block a deploy.
  const smtpSet = !!(c.SMTP_HOST || c.SMTP_USER || c.SMTP_PASS);
  if (smtpSet && c.RESEND_API_KEY) console.warn('[config] Both RESEND_API_KEY and SMTP_* are set: email is sent with Resend and the SMTP settings are ignored.');
  const smtp = smtpSet && !c.RESEND_API_KEY;
  if (smtp && !(c.SMTP_HOST && c.SMTP_USER && c.SMTP_PASS)) problems.push('SMTP_HOST, SMTP_USER and SMTP_PASS must all be set to send email by SMTP');
  if ((c.RESEND_API_KEY || smtp) && !c.EMAIL_FROM) problems.push('EMAIL_FROM is required when an email service (Resend or SMTP) is set');
  if (!c.RESEND_API_KEY && !smtp && c.EMAIL_FROM) problems.push('EMAIL_FROM needs an email service: set RESEND_API_KEY or the SMTP_* settings');
  if ((c.ARAF_MODE === 'connected' || c.ARAF_SSO_ENABLED) && (!c.ARAF_BASE_URL || !c.ARAF_INTEGRATION_SECRET)) problems.push('ARAF_BASE_URL and ARAF_INTEGRATION_SECRET are required to connect to ARAF');
  if (c.SANDBOX_DEMO_FINANCING) {
    // Demo only: never with live records, the real Bank, or any provider that could move money or see a real BVN.
    if (isProd || c.PLATFORM_ENVIRONMENT !== 'SANDBOX') problems.push('SANDBOX_DEMO_FINANCING is only allowed in a sandbox deployment');
    if (c.LIVE_OPERATIONS_ENABLED) problems.push('SANDBOX_DEMO_FINANCING cannot run with LIVE_OPERATIONS_ENABLED');
    if (c.ARAF_MODE !== 'simulator') problems.push('SANDBOX_DEMO_FINANCING needs ARAF_MODE=simulator (the demo officer stands in for the Bank)');
    // SeedFi may be connected with a STAGING key: the demo then accepts only responses marked as dummy data.
    if (c.PERICULUM_MODE !== 'simulator') problems.push('SANDBOX_DEMO_FINANCING needs PERICULUM_MODE on its simulator');
    if (c.PAYSTACK_MODE === 'connected' && !c.PAYSTACK_SECRET_KEY?.startsWith('sk_test_')) problems.push('SANDBOX_DEMO_FINANCING allows Paystack only with a TEST secret key');
  }
  const demoFinancing = c.SANDBOX_DEMO_FINANCING && c.PLATFORM_ENVIRONMENT === 'SANDBOX' && !isProd;
  if (c.CUSTOMER_FINANCING_ENABLED && c.APP_ENV !== 'test' && c.ARAF_MODE !== 'connected' && !demoFinancing) problems.push('CUSTOMER_FINANCING_ENABLED requires the approved ARAF connection');
  if (isProd && c.ARAF_BASE_URL && !c.ARAF_BASE_URL.startsWith('https://')) problems.push('ARAF_BASE_URL must use https');
  if (isProd && c.STAFF_EMAIL_DOMAINS.split(',').some((d) => d.trim().endsWith('.example'))) problems.push('STAFF_EMAIL_DOMAINS must not include example domains in production');
  if (c.SEEDFI_MODE === 'connected' && (!c.SEEDFI_BASE_URL || !c.SEEDFI_API_KEY)) problems.push('SEEDFI_BASE_URL and SEEDFI_API_KEY are required when SEEDFI_MODE=connected');
  if (c.PERICULUM_MODE === 'connected' && (!c.PERICULUM_CLIENT_ID || !c.PERICULUM_CLIENT_SECRET)) problems.push('PERICULUM_CLIENT_ID and PERICULUM_CLIENT_SECRET are required when PERICULUM_MODE=connected');
  if (isProd && c.SEEDFI_BASE_URL && !c.SEEDFI_BASE_URL.startsWith('https://')) problems.push('SEEDFI_BASE_URL must use https');
  if (c.PAYSTACK_MODE === 'connected' && !c.PAYSTACK_SECRET_KEY) problems.push('PAYSTACK_SECRET_KEY is required when PAYSTACK_MODE=connected');
  if (isProd && c.PAYSTACK_SECRET_KEY?.startsWith('sk_test_')) problems.push('A Paystack TEST secret key cannot be used in production');
  if (c.CAC_MODE === 'connected' && (!c.CAC_BASE_URL || !c.CAC_API_KEY)) problems.push('CAC_BASE_URL and CAC_API_KEY are required when CAC_MODE=connected');
  if (c.CAC_BASE_URL) {
    const host = new URL(c.CAC_BASE_URL).host;
    if (c.PLATFORM_ENVIRONMENT === 'PRODUCTION' && host !== 'vasapp.cac.gov.ng') problems.push('PRODUCTION records may only use the live CAC address (vasapp.cac.gov.ng), never CAC staging');
    if (isProd && !c.CAC_BASE_URL.startsWith('https://')) problems.push('CAC_BASE_URL must use https');
  }
  if (c.SANDBOX_OTP_VIA_MERCHANT_EMAIL && (isProd || c.PLATFORM_ENVIRONMENT === 'PRODUCTION')) problems.push('SANDBOX_OTP_VIA_MERCHANT_EMAIL is sandbox-only');
  if (problems.length) throw new Error(`Unsafe configuration refused: ${problems.join('; ')}`);
  const isSandbox = c.PLATFORM_ENVIRONMENT === 'SANDBOX';
  // The sandbox demo switches the financing journey on (simulators only, checked above).
  const localOrTest = c.APP_ENV === 'local' || c.APP_ENV === 'test';
  // A hosted database (Supabase, Render) always means a shared server, whatever APP_ENV says.
  const publishedDemoCredentialsAllowed = localOrTest && c.ALLOW_PUBLISHED_DEMO_CREDENTIALS && isLocalDatabase(c.DATABASE_URL);
  const portalSessionsValidAfter = c.PORTAL_SESSIONS_VALID_AFTER ? new Date(c.PORTAL_SESSIONS_VALID_AFTER) : null;
  if (portalSessionsValidAfter && portalSessionsValidAfter.getTime() > Date.now() + 5 * 60_000) problems.push('PORTAL_SESSIONS_VALID_AFTER must not be in the future');
  // The demo staff domain only exists for the published demo accounts: refuse it on shared servers unless asked.
  const staffEmailDomains = c.STAFF_EMAIL_DOMAINS.split(',').map((d) => d.trim().toLowerCase()).filter(Boolean)
    .filter((d) => d !== 'sandbox.altbank.example' || publishedDemoCredentialsAllowed || c.ALLOW_SANDBOX_STAFF_DOMAIN);
  if (c.ALLOW_SANDBOX_STAFF_DOMAIN && isProd) problems.push('ALLOW_SANDBOX_STAFF_DOMAIN is not allowed in production');
  if (problems.length) throw new Error(`Unsafe configuration refused: ${problems.join('; ')}`);
  return { ...c, CUSTOMER_FINANCING_ENABLED: c.CUSTOMER_FINANCING_ENABLED || demoFinancing, API_PORT: apiPort, isSandbox, sandboxToolsEnabled: isSandbox && !isProd, staffEmailDomains, publishedDemoCredentialsAllowed, portalSessionsValidAfter };
}

export const CONFIG = Symbol('CONFIG');
