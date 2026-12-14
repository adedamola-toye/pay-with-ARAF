# ARAF customer accounts — registration, sign-off and dashboard

Status: **implemented in the sandbox build; not production-ready** (see §9). This extends the existing application; no
existing route, webhook contract, state machine or financial control was removed or loosened.

## 1. Audit of the existing system (what we found)

| Area | Finding | Consequence |
| --- | --- | --- |
| Customer record | `Customer` already existed, one per `(environment, bvnHash)`, created at the identity-OTP step | The persistent identity is **this table**; we extended it rather than adding a parallel customer table |
| Identity | BVN lookup + OTP to the BVN-linked phone (`JourneyService.submitIdentity` / `verifyIdentityOtp`) | Reused as-is. Both "existing" and "new" customers pass through it, so nothing leaks about who has an account |
| Sessions | `CustomerSession` is bound to one checkout/application, cookie is `SameSite=None; Partitioned` for the merchant iframe | Cannot serve as a dashboard session → new `CustomerPortalSession` |
| Consent | `CustomerConsent` per application with text hash | Reused; two registration consents added |
| Acceptance evidence | `OfferAcceptance` (terms hash only) | Kept; new immutable `AcceptanceRecord` added alongside |
| Tenancy | Partner scoping from credential/session only | Same rule for every new merchant-facing query |

Integration points used: `verifyIdentityOtp` (provisioning), `acceptOffer` (Stage D sign-off), `AuthGuard` (new
`@CustomerPortal()` decorator), `CustomerController` (sign-off + hand-off), admin and partner report controllers.

## 2. Separate entities

Merchant website account · **ARAF customer** (`customers.customerCode`, `ARAF-C-…`) · AltBank bank account
(`customer_accounts`) · financing application · merchant order · approved facility are distinct records. Registering with
a merchant is not ARAF registration; ARAF registration does not open a bank account. The ARAF customer ID never changes
when a bank account is opened (account opening only links a `CustomerAccount` to the same customer).

## 3. Data model (migration `20261214120000_araf_customer_accounts`)

Backward compatible: adds nullable/defaulted columns and new tables only; existing rows are preserved. The migration
back-fills `customerCode` and `registeredAt` for existing customers and **never merges** accounts (matching is only by
the existing verified BVN blind index).

| Table / column | Purpose |
| --- | --- |
| `customers.customerCode, accountStatus, registeredAt, middleName, phoneEncrypted` | Persistent identity. `phoneEncrypted` is the BVN-linked phone (AES-GCM, AAD `customer-phone:<id>`) used only as the login OTP channel |
| `customer_auth_profiles` | Login bookkeeping (last login, lock). `passwordHash` is reserved; see §8 |
| `customer_acquisitions` | **Original** acquisition source. One row per customer, written once, never overwritten |
| `customer_merchant_relationships` | Every merchant the customer has used (drives returning-customer metrics) |
| `customer_portal_sessions` | Dashboard sessions (separate from checkout sessions) |
| `customer_login_challenges` | Passwordless login OTPs (hashed, 5 attempts, 5 minutes, single use) |
| `document_versions` | Exact text of terms/declaration by version. Append-only (DB trigger) |
| `acceptance_records` | Immutable acceptance evidence. Append-only (DB trigger `araf_forbid_mutation`) |

Uniqueness/idempotency: `(environment, bvnHash)` unique index (unchanged) + a compare-and-set on `registeredAt`
(`UPDATE … WHERE registeredAt IS NULL`) so exactly one concurrent request performs the one-time provisioning.

## 4. Journey

1. Merchant creates the checkout session (unchanged). Customer lands on the hosted checkout.
2. **Recognition screen** — "Shop now. Finance with ARAF." with *Continue with my ARAF account* / *Create an ARAF
   account*. Both options lead to the **same** BVN + date-of-birth + phone-OTP form, so the response never reveals whether a
   BVN already has an account.
3. **Stage A (registration)** — `ARAF_REGISTRATION_TERMS` and `ARAF_PRIVACY_NOTICE` are required consents (marketing stays
   separate and optional). Required for everyone at identity submission (uniform → no enumeration); also re-checked
   before a *new* account is created.
4. **Stage B/C (credit, financial information)** — unchanged, separate consent types: `CREDIT_ASSESSMENT`, `IDENTITY_VERIFICATION`;
   `STATEMENT_ACCESS`, `THIRD_PARTY_ANALYSIS`.
5. After OTP: `AccountService.provision` (same transaction as the existing identity step) — generates the customer ID,
   records the origin merchant / checkout / first application, creates the auth profile, writes the registration
   `AcceptanceRecord`, links the merchant relationship, queues the welcome email. Safe to call repeatedly.
6. Existing journey continues (credit → account → statements → offer).
7. **Stage D (sign-off)** — `GET …/signoff` returns the full review (customer, masked BVN, merchant, vendor, order, goods,
   amounts, tenor, profit, deferred sale price, monthly repayment, schedule, verified account, declaration, disclaimer) and a
   `summary_hash`. `POST …/offers/accept` now requires `declaration_accepted: true` **and** the `summary_hash`; if
   anything material changed since the customer reviewed, the hash differs and the request is refused (`SIGNOFF_STALE`).
   Evidence is written in the same transaction as the state change.
8. **Stage E (final agreement)** — unchanged: executed later in the existing documentation/sale-contract steps. Registration
   and indicative-offer acceptance are never treated as executing the final agreement.
9. Tracking screen offers **Open my ARAF dashboard** (single-use hand-off) and the existing merchant return link.

A declined application leaves the account active (the customer can sign in and see the outcome).

## 5. Customer dashboard

Page `/account` in the checkout app (never embeddable: `frame-ancestors 'none'`). Tabs: Home, Applications, My
Financing, Purchases, Documents, Profile, Support. Every figure comes from the API; **nothing is estimated**. Repaid and
outstanding balances show "Not yet available" because core banking is not connected (`balances_source:
CORE_BANKING_NOT_CONNECTED`). No credit scores are ever shown.

Authentication is passwordless: BVN → OTP to the BVN-linked phone (response identical for unknown BVNs), or the
single-use hand-off from an OTP-verified checkout. Sessions: HttpOnly, `SameSite=Lax`, rotated on every login, 15-minute idle / 12-hour absolute, CSRF
header required for mutating calls.

### API (conventions: browser APIs live under `/api/…`; merchant API stays `/api/v1/…`)

| Method & path | Auth | Notes |
| --- | --- | --- |
| `POST /api/customer/auth/otp/request` `{bvn}` | public | Generic response. Rate-limited per IP and BVN |
| `POST /api/customer/auth/otp/verify` `{bvn, code}` | public | Sets cookie, returns `csrf_token`. All failures → `CUSTOMER_AUTH_FAILED` |
| `POST /api/customer/auth/handoff` `{token}` | public | Redeems the single-use checkout hand-off |
| `POST /api/customer/auth/logout` | customer | |
| `GET /api/customer/profile` · `applications` · `financing` · `purchases` · `documents` | customer | Scoped by session customer ID only |
| `GET /api/customer/applications/:ref/acceptance-record` | customer | 404 for anyone else's application |
| `GET /api/customer/applications/:ref/acknowledgement.pdf` | customer | Accepted-offer summary PDF |
| `GET /api/checkout/sessions/:id/signoff?offer_id=` | checkout session | Stage D review + `summary_hash` |
| `POST /api/checkout/sessions/:id/offers/accept` | checkout session | **Changed:** now requires `declaration_accepted`, `summary_hash` |
| `POST /api/checkout/sessions/:id/dashboard-session` | checkout session | Returns `handoff_token` (120 s, single use) |
| `GET /api/admin/reports/customers` | staff `report.read` | Aggregates only; `from,to,partner_id` |
| `GET /api/partner-portal/customer-metrics` | partner `p.dashboard.read` | This merchant only |

Mapping to the suggested endpoints: `registration/initiate|verify|complete` = the existing `identity`, `identity/otp`
steps (extended, not duplicated); `authenticate` = `auth/otp/*`; `checkout/associate` = binding by the
existing authenticated checkout session; `applications/{ref}/signoff` = `offers/accept` (checkout-bound).

**Breaking change for merchants? No.** Merchant-facing APIs and webhooks are unchanged. Only the hosted-checkout browser
endpoints changed (`offers/accept` now needs the sign-off fields), and the hosted checkout is the only client.

## 6. Webhooks

No existing event or payload changed. **No new merchant events were added**: none of the proposed registration events has an
approved merchant data-sharing purpose yet, and registration must never be mistaken for payment. Registration is recorded
internally (`customer_acquisitions`, audit log `customer.account_created`). Webhook payloads still carry no BVN, OTP, credit
data or statements.

## 7. Security controls (spec §25)

| Threat | Control |
| --- | --- |
| Account enumeration | Identical recognition flow; login OTP request returns the same body and always creates a challenge; every login failure is `CUSTOMER_AUTH_FAILED`; OTP is only ever sent to the BVN-linked phone |
| Duplicate accounts | Unique `(environment, bvnHash)` + compare-and-set provisioning; test covers concurrent calls |
| Account takeover / impersonation | Possession of the BVN-linked phone required; 5 attempts, 5-minute expiry, single use (atomic consume), rate limits |
| Session fixation / hijack | New random session on every login, earlier sessions revoked; HttpOnly cookie; CSRF header; idle + absolute expiry |
| Checkout ↔ identity binding | Checkout session is bound to the customer only after OTP success (unchanged), hand-off token carries no identity data |
| IDOR / cross-merchant leakage | Dashboard queries use the session's customer ID only; foreign references return 404; merchant metrics filter `partnerId` from the session; merchant API keys cannot satisfy `@CustomerPortal()` |
| Forged / altered acceptance | Immutable table (trigger), per-record SHA-256 over canonical fields + snapshot hash, `integrity_verified` returned with each record; document text pinned by version + hash |
| Consent manipulation / stale sign-off | Confirmation bound to `summary_hash`; any change → `SIGNOFF_STALE` |
| Replay | Single-use OTP and hand-off tokens (atomic) |
| Open redirect | No new redirect parameters; merchant return URLs still validated by existing partner configuration |
| BVN exposure | Masked everywhere; never in URLs, logs, analytics, webhooks or merchant views |
| Hand-off token in URL | Random, 120 s, single use, removed from the address bar immediately; carries no identity data |

## 8. Deliberate scope decisions

* **Passwordless only.** Email + password was not added: merchant-supplied emails are unverified, and a verified-email
  flow needs an approved email-verification design. `customer_auth_profiles.passwordHash` is reserved for it. Authenticator-based MFA likewise needs Bank policy.
* **No separate step-up OTP at sign-off.** The checkout session is already OTP-authenticated within a 5-minute idle window.
  Adding a fresh OTP at submission is a policy decision (Bank to decide).
* **Complaints** are listed under Support as handled through existing Bank channels; an in-app complaint form/tracker is not built.
* **Balances** are not shown (no core-banking connection) rather than estimated.
* **Digital signature**: acceptance is OTP-authenticated click-through with hashed evidence, not a qualified e-signature.
  Legal/Compliance must confirm sufficiency; integrate the Bank's signature provider if they require more.
* Document wording (registration terms, privacy notice, declaration) is **proposed**, not approved.

## 9. Testing and what was not run

New tests: `apps/api/test/customer-account.test.ts` (registration + evidence, duplicate and concurrent registration,
cross-merchant identity and non-overwritten attribution, merchant-scoped metrics, no-enumeration login, OTP replay, CSRF,
merchant key rejection, IDOR 404, sign-off refusal paths, immutability trigger, tamper detection, stale sign-off, hand-off
replay, admin metrics). Existing tests that post consents or accept offers were updated for the two new required consents
and the sign-off fields (`acceptWithSignoff` helper).

**Not executed in the authoring environment**: it had no network, so dependencies could not be installed and nothing was
compiled, migrated or run. The code and SQL were only syntax-checked. Run before merging:

```bash
pnpm install && pnpm --filter "./packages/*" build
pnpm db:generate && pnpm --filter @araf/api build
pnpm --filter @araf/api test            # needs Postgres + Redis
pnpm --filter @araf/customer-checkout build
```

Expect to fix small type errors the first time (Prisma client types for the new models were hand-written against the schema).
Not covered by automated tests yet: desktop/mobile UI (manual or Playwright), the bank-account-opening return path with the
new identity (unchanged code path), the remaining scenarios in the spec's list that depend on provider simulators
(poor/fair credit outcomes already exist in `scenarios.test.ts` and still run through the new provisioning).

## 10. Outstanding production dependencies

Legal/Compliance approval of terms, privacy notice and declaration and of e-acceptance sufficiency · decision on step-up
OTP at sign-off · verified-email/password and MFA policy · core-banking balances for My Financing · approved data-sharing
basis before any registration event is exposed to merchants · retention policy for abandoned registrations/login
challenges (a cleanup job is not yet written; `customer_login_challenges` and expired portal sessions accumulate) · live
BVN/notification providers (adapters still fail closed) · security review and penetration test.
