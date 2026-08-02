import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import {
  CalendarDays, ClipboardList, FileText, ShieldCheck, CreditCard, User, Bell, Loader2, FolderOpen,
  ChevronRight, Plus, ExternalLink, Info, ShieldAlert, X, CheckCircle2,
} from 'lucide-react';
import EmptyStatePremium from '../../components/ui/EmptyStatePremium';
import { formatCurrency } from '../../utils/formatters';
import {
  portalClient, STATE_META,
  PortalApiError,
  type PortalDashboard, type PortalAppt, type PortalRequest, type PortalIntake,
  type PortalIntakePacket, type PortalIntakeSection,
  type PortalInsurance, type PortalPayment, type PortalEstimate, type PortalPreferences,
  type PortalBookingProvider, type PortalBookingSlot,
  type PortalDocumentsResponse, type PortalNotification, type PortalResultsResponse,
} from '../../lib/portalClient';

function Skel({ n = 3 }: { n?: number }) { return <div role="status" aria-live="polite" className="space-y-2"><span className="sr-only">Loading…</span>{Array.from({ length: n }).map((_, i) => <div aria-hidden="true" key={i} className="skeleton-line h-16 rounded-xl" />)}</div>; }
function H({ icon: Icon, title, sub }: { icon: React.ElementType; title: string; sub?: string }) {
  return <div className="mb-4"><h1 className="text-lg font-bold text-t1 flex items-center gap-2"><Icon className="w-5 h-5 text-indigo" /> {title}</h1>{sub && <p className="text-[13px] text-t3 mt-0.5">{sub}</p>}</div>;
}
function StateBadge({ state }: { state: string }) {
  const m = STATE_META[state] ?? { label: state, badge: 'badge-blue' };
  return <span className={`badge ${m.badge}`}>{m.label}</span>;
}

function StatPill({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-2xl border border-[var(--b1)] bg-white/70 px-4 py-3 shadow-sm backdrop-blur">
      <p className="text-[10px] font-bold uppercase tracking-[0.22em] text-t3">{label}</p>
      <p className="mt-1 text-sm font-semibold text-t1 truncate">{value}</p>
    </div>
  );
}

function LoadError({ title, message }: { title: string; message: string }) {
  return (
    <div role="alert" aria-live="assertive" className="rounded-2xl border border-[rgba(220,38,38,0.18)] bg-red-soft px-4 py-4">
      <p className="text-sm font-bold text-red-v">{title}</p>
      <p className="mt-1 text-[12px] leading-6 text-t2">{message}</p>
    </div>
  );
}

/* ----------------------------------------------------------------- Dashboard */
export function ClientDashboard() {
  const [d, setD] = useState<PortalDashboard | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    let a = true;
    void (async () => {
      setLoadError(null);
      try {
        const x = await portalClient.dashboard();
        if (a) setD(x);
      } catch (e) {
        if (a) setLoadError(e instanceof Error ? e.message : 'Failed to load portal dashboard');
      }
    })();
    return () => { a = false; };
  }, []);
  if (loadError) return <LoadError title="Dashboard unavailable" message={loadError} />;
  if (!d) return <Skel n={4} />;
  const nextSteps: Array<{ action: string; label: string }> = [
    { action: 'request_appointment', label: 'Request an appointment' },
    { action: 'continue_intake', label: 'Continue intake' },
    { action: 'update_insurance', label: 'Update insurance' },
    { action: 'view_payments', label: 'Review payments' },
    { action: 'acknowledge_estimate', label: 'Acknowledge estimate' },
    { action: 'view_document_metadata', label: 'Review documents' },
    { action: 'view_notifications', label: 'Review notifications' },
    { action: 'update_preferences', label: 'Update preferences' },
  ].filter(step => d.allowedActions.includes(step.action));
  const CARDS: Array<{ key: string; label: string; to: string }> = [
    { key: 'nextAppointment', label: 'Next appointment', to: '/client/appointments' },
    { key: 'appointmentRequests', label: 'Appointment requests', to: '/client/requests' },
    { key: 'intake', label: 'Intake forms', to: '/client/intake' },
    { key: 'insurance', label: 'Insurance', to: '/client/insurance' },
    { key: 'payment', label: 'Payments', to: '/client/payments' },
    { key: 'estimate', label: 'Cost estimate', to: '/client/payments' },
    { key: 'documents', label: 'Documents', to: '/client/documents' },
    { key: 'notifications', label: 'Notifications', to: '/client/notifications' },
    { key: 'results', label: 'Clinical results', to: '/client/documents' },
  ];
  return (
    <div>
      <div className="rounded-[2rem] border border-[var(--b1)] bg-[linear-gradient(135deg,rgba(255,255,255,0.92),rgba(245,247,255,0.88))] p-5 sm:p-6 mb-5 shadow-[0_18px_55px_rgba(15,23,42,0.08)]">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 max-w-2xl">
            <p className="text-[11px] font-bold uppercase tracking-[0.24em] text-t3">Pilot dashboard</p>
            <h1 className="mt-1 text-2xl sm:text-[2rem] font-black tracking-tight text-t1">Hi {d.displayName.split(' ')[0]}, your care is in one place.</h1>
            <p className="mt-2 text-[13px] text-t2 leading-relaxed">You can review appointments, request visits, update insurance, and manage reminders in the same portal the clinic configured for your account.</p>
          </div>
          <StateBadge state={d.paymentPolicyAcknowledged ? 'completed' : 'action_required'} />
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          <StatPill label="Clinic" value={`${d.clinicName}${d.branchName ? ` · ${d.branchName}` : ''}`} />
          <StatPill label="Portal state" value={d.paymentPolicyAcknowledged ? 'Billing policy acknowledged' : 'Billing policy pending'} />
          <StatPill label="Action set" value={`${nextSteps.length} next steps available`} />
        </div>
        {!d.paymentPolicyAcknowledged && (
          <div className="mt-4 rounded-2xl border border-[var(--b1)] bg-white/75 px-4 py-3">
            <p className="text-[12px] text-t2 flex items-start gap-2">
              <Info className="w-4 h-4 text-indigo shrink-0 mt-0.5" />
              The payments module will still show balances and estimates, but the portal has not yet recorded the policy acknowledgment step.
            </p>
          </div>
        )}
        {nextSteps.length > 0 && (
          <div className="mt-4 flex flex-wrap gap-2">
            {nextSteps.slice(0, 4).map(step => (
              <Link
                key={step.action}
                to={d.deepLinkTargets[step.action === 'request_appointment' ? 'requests' :
                  step.action === 'continue_intake' ? 'intake' :
                  step.action === 'update_insurance' ? 'insurance' :
                  step.action === 'view_payments' ? 'payments' :
                  step.action === 'acknowledge_estimate' ? 'payments' :
                  step.action === 'view_document_metadata' ? 'documents' :
                  step.action === 'view_notifications' ? 'notifications' : 'preferences']}
                className="inline-flex items-center gap-1.5 rounded-full border border-[var(--b1)] bg-white/80 px-3 py-1.5 text-[12px] font-semibold text-t2 shadow-sm hover:bg-[var(--s2)]"
              >
                <ChevronRight className="w-3.5 h-3.5" /> {step.label}
              </Link>
            ))}
          </div>
        )}
      </div>
      <div className="grid sm:grid-cols-2 gap-3">
        {CARDS.map(c => {
          const card = d.cards[c.key] ?? { state: 'unavailable' };
          return (
            <Link key={c.key} to={c.to} className="hover-lift rounded-2xl border border-[var(--b1)] bg-[var(--s1)] p-4 flex items-center justify-between gap-3 focus-visible:outline-2 focus-visible:outline-[var(--indigo)]">
              <div className="min-w-0">
                <p className="text-[13px] font-bold text-t1">{c.label}</p>
                <p className="text-[12px] text-t3 mt-0.5">
                  {c.key === 'nextAppointment' && card.service ? `${card.service} · ${card.startsAtLocal ? `${card.startsAtLocal.date} ${card.startsAtLocal.time} ${card.startsAtLocal.timezoneLabel}` : 'Time unavailable'}` :
                   c.key === 'payment' && card.amount ? `${formatCurrency(card.amount)} due` :
                   c.key === 'appointmentRequests' && card.count ? `${card.count} awaiting review` :
                   (c.key === 'documents' || c.key === 'notifications') && card.count ? `${card.count} on file` :
                   c.key === 'results' ? 'Release access is not configured' : ' '}
                </p>
                <div className="mt-2"><StateBadge state={card.detail && c.key === 'insurance' ? card.detail : card.state} /></div>
              </div>
              <ChevronRight className="w-4 h-4 text-t3 shrink-0" aria-hidden="true" />
            </Link>
          );
        })}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------- Appointments */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A single upcoming appointment card with self-service cancel + reschedule.
// The provider slot picker is reused when the appointment carries a real
// provider id; otherwise the patient enters a preferred date/time directly.
function UpcomingApptRow({ appt, onChanged }: { appt: PortalAppt; onChanged: () => Promise<void> | void }) {
  const [mode, setMode] = useState<'idle' | 'cancel' | 'reschedule'>('idle');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const providerId = appt.provider && UUID_RE.test(appt.provider) ? appt.provider : null;
  const durationMin = Math.max(5, Math.round((new Date(appt.endsAt).getTime() - new Date(appt.startsAt).getTime()) / 60000));
  const [date, setDate] = useState(() => appt.startsAtLocal.date);
  const [slots, setSlots] = useState<PortalBookingSlot[]>([]);
  const [selectedSlot, setSelectedSlot] = useState('');
  const [slotError, setSlotError] = useState<string | null>(null);
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [dt, setDt] = useState(''); // free datetime-local fallback

  useEffect(() => {
    if (mode !== 'reschedule' || !providerId) return;
    let a = true;
    void (async () => {
      if (a) { setSlotsLoading(true); setSlotError(null); setSlots([]); setSelectedSlot(''); }
      try {
        const data = await portalClient.bookingSlots(providerId, date);
        if (a) { setSlots(data.slots); setSelectedSlot(data.slots[0]?.startsAt ?? ''); }
      } catch (error) {
        if (a) {
          setSlots([]); setSelectedSlot('');
          setSlotError(error instanceof Error ? error.message : 'Available times could not be loaded. Try again or contact the clinic.');
        }
      } finally {
        if (a) setSlotsLoading(false);
      }
    })();
    return () => { a = false; };
  }, [mode, providerId, date]);

  async function doCancel() {
    setBusy(true); setErr(null); setMsg(null);
    try { await portalClient.cancelAppointment(appt.id); await onChanged(); }
    catch (e) { setErr(e instanceof Error ? e.message : 'Could not cancel'); setBusy(false); }
  }
  async function doReschedule() {
    const selected = providerId ? slots.find(slot => slot.startsAt === selectedSlot) : null;
    const [requestedDate, requestedTime] = providerId
      ? [selected?.startsAtLocal.date, selected?.startsAtLocal.time]
      : dt.split('T');
    const timezone = providerId ? selected?.startsAtLocal.timezone : appt.branchTimezone;
    if (!requestedDate || !requestedTime || !timezone) { setErr('Please choose a new time.'); return; }
    setBusy(true); setErr(null); setMsg(null);
    try {
      const response = await portalClient.rescheduleAppointment(appt.id, { localDate: requestedDate, localTime: requestedTime, timezone, durationMin });
      setMsg('reviewRequest' in response ? response.message : `Appointment updated for ${response.startsAtLocal.date} ${response.startsAtLocal.time} ${response.startsAtLocal.timezoneLabel}.`);
      await onChanged();
    }
    catch (e) { setErr(e instanceof Error ? e.message : 'Could not reschedule'); setBusy(false); }
  }

  const inp = 'w-full rounded-lg border border-[var(--b1)] bg-[var(--s1)] px-3 py-2 text-sm text-t1 outline-none focus:border-[var(--indigo)]';
  return (
    <div className="rounded-xl border border-[var(--b1)] bg-[var(--s1)] p-3.5">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0"><p className="text-[13px] font-bold text-t1">{appt.service}</p><p className="text-[12px] text-t3">{appt.startsAtLocal.date} {appt.startsAtLocal.time} {appt.startsAtLocal.timezoneLabel}{appt.provider && !UUID_RE.test(appt.provider) ? ` · ${appt.provider}` : ''}</p><p className="text-[11px] text-t3">{appt.branch.name} · {appt.branchTimezone}</p></div>
        <span className="badge badge-blue capitalize shrink-0">{appt.status.toLowerCase().replace('_', ' ')}</span>
      </div>
      {mode === 'idle' && (
        <div className="mt-2.5 flex flex-wrap gap-2">
          <button type="button" onClick={() => { setMode('reschedule'); setErr(null); setMsg(null); }} className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--b1)] px-3 py-1.5 text-[12px] font-semibold text-t2 hover:bg-[var(--s2)]"><CalendarDays className="w-3.5 h-3.5" /> Reschedule</button>
          <button type="button" onClick={() => { setMode('cancel'); setErr(null); setMsg(null); }} className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--b1)] px-3 py-1.5 text-[12px] font-semibold text-red-v hover:bg-red-soft"><X className="w-3.5 h-3.5" /> Cancel</button>
        </div>
      )}
      {mode === 'cancel' && (
        <div className="mt-3 rounded-lg border border-[rgba(220,38,38,0.18)] bg-red-soft px-3 py-2.5">
          <p className="text-[12px] text-t2">Cancel this appointment? You can request or book a new time afterward.</p>
          <div className="mt-2 flex gap-2">
            <button type="button" disabled={busy} onClick={doCancel} className="rounded-lg bg-red-v px-3 py-1.5 text-[12px] font-semibold text-white hover:opacity-90 disabled:opacity-50">{busy ? <><Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" /><span className="sr-only">Canceling appointment</span></> : 'Yes, cancel'}</button>
            <button type="button" disabled={busy} onClick={() => setMode('idle')} className="rounded-lg border border-[var(--b1)] px-3 py-1.5 text-[12px] font-semibold text-t2">Keep it</button>
          </div>
        </div>
      )}
      {mode === 'reschedule' && (
        <div className="mt-3 rounded-lg border border-[var(--b1)] bg-[var(--s2)] px-3 py-2.5 space-y-2">
          {slotError && <p role="alert" aria-live="assertive" className="text-[12px] text-red-v">{slotError}</p>}
          {slotsLoading && <p role="status" aria-live="polite" className="text-[12px] text-t3">Loading available times…</p>}
          {providerId ? (
            <>
              <label className="block space-y-1"><span className="text-[11px] font-bold uppercase tracking-wide text-t3">New date</span><input className={inp} type="date" value={date} onChange={e => setDate(e.target.value)} /></label>
              <label className="block space-y-1"><span className="text-[11px] font-bold uppercase tracking-wide text-t3">Open slots</span>
                <select className={inp} value={selectedSlot} onChange={e => setSelectedSlot(e.target.value)} aria-label="Open slots" disabled={slotsLoading || Boolean(slotError)}>
                {slotError ? <option value="">Available times could not be loaded</option>
                  : slotsLoading ? <option value="">Loading available times…</option>
                  : slots.length === 0 ? <option value="">No open slots on this date</option>
                  : slots.map(s => <option key={s.startsAt} value={s.startsAt}>{s.startsAtLocal.time} {s.startsAtLocal.timezoneLabel}</option>)}
                </select>
              </label>
            </>
          ) : (
            <label className="block space-y-1"><span className="text-[11px] font-bold uppercase tracking-wide text-t3">New date & time</span><input className={inp} type="datetime-local" value={dt} onChange={e => setDt(e.target.value)} aria-label="New date and time" /></label>
          )}
          <div className="flex gap-2">
            <button type="button" disabled={busy || (providerId ? !selectedSlot : !dt)} onClick={doReschedule} className="rounded-lg bg-[var(--indigo)] px-3 py-1.5 text-[12px] font-semibold text-white hover:opacity-90 disabled:opacity-50">{busy ? <><Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" /><span className="sr-only">Rescheduling appointment</span></> : 'Confirm new time'}</button>
            <button type="button" disabled={busy} onClick={() => setMode('idle')} className="rounded-lg border border-[var(--b1)] px-3 py-1.5 text-[12px] font-semibold text-t2">Back</button>
          </div>
        </div>
      )}
      {err && <p role="alert" aria-live="assertive" className="text-[12px] text-red-v mt-2">{err}</p>}
      {msg && <p role="status" aria-live="polite" className="text-[12px] text-emerald-v mt-2">{msg}</p>}
    </div>
  );
}

export function ClientAppointments() {
  const [data, setData] = useState<{ upcoming: PortalAppt[]; past: PortalAppt[] } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  async function load() { setData(await portalClient.appointments()); }
  useEffect(() => {
    let a = true;
    void (async () => {
      setLoadError(null);
      try {
        const x = await portalClient.appointments();
        if (a) setData(x);
      } catch (e) {
        if (a) setLoadError(e instanceof Error ? e.message : 'Failed to load appointments');
      }
    })();
    return () => { a = false; };
  }, []);
  if (loadError) return <LoadError title="Appointments unavailable" message={loadError} />;
  if (!data) return <Skel />;
  const PastRow = (a: PortalAppt) => (
    <div key={a.id} className="rounded-xl border border-[var(--b1)] bg-[var(--s1)] p-3.5 flex items-center justify-between gap-3">
      <div><p className="text-[13px] font-bold text-t1">{a.service}</p><p className="text-[12px] text-t3">{a.startsAtLocal.date} {a.startsAtLocal.time} {a.startsAtLocal.timezoneLabel}{a.provider && !UUID_RE.test(a.provider) ? ` · ${a.provider}` : ''}</p><p className="text-[11px] text-t3">{a.branch.name} · {a.branchTimezone}</p></div>
      <span className="badge badge-blue capitalize">{a.status.toLowerCase().replace('_', ' ')}</span>
    </div>
  );
  return (
    <div>
      <H icon={CalendarDays} title="Appointments" sub="Your upcoming and past visits" />
      <p className="text-[11px] font-bold uppercase tracking-wide text-t3 mb-2">Upcoming</p>
      {data.upcoming.length ? <div className="space-y-2">{data.upcoming.map(a => <UpcomingApptRow key={a.id} appt={a} onChanged={load} />)}</div> : <EmptyStatePremium icon={<CalendarDays className="w-5 h-5" />} title="No upcoming appointments" description="Request one and the clinic will confirm a time." cta={{ label: 'Request appointment', onClick: () => { window.location.assign('/client/requests'); } }} />}
      {data.past.length > 0 && <><p className="text-[11px] font-bold uppercase tracking-wide text-t3 mt-5 mb-2">Past</p><div className="space-y-2">{data.past.map(PastRow)}</div></>}
    </div>
  );
}

/* ------------------------------------------------------------------ Requests */
export function ClientRequests() {
  const [rows, setRows] = useState<PortalRequest[] | null>(null);
  const [providers, setProviders] = useState<PortalBookingProvider[] | null>(null);
  const [slots, setSlots] = useState<PortalBookingSlot[]>([]);
  const [providerId, setProviderId] = useState('');
  const [bookingDate, setBookingDate] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() + 7);
    return d.toISOString().slice(0, 10);
  });
  const [selectedSlot, setSelectedSlot] = useState('');
  const [bookingTimezone, setBookingTimezone] = useState('');
  const [bookingReason, setBookingReason] = useState('');
  const [service, setService] = useState(''); const [when, setWhen] = useState(''); const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false); const [msg, setMsg] = useState<string | null>(null);
  const [msgFailed, setMsgFailed] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [bookingMsg, setBookingMsg] = useState<string | null>(null);
  const [bookingWarning, setBookingWarning] = useState<string | null>(null);
  const [bookingFailed, setBookingFailed] = useState(false);
  const [bookingSlotsLoading, setBookingSlotsLoading] = useState(false);
  const [bookingBusy, setBookingBusy] = useState(false);
  async function load() { setRows(await portalClient.requests()); }
  async function loadSlots(nextProviderId = providerId, nextDate = bookingDate, preserveBookingReceipt = false) {
    if (!nextProviderId || !nextDate) { setSlots([]); setSelectedSlot(''); setBookingTimezone(''); return; }
    // Slot refreshes happen after a successful booking too. Do not erase the
    // booking receipt while refreshing availability for the next request.
    setBookingSlotsLoading(true); setBookingFailed(false); setBookingWarning(null); setSlots([]); setSelectedSlot(''); setBookingTimezone('');
    try {
      const data = await portalClient.bookingSlots(nextProviderId, nextDate);
      setSlots(data.slots);
      setSelectedSlot(data.slots[0]?.startsAt ?? '');
      setBookingTimezone(data.timezone);
    } catch (e) {
      setBookingFailed(true);
      const message = e instanceof Error ? e.message : 'Available times could not be loaded. Try again or contact the clinic.';
      if (preserveBookingReceipt) setBookingWarning(`Your appointment was booked, but refreshed availability could not be loaded. ${message}`);
      else setBookingMsg(message);
    } finally {
      setBookingSlotsLoading(false);
    }
  }
  useEffect(() => {
    let a = true;
    void (async () => {
      setLoadError(null);
      try {
        const [x, p] = await Promise.all([portalClient.requests(), portalClient.bookingProviders()]);
        if (a) {
          setRows(x);
          setProviders(p);
          setProviderId(p[0]?.id ?? '');
        }
      } catch (e) {
        if (a) setLoadError(e instanceof Error ? e.message : 'Failed to load requests');
      }
    })();
    return () => { a = false; };
  }, []);
  useEffect(() => {
    let a = true;
    void (async () => {
      if (!providerId) { setSlots([]); setSelectedSlot(''); setBookingTimezone(''); return; }
      if (a) { setBookingSlotsLoading(true); setBookingFailed(false); setBookingMsg(null); setSlots([]); setSelectedSlot(''); setBookingTimezone(''); }
      try {
        const data = await portalClient.bookingSlots(providerId, bookingDate);
        if (a) {
          setSlots(data.slots);
          setSelectedSlot(data.slots[0]?.startsAt ?? '');
          setBookingTimezone(data.timezone);
        }
      } catch (e) {
        if (a) { setSlots([]); setSelectedSlot(''); setBookingTimezone(''); setBookingFailed(true); setBookingMsg(e instanceof Error ? e.message : 'Available times could not be loaded. Try again or contact the clinic.'); }
      } finally {
        if (a) setBookingSlotsLoading(false);
      }
    })();
    return () => { a = false; };
  }, [providerId, bookingDate]);
  async function submit() {
    setBusy(true); setMsg(null); setMsgFailed(false);
    try { const r = await portalClient.createRequest({ service: service.trim(), requestedDateTime: when || undefined, notes: notes.trim() || undefined }); setMsg(r.deduped ? 'You already have a matching request pending review.' : 'Request submitted — the clinic will be in touch.'); setService(''); setWhen(''); setNotes(''); await load(); }
    catch (e) { setMsgFailed(true); setMsg(e instanceof Error ? e.message : 'Could not submit'); } finally { setBusy(false); }
  }
  async function book() {
    setBookingBusy(true); setBookingMsg(null); setBookingWarning(null); setBookingFailed(false);
    try {
      const selected = slots.find(slot => slot.startsAt === selectedSlot);
      if (!selected || !bookingTimezone) throw new Error('Refresh available times before booking.');
      const appt = await portalClient.bookSlot(providerId, { localDate: selected.startsAtLocal.date, localTime: selected.startsAtLocal.time, timezone: bookingTimezone, durationMin: 30, reason: bookingReason.trim(), channel: 'EMAIL' });
      setBookingMsg(`Booked ${appt.service} for ${selected.startsAtLocal.date} ${selected.startsAtLocal.time} ${selected.startsAtLocal.timezoneLabel}.`);
      setBookingReason('');
      await loadSlots(providerId, bookingDate, true);
    } catch (e) {
      setBookingFailed(true);
      setBookingMsg(e instanceof Error ? e.message : 'Could not book this slot');
    } finally {
      setBookingBusy(false);
    }
  }
  const inp = 'w-full rounded-lg border border-[var(--b1)] bg-[var(--s1)] px-3 py-2 text-sm text-t1 outline-none focus:border-[var(--indigo)]';
  return (
    <div>
      <H icon={ClipboardList} title="Appointments" sub="Book an available slot or ask staff to find a time" />
      <div className="rounded-2xl border border-[var(--b1)] bg-[var(--s2)] p-4 space-y-3 mb-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-[13px] font-bold text-t1">Book an available slot</p>
            <p className="text-[12px] text-t3 mt-0.5">Choose a provider, date, and open appointment time for your clinic branch.</p>
          </div>
          <StateBadge state={providers && providers.length > 0 ? 'scheduled' : 'unavailable'} />
        </div>
        {!providers ? <Skel n={2} /> : providers.length === 0 ? (
          <p className="text-[12px] text-t3">Online booking is not configured for your clinic yet. Use the request form below.</p>
        ) : (
          <>
            <div className="grid gap-2.5 sm:grid-cols-2">
              <label className="block space-y-1">
                <span className="text-[11px] font-bold uppercase tracking-wide text-t3">Provider</span>
                <select
                  className={inp}
                  value={providerId}
                  onChange={e => setProviderId(e.target.value)}
                  aria-label="Provider"
                >
                  {providers.map(p => <option key={p.id} value={p.id}>{p.name}{p.specialty ? ` - ${p.specialty}` : ''}</option>)}
                </select>
              </label>
              <label className="block space-y-1">
                <span className="text-[11px] font-bold uppercase tracking-wide text-t3">Date</span>
                <input className={inp} type="date" value={bookingDate} onChange={e => setBookingDate(e.target.value)} />
              </label>
            </div>
            <label className="block space-y-1">
              <span className="text-[11px] font-bold uppercase tracking-wide text-t3">Open slots</span>
              <select className={inp} value={selectedSlot} onChange={e => setSelectedSlot(e.target.value)} aria-label="Open slots" disabled={bookingSlotsLoading || bookingFailed}>
                {bookingFailed ? <option value="">Available times could not be loaded</option>
                  : bookingSlotsLoading ? <option value="">Loading available times…</option>
                  : slots.length === 0 ? <option value="">No open slots on this date</option> : slots.map(s => (
                  <option key={s.startsAt} value={s.startsAt}>{s.startsAtLocal.time} {s.startsAtLocal.timezoneLabel}</option>
                ))}
              </select>
              {bookingTimezone && <span className="text-[11px] text-t3">Times use the clinic timezone: {bookingTimezone}.</span>}
            </label>
            <label className="block space-y-1">
              <span className="text-[11px] font-bold uppercase tracking-wide text-t3">Reason for visit</span>
              <input className={inp} value={bookingReason} onChange={e => setBookingReason(e.target.value)} placeholder="e.g. Annual physical" />
            </label>
            <button
              type="button"
              disabled={bookingBusy || !providerId || !selectedSlot || bookingReason.trim().length < 2}
              onClick={book}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--indigo)] px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-50"
            >
              {bookingBusy ? <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" /> : <CalendarDays aria-hidden="true" className="w-4 h-4" />} {bookingBusy ? 'Booking…' : 'Book appointment'}
            </button>
            {bookingMsg && <p role={bookingFailed && !bookingWarning ? 'alert' : 'status'} aria-live={bookingFailed && !bookingWarning ? 'assertive' : 'polite'} className={`text-[12px] ${bookingFailed && !bookingWarning ? 'text-red-v' : 'text-emerald-v'}`}>{bookingMsg}</p>}
            {bookingWarning && <p role="alert" aria-live="assertive" className="text-[12px] text-amber-v">{bookingWarning}</p>}
          </>
        )}
      </div>
      <div className="rounded-2xl border border-[var(--b1)] bg-[var(--s2)] p-4 space-y-2.5 mb-5">
        <p className="text-[13px] font-bold text-t1">Ask staff to find a time</p>
        <input className={inp} value={service} onChange={e => setService(e.target.value)} placeholder="What do you need? (e.g. Dental check-up)" />
        <div className="grid grid-cols-2 gap-2.5">
          <input className={inp} type="datetime-local" value={when} onChange={e => setWhen(e.target.value)} aria-label="Preferred date and time" />
          <input className={inp} value={notes} onChange={e => setNotes(e.target.value)} placeholder="Notes (optional)" />
        </div>
        <button type="button" disabled={busy || service.trim().length < 2} onClick={submit} className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--indigo)] px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-50"><Plus className="w-4 h-4" /> Submit request</button>
        {msg && <p role={msgFailed ? 'alert' : 'status'} aria-live={msgFailed ? 'assertive' : 'polite'} className={`text-[12px] ${msgFailed ? 'text-red-v' : 'text-emerald-v'}`}>{msg}</p>}
      </div>
      {loadError ? <LoadError title="Appointment requests unavailable" message={loadError} /> : !rows ? <Skel /> : rows.length === 0 ? <EmptyStatePremium icon={<ClipboardList className="w-5 h-5" />} title="No requests yet" description="Submit a request above and track its status here." /> :
        <div className="space-y-2">{rows.map(r => (
          <div key={r.id} className="rounded-xl border border-[var(--b1)] bg-[var(--s1)] p-3.5 flex items-center justify-between gap-3">
            <div><p className="text-[13px] font-bold text-t1">{r.service ?? 'Appointment request'}</p><p className="text-[12px] text-t3">{r.requestedDateTime ? new Date(r.requestedDateTime).toLocaleString() : 'Flexible'} · {new Date(r.createdAt).toLocaleDateString()}</p></div>
            <span className="badge badge-amber capitalize">{r.status.toLowerCase().replace(/_/g, ' ')}</span>
          </div>
        ))}</div>}
    </div>
  );
}

/* -------------------------------------------------------------------- Intake */
// Fillable in-portal intake. Documents remain metadata-only (no image upload):
// insurance_card / photo_id capture confirmation + a reference note, never a file.
type IntakeField = { key: string; label: string; type: 'text' | 'email' | 'tel' | 'checkbox' };
const INTAKE_FIELDS: Record<string, IntakeField[]> = {
  demographics: [
    { key: 'firstName', label: 'First name', type: 'text' },
    { key: 'lastName', label: 'Last name', type: 'text' },
    { key: 'email', label: 'Email', type: 'email' },
    { key: 'phone', label: 'Phone', type: 'tel' },
  ],
  insurance: [
    { key: 'planName', label: 'Plan name', type: 'text' },
    { key: 'memberId', label: 'Member ID', type: 'text' },
    { key: 'groupNumber', label: 'Group number (optional)', type: 'text' },
    { key: 'payerName', label: 'Insurer / payer (optional)', type: 'text' },
  ],
  communication_consent: [
    { key: 'sms', label: 'Allow SMS reminders', type: 'checkbox' },
    { key: 'email', label: 'Allow email updates', type: 'checkbox' },
    { key: 'voice', label: 'Allow voice calls', type: 'checkbox' },
    { key: 'acknowledged', label: 'I reviewed all three choices, including channels I did not select', type: 'checkbox' },
  ],
  insurance_card: [
    { key: 'hasFront', label: 'Insurance card front is ready', type: 'checkbox' },
    { key: 'hasBack', label: 'Insurance card back is ready', type: 'checkbox' },
    { key: 'fileName', label: 'Reference / note (optional)', type: 'text' },
  ],
  photo_id: [
    { key: 'hasFront', label: 'Photo ID front is ready', type: 'checkbox' },
    { key: 'hasBack', label: 'Photo ID back is ready', type: 'checkbox' },
    { key: 'fileName', label: 'ID type (e.g. Driver license)', type: 'text' },
  ],
};
// Sections without structured fields are a single acknowledgement.
const ACK_SECTIONS = new Set(['payment_policy', 'estimate_acknowledgement', 'pre_visit_checklist', 'consent_forms', 'custom']);

// Renders one packet's sections as fillable forms and a final submit.
function IntakePacketDetail({ packetId, onClose }: { packetId: string; onClose: () => void }) {
  const [packet, setPacket] = useState<PortalIntakePacket | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  async function load() {
    try { setPacket(await portalClient.intakePacket(packetId)); }
    catch (e) { setErr(e instanceof Error ? e.message : 'Could not load this form'); }
  }
  useEffect(() => {
    let active = true;
    void portalClient.intakePacket(packetId)
      .then(next => { if (active) setPacket(next); })
      .catch(e => { if (active) setErr(e instanceof Error ? e.message : 'Could not load this form'); });
    return () => { active = false; };
  }, [packetId]);
  if (err) return <LoadError title="Form unavailable" message={err} />;
  if (!packet) return <div role="status" aria-live="polite"><span className="sr-only">Loading intake form…</span><Skel n={3} /></div>;
  const readOnly = !packet.editable;
  const incompleteRequired = packet.sections.filter(section => section.required && !['completed', 'waived'].includes(section.status));
  async function submitPacket() {
    setSubmitting(true); setMsg(null); setSubmitError(null);
    try { await portalClient.submitIntakePacket(packetId); await load(); setMsg('Submitted — your clinic will review it.'); }
    catch (e) { setSubmitError(e instanceof Error ? e.message : 'Could not submit'); } finally { setSubmitting(false); }
  }
  return (
    <div className="rounded-2xl border border-[var(--b1)] bg-[var(--s2)] p-4">
      <div className="flex items-center justify-between gap-2 mb-3">
        <div><p className="text-[13px] font-bold text-t1">{packet.clinicName} intake</p><p id={`portal-intake-${packetId}-progress-label`} className="text-[11px] text-t3">{packet.readinessScore}% complete{packet.appointment ? ` · for ${packet.appointment.service}` : ''}</p></div>
        <button type="button" onClick={onClose} className="inline-flex items-center gap-1 rounded-lg border border-[var(--b1)] px-2.5 py-1.5 text-[12px] font-semibold text-t2 hover:bg-[var(--s1)]"><X className="w-3.5 h-3.5" /> Close</button>
      </div>
      <div role="progressbar" aria-labelledby={`portal-intake-${packetId}-progress-label`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={packet.readinessScore} className="prog-track md mb-3"><div className={`prog-fill ${packet.readinessScore >= 80 ? 'pf-emerald' : 'pf-amber'}`} style={{ width: `${packet.readinessScore}%` }} /></div>
      <div className="space-y-2.5">
        {packet.sections.map(s => <IntakeSection key={s.sectionType} packetId={packetId} section={s} readOnly={readOnly} onSaved={setPacket} />)}
      </div>
      {!readOnly ? (
        <div className="mt-4 flex items-center gap-3">
          <button type="button" disabled={submitting || packet.readinessScore !== 100} aria-describedby={packet.readinessScore !== 100 ? `portal-intake-${packetId}-submit-help` : undefined} onClick={submitPacket} className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--indigo)] px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-50">{submitting ? <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" /> : <CheckCircle2 aria-hidden="true" className="w-4 h-4" />} {submitting ? 'Submitting securely…' : 'Submit for review'}</button>
          {msg && <span role="status" aria-live="polite" className="text-[12px] text-emerald-v">{msg}</span>}
          {submitError && <span role="alert" className="text-[12px] text-red-v">{submitError}</span>}
          {packet.readinessScore !== 100 && <span id={`portal-intake-${packetId}-submit-help`} className="text-[12px] text-t3">Complete every clinic-required section{incompleteRequired.length ? `: ${incompleteRequired.map(section => section.sectionType.replaceAll('_', ' ')).join(', ')}` : ''}.</span>}
        </div>
      ) : <p className="mt-4 text-[12px] text-emerald-v flex items-center gap-1.5" role="status"><CheckCircle2 aria-hidden="true" className="w-4 h-4" /> {msg ?? packet.finalMessage ?? 'This form is read-only after submission.'}</p>}
    </div>
  );
}

function IntakeSection({ packetId, section, readOnly, onSaved }: { packetId: string; section: PortalIntakeSection; readOnly: boolean; onSaved: (packet: PortalIntakePacket) => void }) {
  const fields = INTAKE_FIELDS[section.sectionType];
  const isAck = !fields && ACK_SECTIONS.has(section.sectionType);
  const isDoc = section.sectionType === 'insurance_card' || section.sectionType === 'photo_id';
  const [values, setValues] = useState<Record<string, string | boolean>>(() => ({ ...(section.data ?? {}) } as Record<string, string | boolean>));
  const [ack, setAck] = useState(section.data?.accepted === true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const done = section.status === 'completed';
  const label = section.sectionType.replace(/_/g, ' ');
  const inp = 'w-full rounded-lg border border-[var(--b1)] bg-[var(--s1)] px-3 py-2 text-sm text-t1 outline-none focus:border-[var(--indigo)]';

  async function save() {
    setBusy(true); setErr(null); setFieldErrors({});
    const data: Record<string, unknown> = fields
      ? fields.reduce<Record<string, unknown>>((payload, field) => {
          const value = values[field.key];
          if (field.type === 'checkbox') payload[field.key] = value === true;
          else if (!((field.key === 'email' || field.key === 'phone' || field.key === 'groupNumber' || field.key === 'payerName' || field.key === 'planName' || field.key === 'fileName') && !String(value ?? '').trim())) payload[field.key] = String(value ?? '');
          return payload;
        }, {})
      : { accepted: ack, ...(section.acknowledgement ? { acknowledgementId: section.acknowledgement.id } : {}) };
    try { onSaved(await portalClient.submitIntakeSection(packetId, section.sectionType, data)); }
    catch (e) {
      if (e instanceof PortalApiError && Array.isArray(e.details?.fieldErrors)) {
        const next = Object.fromEntries(e.details.fieldErrors.flatMap(issue => {
          if (!issue || typeof issue !== 'object') return [];
          const field = 'field' in issue && typeof issue.field === 'string' ? issue.field : '';
          const message = 'message' in issue && typeof issue.message === 'string' ? issue.message : '';
          return field && message ? [[field, message]] : [];
        }));
        setFieldErrors(next);
        setErr(Object.keys(next).length ? 'Please correct the highlighted fields.' : e.message);
      } else setErr(e instanceof Error ? e.message : 'Could not save');
    } finally { setBusy(false); }
  }

  const prefix = `portal-intake-${packetId}-${section.sectionType}`;
  const updateValue = (key: string, value: string | boolean) => {
    setValues(current => ({ ...current, [key]: value }));
    setFieldErrors(current => { if (!(key in current)) return current; const next = { ...current }; delete next[key]; return next; });
  };

  return (
    <div className="rounded-xl border border-[var(--b1)] bg-[var(--s1)] p-3.5">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[13px] font-bold text-t1 capitalize">{label}</p>
        {done ? <span className="badge badge-emerald">Completed</span> : section.status === 'waived' ? <span className="badge badge-blue">Handled by clinic</span> : <span className="badge badge-amber">Action required</span>}
      </div>
      <p className="text-[12px] text-t3 mt-0.5">{section.acknowledgement?.text ?? section.prompt}</p>
      {isDoc && <p className="text-[11px] text-t3 mt-1 italic">Details only — no image is uploaded or stored.</p>}
      {section.configurationError && <p role="alert" className="mt-2 rounded-lg bg-amber-50/10 px-3 py-2 text-[12px] text-amber-v">{section.configurationError}</p>}
      {!section.configurationError && <div className="mt-2.5 space-y-2">
          {fields ? fields.map(f => (
            f.type === 'checkbox' ? (
              <div key={f.key}><label className="flex items-center gap-2 text-[13px] text-t2">
                <input type="checkbox" checked={Boolean(values[f.key])} disabled={readOnly || busy} aria-invalid={Boolean(fieldErrors[f.key])} aria-describedby={fieldErrors[f.key] ? `${prefix}-${f.key}-error` : undefined} onChange={e => updateValue(f.key, e.target.checked)} /> {f.label}
              </label>{fieldErrors[f.key] && <p id={`${prefix}-${f.key}-error`} className="ml-6 text-[11px] text-red-v">{fieldErrors[f.key]}</p>}</div>
            ) : (
              <label key={f.key} className="block space-y-1">
                <span className="text-[11px] font-bold uppercase tracking-wide text-t3">{f.label}</span>
                <input className={inp} type={f.type} value={String(values[f.key] ?? '')} disabled={readOnly || busy} aria-invalid={Boolean(fieldErrors[f.key])} aria-describedby={fieldErrors[f.key] ? `${prefix}-${f.key}-error` : undefined} onChange={e => updateValue(f.key, e.target.value)} />
                {fieldErrors[f.key] && <span id={`${prefix}-${f.key}-error`} className="block text-[11px] text-red-v">{fieldErrors[f.key]}</span>}
              </label>
            )
          )) : isAck ? (
            <div><label className="flex items-center gap-2 text-[13px] text-t2">
              <input type="checkbox" checked={ack} disabled={readOnly || busy} aria-invalid={Boolean(fieldErrors.accepted)} aria-describedby={fieldErrors.accepted ? `${prefix}-accepted-error` : undefined} onChange={e => { setAck(e.target.checked); setFieldErrors(current => { const next = { ...current }; delete next.accepted; return next; }); }} /> I confirm / acknowledge the above.
            </label>{fieldErrors.accepted && <p id={`${prefix}-accepted-error`} className="ml-6 text-[11px] text-red-v">{fieldErrors.accepted}</p>}</div>
          ) : (
            <label className="flex items-center gap-2 text-[13px] text-t2">
              <input type="checkbox" checked={ack} disabled={readOnly || busy} onChange={e => setAck(e.target.checked)} /> I confirm this section.
            </label>
          )}
          {!readOnly && <button type="button" disabled={busy || (isAck && !ack)} onClick={save} className="rounded-lg bg-[var(--indigo)] px-3 py-1.5 text-[12px] font-semibold text-white hover:opacity-90 disabled:opacity-50">{busy ? <span className="inline-flex items-center gap-1"><Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" /> Saving…</span> : done ? 'Save changes' : 'Save section'}</button>}
          {err && <p role="alert" className="text-[12px] text-red-v">{err}</p>}
        </div>}
    </div>
  );
}

export function ClientIntake() {
  const [rows, setRows] = useState<PortalIntake[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  async function load() { setRows(await portalClient.intake()); }
  useEffect(() => {
    let a = true;
    void (async () => {
      setLoadError(null);
      try {
        const x = await portalClient.intake();
        if (a) setRows(x);
      } catch (e) {
        if (a) setLoadError(e instanceof Error ? e.message : 'Failed to load intake forms');
      }
    })();
    return () => { a = false; };
  }, []);
  if (loadError) return <LoadError title="Intake unavailable" message={loadError} />;
  if (!rows) return <Skel />;
  return (
    <div>
      <H icon={FileText} title="Intake forms" sub="Complete your pre-visit information" />
      {rows.length === 0 ? <EmptyStatePremium icon={<FileText className="w-5 h-5" />} title="No intake forms" description="When your clinic sends an intake form, it will appear here." /> :
        <div className="space-y-2">{rows.map(p => (
          openId === p.id ? (
            <IntakePacketDetail key={p.id} packetId={p.id} onClose={() => { setOpenId(null); void load(); }} />
          ) : (
            <div key={p.id} className="rounded-xl border border-[var(--b1)] bg-[var(--s1)] p-3.5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[13px] font-bold text-t1">Intake packet</p>
                <StateBadge state={p.label} />
              </div>
              <div role="progressbar" aria-label="Intake completion" aria-valuemin={0} aria-valuemax={100} aria-valuenow={p.readinessScore} className="prog-track md mt-2"><div className={`prog-fill ${p.readinessScore >= 80 ? 'pf-emerald' : 'pf-amber'}`} style={{ width: `${p.readinessScore}%` }} /></div>
              <p className="text-[11px] text-t3 mt-1.5">{p.readinessScore}% complete · started {new Date(p.createdAt).toLocaleDateString()}</p>
              <button type="button" onClick={() => setOpenId(p.id)} className="mt-2.5 inline-flex items-center gap-1.5 rounded-lg bg-[var(--indigo)] px-3 py-1.5 text-[12px] font-semibold text-white hover:opacity-90">
                <FileText className="w-3.5 h-3.5" /> {p.label === 'completed' ? 'View form' : 'Complete form'}
              </button>
            </div>
          )
        ))}</div>}
      <p className="text-[11px] text-t3 mt-4">Fill in the sections above and submit for review. You can also use the secure link your clinic sent. Submitted forms are reviewed by staff.</p>
    </div>
  );
}

/* ----------------------------------------------------------------- Insurance */
export function ClientInsurance() {
  const [rows, setRows] = useState<PortalInsurance[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ planName: '', memberId: '', groupNumber: '', subscriberName: '', coverageOrder: 1, effectiveFrom: new Date().toISOString().slice(0, 10), effectiveTo: '' });
  const [operation, setOperation] = useState<'add_primary' | 'add_secondary' | 'replace'>('add_primary');
  const [replacePolicy, setReplacePolicy] = useState<PortalInsurance | null>(null);
  const [busy, setBusy] = useState(false); const [msg, setMsg] = useState<string | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  async function load() { setRows(await portalClient.insurance()); }
  useEffect(() => {
    let a = true;
    void (async () => {
      setLoadError(null);
      try {
        const x = await portalClient.insurance();
        if (a) setRows(x);
      } catch (e) {
        if (a) setLoadError(e instanceof Error ? e.message : 'Failed to load insurance');
      }
    })();
    return () => { a = false; };
  }, []);
  function beginAdd() {
    const nextOrder = rows && rows.length > 0 ? Math.max(...rows.map(row => row.coverageOrder)) + 1 : 1;
    setOperation(rows && rows.length > 0 ? 'add_secondary' : 'add_primary');
    setReplacePolicy(null);
    setForm({ planName: '', memberId: '', groupNumber: '', subscriberName: '', coverageOrder: nextOrder, effectiveFrom: new Date().toISOString().slice(0, 10), effectiveTo: '' });
    setMsg(null); setSaveFailed(false); setAdding(true);
  }
  function beginReplace(policy: PortalInsurance) {
    setOperation('replace'); setReplacePolicy(policy);
    setForm({ planName: policy.planName, memberId: '', groupNumber: policy.groupNumber ?? '', subscriberName: policy.subscriberName ?? '', coverageOrder: policy.coverageOrder, effectiveFrom: policy.effectiveFrom.slice(0, 10), effectiveTo: policy.effectiveTo?.slice(0, 10) ?? '' });
    setMsg(null); setSaveFailed(false); setAdding(true);
  }
  async function save() {
    setBusy(true); setMsg(null); setSaveFailed(false);
    try {
      await portalClient.saveInsurance({
        planName: form.planName, memberId: form.memberId,
        groupNumber: form.groupNumber || undefined, subscriberName: form.subscriberName || undefined,
        operation, coverageOrder: form.coverageOrder,
        effectiveFrom: new Date(`${form.effectiveFrom}T00:00:00.000Z`).toISOString(),
        effectiveTo: form.effectiveTo ? new Date(`${form.effectiveTo}T00:00:00.000Z`).toISOString() : null,
        ...(replacePolicy ? { replacePolicyId: replacePolicy.id, expectedUpdatedAt: replacePolicy.updatedAt } : {}),
      });
      setMsg('Saved — the clinic will verify your coverage.'); setAdding(false); await load();
    } catch (e) { setSaveFailed(true); setMsg(e instanceof Error ? e.message : 'Could not save'); }
    finally { setBusy(false); }
  }
  const inp = 'w-full rounded-lg border border-[var(--b1)] bg-[var(--s1)] px-3 py-2 text-sm text-t1 outline-none focus:border-[var(--indigo)]';
  if (loadError) return <LoadError title="Insurance unavailable" message={loadError} />;
  if (!rows) return <Skel />;
  return (
    <div>
      <H icon={ShieldCheck} title="Insurance" sub="Your coverage on file (the clinic verifies eligibility)" />
      <div className="space-y-2 mb-4">
        {rows.length === 0 ? <EmptyStatePremium icon={<ShieldCheck aria-hidden="true" className="w-5 h-5" />} title="No insurance on file" description="Add your plan so the clinic can verify your coverage." cta={{ label: 'Add insurance', onClick: beginAdd }} /> :
          rows.map(p => (
            <div key={p.id} className="rounded-xl border border-[var(--b1)] bg-[var(--s1)] p-3.5 flex items-center justify-between gap-3">
              <div><p className="text-[13px] font-bold text-t1">{p.coverageOrder === 1 ? 'Primary' : `Coverage order ${p.coverageOrder}`} · {p.planName}</p><p className="text-[12px] text-t3">Member {p.memberId}{p.groupNumber ? ` · Group ${p.groupNumber}` : ''}</p><button type="button" onClick={() => beginReplace(p)} className="mt-1 text-[11px] font-semibold text-indigo hover:underline">Replace this policy</button></div>
              <StateBadge state={p.status} />
            </div>
          ))}
      </div>
      {!adding && rows.length > 0 && <button type="button" onClick={beginAdd} className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--b1)] px-3 py-2 text-sm font-semibold text-t2 hover:bg-[var(--s2)]"><Plus aria-hidden="true" className="w-4 h-4" /> Add secondary insurance</button>}
      {adding && (
        <div className="rounded-2xl border border-[var(--b1)] bg-[var(--s2)] p-4 space-y-2.5">
          <p className="text-[12px] font-semibold text-t1">{operation === 'replace' ? `Replace ${replacePolicy?.planName ?? 'policy'}` : operation === 'add_secondary' ? 'Add secondary coverage' : 'Add primary coverage'}</p>
          <p className="text-[11px] text-t3">Replacing changes the selected record. Adding secondary coverage preserves existing policies and uses a separate coverage order.</p>
          <input aria-label="Plan name" className={inp} value={form.planName} onChange={e => setForm(f => ({ ...f, planName: e.target.value }))} placeholder="Plan name (e.g. Aetna Core)" />
          <input aria-label="Member ID" className={inp} value={form.memberId} onChange={e => setForm(f => ({ ...f, memberId: e.target.value }))} placeholder="Member ID" />
          <div className="grid grid-cols-2 gap-2.5">
            <input aria-label="Group number" className={inp} value={form.groupNumber} onChange={e => setForm(f => ({ ...f, groupNumber: e.target.value }))} placeholder="Group # (optional)" />
            <input aria-label="Subscriber name" className={inp} value={form.subscriberName} onChange={e => setForm(f => ({ ...f, subscriberName: e.target.value }))} placeholder="Subscriber name (optional)" />
          </div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <label className="space-y-1"><span className="text-[11px] font-semibold text-t3">Coverage order</span><input aria-label="Coverage order" className={inp} type="number" min={operation === 'add_secondary' ? 2 : 1} max={9} value={form.coverageOrder} onChange={e => setForm(f => ({ ...f, coverageOrder: Number(e.target.value) }))} /></label>
            <label className="space-y-1"><span className="text-[11px] font-semibold text-t3">Starts</span><input aria-label="Coverage start" className={inp} type="date" value={form.effectiveFrom} onChange={e => setForm(f => ({ ...f, effectiveFrom: e.target.value }))} /></label>
            <label className="space-y-1"><span className="text-[11px] font-semibold text-t3">Ends (optional)</span><input aria-label="Coverage end" className={inp} type="date" value={form.effectiveTo} onChange={e => setForm(f => ({ ...f, effectiveTo: e.target.value }))} /></label>
          </div>
          <div className="flex gap-2"><button type="button" disabled={busy || form.planName.trim().length < 1 || form.memberId.trim().length < 2 || !form.effectiveFrom} onClick={save} className="rounded-lg bg-[var(--indigo)] px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-50">{busy ? <span className="inline-flex items-center gap-1"><Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" /> Saving…</span> : 'Save coverage'}</button><button type="button" disabled={busy} onClick={() => setAdding(false)} className="rounded-lg border border-[var(--b1)] px-4 py-2 text-sm font-semibold text-t2">Cancel</button></div>
        </div>
      )}
      {msg && <p role={saveFailed ? 'alert' : 'status'} aria-live={saveFailed ? 'assertive' : 'polite'} className={`text-[12px] mt-2 ${saveFailed ? 'text-red-v' : 'text-emerald-v'}`}>{msg}</p>}
    </div>
  );
}

/* ------------------------------------------------------------------ Payments */
export function ClientPayments() {
  const [payments, setPayments] = useState<PortalPayment[] | null>(null);
  const [estimates, setEstimates] = useState<PortalEstimate[]>([]);
  const [dashboard, setDashboard] = useState<PortalDashboard | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<{ text: string; failed: boolean } | null>(null);
  async function load() { const [p, e, d] = await Promise.all([portalClient.payments(), portalClient.estimates(), portalClient.dashboard()]); setPayments(p); setEstimates(e); setDashboard(d); }
  useEffect(() => {
    let a = true;
    void (async () => {
      setLoadError(null);
      try {
        const [p, e, d] = await Promise.all([portalClient.payments(), portalClient.estimates(), portalClient.dashboard()]);
        if (a) { setPayments(p); setEstimates(e); setDashboard(d); }
      } catch (err) {
        if (a) setLoadError(err instanceof Error ? err.message : 'Failed to load payments');
      }
    })();
    return () => { a = false; };
  }, []);
  async function ackEstimate(id: string) { setBusy(id); setActionMessage(null); try { await portalClient.acknowledgeEstimate(id); await load(); setActionMessage({ text: 'Estimate acknowledgment saved.', failed: false }); } catch (error) { setActionMessage({ text: error instanceof Error ? error.message : 'The acknowledgment was not saved.', failed: true }); } finally { setBusy(null); } }
  async function ackPolicy() { setBusy('policy'); setActionMessage(null); try { await portalClient.acknowledgePaymentPolicy(); await load(); setActionMessage({ text: 'Payment policy acknowledgment saved.', failed: false }); } catch (error) { setActionMessage({ text: error instanceof Error ? error.message : 'The acknowledgment was not saved.', failed: true }); } finally { setBusy(null); } }
  if (loadError) return <LoadError title="Payments unavailable" message={loadError} />;
  if (!payments) return <Skel />;
  return (
    <div>
      <H icon={CreditCard} title="Payments & estimates" sub="Pay securely — payments are confirmed by your provider, never marked paid here" />
      {dashboard && !dashboard.paymentPolicyAcknowledged && (
        <div className="rounded-2xl border border-[var(--b1)] bg-[var(--s2)] p-4 mb-4 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[13px] font-semibold text-t1">Payment policy acknowledgment needed</p>
            <p className="text-[12px] text-t3 mt-0.5">This pilot records acknowledgment before payment scenarios are tested. It does not settle or confirm a payment.</p>
          </div>
          <button type="button" disabled={busy === 'policy'} onClick={ackPolicy} className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--indigo)] px-3 py-2 text-[12px] font-semibold text-white hover:opacity-90 disabled:opacity-50">
            {busy === 'policy' ? <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" /> : <ShieldAlert aria-hidden="true" className="w-3.5 h-3.5" />} {busy === 'policy' ? 'Saving…' : 'Acknowledge'}
          </button>
        </div>
      )}
      <p className="text-[11px] font-bold uppercase tracking-wide text-t3 mb-2">Balances</p>
      {payments.length === 0 ? <p className="text-[13px] text-t3">No payments due.</p> :
        <div className="space-y-2">{payments.map(p => (
          <div key={p.id} className="rounded-xl border border-[var(--b1)] bg-[var(--s1)] p-3.5 flex items-center justify-between gap-3">
            <div><p className="text-[13px] font-bold text-t1">{formatCurrency(p.amount)} <span className="text-[11px] font-normal text-t3">{p.currency}</span></p><p className="text-[12px] text-t3">{p.reason} · {p.status}</p></div>
            {p.payLink
              // payLink is the provider-hosted checkout page (absolute URL) — open it directly.
              ? <a href={p.payLink} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--indigo)] px-3 py-1.5 text-[12px] font-semibold text-white hover:opacity-90">Pay <ExternalLink className="w-3.5 h-3.5" /></a>
              : p.payLinkUnavailable
                // Honest state — a balance is owed but no secure link is ready yet.
                ? <span className="text-[11px] text-t3 text-right max-w-[10rem]">Secure payment link not ready — please contact the clinic.</span>
                : <span className="badge badge-blue">{p.status}</span>}
          </div>
        ))}</div>}
      <p className="text-[11px] font-bold uppercase tracking-wide text-t3 mt-5 mb-2">Cost estimates</p>
      {estimates.length === 0 ? <p className="text-[13px] text-t3">No estimates available.</p> :
        <div className="space-y-2">{estimates.map(e => (
          <div key={e.id} className="rounded-xl border border-[var(--b1)] bg-[var(--s1)] p-3.5">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[13px] font-bold text-t1">Your estimated portion: {formatCurrency(e.estimatedPatientResponsibility)}</p>
              {e.acknowledged ? <span className="badge badge-emerald">Acknowledged</span> : <button type="button" disabled={busy === e.id} onClick={() => ackEstimate(e.id)} className="rounded-lg border border-[var(--b1)] px-3 py-1.5 text-[12px] font-semibold text-t2 hover:bg-[var(--s2)] disabled:opacity-50">{busy === e.id ? <><Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" /><span className="sr-only">Saving acknowledgment</span></> : 'Acknowledge'}</button>}
            </div>
            <p className="text-[11px] text-t3 mt-1">{e.disclaimer}</p>
          </div>
        ))}</div>}
      {actionMessage && <p role={actionMessage.failed ? 'alert' : 'status'} aria-live={actionMessage.failed ? 'assertive' : 'polite'} className={`mt-3 text-[12px] ${actionMessage.failed ? 'text-red-v' : 'text-emerald-v'}`}>{actionMessage.text}</p>}
    </div>
  );
}

/* ------------------------------------------------------ Documents & results */
export function ClientDocuments() {
  const [documents, setDocuments] = useState<PortalDocumentsResponse | null>(null);
  const [results, setResults] = useState<PortalResultsResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const [documentData, resultData] = await Promise.all([portalClient.documents(), portalClient.results()]);
        if (active) { setDocuments(documentData); setResults(resultData); }
      } catch (error) {
        if (active) setLoadError(error instanceof Error ? error.message : 'Failed to load document status');
      }
    })();
    return () => { active = false; };
  }, []);
  if (loadError) return <LoadError title="Documents unavailable" message={loadError} />;
  if (!documents || !results) return <Skel n={2} />;
  return (
    <div>
      <H icon={FolderOpen} title="Documents & results" sub="Patient-owned document status and clinic release availability" />
      <div role="status" className="mb-4 rounded-2xl border border-[var(--b1)] bg-[var(--s2)] p-4">
        <p className="text-[13px] font-semibold text-t1">Secure downloads are not available yet</p>
        <p className="mt-1 text-[12px] leading-5 text-t3">The portal shows only document metadata tied to your intake. It does not expose storage locations. Contact the clinic for a secure copy.</p>
      </div>
      {documents.items.length === 0 ? (
        <EmptyStatePremium icon={<FileText aria-hidden="true" className="w-5 h-5" />} title="No document metadata on file" description="Uploads and downloads are not configured in this pilot portal." />
      ) : (
        <div className="space-y-2">
          {documents.items.map(document => (
            <div key={document.id} className="rounded-xl border border-[var(--b1)] bg-[var(--s1)] p-3.5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0"><p className="truncate text-[13px] font-bold text-t1">{document.fileName ?? document.documentType.replaceAll('_', ' ')}</p><p className="text-[11px] text-t3">Recorded {new Date(document.recordedAt).toLocaleDateString()} · {document.status.replaceAll('_', ' ')}</p></div>
                <span className="badge badge-blue">Download unavailable</span>
              </div>
            </div>
          ))}
        </div>
      )}
      <div className="mt-5 rounded-2xl border border-[var(--b1)] bg-[var(--s1)] p-4">
        <div className="flex items-start justify-between gap-3"><div><p className="text-[13px] font-bold text-t1">Clinical results</p><p className="mt-1 text-[12px] text-t3">No patient-result release workflow is configured. This portal will not infer or display staff-only reports.</p></div><StateBadge state={results.capability.available ? 'on_file' : 'unavailable'} /></div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------ Notifications */
export function ClientNotifications() {
  const [rows, setRows] = useState<PortalNotification[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void portalClient.notifications().then(data => { if (active) setRows(data); }).catch(error => { if (active) setLoadError(error instanceof Error ? error.message : 'Failed to load notifications'); });
    return () => { active = false; };
  }, []);
  if (loadError) return <LoadError title="Notifications unavailable" message={loadError} />;
  if (!rows) return <Skel />;
  return (
    <div>
      <H icon={Bell} title="Notification history" sub="Delivery status for notifications addressed to you" />
      {rows.length === 0 ? <EmptyStatePremium icon={<Bell aria-hidden="true" className="w-5 h-5" />} title="No notifications on file" description="Delivery providers and clinic preferences determine which notices appear here." /> : (
        <div className="space-y-2">{rows.map(row => (
          <div key={row.id} className="flex items-center justify-between gap-3 rounded-xl border border-[var(--b1)] bg-[var(--s1)] p-3.5">
            <div><p className="text-[13px] font-bold text-t1">{row.title}</p><p className="text-[11px] text-t3">{row.channel.toUpperCase()} · {new Date(row.createdAt).toLocaleString()}</p></div>
            <span className="badge badge-blue capitalize">{row.status}</span>
          </div>
        ))}</div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------- Profile */
export function ClientProfile() {
  const [p, setP] = useState<{ firstName: string; lastName: string; email: string; phone: string; updatedAt: string } | null>(null);
  const [email, setEmail] = useState(''); const [phone, setPhone] = useState('');
  const [busy, setBusy] = useState(false); const [msg, setMsg] = useState<string | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    let a = true;
    void (async () => {
      setLoadError(null);
      try {
        const x = await portalClient.profile();
        if (a) { setP(x); setEmail(x.email); setPhone(x.phone); }
      } catch (e) {
        if (a) setLoadError(e instanceof Error ? e.message : 'Failed to load profile');
      }
    })();
    return () => { a = false; };
  }, []);
  if (loadError) return <LoadError title="Profile unavailable" message={loadError} />;
  async function save() { if (!p) return; setBusy(true); setMsg(null); setSaveFailed(false); try { await portalClient.saveProfile({ email: email.trim() || undefined, phone: phone.trim() || undefined, expectedUpdatedAt: p.updatedAt }); const refreshed = await portalClient.profile(); setP(refreshed); setEmail(refreshed.email); setPhone(refreshed.phone); setMsg('Saved.'); } catch (e) { setSaveFailed(true); setMsg(e instanceof Error ? e.message : 'Could not save'); } finally { setBusy(false); } }
  const inp = 'w-full rounded-lg border border-[var(--b1)] bg-[var(--s1)] px-3 py-2 text-sm text-t1 outline-none focus:border-[var(--indigo)]';
  if (!p) return <Skel n={2} />;
  return (
    <div>
      <H icon={User} title="Profile" sub="Your contact details" />
      <div className="rounded-2xl border border-[var(--b1)] bg-[var(--s1)] p-4 space-y-3 max-w-md">
        <p className="text-[11px] leading-5 text-t3">Changing a sign-in contact ends your other portal sessions and invalidates unused sign-in links.</p>
        <div><p className="text-[11px] uppercase tracking-wide text-t3">Name</p><p className="text-sm font-semibold text-t1">{p.firstName} {p.lastName}</p></div>
        <label className="block space-y-1"><span className="text-[11px] font-semibold text-t3">Email</span><input className={inp} type="email" value={email} onChange={e => setEmail(e.target.value)} /></label>
        <label className="block space-y-1"><span className="text-[11px] font-semibold text-t3">Phone</span><input className={inp} value={phone} onChange={e => setPhone(e.target.value)} /></label>
        <div className="flex items-center gap-3"><button type="button" disabled={busy} onClick={save} className="rounded-lg bg-[var(--indigo)] px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-50">{busy ? 'Saving…' : 'Save changes'}</button>{msg && <span role={saveFailed ? 'alert' : 'status'} aria-live={saveFailed ? 'assertive' : 'polite'} className={`text-[12px] ${saveFailed ? 'text-red-v' : 'text-emerald-v'}`}>{msg}</span>}</div>
      </div>
    </div>
  );
}

/* --------------------------------------------------------------- Preferences */
export function ClientPreferences() {
  const [prefs, setPrefs] = useState<PortalPreferences | null>(null);
  const [history, setHistory] = useState<Array<{ purpose: string; granted: boolean; at: string }>>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveMessage, setSaveMessage] = useState<{ text: string; failed: boolean } | null>(null);
  async function load() { const [p, h] = await Promise.all([portalClient.preferences(), portalClient.consents()]); setPrefs(p); setHistory(h); }
  useEffect(() => {
    let a = true;
    void (async () => {
      setLoadError(null);
      try {
        const [p, h] = await Promise.all([portalClient.preferences(), portalClient.consents()]);
        if (a) { setPrefs(p); setHistory(h); }
      } catch (e) {
        if (a) setLoadError(e instanceof Error ? e.message : 'Failed to load preferences');
      }
    })();
    return () => { a = false; };
  }, []);
  async function toggle(key: keyof PortalPreferences) {
    if (!prefs) return;
    const intended = !prefs[key];
    setBusy(key); setSaveMessage(null);
    try {
      await portalClient.savePreferences({ [key]: intended, expected: { [key]: prefs[key] } });
      await load();
      setSaveMessage({ text: `${key === 'voice' && !intended ? 'Voice opt-out' : `${key} preference`} saved.`, failed: false });
    } catch (error) {
      setSaveMessage({ text: error instanceof Error ? error.message : 'The preference was not saved. Refresh and try again.', failed: true });
    } finally { setBusy(null); }
  }
  if (loadError) return <LoadError title="Preferences unavailable" message={loadError} />;
  if (!prefs) return <Skel n={2} />;
  const ROWS: Array<{ key: keyof PortalPreferences; label: string; desc: string }> = [
    { key: 'email', label: 'Email', desc: 'Appointment reminders & updates by email' },
    { key: 'sms', label: 'SMS', desc: 'Text message reminders' },
    { key: 'whatsapp', label: 'WhatsApp', desc: 'WhatsApp messages' },
    { key: 'voice', label: 'Voice calls', desc: 'Phone calls and voice reminders' },
    { key: 'marketing', label: 'Marketing', desc: 'Offers & news (opting out stops all campaigns)' },
  ];
  return (
    <div>
      <H icon={Bell} title="Communication preferences" sub="Choose how your clinic can contact you" />
      <div className="rounded-2xl border border-[var(--b1)] bg-[var(--s1)] divide-y divide-[var(--b1)] mb-5">
        {ROWS.map(r => (
          <div key={r.key} className="flex items-center justify-between gap-3 px-4 py-3">
            <div><p className="text-[13px] font-semibold text-t1">{r.label}</p><p className="text-[11px] text-t3">{r.desc}</p></div>
            <button type="button" role="switch" aria-checked={prefs[r.key] ? 'true' : 'false'} aria-label={`${prefs[r.key] ? 'Disable' : 'Enable'} ${r.label}`} aria-describedby={busy === r.key ? 'portal-preference-progress' : undefined} disabled={busy !== null} onClick={() => toggle(r.key)}
              className={`relative w-10 h-6 rounded-full shrink-0 transition-colors ${prefs[r.key] ? 'bg-[var(--indigo)]' : 'bg-[var(--b2)]'}`}>
              <span className={`absolute top-0.5 w-5 h-5 rounded-full bg-white shadow transition-all ${prefs[r.key] ? 'left-[18px]' : 'left-0.5'}`} />
            </button>
          </div>
        ))}
      </div>
      {busy && <p id="portal-preference-progress" role="status" aria-live="polite" className="mb-3 text-[12px] text-t3">Saving {busy} preference…</p>}
      {saveMessage && <p role={saveMessage.failed ? 'alert' : 'status'} aria-live={saveMessage.failed ? 'assertive' : 'polite'} className={`mb-3 text-[12px] ${saveMessage.failed ? 'text-red-v' : 'text-emerald-v'}`}>{saveMessage.text}</p>}
      <p className="text-[11px] font-bold uppercase tracking-wide text-t3 mb-2">Consent history</p>
      {history.length === 0 ? <p className="text-[12px] text-t3">No consent changes recorded yet.</p> :
        <div className="space-y-1">{history.slice(0, 12).map((h, i) => (
          <div key={i} className="flex items-center justify-between text-[11px] rounded-lg border border-[var(--b1)] px-3 py-1.5"><span className="text-t2 capitalize">{h.purpose.toLowerCase()} {h.granted ? 'opted in' : 'opted out'}</span><span className="text-t3">{new Date(h.at).toLocaleDateString()}</span></div>
        ))}</div>}
    </div>
  );
}
