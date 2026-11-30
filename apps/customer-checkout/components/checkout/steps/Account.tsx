'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button, Field, Input, Skeleton } from '@araf/ui';
import { safeHref } from '@/lib/api';
import { useAction, useCheckout } from '../context';
import { ErrorNotice, StepCard, Why } from '../ui';

function useAccountOpening() {
  const { api, base } = useCheckout();
  const { busy, error, run } = useAction();
  const start = () =>
    run('open-account', async () => {
      const r = await api.post<{ redirect_url: string }>(`${base}/account-opening/start`);
      const url = safeHref(r.redirect_url);
      if (!url) throw new Error('The account opening link is not valid. Please try again.');
      window.location.assign(url);
      // Keep the button busy while the browser navigates away.
      await new Promise((resolve) => setTimeout(resolve, 10_000));
    });
  return { busy, error, start };
}

/**
 * Repayment account. There is no core-banking lookup: the customer (or the merchant) gives their Alternative Bank
 * account number and the Bank confirms by name enquiry that it is in their name. No account? Open one here.
 */
export function AccountStep() {
  const { api, base, view, summary } = useCheckout();
  const { busy, error, run } = useAction();
  const opening = useAccountOpening();
  const [info, setInfo] = useState<{ prefilled_account: string | null } | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [number, setNumber] = useState('');
  const [useOther, setUseOther] = useState(false);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setInfo(await api.get<{ prefilled_account: string | null }>(`${base}/accounts`));
    } catch (e) {
      setLoadError(e);
    }
  }, [api, base]);
  useEffect(() => {
    void load();
  }, [load]);

  const first = view.customer?.first_name;
  const prefilled = info?.prefilled_account && !useOther ? info.prefilled_account : null;
  const valid = /^\d{10}$/.test(number);

  return (
    <StepCard
      eyebrow="Step 2 · Confirm eligibility"
      title={first ? `Good news, ${first} — let’s set up repayments` : 'Your repayment account'}
      description="You passed the preliminary eligibility check. Repayments are collected from an Alternative Bank account in your name."
    >
      {loadError ? (
        <ErrorNotice error={loadError} action={<Button size="sm" variant="secondary" onClick={() => void load()}>Retry</Button>} />
      ) : !info ? (
        <Skeleton className="h-24 w-full" />
      ) : prefilled ? (
        <div className="space-y-3">
          <div className="rounded-md border border-border bg-surface-2 px-4 py-3 text-sm">
            <p className="text-muted">Alternative Bank account provided by {summary.partner.name}</p>
            <p className="mt-1 font-mono text-base text-fg">{prefilled}</p>
          </div>
          <ErrorNotice error={error} />
          <Button size="lg" block loading={busy === 'verify'} disabled={!!opening.busy} onClick={() => void run('verify', () => api.post(`${base}/accounts/verify`, {}))}>
            {`Use ${prefilled} for my repayments`}
          </Button>
          <button type="button" className="text-sm font-medium text-gold-strong underline" onClick={() => setUseOther(true)}>
            Use a different Alternative Bank account
          </button>
        </div>
      ) : (
        <div className="space-y-3">
          <Field label="Your Alternative Bank account number" hint="10 digits. We confirm it is in your name.">
            {({ id, describedBy }) => <Input id={id} aria-describedby={describedBy} inputMode="numeric" autoComplete="off" maxLength={10} value={number} onChange={(e) => setNumber(e.target.value.replace(/\D/g, '').slice(0, 10))} />}
          </Field>
          <ErrorNotice error={error} />
          <Button size="lg" block loading={busy === 'verify'} disabled={!valid || !!opening.busy} onClick={() => void run('verify', () => api.post(`${base}/accounts/verify`, { account_number: number }))}>
            {valid ? `Use ••••••${number.slice(-4)} for my repayments` : 'Enter your account number'}
          </Button>
        </div>
      )}

      {info && (
        <div className="border-t border-border pt-5">
          <p className="mb-3 text-sm text-muted">Don’t have an Alternative Bank account? You can open one online in a few minutes.</p>
          <ErrorNotice error={opening.error} className="mb-3" />
          <Button size="lg" block variant="secondary" loading={opening.busy === 'open-account'} disabled={!!busy} onClick={() => void opening.start()}>
            Open an Alternative Bank account
          </Button>
          <p className="mt-2 text-xs text-muted">You’ll continue on The Alternative Bank’s secure account opening page and return here automatically.</p>
        </div>
      )}
      <Why>Murabaha repayments are collected by direct debit from an account held with The Alternative Bank. We only show masked account numbers.</Why>
    </StepCard>
  );
}

export function AccountOpeningPendingStep() {
  const opening = useAccountOpening();
  const { summary } = useCheckout();
  return (
    <StepCard
      eyebrow="Step 2 · Confirm eligibility"
      title="Finish opening your account"
      description="Your account opening has started but isn’t confirmed yet. Continue where you left off — when it’s done you’ll come straight back here."
      footer={
        <Button size="lg" loading={opening.busy === 'open-account'} onClick={() => void opening.start()}>
          Continue account opening
        </Button>
      }
    >
      <ul className="list-disc space-y-1.5 pl-5 text-sm text-muted">
        <li>Your financing progress is saved.</li>
        <li>If you’ve just finished, it can take a moment for us to confirm your new account — continuing will check again.</li>
        <li>You can also return later using the checkout link from {summary.partner.name}.</li>
      </ul>
      <ErrorNotice error={opening.error} />
    </StepCard>
  );
}
