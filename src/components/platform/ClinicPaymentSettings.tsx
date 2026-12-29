import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { apiAddress, platformAdmin, type PaymentSettingsInput, type TenantPaymentSettings } from '../../lib/platformAdmin';

const fieldCls = 'w-full rounded-lg border border-[var(--b1)] bg-[var(--s1)] px-3 py-2 text-sm text-t1 outline-none focus:border-[var(--indigo)]';
const boxCls = 'rounded-lg border border-[var(--b1)] bg-[var(--s2)] px-3 py-2.5 space-y-2';

const statusLine = ({ active, link }: TenantPaymentSettings) =>
  active === 'stripe' ? 'Taking payments with Stripe'
  : active === 'link' ? `Taking payments by link with ${link.displayName}`
  : 'Payments are not set up';

const setOrNot = (set: boolean) => (set ? 'set' : 'not set');

function Field({ label, value, onChange, secret }: { label: string; value: string; onChange: (value: string) => void; secret?: boolean }) {
  return (
    <label className="block space-y-0.5">
      <span className="text-[10px] text-t3">{label}</span>
      <input className={fieldCls} type={secret ? 'password' : 'text'} autoComplete={secret ? 'new-password' : 'off'}
        value={value} onChange={event => onChange(event.target.value)} required />
    </label>
  );
}

// A clinic's payment settings, entered by us under a support session. The
// server never returns a secret, so the secret fields always start empty.
export default function ClinicPaymentSettings({ tid, canManage, onChanged }: { tid: string; canManage: boolean; onChanged?: () => void }) {
  const [view, setView] = useState<TenantPaymentSettings | null>(null);
  const [needsSession, setNeedsSession] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [provider, setProvider] = useState<'stripe' | 'link'>('stripe');
  const [secretKey, setSecretKey] = useState('');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [url, setUrl] = useState('');
  const [reason, setReason] = useState('');

  const show = useCallback((next: TenantPaymentSettings) => {
    setView(next);
    setNeedsSession(null);
    if (next.active) setProvider(next.active);
    setDisplayName(next.link.displayName ?? '');
    setUrl(next.link.url ?? '');
  }, []);

  // Without a support session the server refuses; that is the closed state, not a fault.
  const fail = useCallback((caught: unknown) => {
    const message = caught instanceof Error ? caught.message : 'The request failed';
    if (/support[_ ]session/i.test(message)) { setNeedsSession(message); setView(null); }
    else setError(message);
  }, []);

  useEffect(() => {
    if (canManage) platformAdmin.paymentSettings(tid).then(show, fail);
  }, [canManage, tid, show, fail]);

  async function attempt(action: () => Promise<void>) {
    setBusy(true); setError(null);
    try { await action(); }
    catch (caught) { fail(caught); }
    finally { setBusy(false); }
  }

  if (!canManage) return null;

  function save(event: FormEvent) {
    event.preventDefault();
    const input: PaymentSettingsInput = provider === 'stripe'
      ? { provider, secretKey, webhookSecret }
      : { provider, displayName, url };
    void attempt(async () => {
      show(await platformAdmin.savePaymentSettings(tid, input));
      setSecretKey(''); setWebhookSecret('');
      onChanged?.();
    });
  }

  return (
    <section className="space-y-2">
      <p className="text-[11px] font-bold uppercase tracking-widest text-t3">Payment settings</p>

      {error && <div role="alert" className="rounded-lg bg-red-soft border border-[rgba(220,38,38,0.18)] px-3 py-2 text-xs text-red-v">{error}</div>}

      {needsSession && (
        <div className={boxCls}>
          <p className="text-xs text-t2">{needsSession}</p>
          <label className="block space-y-0.5">
            <span className="text-[10px] text-t3">Reason for access</span>
            <input className={fieldCls} value={reason} onChange={event => setReason(event.target.value)} placeholder="e.g. setting up the clinic’s payments" />
          </label>
          <p className="text-[10px] text-t3">The reason is recorded and the session ends after 60 minutes.</p>
          <button type="button" disabled={busy || reason.trim().length < 3} className="btn-primary text-xs px-3 py-1.5 disabled:opacity-50"
            onClick={() => void attempt(async () => {
              await platformAdmin.startSupport(tid, reason, 60);
              setReason('');
              show(await platformAdmin.paymentSettings(tid));
            })}>
            Open support session
          </button>
        </div>
      )}

      {view && (
        <form onSubmit={save} className={boxCls}>
          <p className="text-[12px] font-semibold text-t1">{statusLine(view)}</p>

          <fieldset className="flex gap-4 text-xs text-t2">
            <legend className="sr-only">How the clinic takes payments</legend>
            {(['stripe', 'link'] as const).map(key => (
              <label key={key} className="flex items-center gap-1.5">
                <input type="radio" name={`payment-provider-${tid}`} checked={provider === key} onChange={() => setProvider(key)} />
                {key === 'stripe' ? 'Stripe' : 'Payment link'}
              </label>
            ))}
          </fieldset>

          {provider === 'stripe' ? (
            <>
              <p className="text-[10.5px] text-t3">Secret key: {setOrNot(view.stripe.secretKeySet)} · webhook signing secret: {setOrNot(view.stripe.webhookSecretSet)}</p>
              <p className="text-[10.5px] text-t3">
                In the clinic’s Stripe account, add a webhook at this address for checkout.session.completed, checkout.session.expired,
                checkout.session.async_payment_succeeded, checkout.session.async_payment_failed, payment_intent.succeeded, payment_intent.payment_failed, charge.refunded and charge.dispute.created:
              </p>
              <code className="block break-all rounded bg-[var(--s1)] px-2 py-1 text-[11px] text-t1">{apiAddress(view.webhookPath)}</code>
              <Field label="Stripe secret key" value={secretKey} onChange={setSecretKey} secret />
              <Field label="Webhook signing secret" value={webhookSecret} onChange={setWebhookSecret} secret />
              <p className="text-[10px] text-t3">Enter both each time you save. Saved values are never shown again.</p>
            </>
          ) : (
            <>
              <Field label="Provider name" value={displayName} onChange={setDisplayName} />
              <Field label="Link address" value={url} onChange={setUrl} />
              <p className="text-[10px] text-t3">Every patient gets the same link. It does not fill in the amount, and staff mark each payment collected by hand.</p>
            </>
          )}

          <div className="flex items-center gap-2">
            <button type="submit" disabled={busy} className="btn-primary text-xs px-3 py-1.5 disabled:opacity-50">Save payment settings</button>
            {view.active && (
              <button type="button" disabled={busy} className="rounded-lg border border-[var(--b1)] px-2.5 py-1 text-[11px] font-semibold text-t2 hover:bg-[var(--s3)] disabled:opacity-50"
                onClick={() => void attempt(async () => { show(await platformAdmin.disablePaymentSettings(tid)); onChanged?.(); })}>
                Turn off payments
              </button>
            )}
          </div>
        </form>
      )}
    </section>
  );
}
