/** Response shapes of the hosted-checkout API (apps/api/src/customer/journey.service.ts). */

export type Stage = 'VERIFY_IDENTITY' | 'CONFIRM_ELIGIBILITY' | 'CONNECT_FINANCES' | 'REVIEW_OFFER' | 'SUBMIT' | 'TRACK';

export interface CustomerStatus {
  stage: Stage;
  label: string;
  description: string;
  tone: 'neutral' | 'progress' | 'action' | 'success' | 'negative';
}

/** Stages the API reports. Customers see three: Submitted (incl. yet to be approved), Approved, Failed (incl. rejected). */
export type TrackerStage = 'SUBMITTED' | 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'FAILED';

/** Pay with ARAF Terms and Privacy Notice in force, and whether the signed-in customer still has to accept them. */
export interface PortalTerms {
  required: boolean;
  terms: { version: string; text: string };
  privacy: { version: string; text: string };
}

export interface Summary {
  session_id: string;
  application_reference: string;
  merchant_order_reference: string;
  partner: { name: string; website: string | null };
  currency: 'NGN';
  amount: number;
  items: Array<{ name: string; quantity: number; unit_amount: number; line_amount: number; category: string | null }>;
  cancel_url: string | null;
  return_url: string | null;
  /** Merchant websites approved to embed this checkout. */
  embed_origins?: string[];
  /** Which details the merchant already provided (values stay on the server). */
  prefill?: { from: string; bvn: boolean; bvn_hint: string | null; date_of_birth: boolean; gender?: boolean; income_type?: boolean; equity?: boolean; name: boolean; email: boolean; phone: boolean; address: boolean };
  expires_at: string;
  expired: boolean;
  superseded_by: string | null;
  sandbox: boolean;
  identity_verified: boolean;
  financing_enabled: boolean;
  /** Five-stage approval tracker; null while there is nothing to track yet. */
  tracker_stage: TrackerStage | null;
  /** Dear & Daily checkouts: the terms the customer must accept on the first visit (null otherwise). */
  portal_terms?: PortalTerms | null;
  /** Dear & Daily demo: when this checkout was recorded as submitted (null until then). */
  submitted_at?: string | null;
}

export interface Offer {
  id: string;
  reference: string;
  status: 'PRESENTED' | 'ACCEPTED';
  purchase_amount: number;
  financing_amount: number;
  contribution: number;
  tenor_months: number;
  annual_profit_rate_percent: number;
  markup_percent_total: number;
  profit: number;
  deferred_sale_price: number;
  monthly_repayment: number;
  fees: number;
  expires_at: string;
  terms_version: string;
  schedule: Array<{ number: number; due_date: string; amount: number }>;
}

export interface FinancingDoc {
  id: string;
  type: string;
  version: number;
  status: string;
  signed_at: string | null;
}

export interface View {
  application_reference: string;
  state: string;
  status: CustomerStatus;
  authenticated: boolean;
  needs_reauthentication: boolean;
  sandbox: boolean;
  customer?: { first_name: string; bvn: string; phone?: string | null } | null;
  income_profile?: 'SALARY_EARNER' | 'BUSINESS_OWNER' | null;
  account?: { id: string; account_number: string; account_name: string; product: string; source: string } | null;
  enhanced_review?: { status: string; queue: string; clarification_note: string | null; requested_fields: string[] } | null;
  statement?: {
    required_months: number;
    connections: Array<{ id: string; channel: string; status: string; findings: string[]; failure: string | null }>;
    analysis_status: string | null;
  };
  eligibility?: { outcome: string; max_eligible_amount: number | null; reasons: string[] } | null;
  offer?: Offer | null;
  documents?: FinancingDoc[];
  mandate?: { status: string; provider?: string; reference: string | null; failure: string | null } | null;
  /** Backup repayment card from any bank (masked). */
  repayment_card?: { status: 'NONE' | 'PENDING' | 'ACTIVE' | 'FAILED' | 'REPLACED'; required: boolean; last4?: string | null; card_type?: string | null; bank?: string | null; expires?: string | null; failure?: string | null } | null;
  vendor_payment?: { status: string; confirmed_at: string | null; simulated: boolean } | null;
  release?: { status: string; reference: string; authorized_at: string | null } | null;
  fulfilment?: Array<{ status: string; at: string; tracking_reference: string | null; carrier: string | null }>;
  exception?: { message: string | null } | null;
  contact_window_hours?: { min: number; max: number } | null;
  /** The Bank's question when it asked for more information. */
  information_request?: { question: string | null; requested_at: string } | null;
  equity?: EquityView;
  annual_profit_rate_percent?: number;
}

export interface EquityView {
  required: boolean;
  /** The equity in use is the amount agreed with the merchant (not asked again; can still be changed). */
  from_merchant?: boolean;
  amount: number;
  status: 'NOT_REQUIRED' | 'DUE_AFTER_APPROVAL' | 'AWAITING_PAYMENT' | 'CONFIRMED';
  payable: boolean;
  payment_reference?: string | null;
  confirmed_at?: string | null;
  purchase_amount: number | null;
  financed_amount: number | null;
  pay_url: string | null;
}

export interface ConsentItem {
  type: string;
  version: string;
  required: boolean;
  lawful_basis: string;
  provider: string | null;
  text: string;
}

export interface OfferOptions {
  purchase_amount: number;
  financing_amount: number;
  contribution: number;
  max_eligible_amount: number | null;
  annual_profit_rate_percent: number;
  max_tenor_months: number;
  equity: { enabled: boolean; required: boolean; min: number; max: number; amount: number; payee: 'MERCHANT' };
  options: Array<{
    tenor_months: number;
    annual_profit_rate_percent: number;
    markup_percent_total: number;
    profit: number;
    deferred_sale_price: number;
    monthly_repayment: number;
    final_instalment: number;
    affordable: boolean;
  }>;
}

export interface AccountRow {
  id: string;
  account_number: string;
  account_name: string;
  product: string;
  status: string;
  eligible: boolean;
  ineligible_reason: string | null;
}

export interface OtpSent {
  otp_sent_to: string;
  expires_in_seconds?: number;
  resend_available_in_seconds?: number;
}

export function isView(v: unknown): v is View {
  return !!v && typeof v === 'object' && 'state' in v && 'status' in v && 'authenticated' in v;
}

/** Stage D sign-off review content (server-computed). `summary_hash` binds the customer's confirmation to this exact content. */
export interface SignoffData {
  summary_hash: string;
  summary: {
    application_reference: string;
    customer: { name: string; bvn: string } | null;
    merchant: string;
    vendor: string | null;
    merchant_order_reference: string;
    items: Array<{ sku: string; name: string; quantity: number; line_amount: number | null }>;
    purchase_amount: number;
    customer_contribution: number;
    financing_amount: number;
    tenor_months: number;
    profit: number;
    total_deferred_sale_price: number;
    monthly_repayment: number;
    repayment_account: { account_number: string; account_name: string; product: string } | null;
    declaration: { version: string; text: string };
    disclaimer: string;
  };
}
