import { useEffect, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { Loader2, Mail, Building2, KeyRound } from 'lucide-react';
import Logo from '../../components/ui/Logo';
import { portalClient, setPortalToken } from '../../lib/portalClient';

export default function ClientLogin() {
  const navigate = useNavigate();
  const location = useLocation();
  // The clinic's own link names the clinic; the emailed one also carries the code.
  const [searchParams] = useSearchParams();
  const linkClinic = searchParams.get('clinic');
  const [linkToken] = useState(() => new URLSearchParams(location.hash.slice(1)).get('token') ?? '');
  const defaultClinicSlug = import.meta.env.VITE_DEFAULT_CLINIC_SLUG ?? (import.meta.env.DEV ? 'harley-street-medical' : '');
  const [step, setStep] = useState<'request' | 'verify' | 'link'>(linkToken ? 'link' : 'request');
  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [clinicSlug, setClinicSlug] = useState(linkClinic ?? defaultClinicSlug);
  const [email, setEmail] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Take the code out of the address bar and history once it has been read.
  useEffect(() => {
    if (location.hash) navigate({ search: location.search }, { replace: true });
  }, [location.hash, location.search, navigate]);

  async function request() {
    setBusy(true); setError(null); setMsg(null);
    try {
      const r = mode === 'signup'
        ? await portalClient.signup(clinicSlug.trim(), email.trim())
        : await portalClient.requestLink(clinicSlug.trim(), email.trim());
      setMsg(r.message);
      if (r.devToken) { setToken(r.devToken); } // dev convenience only
      setStep('verify');
    } catch (e) { setError(e instanceof Error ? e.message : 'The sign-in link could not be requested. Check the clinic and email, then try again.'); }
    finally { setBusy(false); }
  }
  // Runs on a tap only: opening the link must not use the code, or a mail
  // scanner would use it first.
  async function verify(code = token.trim()) {
    setBusy(true); setError(null);
    try { const r = await portalClient.verify(code); setPortalToken(r.token); navigate('/client'); }
    catch (e) { setError(e instanceof Error ? e.message : 'Invalid or expired link'); }
    finally { setBusy(false); }
  }

  const field = 'flex items-center gap-2.5 rounded-xl border border-[var(--b1)] bg-[var(--s1)] px-3.5 py-3 focus-within:border-[var(--indigo)] focus-within:ring-2 focus-within:ring-[var(--indigo-soft)] transition';
  const input = 'w-full bg-transparent text-sm text-t1 outline-none placeholder:text-t3';

  return (
    <div className="relative min-h-screen overflow-hidden bg-[radial-gradient(circle_at_top_left,_rgba(99,102,241,0.12),_transparent_34%),radial-gradient(circle_at_bottom_right,_rgba(14,165,233,0.10),_transparent_28%),linear-gradient(180deg,var(--bg),var(--s2))] p-4">
      <div className="pointer-events-none absolute -left-16 top-8 h-48 w-48 rounded-full bg-[rgba(99,102,241,0.10)] blur-3xl" />
      <div className="pointer-events-none absolute -right-10 bottom-8 h-56 w-56 rounded-full bg-[rgba(14,165,233,0.09)] blur-3xl" />
      <div className="relative z-10 mx-auto grid min-h-[calc(100vh-2rem)] w-full max-w-md place-items-center">
        <div className="w-full">
          <div className="flex items-center gap-3 mb-7">
            <Logo size={44} className="shrink-0 logo-drop" />
            <div><p className="text-base font-bold text-t1">Patient Portal</p><p className="text-[12px] text-t3">Your appointments, intake & care</p></div>
          </div>

          <div className="glass-card p-7 shadow-[0_24px_70px_rgba(15,23,42,0.12)]">
          <h1 className="text-lg font-bold text-t1">{step === 'verify' ? 'Enter your link code' : step === 'request' && mode === 'signup' ? 'Create your account' : 'Sign in'}</h1>
          <p className="text-[13px] text-t3 mt-1">{step === 'link' ? 'Tap the button to finish signing in.' : step === 'verify' ? 'Open the link we sent you, or enter the code from that message.' : mode === 'signup' ? 'Enter the email your clinic has on file. We’ll send a one-time code to confirm it’s you.' : 'We’ll send a one-time sign-in link to the email on file.'}</p>

          {error && <div role="alert" aria-live="assertive" className="mt-4 rounded-xl bg-red-soft border border-[rgba(220,38,38,0.18)] px-3.5 py-2.5 text-[13px] text-red-v">{error}</div>}
          {msg && step === 'verify' && <div role="status" aria-live="polite" className="mt-4 rounded-xl bg-[var(--blue-soft)] border border-[var(--b1)] px-3.5 py-2.5 text-[12px] text-blue-v">{msg}</div>}

          {step === 'link' ? (
            <div className="mt-5 space-y-3">
              <button type="button" disabled={busy} onClick={() => verify(linkToken)} className="w-full rounded-xl bg-[var(--indigo)] px-4 py-3 text-sm font-semibold text-white shadow-sm hover:opacity-90 active:scale-[0.99] transition disabled:opacity-50">
                {busy ? <Loader2 className="inline w-4 h-4 animate-spin" /> : 'Sign in'}
              </button>
              {error && <button type="button" onClick={() => { setStep('request'); setError(null); }} className="w-full min-h-11 text-center text-xs font-semibold text-t3 hover:text-t1 transition">Send a new link</button>}
            </div>
          ) : step === 'request' ? (
            <div className="mt-5 space-y-3">
              {!linkClinic && (
                <label className="block space-y-1.5"><span className="text-[11px] font-bold uppercase tracking-wide text-t3">Clinic</span>
                  <div className={field}><Building2 className="w-4 h-4 text-t3" /><input className={input} value={clinicSlug} onChange={e => setClinicSlug(e.target.value)} autoComplete="off" autoCapitalize="none" /></div>
                  <p className="text-[11px] text-t3">The clinic code from your clinic’s sign-in link or message.</p>
                </label>
              )}
              <label className="block space-y-1.5"><span className="text-[11px] font-bold uppercase tracking-wide text-t3">Email</span>
                <div className={field}><Mail className="w-4 h-4 text-t3" /><input className={input} type="email" value={email} onChange={e => setEmail(e.target.value)} onKeyDown={e => e.key === 'Enter' && email && request()} placeholder="you@email.com" autoComplete="email" /></div></label>
              <button type="button" disabled={busy || !email.trim() || !clinicSlug.trim()} onClick={request} className="w-full rounded-xl bg-[var(--indigo)] px-4 py-3 text-sm font-semibold text-white shadow-sm hover:opacity-90 active:scale-[0.99] transition disabled:opacity-50">
                {busy ? <Loader2 className="inline w-4 h-4 animate-spin" /> : mode === 'signup' ? 'Create account' : 'Send sign-in link'}
              </button>
              <button type="button" onClick={() => { setMode(m => m === 'signup' ? 'signin' : 'signup'); setError(null); setMsg(null); }} className="w-full text-center text-[12px] font-semibold text-t3 hover:text-indigo transition">
                {mode === 'signup' ? 'Already have an account? Sign in' : 'New patient? Create an account'}
              </button>
            </div>
          ) : (
            <div className="mt-5 space-y-3">
              <label className="block space-y-1.5"><span className="text-[11px] font-bold uppercase tracking-wide text-t3">Sign-in code</span>
                <div className={field}><KeyRound className="w-4 h-4 text-t3" /><input className={input} value={token} onChange={e => setToken(e.target.value)} onKeyDown={e => e.key === 'Enter' && token && verify()} placeholder="paste your code" autoFocus /></div></label>
              <button type="button" disabled={busy || !token.trim()} onClick={() => verify()} className="w-full rounded-xl bg-[var(--indigo)] px-4 py-3 text-sm font-semibold text-white shadow-sm hover:opacity-90 active:scale-[0.99] transition disabled:opacity-50">
                {busy ? <Loader2 className="inline w-4 h-4 animate-spin" /> : 'Verify and sign in'}
              </button>
              <button type="button" onClick={() => { setStep('request'); setToken(''); setError(null); }} className="w-full text-center text-xs font-semibold text-t3 hover:text-t1 transition">Use a different email</button>
            </div>
          )}
          </div>
          <p className="text-center text-[11px] text-t3 mt-4">Protected health information. Do not share your sign-in link or sign-in code.</p>
        </div>
      </div>
    </div>
  );
}
