# Changelog

## Unreleased — Sandbox demo financing (no Bank connection, no money)
### Added
- Repayments are collected by a standing debit on the customer's own Alternative Bank account, which they authorise in the checkout with a one-time code (`POST mandate/authorise`, OTP purpose `MANDATE_AUTHORISATION`). This replaces the Remita page. `REPAYMENT_MANDATE_PROVIDER` defaults to `ALTBANK`; `REMITA` is still available. The sandbox core banking returns an `ALTDD-SBX-` reference, and the live adapter fails closed until the Bank's API spec exists. Whether the Bank also needs a NIBSS/Remita e-mandate for its own customers is still to be confirmed.
- `SANDBOX_DEMO_FINANCING=true` turns on the full financing journey in a sandbox deployment without the Bank
  connection. The customer does every customer step with a sandbox test BVN (a real BVN is not found).
- Demo officer (`DemoOfficerService`, in the worker): does the Bank staff steps through the normal services, state
  machine, maker-checker rules and release gate. ARAF review (officer recommends, a different approver approves),
  invoice check and booking, vendor payment (officer raises it, approver approves it, the sandbox payment
  simulator confirms it), possession. Both actors are labelled "(simulated)" in audit, history and approvals.
  Never signs, consents or confirms equity for anyone; leaves anything raised by real staff to real staff.
- One account per BVN (Dear & Daily checkouts): after the BVN-phone code, the signed-in Pay with ARAF account is
  linked to that BVN's customer (and its Dear & Daily sign-in too, which offer acceptance checks). A BVN already on
  another account (`BVN_LINKED_TO_OTHER_ACCOUNT`) or a second BVN on one account (`ACCOUNT_HAS_OTHER_BVN`) is refused.
- SeedFi STAGING key allowed in the demo (`SEEDFI_MODE=connected`): only answers SeedFi marks `is_dummy_data`
  are accepted, so a live key can never bring a real person's credit data into the demo. Periculum stays simulated.
- Email by SMTP (e.g. Brevo) as an alternative to Resend: `SMTP_HOST`, `SMTP_PORT` (587/465), `SMTP_USER`,
  `SMTP_PASS` + `EMAIL_FROM`. TLS is required. Test `test/email-smtp.test.ts` (checkout code, approved, declined).
- Sandbox demo: the API runs the background worker in-process while `SANDBOX_DEMO_FINANCING=true` (turn off with
  `API_INLINE_WORKER=false`), so the demo no longer depends on a separately configured worker service.
- Sandbox `/metrics` lists stuck outbox events and ARAF submissions with the error kind only (digits, e-mails and
  quoted values stripped), so a stuck demo can be diagnosed without host logs.
- Signed-in Dear & Daily checkouts no longer open as a blank panel: the checkout app's framing policy reads the
  approved websites from a new cookie-free endpoint (`GET /api/checkout/sessions/:id/embed-origins`) instead of the
  summary, which hides everything from a request without the customer's cookie. Falls back to the summary on older APIs.
- New sandbox shopper BVN 22200000021 (good credit, second shopper); the customer-account tests use it so they no
  longer depend on test file order.
- Email settings no longer stop the server: when both Resend and SMTP are set, Resend is used and the SMTP
  settings are ignored with a warning (previously the API refused to start, which kept Render on the old build).
- Customer order emails: "You chose Pay with ARAF for order …" the moment a checkout is created (new template
  `CHECKOUT_STARTED`), and "Financing application received" when a Dear & Daily short-demo checkout is submitted.
  Migration `20261223150000_customer_order_emails` inserts any missing customer email templates (never overwrites).
- The order ends with `goods.release_authorized` and a release record with `simulated: true`, `livemode: false`.
- Config refuses the switch in production, with live operations, with ARAF/SeedFi/Periculum connected, or with a
  non-test Paystack key. Test `test/demo-financing.test.ts` (Dear & Daily handoff → simulated release).
- Dear & Daily needs migration `20261222190000_araf_full_journey_transitions` so the event order of the full
  journey is accepted and the order can reach "settled" (paid).

## Unreleased — CAC business checks
### Added
- CAC check in the existing **CAC registration number** field (Partner details form and Add vendor dialog).
  The officer types the RC/BN number; on leaving the field or pressing Enter, Pay with ARAF asks CAC.
  "Is this your business?" appears in the hint line; "Yes, that's us" fills only empty fields (registered name,
  business type, address, category). Filled fields show "From CAC"; fields already typed show "CAC: <value>".
  No field, label, order, step or button changes.
- Settlement accounts: the bank's account name is compared with the CAC name, next to the name enquiry.
  A mismatch is shown to the approver and never blocks the account.
- Approval review: one CAC line (result, date, who ran it, fields changed from CAC's value).
- `BusinessRegistryProvider` with a sandbox simulator (RC 1000001, BN 2000002, RC 1000003 inactive,
  RC 9999999 not found, RC 1000500 CAC not responding, RC 1000402 our account unpaid) and a live CAC VAS
  adapter (company by RC, company by name), off until `CAC_MODE=connected`.
- `business_verifications` table; `cacStatus`/`entityType` on partners and vendors; `cacNameMatch`/`cacName`
  on settlement accounts (additive migration `20261220150000_cac_business_checks`).
- Safeguards: approval stays human; a repeat lookup within 24 hours reuses the saved result; 30 lookups per
  officer per hour; CAC down, slow, unpaid or refusing the key never blocks onboarding; an unpaid or refused
  CAC account raises one operational exception (`CAC_ACCOUNT_PROBLEM`); production refuses CAC staging.

## Unreleased — ARAF customer accounts (see CUSTOMER_ACCOUNTS.md)
### Added
- Persistent ARAF customer identity (`ARAF-C-…`), created idempotently at identity verification, with origin-merchant
  attribution and merchant relationships. Existing customers are back-filled by migration `20261214120000`; nothing is merged.
- Customer recognition screen, registration terms and privacy notice consents (Stage A).
- Stage D sign-off screen: hash-bound confirmation, immutable `acceptance_records` (append-only trigger, per-record hash).
- Customer dashboard at `/account` (passwordless sign-in; applications, financing, purchases, documents, profile, support)
  and `/api/customer/*` APIs; single-use hand-off from the checkout.
- Admin "Customers" report tab and merchant-scoped acquisition metrics.
### Changed
- Hosted-checkout `offers/accept` now requires `declaration_accepted` and `summary_hash` (merchant APIs and webhooks unchanged).
- `ARAF_REGISTRATION_TERMS` and `ARAF_PRIVACY_NOTICE` are required consents.
### Not yet verified
- Authored without the ability to install dependencies or run anything; build, migration and tests still need to be run.

## 0.9.0 — 2026-12-09
### Changed
- Alternative Bank look and feel across all five apps (D-040):
  - The Alternative Bank logo in every header, with a light-on-dark version for dark mode and the staff
    portals' navigation rail.
  - New palette: warm canvas, ink primary actions, logo gold (#B39D54) for accents; gold text and buttons
    keep AA contrast.
  - DM Sans replaces Inter.
  - Admin and partner portals get a black navigation rail.
  - The merchant SDK's gold button uses dark text and the new gold.

## 0.8.1 — 2026-12-01
### Changed
- The Super Admin is the highest approving authority for staff users and partner set-up (D-039): staff
  invitations, role changes, partner onboarding, configuration, portal settings and reactivation apply at once,
  recorded as approved by the Super Admin. Vendor settlement accounts, production go-live, credit and payments
  keep maker-checker. Admin portal wording follows ("Approve and provision", "Send invitation").
### Fixed
- A Super Admin's partner set-up never waits for a checker, including vendor settlement accounts: they apply at
  once. A second Super Admin can also decide another officer's pending partner/vendor requests. Previously the
  role lacked `partner.approve`/`vendor.approve`/`user.approve`, so an organisation with only Super Admins could
  not move onboarding forward. Maker-checker still blocks deciding one's own request. Migration
  `20261201120000_super_admin_partner_approver`.

## 0.8.0 — 2026-11-30
### Changed
- No core-banking integration (D-038):
  - The AltBank account is given by number and confirmed by name enquiry.
  - Statements come from any bank (PDF or Mono).
  - Exposure counts Pay with ARAF's own reservations only.
- Connected to ARAF, booking and vendor payment are done by ARAF's CAD:
  - Pay with ARAF reports `READY_FOR_BOOKING`.
  - New callbacks `BOOKED` and `VENDOR_PAID` move the application on and run the release gate.
  - A wrong amount is refused and raised as critical.
  - The admin portal's own booking and payment buttons are off.
- The vendor's bank code and full account number are sent to ARAF so CAD can pay.
### Added
- Tests: connected booking and vendor payment end to end, including the amount mismatch.

## 0.7.0 — 2026-11-28
### Added
- Backup repayment card from any bank via Paystack (D-037):
  - Linking in the checkout during repayment set-up: ₦50 check, refunded.
  - Live and sandbox Paystack providers.
  - Booking waits for both the mandate and the card.
  - Maker-checker charges with reconciliation by reference.
  - Admin "Backup repayment card" panel.
  - Migration `20261128100000_backup_card`.
  - Tests: Paystack adapter; declined card, linked card, refunded check, two-officer charge.

## 0.6.0 — 2026-11-27
### Changed
- Ask only what is necessary (D-036): gender only when the BVN record and the merchant both lack it; the
  credit-review form cut from 12 questions to how the customer earns and where; the answer pre-selects the
  income step. Code-delivery wording points to the BVN-linked phone again.
- New optional merchant fields `income_type`, `employer_name`, `business_name`, `nature_of_business` and
  `customer_equity_amount` skip the questions they answer.
### Added
- Live SeedFi Seed Score adapter (API v2.0) and live Periculum Insights adapter (PDF), switched on by
  `SEEDFI_MODE` / `PERICULUM_MODE` (D-035).
- Reuse of a still-valid SeedFi result across a customer's applications.
- Gender (as on the BVN record) at the identity step, including merchant pre-fill. Migration
  `20261127120000_seedfi_live`.
- Tests: adapters against the documented formats; reuse across applications.

## 0.5.0 — 2026-11-26
### Added
- Connection to the real ARAF (D-034), keeping the repositories separate:
  * `ARAF_MODE=connected` submits applications to ARAF's signed integration API instead of the
    simulator (`ArafHttpProvider`), verifies ARAF's timestamped `v1=` callback signatures, and
    reports the customer's reply to an information request (`CUSTOMER_INFORMATION_PROVIDED`).
  * Staff single sign-on with an ARAF (@altbank.ng) account: `/api/auth/admin/sso/start`, `/callback`
    and `/config`, plus a "Sign in with ARAF" button on the admin sign-in page.
  * Staff email domains are enforced for new staff and for admin password sign-in
    (`STAFF_EMAIL_DOMAINS`).
  * Config validation, environment templates and `documentation/ARAF_CONNECTION.md`.
  * Tests: connected journey against a stand-in ARAF, callback signature refusals, and the sign-in
    success and refusal paths.

## 0.4.0 — 2026-11-26
### Added
- ARAF merchant fee (D-033): 2% of the purchase amount (equity included) per processed transaction,
  per-partner rate, accrued on vendor-payment confirmation, credited on reversal/refund, monthly
  invoices (Settlement issues, Finance records payment); admin *Fees & invoices* tab; partner
  *ARAF fees & invoices*; `araf_fee` on merchant application views; migration
  `20261126190000_merchant_fee` with sign/rate CHECKs; tests.
### Changed
- Merchant-collected identity (D-032): AltMall requires date of birth and BVN for Buy Now Pay Later
  and sends them to the Bank (not stored by AltMall); the Bank checkout asks only for consent and
  the one-time code.

## 0.3.3 — 2026-11-26
### Added
- Merchant pre-fill (D-031): optional customer name, email, phone, address, date of birth and BVN on
  checkout sessions; the hosted checkout asks only for what is missing; account opening pre-filled;
  AltMall sends what it has (optional DOB/BVN); migration `20261126170000_checkout_prefill`; 2 tests.

## 0.3.2 — 2026-11-26
### Added
- Super Admin configures the partner side (D-030): admin → Partner → *Partner portal* (sections,
  checkout button style / amount, user limit, Bank support contacts), approved by a Partner
  Approving Officer; enforced in the API for every partner user; migration
  `20261126150000_partner_portal_settings`; 1 new API test.

## 0.3.1 — 2026-11-26
### Added
- araf.ng domain plan (D-029): production and sandbox environment templates, nginx reverse-proxy
  config, `TRUST_PROXY_HOPS` for real client IPs behind the proxy, and a public homepage for
  www.araf.ng ("Buy Now Pay Later with AltBank").

## 0.3.0 — 2026-11-26
### Added
- Embedded checkout (D-026): `/v1/araf.js` SDK (`ArafCheckout.open`, `ArafCheckout.button`), per-session
  `frame-ancestors` for approved partner origins, postMessage events, partitioned cookies over HTTPS;
  AltMall keeps the shopper on its own pages (no redirect) with a "Buy Now Pay Later with AltBank" CTA.
- Partner portal → Integration → *Checkout button* (preview, approved websites, copy-paste snippets);
  Bank admin → Partner → Integration → *Checkout integration*; developer portal *Embedded checkout*.
- Action-and-amount call-to-action labels across the hosted checkout (D-027).
- Safe retries (D-028): customer `Idempotency-Key` replay, client retry with the same key, offline notice,
  `documentation/FAILURE_HANDLING.md`.

## 0.2.0 — 2026-11-26
### Added
- Customer equity (D-023): "Your equity" screen in the hosted checkout; financed = price − equity,
  profit charged on the financed amount only; `POST /api/checkout/sessions/:id/equity`; merchant
  confirmation `POST /api/v1/orders/{ref}/equity`; `application.equity_confirmed` webhook; ARAF
  report `EQUITY_CONFIRMED`; equity in offers, documents, PDFs, partner/admin views; AltMall pays
  and confirms equity from the order page (demo payment).
- Per-product annual profit rate (D-024) on the partner configuration (maker-checker), snapshotted
  onto applications and offers; shown in the policy simulator, admin and partner portals.
- Business owners assessed at 10% of monthly turnover (D-025); policy simulator supports both bases.
### Changed
- Pricing is per annum (default 25% p.a.) with a hard 24-month maximum, replacing 25% / 50% total
  markup tiers. Affordability requires a completed SeedFi credit check.
- Migration `20261126090000_equity_and_product_pricing`; seed supersedes legacy policy versions.
- Tests: 199 passing (110 rules · 36 security · 7 integrations · 46 API); 200 after 0.3.0.

## 0.1.1 — 2026-11-25
### Added
- ARAF execution-status reporting (D-013): `ArafWorkflowProvider.reportStatus`, durable ordered
  delivery from `araf_outbound_reports`, retries, `ARAF_REPORTING_DELAYED` exception, admin view and
  re-queue, sandbox simulator receipt and `ARAF_REPORTING_FAILURE` forced outcome; 3 new tests.

## 0.1.0 — 2026-11-25 (sandbox build)
### Added
- Business rules package: exact kobo arithmetic, SeedScore classification, salary consolidation,
  affordability (33.3% repayment-to-income), Murabaha pricing (25% / 50% total markup), exact
  schedule reconciliation, cart comparison, goods-release gate, 13 state machines, derived statuses.
- Security package: scrypt passwords, RFC 6238 TOTP, peppered API-key hashes, AES-256-GCM field
  encryption with key ids and AAD, HMAC webhook signatures, SSRF guard with DNS pinning, masking,
  redaction, CSV formula-injection protection.
- PostgreSQL schema (~65 tables) with integrity migration (append-only audit/history/payment
  events, one live vendor payment per application, monetary CHECKs, maker ≠ checker).
- Integration adapters for 12 provider types; deterministic sandbox simulators with 20 synthetic
  identities; fail-closed live adapters; encrypted document storage.
- NestJS API: partner API v1, hosted checkout journey, partner and admin portals, ARAF workflow
  simulator, operations (documents, mandate, booking, maker-checker payment, reconciliation,
  release, fulfilment, cancellations, returns, refunds), signed webhooks with retries, reporting,
  hash-chained audit, worker with transactional outbox.
- Web apps: hosted checkout, partner portal, Bank admin portal, developer portal, AltMall demo.
- Tests: 94 business-rule, 36 security, 7 simulator, 40 API end-to-end/scenario/security tests.
- Docker images, compose stack, CI pipeline, secret scanner, demo bootstrap, documentation suite.

### Fixed (found by tests)
- See `DECISIONS.md` D-020; reopening an accepted application after the origination window.
