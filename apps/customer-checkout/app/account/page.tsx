'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';
import { Alert, ApiError, Badge, Button, Field, Input, Logo, OtpInput, Skeleton, ThemeToggle, createApiClient, formatDate, formatDateTime, formatNaira } from '@araf/ui';

/**
 * ARAF customer dashboard: the permanent, customer-facing home of every registered ARAF customer, whichever merchant
 * brought them here. It only ever shows what the API returns for the signed-in customer; it never computes or estimates
 * balances. Sign-in is passwordless: BVN, then a code sent to the phone linked to the BVN record.
 */

type Tab = 'home' | 'applications' | 'financing' | 'purchases' | 'documents' | 'profile' | 'support';
const TABS: Array<[Tab, string]> = [['home', 'Home'], ['applications', 'Applications'], ['financing', 'My Financing'], ['purchases', 'Purchases'], ['documents', 'Documents'], ['profile', 'Profile'], ['support', 'Support']];

interface Profile { customer_id: string | null; first_name: string; last_name: string; bvn: string; phone: string | null; email: string | null; status: string; registered_at: string | null; altbank_accounts: Array<{ account_number: string; account_name: string; product: string; status: string }>; profile_completion_percent: number }
interface Application { reference: string; merchant: string | null; product: string | null; requested_amount: number | null; applied_at: string; status: { label: string; description: string; tone: string }; timeline: Array<{ status: { label: string }; at: string }>; resumable: boolean }
interface Facility { application_reference: string; financing_amount: number | null; agreed_profit: number | null; total_deferred_sale_price: number | null; tenor_months: number; monthly_repayment: number | null; schedule: Array<{ number: number; due_date: string; amount: number | null }>; facility_status: string | { label: string }; amount_repaid: number | null; outstanding_amount: number | null; balances_source: string }
interface Purchase { merchant: string | null; order_reference: string | null; application_reference: string; product: string; purchase_amount: number | null; vendor_payment_status: string | null; goods_release_status: string | null; dispatch_status: string | null; delivery_status: string | null }
interface Documents { acknowledgements: Array<{ acceptance_reference: string; type: string; version: string; accepted_at: string; application_reference: string | null }>; accepted_offers: Array<{ offer_id: string; reference: string; application_reference: string | null }>; financing_documents: Array<{ id: string; type: string; signed_at: string | null; application_reference: string | null }> }

const TONE: Record<string, 'info' | 'gold' | 'success' | 'danger' | 'neutral'> = { progress: 'info', action: 'gold', success: 'success', negative: 'danger', neutral: 'neutral' };
const label = (v: string | { label: string }) => (typeof v === 'string' ? v.replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase()) : v.label);

function Empty({ children }: { children: ReactNode }) {
  return <div className="rounded-md border border-dashed border-border-strong px-4 py-8 text-center text-sm text-muted">{children}</div>;
}

function Card({ title, children }: { title?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-lg border border-border bg-surface p-4 sm:p-5">
      {title && <h2 className="mb-3 text-base font-semibold text-fg">{title}</h2>}
      {children}
    </section>
  );
}

function Account() {
  const params = useSearchParams();
  const csrf = useRef<string | null>(null);
  const api = useMemo(() => createApiClient({ csrfToken: () => csrf.current }), []);
  const [state, setState] = useState<'loading' | 'signin' | 'ready'>('loading');
  const [tab, setTab] = useState<Tab>('home');
  const [profile, setProfile] = useState<Profile | null>(null);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(async () => {
    try {
      setProfile(await api.get<Profile>('/api/customer/profile'));
      setState('ready');
    } catch (e) {
      if (e instanceof ApiError && (e.status === 401 || e.code === 'UNAUTHENTICATED' || e.code === 'SESSION_EXPIRED')) setState('signin');
      else { setError(e); setState('signin'); }
    }
  }, [api]);

  useEffect(() => {
    const token = params.get('h');
    if (token) {
      // The single-use hand-off token is removed from the address bar immediately and redeemed once.
      window.history.replaceState(null, '', '/account');
      api.post<{ csrf_token: string }>('/api/customer/auth/handoff', { token }).then((r) => { csrf.current = r.csrf_token; return load(); }).catch(() => setState('signin'));
    } else void load();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const signedIn = (token: string) => { csrf.current = token; void load(); };
  const signOut = async () => {
    try { await api.post('/api/customer/auth/logout', {}); } catch { /* session already gone */ }
    csrf.current = null; setProfile(null); setState('signin');
  };

  return (
    <div className="mx-auto min-h-screen max-w-3xl px-4 pb-16">
      <header className="flex items-center justify-between py-4">
        <Logo />
        <div className="flex items-center gap-2">
          <ThemeToggle />
          {state === 'ready' && <Button size="sm" variant="ghost" onClick={() => void signOut()}>Sign out</Button>}
        </div>
      </header>
      {state === 'loading' && <Skeleton className="h-48 w-full" />}
      {state === 'signin' && <SignIn api={api} onDone={signedIn} initialError={error} />}
      {state === 'ready' && profile && (
        <>
          <nav aria-label="Dashboard" className="-mx-4 mb-4 flex gap-1 overflow-x-auto px-4">
            {TABS.map(([id, name]) => (
              <button key={id} type="button" aria-current={tab === id ? 'page' : undefined} onClick={() => setTab(id)} className={`min-h-[44px] shrink-0 rounded-md px-3 text-sm font-medium ${tab === id ? 'bg-gold-soft/60 text-fg' : 'text-muted hover:text-fg'}`}>
                {name}
              </button>
            ))}
          </nav>
          {tab === 'home' && <Home api={api} profile={profile} go={setTab} />}
          {tab === 'applications' && <Applications api={api} />}
          {tab === 'financing' && <Financing api={api} />}
          {tab === 'purchases' && <Purchases api={api} />}
          {tab === 'documents' && <DocumentsTab api={api} />}
          {tab === 'profile' && <ProfileTab profile={profile} />}
          {tab === 'support' && <Support />}
        </>
      )}
    </div>
  );
}

type Api = ReturnType<typeof createApiClient>;

function useData<T>(api: Api, path: string) {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState<unknown>(null);
  useEffect(() => { api.get<T>(path).then(setData).catch(setErr); }, [api, path]);
  return { data, err };
}

function Loading({ data, err, children }: { data: unknown; err: unknown; children: ReactNode }) {
  if (err) return <Alert tone="danger" title="We could not load this">Please refresh and try again.</Alert>;
  if (!data) return <Skeleton className="h-32 w-full" />;
  return <>{children}</>;
}

function SignIn({ api, onDone, initialError }: { api: Api; onDone: (csrf: string) => void; initialError: unknown }) {
  const [bvn, setBvn] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(initialError);
  const request = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!/^\d{11}$/.test(bvn)) { setErr(new Error('Enter the 11 digits of your BVN.')); return; }
    setBusy(true); setErr(null);
    try { await api.post('/api/customer/auth/otp/request', { bvn }); setSent(true); } catch (x) { setErr(x); } finally { setBusy(false); }
  };
  const verify = async (value: string) => {
    setBusy(true); setErr(null);
    try { const r = await api.post<{ csrf_token: string }>('/api/customer/auth/otp/verify', { bvn, code: value }); setBvn(''); onDone(r.csrf_token); } catch (x) { setErr(x); setCode(''); } finally { setBusy(false); }
  };
  return (
    <Card title="Sign in to your ARAF account">
      {!sent ? (
        <form onSubmit={request} className="space-y-4" noValidate>
          <Field label="Bank Verification Number (BVN)" required hint="We’ll send a code to the phone linked to your BVN.">
            {({ id, describedBy }) => <Input id={id} aria-describedby={describedBy} type="password" inputMode="numeric" autoComplete="off" maxLength={11} value={bvn} onChange={(e) => setBvn(e.target.value.replace(/\D/g, '').slice(0, 11))} className="font-mono tracking-widest" />}
          </Field>
          {err ? <Alert tone="danger" title="Check your details">{err instanceof Error ? err.message : 'Something went wrong. Please try again.'}</Alert> : null}
          <Button type="submit" size="lg" block loading={busy}>Send my code</Button>
        </form>
      ) : (
        <div className="space-y-4">
          <p className="text-sm text-muted">If an ARAF account exists for these details, a 6-digit code has been sent to the phone linked to your BVN. It expires in 5 minutes.</p>
          <OtpInput value={code} onChange={(v) => { setCode(v); if (v.length === 6 && !busy) void verify(v); }} disabled={busy} label="6-digit sign-in code" />
          {err ? <Alert tone="danger" title="We couldn’t sign you in">Check the code and try again, or request a new one.</Alert> : null}
          <Button variant="ghost" onClick={() => { setSent(false); setCode(''); setErr(null); }}>Use a different BVN</Button>
        </div>
      )}
      <p className="mt-4 text-xs text-muted">New to ARAF? Choose Pay with ARAF at a participating store’s checkout to create your account.</p>
    </Card>
  );
}

function Home({ api, profile, go }: { api: Api; profile: Profile; go: (t: Tab) => void }) {
  const apps = useData<{ applications: Application[] }>(api, '/api/customer/applications');
  const fin = useData<{ financing: Facility[] }>(api, '/api/customer/financing');
  const pending = apps.data?.applications.filter((a) => a.status.tone === 'action' || a.resumable) ?? [];
  const active = apps.data?.applications.filter((a) => !['negative', 'success'].includes(a.status.tone)) ?? [];
  const next = fin.data?.financing.flatMap((f) => f.schedule.filter((s) => new Date(s.due_date) >= new Date()).slice(0, 1).map((s) => ({ ...s, ref: f.application_reference }))).sort((a, b) => a.due_date.localeCompare(b.due_date))[0];
  return (
    <div className="space-y-4">
      <Card>
        <h1 className="text-xl font-semibold text-fg">Welcome, {profile.first_name}</h1>
        <p className="mt-1 text-sm text-muted">Your ARAF ID: <span className="font-mono text-fg">{profile.customer_id ?? '—'}</span> · Profile {profile.profile_completion_percent}% complete</p>
      </Card>
      <Loading data={apps.data && fin.data} err={apps.err || fin.err}>
        <div className="grid gap-4 sm:grid-cols-2">
          <Card title="Active applications">
            {active.length ? <p className="text-2xl font-semibold tabular-nums text-fg">{active.length}</p> : <Empty>No active applications. Choose Pay with ARAF at a participating store to start one.</Empty>}
            {active.length > 0 && <Button size="sm" variant="secondary" className="mt-3" onClick={() => go('applications')}>View applications</Button>}
          </Card>
          <Card title="Next repayment">
            {next && next.amount !== null ? (<><p className="text-2xl font-semibold tabular-nums text-fg">{formatNaira(next.amount)}</p><p className="text-sm text-muted">Due {formatDate(next.due_date)} · {next.ref}</p></>) : <Empty>No repayments due. Nothing is owed unless you have an approved, booked facility.</Empty>}
          </Card>
        </div>
        {pending.length > 0 && (
          <Alert tone="warning" title="Needs your attention">
            {pending.map((a) => `${a.reference} (${a.merchant ?? 'merchant'}): ${a.status.label}`).join(' · ')}
          </Alert>
        )}
      </Loading>
    </div>
  );
}

function Applications({ api }: { api: Api }) {
  const { data, err } = useData<{ applications: Application[] }>(api, '/api/customer/applications');
  return (
    <Loading data={data} err={err}>
      {data && !data.applications.length ? <Empty>You haven’t made any applications yet.</Empty> : (
        <ul className="space-y-3">
          {data?.applications.map((a) => (
            <li key={a.reference}>
              <Card>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="font-medium text-fg">{a.merchant ?? 'Merchant'} · {a.product ?? 'Purchase'}</p>
                    <p className="text-xs text-muted"><span className="font-mono">{a.reference}</span> · {formatDate(a.applied_at)} · {a.requested_amount !== null ? formatNaira(a.requested_amount) : '—'}</p>
                  </div>
                  <Badge tone={TONE[a.status.tone] ?? 'neutral'}>{a.status.label}</Badge>
                </div>
                <p className="mt-2 text-sm text-muted">{a.status.description}</p>
                <details className="mt-2 text-sm"><summary className="min-h-[44px] cursor-pointer py-3 text-gold-strong">Status timeline</summary>
                  <ol className="space-y-1 border-l border-border pl-3">{a.timeline.map((t, i) => <li key={i} className="text-muted">{t.status.label} · {formatDateTime(t.at)}</li>)}</ol>
                </details>
              </Card>
            </li>
          ))}
        </ul>
      )}
    </Loading>
  );
}

function Financing({ api }: { api: Api }) {
  const { data, err } = useData<{ financing: Facility[] }>(api, '/api/customer/financing');
  return (
    <Loading data={data} err={err}>
      {data && !data.financing.length ? <Empty>You have no approved financing yet.</Empty> : (
        <div className="space-y-3">
          {data?.financing.map((f) => (
            <Card key={f.application_reference} title={<>Financing <span className="font-mono text-sm text-muted">{f.application_reference}</span></>}>
              <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-1.5 text-sm">
                <dt className="text-muted">Status</dt><dd className="text-right text-fg">{label(f.facility_status)}</dd>
                <dt className="text-muted">Original financing amount</dt><dd className="text-right tabular-nums text-fg">{f.financing_amount !== null ? formatNaira(f.financing_amount) : '—'}</dd>
                <dt className="text-muted">Agreed profit</dt><dd className="text-right tabular-nums text-fg">{f.agreed_profit !== null ? formatNaira(f.agreed_profit) : '—'}</dd>
                <dt className="text-muted">Total deferred sale price</dt><dd className="text-right tabular-nums text-fg">{f.total_deferred_sale_price !== null ? formatNaira(f.total_deferred_sale_price) : '—'}</dd>
                <dt className="text-muted">Amount repaid / outstanding</dt><dd className="text-right text-fg">{f.amount_repaid === null ? 'Not yet available' : `${formatNaira(f.amount_repaid)} / ${formatNaira(f.outstanding_amount ?? 0)}`}</dd>
              </dl>
              <details className="mt-2 text-sm"><summary className="min-h-[44px] cursor-pointer py-3 text-gold-strong">Repayment schedule ({f.tenor_months} instalments)</summary>
                <table className="w-full"><tbody>{f.schedule.map((s) => <tr key={s.number} className="border-t border-border"><td className="py-1.5 text-muted">{s.number}</td><td className="text-fg">{formatDate(s.due_date)}</td><td className="text-right tabular-nums text-fg">{s.amount !== null ? formatNaira(s.amount) : '—'}</td></tr>)}</tbody></table>
              </details>
            </Card>
          ))}
        </div>
      )}
    </Loading>
  );
}

function Purchases({ api }: { api: Api }) {
  const { data, err } = useData<{ purchases: Purchase[] }>(api, '/api/customer/purchases');
  return (
    <Loading data={data} err={err}>
      {data && !data.purchases.length ? <Empty>No purchases financed through Pay with ARAF yet.</Empty> : (
        <ul className="space-y-3">
          {data?.purchases.map((p) => (
            <li key={p.application_reference}>
              <Card>
                <p className="font-medium text-fg">{p.merchant} · {p.product}</p>
                <p className="text-xs text-muted">Order <span className="font-mono">{p.order_reference}</span> · {p.purchase_amount !== null ? formatNaira(p.purchase_amount) : '—'}</p>
                <p className="mt-2 text-sm text-muted">Vendor payment: {p.vendor_payment_status ? label(p.vendor_payment_status) : 'Not yet'} · Goods release: {p.goods_release_status ? label(p.goods_release_status) : 'Not yet'} · Dispatch: {p.dispatch_status ? 'Dispatched' : 'Not yet'} · Delivery: {p.delivery_status ? 'Delivered' : 'Not yet'}</p>
              </Card>
            </li>
          ))}
        </ul>
      )}
    </Loading>
  );
}

function DocumentsTab({ api }: { api: Api }) {
  const { data, err } = useData<Documents>(api, '/api/customer/documents');
  const none = data && !data.acknowledgements.length && !data.accepted_offers.length && !data.financing_documents.length;
  return (
    <Loading data={data} err={err}>
      {none ? <Empty>Your acknowledgements, offers and agreements will appear here.</Empty> : (
        <div className="space-y-4">
          <Card title="Acceptance acknowledgements">
            <ul className="space-y-2 text-sm">{data?.acknowledgements.map((a) => <li key={a.acceptance_reference} className="text-muted"><span className="font-mono text-fg">{a.acceptance_reference}</span> · {a.type === 'REGISTRATION' ? 'ARAF registration' : 'Application sign-off'}{a.application_reference ? ` · ${a.application_reference}` : ''} · {formatDateTime(a.accepted_at)}{a.type !== 'REGISTRATION' && a.application_reference && <> · <a className="font-medium text-gold-strong underline" href={`/api/customer/applications/${encodeURIComponent(a.application_reference)}/acknowledgement.pdf`}>Download</a></>}</li>)}</ul>
          </Card>
          {!!data?.financing_documents.length && <Card title="Financing documents"><ul className="space-y-1 text-sm text-muted">{data.financing_documents.map((d) => <li key={d.id}>{label(d.type)} · {d.application_reference} · {d.signed_at ? `Signed ${formatDate(d.signed_at)}` : 'Awaiting signature'}</li>)}</ul></Card>}
        </div>
      )}
    </Loading>
  );
}

function ProfileTab({ profile }: { profile: Profile }) {
  return (
    <div className="space-y-4">
      <Card title="Your details">
        <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-1.5 text-sm">
          <dt className="text-muted">Name</dt><dd className="text-right text-fg">{profile.first_name} {profile.last_name}</dd>
          <dt className="text-muted">BVN</dt><dd className="text-right font-mono text-fg">{profile.bvn}</dd>
          <dt className="text-muted">Phone linked to BVN</dt><dd className="text-right text-fg">{profile.phone ?? '—'}</dd>
          <dt className="text-muted">Email</dt><dd className="text-right text-fg">{profile.email ?? '—'}</dd>
          <dt className="text-muted">Member since</dt><dd className="text-right text-fg">{profile.registered_at ? formatDate(profile.registered_at) : '—'}</dd>
        </dl>
        <p className="mt-3 text-xs text-muted">Identity details come from your BVN record and can’t be edited here. To change your contact details, please contact support.</p>
      </Card>
      <Card title="Alternative Bank accounts">
        {profile.altbank_accounts.length ? <ul className="space-y-1 text-sm text-muted">{profile.altbank_accounts.map((a) => <li key={a.account_number}>{a.account_name} · <span className="font-mono">{a.account_number}</span> · {a.product}</li>)}</ul> : <Empty>No verified Alternative Bank account linked yet. You’ll be guided to verify or open one when an application needs it.</Empty>}
      </Card>
      <Card title="Security">
        <p className="text-sm text-muted">You sign in with a one-time code sent to the phone linked to your BVN. We never ask for your code by phone, email or chat.</p>
      </Card>
    </div>
  );
}

function Support() {
  return (
    <div className="space-y-4">
      <Card title="Help and support">
        <p className="text-sm text-muted">For questions about an application or financing, quote your application reference (it starts with “ARAF-”) when you contact The Alternative Bank through its official channels. Complaint submission and tracking in the dashboard is a planned follow-up; until then, complaints are handled through the Bank’s existing channels.</p>
      </Card>
    </div>
  );
}

export default function AccountPage() {
  return (
    <Suspense fallback={<Skeleton className="m-4 h-48" />}>
      <Account />
    </Suspense>
  );
}
