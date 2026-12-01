# Provider and internal-team requests (go-live)

Pay with ARAF is built and tested in sandbox. The integrations below are simulators until real access
arrives; each live adapter fails closed (it refuses to run) until then. For each one, send the request,
then hand the documentation and sandbox credentials to engineering. Engineering builds and tests the
adapter in sandbox, then certifies it with the provider before production.

`<pwa-domain>` = the new Pay with ARAF domain once bought. Our outbound IP addresses come from the hosting
provider (Render) and are filled in when production hosting is fixed.

**No core banking (D-038).** Pay with ARAF does not connect to the Bank's core banking or a payment rail.
Accounts are confirmed by name enquiry, statements come from any bank (PDF or Mono), and ARAF's CAD books the
financing and pays the vendor in the Bank's own systems.

**Pilot scope:** AltMall only, low limits. The pilot needs items 1 to 6c; items 8 to 10 can follow.

---

## 1. BVN identity verification + SMS (Technology / Compliance)
**Why:** confirm the shopper's BVN, name and date of birth, and send the one-time code to the
BVN-linked phone. That code is what proves the shopper holds the BVN.

**Ask for:**
- API documentation for BVN lookup/verification: which fields are returned, phone number included.
- Sandbox credentials and test BVNs.
- Rate limits.
- An SMS gateway (API documentation, sender ID approval, sandbox credentials). This can be the
  Bank's existing OTP SMS provider.

**We provide:** a service account name and outbound IPs for allowlisting.

## 2. SeedFi credit assessment (Credit Risk / Technology)
**Why:** the mandatory credit check before any offer.

**Note:** ARAF already calls SeedFi's Loan Engine (Seed Score, API documentation v2.0; staging
`stg-loan-engine.theseedfi.com`, production `loanengine.theseedfi.com`).

**Ask for:**
- An API key for Pay with ARAF (separate from ARAF's, so usage and limits are tracked apart).
- Confirmation that the same Seed Score endpoint and response fields apply.
- SeedFi's go-live sign-off steps.

**Built:** the live adapter (`SEEDFI_MODE=connected`) is ready; it only needs the API key (staging first).

## 3. Periculum statement analysis (Technology / Credit Risk)
**Why:** the mandatory income and affordability analysis (6 months for salary earners, 12 months for
business owners).

**Note:** ARAF already integrates Periculum Insights (`api.insights-periculum.io`, token from
`insightsb2b.auth-periculum.app`), following Periculum's published API reference.

**Ask for:**
- API client credentials for Pay with ARAF (Settings → API Settings → API Credentials on the
  Insights dashboard).
- The webhook secret.
- Confirmation that the same statement-upload and analysis endpoints apply.
- The request body format of `POST /statements/analytics` (format `periculum`), so Mono statements can be
  sent as transactions. Until then they must be PDFs.
- Confirmation that amounts in responses are in naira, and the scale of `confidenceOnParsing`.

**Built:** the live adapter (`PERICULUM_MODE=connected`) is ready; it only needs the credentials.

**We provide:** webhook URL `https://api.<pwa-domain>/api/webhooks/periculum` (path to be confirmed when
the adapter is built).

## 4. Booking and vendor payment — CAD in ARAF (Credit Administration)
**Why:** no API is needed. ARAF's Disbursement Officers book the financing and pay the vendor in the Bank's
systems, then record the references in ARAF. One officer records the payment and another confirms it.

**Ask for:**
- CAD to confirm the Disbursement Officers who will act on Pay with ARAF cases in ARAF.
- The booking and payment procedure (which system, which references to record).
- Finance's reconciliation of vendor payments against ARAF's recorded references.

## 5. Account name enquiry (Finance / Technology)
**Why:** confirm the customer's Alternative Bank account number (bank code `000304`) and the merchant's
settlement account belong to the right person. This uses Paystack's bank-account resolve, on the same
Paystack key as 6b.

**Ask for:** nothing beyond the Paystack key in 6b.

## 6. ARAF in production (Paul / ARAF team)
**Why:** credit decisions are made in ARAF.

**Ask for:**
- Review and merge branch `claude/pay-with-araf-connection` in `pmtoje/ARAF` (includes migration 066 and the
  CAD booking and payment steps), then deploy.
- ARAF's production URL and which branch deploys it.
- A shared integration secret (at least 32 characters, from the secrets manager), set on both sides.
- Allow `https://admin.<pwa-domain>/api/auth/admin/sso/callback` for staff sign-in.

**We set:** `ARAF_MODE=connected`, `ARAF_BASE_URL`, `ARAF_INTEGRATION_SECRET`, `ARAF_SSO_ENABLED=true`.

**ARAF sets:**
- `PAY_WITH_ARAF_ENABLED=true`
- `PAY_WITH_ARAF_SECRET`
- `PAY_WITH_ARAF_CALLBACK_URL=https://api.<pwa-domain>/api/callbacks/araf`
- `PAY_WITH_ARAF_SSO_REDIRECT_URIS`

## 6b. Paystack — backup repayment card (Finance / Technology)
**Why:** customers link a debit card from any bank, charged only when their AltBank account is not funded.
ARAF already uses Paystack.

**Decided:** use **ARAF's Paystack secret keys** (test key for sandbox, live key for production), copied from
ARAF's secrets manager into Pay with ARAF's `PAYSTACK_SECRET_KEY`. Pay with ARAF transactions are tagged
`metadata.source = "pay-with-araf"`.

**Ask for:**
- Whoever manages ARAF's secrets to set `PAYSTACK_SECRET_KEY` on the Pay with ARAF deployments.
- Confirmation that recurring `charge_authorization` is enabled.
- Refund permissions for the ₦50 card check.

**Built:** `PAYSTACK_MODE=connected` uses `/transaction/initialize` (card channel), `/transaction/verify`,
`/transaction/charge_authorization` and `/refund`.

## 6c. Remita direct debit (Operations / Technology), needed for the pilot
**Why:** repayments are collected by direct debit on the AltBank account; there is no core-banking debit.

**Ask for:**
- Mandate API documentation, merchant ID, service type ID and API keys.
- The demo (test) environment.
- Notification/callback settings.

**Note:** Remita's authorisation pages may refuse to load inside the checkout, in which case a pop-up
is used (D-026).

## 8. Mono Connect (Technology), optional for the pilot (PDF upload works for any bank)
**Ask for:**
- The contract.
- Public and secret keys (sandbox, then live).
- The webhook secret.
- Products enabled (statements, identity).

## 9. Account opening platform (Digital Banking), for customers without an AltBank account
**Ask for:**
- The start-opening API.
- The signed completion callback specification.
- A test environment.

**We provide:** callback URL `https://api.<pwa-domain>/api/callbacks/account-opening`.

## 10. Security services (Information Security / Technology)
- **Secrets manager or KMS** for encryption keys, integration secrets and API keys (today they are
  Render environment settings).
- **Malware-scanning service** for uploaded statements (API or ICAP).
- **Penetration test** booking before real money moves.
- **VPN or IP allowlist** so `admin.<pwa-domain>` is reachable only from the Bank's network.
