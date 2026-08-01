import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { CalendarDays, Zap, AlertCircle, CheckCircle2, Clock, Users, DollarSign, RefreshCw, CreditCard, LogIn, UserX, CheckCheck, XCircle, CalendarClock, Copy } from 'lucide-react';
import AppointmentPaymentCard from '../components/payments/AppointmentPaymentCard';
import PaymentRequestsPanel from '../components/payments/PaymentRequestsPanel';
import InsuranceIntakeCard from '../components/insurance/InsuranceIntakeCard';
import PageHeader from '../components/ui/PageHeader';
import StatCard from '../components/ui/StatCard';
import BentoCard from '../components/ui/BentoCard';
import RiskBadge from '../components/ui/RiskBadge';
import ProgressBar from '../components/ui/ProgressBar';
import { formatCurrency } from '../utils/formatters';
import { useApiResource } from '../hooks/useApiResource';
import { mapAppointment, mapProviderProfile, mapPatient, type ApiAppointment, type ApiProviderProfile, type ApiPatient } from '../lib/apiAdapters';
import { ApiError, apiRequest, setupRequiredGuidance } from '../lib/api';
import { appointmentsApi, schedulingApi, type LifecycleStatus, type ProviderSlot } from '../lib/appointments';
import { intakeApi } from '../lib/intake';
import { useSession } from '../hooks/useSession';
import { checkEligibility, ELIGIBILITY_SERVICE_TYPE_OPTIONS, fetchAppointmentVerificationQueue, type AppointmentVerificationQueueRow } from '../lib/revenueProtection';
import { civilDateInTimezone, clinicCivilDateOptions } from '../lib/clinicTime';

const todayDate = clinicCivilDateOptions(new Date(), null)[0]!.value;
const emptyBooking = { patientId: '', providerId: '', service: '', date: todayDate, channel: 'EMAIL', slotStart: '', slotEnd: '' };

export interface AppointmentCreationReceipt {
  id: string;
  patientName: string;
  providerName: string;
  service: string;
  startsAt: string;
  localDate: string;
  localTime: string;
  timezone: string;
  timezoneLabel: string;
}

export function CanonicalAppointmentReceipt({ receipt, onDismiss }: { receipt: AppointmentCreationReceipt; onDismiss: () => void }) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  return (
    <div role="status" className="rounded-xl border border-emerald-v/40 bg-[var(--emerald-soft)] p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-sm font-bold text-emerald-v">Canonical appointment created</p>
          <p className="mt-1 text-xs text-t2">{receipt.patientName} · {receipt.service} · {receipt.providerName} · {receipt.localDate} {receipt.localTime} {receipt.timezoneLabel}</p>
          <p className="mt-1 text-[11px] text-t3">Authoritative timezone: {receipt.timezone}. Canonical instant: {receipt.startsAt}</p>
          <p className="mt-2 text-[11px] text-t3">Use this server-issued ID to reconcile a Front Desk appointment request. Keep this receipt until the request is linked.</p>
          <code className="mt-2 block break-all text-xs font-semibold text-t1">{receipt.id}</code>
        </div>
        <div className="flex shrink-0 gap-2">
          <button type="button" onClick={async () => { try { await navigator.clipboard.writeText(receipt.id); setCopied(true); setCopyError(false); } catch { setCopied(false); setCopyError(true); } }} className="inline-flex items-center gap-1 rounded-lg border border-[var(--b1)] px-2.5 py-1.5 text-xs font-semibold text-t2">
            <Copy className="h-3 w-3" /> {copied ? 'Copied' : 'Copy ID'}
          </button>
          <button type="button" onClick={onDismiss} className="rounded-lg border border-[var(--b1)] px-2.5 py-1.5 text-xs font-semibold text-t2">Dismiss</button>
        </div>
      </div>
      {copyError && <p role="alert" className="mt-2 text-xs font-semibold text-red-v">Clipboard access failed. Select and copy the canonical ID shown above.</p>}
    </div>
  );
}

// Client mirror of the backend lifecycle transition rules (appointments/routes.ts)
// so we only offer actions the server will accept; a race still surfaces as a 409.
function availableActions(status: string): { checkIn: boolean; noShow: boolean; complete: boolean; cancel: boolean; reschedule: boolean } {
  return {
    checkIn: ['confirmed', 'risky', 'waitlist'].includes(status),
    noShow: ['confirmed', 'risky', 'waitlist'].includes(status),
    complete: ['arrived', 'confirmed', 'risky'].includes(status),
    cancel: !['canceled', 'completed'].includes(status),
    reschedule: !['canceled', 'completed'].includes(status),
  };
}

const statusConfig: Record<string, { label: string; dot: string; bg: string; text: string }> = {
  confirmed:  { label: 'Confirmed',  dot: 'bg-emerald-500', bg: 'bg-[var(--emerald-soft)]',  text: 'text-emerald-v' },
  arrived:    { label: 'Arrived',    dot: 'bg-blue-500',    bg: 'bg-[var(--blue-soft)]',     text: 'text-blue-v' },
  risky:      { label: 'High Risk',  dot: 'bg-red-500 animate-pulse', bg: 'bg-[var(--red-soft)]', text: 'text-red-v' },
  'no-show':  { label: 'No-Show',   dot: 'bg-[var(--b2)]',   bg: 'bg-[var(--s3)]',   text: 'text-t3' },
  completed:  { label: 'Completed', dot: 'bg-teal-500',     bg: 'bg-[var(--emerald-soft)]',     text: 'text-emerald-v' },
  canceled:   { label: 'Canceled',  dot: 'bg-[var(--b1)]',   bg: 'bg-[var(--s2)]',    text: 'text-t3' },
  waitlist:   { label: 'Waitlist',  dot: 'bg-amber-500',   bg: 'bg-[var(--amber-soft)]',    text: 'text-amber-v' },
};

interface ApiBranchOption { id: string; name: string; timezone: string }
interface AppointmentPage {
  data: ApiAppointment[];
  nextCursor?: string;
  hasMore: boolean;
  limit: number;
}

export default function Scheduling() {
  const navigate = useNavigate();
  const { user } = useSession();
  const isFrontDesk = user?.role === 'FRONT_DESK';
  const [selectedBranch, setSelectedBranch] = useState('all');
  const [selectedDate, setSelectedDate] = useState(todayDate);
  const [insuranceQueue, setInsuranceQueue] = useState<AppointmentVerificationQueueRow[]>([]);
  const [queueLoading, setQueueLoading] = useState(true);
  const [queueError, setQueueError] = useState<string | null>(null);
  const [queueBusy, setQueueBusy] = useState<string | null>(null);
  const [eligibilityServiceTypeCode, setEligibilityServiceTypeCode] = useState('30');
  // The API interprets this civil date independently in every selected branch's
  // authoritative IANA timezone. Pages are explicit; no appointment is silently
  // dropped after the first 100 records.
  const appointmentsPath = useMemo(() => {
    const branchParam = selectedBranch === 'all' ? '' : `&branchId=${selectedBranch}`;
    return `/v1/appointments?limit=100&localDate=${selectedDate}${branchParam}`;
  }, [selectedDate, selectedBranch]);
  const [appointmentRecords, setAppointmentRecords] = useState<ReturnType<typeof mapAppointment>[]>([]);
  const [appointmentError, setAppointmentError] = useState<string | null>(null);
  const [appointmentsLoading, setAppointmentsLoading] = useState(true);
  const [nextAppointmentCursor, setNextAppointmentCursor] = useState<string | null>(null);
  const [loadingMoreAppointments, setLoadingMoreAppointments] = useState(false);
  const [appointmentReload, setAppointmentReload] = useState(0);
  const source = appointmentError ? 'offline' : 'live';
  const reload = () => setAppointmentReload(value => value + 1);
  const { data: providerRecords, error: providerError } = useApiResource<ApiProviderProfile, ReturnType<typeof mapProviderProfile>>('/v1/providers/overview?limit=100', [], mapProviderProfile);
  const { data: patientRecords, error: patientError } = useApiResource<ApiPatient, ReturnType<typeof mapPatient>>('/v1/patients?limit=100', [], mapPatient);
  const { data: branchRecords, error: branchError } = useApiResource<ApiBranchOption, ApiBranchOption>('/v1/branches?limit=100', [], row => row);
  const calendarTimezone = useMemo(() => {
    if (selectedBranch !== 'all') return branchRecords.find(branch => branch.id === selectedBranch)?.timezone ?? null;
    const zones = new Set(branchRecords.map(branch => branch.timezone));
    return zones.size === 1 ? [...zones][0]! : null;
  }, [branchRecords, selectedBranch]);
  const dateOptions = useMemo(() => clinicCivilDateOptions(new Date(), calendarTimezone), [calendarTimezone]);
  function chooseBranch(branchId: string) {
    const nextTimezone = branchId === 'all'
      ? (new Set(branchRecords.map(branch => branch.timezone)).size === 1 ? branchRecords[0]?.timezone ?? null : null)
      : branchRecords.find(branch => branch.id === branchId)?.timezone ?? null;
    setSelectedBranch(branchId);
    setSelectedDate(clinicCivilDateOptions(new Date(), nextTimezone)[0]!.value);
  }

  const [showBooking, setShowBooking] = useState(false);
  const [paymentApptId, setPaymentApptId] = useState<string | null>(null);
  const [booking, setBooking] = useState(emptyBooking);
  const [saving, setSaving] = useState(false);
  const [bookingError, setBookingError] = useState<string | null>(null);
  const [creationReceipt, setCreationReceipt] = useState<AppointmentCreationReceipt | null>(null);
  // Real provider slots for the conflict-safe booking path.
  const [slots, setSlots] = useState<ProviderSlot[]>([]);
  const [slotTimezone, setSlotTimezone] = useState<string | null>(null);
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [slotsError, setSlotsError] = useState<string | null>(null);
  // Per-row lifecycle action state.
  const [rowBusy, setRowBusy] = useState<string | null>(null);
  const [rowNotice, setRowNotice] = useState<{ id: string; kind: 'error' | 'ok'; text: string } | null>(null);
  const [rescheduleFor, setRescheduleFor] = useState<string | null>(null);
  const [rescheduleForm, setRescheduleForm] = useState({ date: todayDate, time: '10:00' });
  const [intakeBusy, setIntakeBusy] = useState<string | null>(null);
  const bookingDialogRef = useRef<HTMLDivElement>(null);
  const bookingOverlayRef = useRef<HTMLDivElement>(null);
  const bookingOpenerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let active = true;
    void Promise.resolve()
      .then(() => {
        if (!active) return null;
        setAppointmentsLoading(true);
        setAppointmentError(null);
        return apiRequest<AppointmentPage>(appointmentsPath);
      })
      .then(page => {
        if (!active || !page) return;
        setAppointmentRecords(page.data.map(mapAppointment));
        setNextAppointmentCursor(page.nextCursor ?? null);
      })
      .catch(error => {
        if (!active) return;
        setAppointmentRecords([]);
        setNextAppointmentCursor(null);
        setAppointmentError(error instanceof Error ? error.message : 'Unable to load the branch-local calendar');
      })
      .finally(() => { if (active) setAppointmentsLoading(false); });
    return () => { active = false; };
  }, [appointmentsPath, appointmentReload]);

  async function loadMoreAppointments() {
    if (!nextAppointmentCursor || loadingMoreAppointments) return;
    setLoadingMoreAppointments(true);
    setAppointmentError(null);
    try {
      const separator = appointmentsPath.includes('?') ? '&' : '?';
      const page = await apiRequest<AppointmentPage>(`${appointmentsPath}${separator}cursor=${nextAppointmentCursor}`);
      setAppointmentRecords(current => [...current, ...page.data.map(mapAppointment)]);
      setNextAppointmentCursor(page.nextCursor ?? null);
    } catch (error) {
      setAppointmentError(error instanceof Error ? error.message : 'Unable to load the next appointment page');
    } finally {
      setLoadingMoreAppointments(false);
    }
  }

  useEffect(() => {
    if (!showBooking) return;
    const dialog = bookingDialogRef.current;
    const overlay = bookingOverlayRef.current;
    const opener = bookingOpenerRef.current;
    const inertState = new Map<HTMLElement, boolean>();
    if (overlay?.parentElement) {
      for (const sibling of Array.from(overlay.parentElement.children)) {
        if (sibling === overlay || !(sibling instanceof HTMLElement)) continue;
        inertState.set(sibling, sibling.inert);
        sibling.inert = true;
      }
    }
    const focusable = () => dialog ? Array.from(dialog.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')) : [];
    const initialControl = focusable()[0];
    if (initialControl) initialControl.focus();
    else dialog?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        closeBooking();
        return;
      }
      if (event.key === 'Tab') {
        const controls = focusable();
        if (controls.length === 0) { event.preventDefault(); dialog?.focus(); return; }
        const first = controls[0]!;
        const last = controls[controls.length - 1]!;
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      for (const [element, wasInert] of inertState) element.inert = wasInert;
      opener?.focus();
    };
  }, [showBooking]);

  // Providers bookable for the chosen patient (same branch — the book route
  // requires the patient to belong to the provider's clinic).
  const bookingPatient = patientRecords.find(p => p.id === booking.patientId);
  const bookableProviders = useMemo(
    () => (bookingPatient ? providerRecords.filter(p => p.branchId === bookingPatient.branchId) : []),
    [providerRecords, bookingPatient],
  );

  // Load real open slots whenever a provider + date are chosen.
  useEffect(() => {
    if (!showBooking || !booking.providerId || !booking.date || !booking.service.trim()) {
      return;
    }
    let active = true;
    void (async () => {
      setSlotsLoading(true);
      setSlotsError(null);
      try {
        const res = await schedulingApi.slots(booking.providerId, booking.date, booking.service.trim());
        if (!active) return;
        setSlots(res.slots);
        setSlotTimezone(res.timezone);
        if (res.slots.length === 0) setSlotsError('No open slots for this provider on this day. Set availability or pick another provider or day.');
      } catch (err) {
        if (!active) return;
        setSlots([]);
        setSlotTimezone(null);
        setSlotsError(err instanceof Error ? err.message : 'Unable to load slots');
      } finally {
        if (active) setSlotsLoading(false);
      }
    })();
    return () => { active = false; };
  }, [showBooking, booking.providerId, booking.date, booking.service]);

  useEffect(() => {
    let active = true;
    void (async () => {
      setQueueLoading(true);
      setQueueError(null);
      try {
        const response = await fetchAppointmentVerificationQueue(selectedBranch === 'all' ? undefined : selectedBranch);
        if (!active) return;
        setInsuranceQueue(response.appointments);
      } catch (err) {
        if (!active) return;
        setQueueError(err instanceof Error ? err.message : 'Unable to load insurance verification queue');
      } finally {
        if (active) setQueueLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [selectedBranch]);

  function closeBooking() {
    setBooking(emptyBooking);
    setShowBooking(false);
    setSlots([]);
    setSlotTimezone(null);
    setSlotsError(null);
  }

  async function bookAppointment() {
    const patient = patientRecords.find(p => p.id === booking.patientId);
    const provider = providerRecords.find(p => p.id === booking.providerId);
    const selectedSlot = slots.find(slot => slot.startsAt === booking.slotStart);
    if (!patient || !patient.branchId || !provider || !booking.service.trim() || !booking.slotStart || !selectedSlot || !slotTimezone) {
      setBookingError('Pick a customer, provider, service, and an open slot. Confirmed appointments cannot be created without a provider-bound slot.');
      return;
    }
    setSaving(true);
    setBookingError(null);
    try {
      const durationMin = booking.slotEnd
        ? Math.max(5, Math.round((new Date(booking.slotEnd).getTime() - new Date(booking.slotStart).getTime()) / 60000))
        : 30;
      const created = await schedulingApi.book(booking.providerId, {
        patientId: patient.id,
        localDate: selectedSlot.startsAtLocal.date,
        localTime: selectedSlot.startsAtLocal.time,
        timezone: slotTimezone,
        durationMin,
        service: booking.service.trim(),
        channel: booking.channel,
      });
      setCreationReceipt({
        id: created.id,
        patientName: patient.name,
        providerName: provider.name,
        service: booking.service.trim(),
        startsAt: booking.slotStart,
        localDate: selectedSlot.startsAtLocal.date,
        localTime: selectedSlot.startsAtLocal.time,
        timezone: selectedSlot.startsAtLocal.timezone,
        timezoneLabel: selectedSlot.startsAtLocal.timezoneLabel,
      });
      const bookedDate = booking.date;
      closeBooking();
      setSelectedDate(bookedDate);
      reload();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setBookingError('That slot was just taken. Pick another open slot.');
        // Refresh slots so the taken one drops off.
        if (booking.providerId) {
          try {
            const res = await schedulingApi.slots(booking.providerId, booking.date, booking.service.trim());
            setSlots(res.slots);
            setSlotTimezone(res.timezone);
          } catch { /* keep prior slots */ }
        }
      } else {
        setBookingError(err instanceof Error ? err.message : 'Failed to book appointment');
      }
    } finally {
      setSaving(false);
    }
  }

  // ----- Lifecycle actions (check-in / no-show / complete / cancel / reschedule)
  async function runRowAction(id: string, fn: () => Promise<unknown>, okText: string) {
    setRowBusy(id);
    setRowNotice(null);
    try {
      await fn();
      setRowNotice({ id, kind: 'ok', text: okText });
      reload();
    } catch (err) {
      const text = err instanceof ApiError && err.status === 409
        ? (err.message.startsWith('API request failed') ? "You can't do that from the appointment's current state." : err.message)
        : err instanceof Error ? err.message : 'Action failed';
      setRowNotice({ id, kind: 'error', text });
    } finally {
      setRowBusy(null);
    }
  }

  const setLifecycle = (id: string, status: LifecycleStatus, ok: string) => runRowAction(id, () => appointmentsApi.setStatus(id, status), ok);
  const cancelAppointment = (id: string) => runRowAction(id, () => appointmentsApi.cancel(id), 'Appointment cancelled.');

  async function submitReschedule(id: string) {
    const appointment = appointmentRecords.find(row => row.id === id);
    if (!appointment?.timezone) {
      setRowNotice({ id, kind: 'error', text: 'The branch timezone is unavailable. Rescheduling is blocked.' });
      return;
    }
    await runRowAction(id, () => appointmentsApi.rescheduleLocal(id, rescheduleForm.date, rescheduleForm.time, appointment.timezone!), `Appointment rescheduled in ${appointment.timezone}.`);
    setRescheduleFor(null);
    setSelectedDate(rescheduleForm.date);
  }

  // ----- Originate an intake link for an appointment's patient ---------------
  async function sendIntake(appt: ReturnType<typeof mapAppointment>) {
    setIntakeBusy(appt.id);
    setRowNotice(null);
    try {
      const packet = await intakeApi.createPacket({ appointmentId: appt.id, source: 'staff' });
      const link = packet.publicUrl || (packet.publicToken ? `/intake/${packet.publicToken}` : null);
      if (link) await navigator.clipboard.writeText(link).catch(() => undefined);
      setRowNotice({ id: appt.id, kind: 'ok', text: link ? 'Intake link created and copied to clipboard.' : 'Intake packet created.' });
    } catch (err) {
      setRowNotice({ id: appt.id, kind: 'error', text: err instanceof Error ? err.message : 'Failed to create intake' });
    } finally {
      setIntakeBusy(null);
    }
  }

  // Date + branch are now filtered server-side (see appointmentsPath); just order
  // the returned day by time.
  const todayAppts = useMemo(() =>
    [...appointmentRecords].sort((a, b) => a.time.localeCompare(b.time)),
    [appointmentRecords]
  );

  const totalValue = todayAppts.reduce((s, a) => s + a.value, 0);
  const riskyCount = todayAppts.filter(a => a.status === 'risky').length;
  const confirmedCount = todayAppts.filter(a => a.status === 'confirmed' || a.status === 'arrived').length;
  const queueMode = insuranceQueue.some(row => row.providerMode !== 'mock') ? 'Sandbox Active' : 'Mock Mode';
  const loadError = appointmentError || providerError || patientError || branchError;

  async function verifyInsurance(row: AppointmentVerificationQueueRow) {
    setQueueBusy(row.id);
    setQueueError(null);
    try {
      await checkEligibility({
        patientId: row.patientId,
        appointmentId: row.id,
        branchId: row.branchId,
        serviceTypeCode: eligibilityServiceTypeCode,
      });
      const refreshed = await fetchAppointmentVerificationQueue(selectedBranch === 'all' ? undefined : selectedBranch);
      setInsuranceQueue(refreshed.appointments);
    } catch (err) {
      setQueueError(setupRequiredGuidance(err) ?? (err instanceof Error ? err.message : 'Unable to verify insurance'));
    } finally {
      setQueueBusy(null);
    }
  }

  return (
    <div className="space-y-6 pb-8">
      <PageHeader
        title="Smart Scheduling"
        subtitle="AI-optimised appointment calendar with no-show prediction and slot-filling intelligence."
        badge={loadError ? 'Live Data Error' : source === 'live' ? 'Live DB' : 'Loading'}
        badgeColor={loadError ? 'red' : source === 'live' ? 'emerald' : 'blue'}
        actions={
          <div className="flex gap-2">
            <button ref={bookingOpenerRef} type="button" onClick={() => setShowBooking(true)} className="inline-flex items-center gap-2 rounded-xl bg-[var(--indigo)] px-4 py-2 text-sm font-semibold text-white hover:opacity-90 transition">
              <CalendarDays className="w-4 h-4" /> Book Appointment
            </button>
          </div>
        }
      />

      {creationReceipt && <CanonicalAppointmentReceipt receipt={creationReceipt} onDismiss={() => setCreationReceipt(null)} />}

      {showBooking && (
        <div ref={bookingOverlayRef} className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={closeBooking}>
          <div ref={bookingDialogRef} role="dialog" aria-modal="true" aria-labelledby="book-appointment-title" tabIndex={-1} className="w-full max-w-md rounded-2xl bg-[var(--s1)] border border-[var(--b2)] p-5 shadow-xl max-h-[90vh] overflow-y-auto outline-none" onClick={e => e.stopPropagation()}>
            <p id="book-appointment-title" className="text-sm font-bold text-t1 mb-3">Book Appointment</p>
            {bookingError && <p role="alert" className="text-[11px] text-red-v mb-2">{bookingError}</p>}
            <div className="space-y-2.5">
              <select aria-label="Customer" title="Customer" value={booking.patientId} onChange={e => {
                const patient = patientRecords.find(row => row.id === e.target.value);
                const timezone = branchRecords.find(branch => branch.id === patient?.branchId)?.timezone;
                setBooking(b => ({ ...b, patientId: e.target.value, providerId: '', slotStart: '', slotEnd: '', date: timezone ? civilDateInTimezone(new Date(), timezone) : b.date }));
              }} className="w-full px-3 py-2 rounded-lg border border-[var(--b1)] bg-[var(--s2)] text-xs text-t1 outline-none focus:border-[var(--b3)]">
                <option value="">Select customer…</option>
                {patientRecords.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
              <label className="block space-y-1"><span className="text-[10px] font-bold uppercase tracking-widest text-t3">Service</span><input aria-label="Service" value={booking.service} onChange={e => { setBooking(b => ({ ...b, service: e.target.value, slotStart: '', slotEnd: '' })); setSlots([]); }} placeholder="e.g. Dermatology Review" className="w-full px-3 py-2 rounded-lg border border-[var(--b1)] bg-[var(--s2)] text-xs text-t1 outline-none focus:border-[var(--b3)]" /></label>
              <div className="grid grid-cols-2 gap-2.5">
                <select aria-label="Provider" title="Provider" disabled={!booking.patientId} value={booking.providerId} onChange={e => setBooking(b => ({ ...b, providerId: e.target.value, slotStart: '', slotEnd: '' }))} className="px-3 py-2 rounded-lg border border-[var(--b1)] bg-[var(--s2)] text-xs text-t1 outline-none focus:border-[var(--b3)] disabled:opacity-40">
                  <option value="">{booking.patientId ? 'Select provider…' : 'Pick customer first'}</option>
                  {bookableProviders.map(p => <option key={p.id} value={p.id}>{p.name} · {p.specialty}</option>)}
                </select>
                <input type="date" aria-label="Date" value={booking.date} onChange={e => setBooking(b => ({ ...b, date: e.target.value, slotStart: '', slotEnd: '' }))} className="px-3 py-2 rounded-lg border border-[var(--b1)] bg-[var(--s2)] text-xs text-t1 outline-none focus:border-[var(--b3)]" />
                <select aria-label="Channel" title="Channel" value={booking.channel} onChange={e => setBooking(b => ({ ...b, channel: e.target.value }))} className="px-3 py-2 rounded-lg border border-[var(--b1)] bg-[var(--s2)] text-xs text-t1 outline-none focus:border-[var(--b3)]">
                  {['WHATSAPP', 'SMS', 'EMAIL', 'CALL', 'VIDEO'].map(c => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>

              {/* Conflict-safe slot picker (real backend availability) */}
              {booking.providerId && (
                <div className="rounded-xl border border-[var(--b1)] bg-[var(--s2)] p-3">
                  <p className="text-[10px] font-bold uppercase tracking-widest text-t3 mb-2">Open slots</p>
                  {slotTimezone && <p className="mb-2 text-[11px] text-t3">Times shown in the provider branch timezone: <span className="font-semibold text-t2">{slotTimezone}</span>.</p>}
                  {slotsLoading ? (
                    <p className="text-[11px] text-t3">Loading open slots…</p>
                  ) : slots.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {slots.map(s => {
                        const label = `${s.startsAtLocal.time} ${s.startsAtLocal.timezoneLabel}`;
                        const active = booking.slotStart === s.startsAt;
                        return (
                          <button key={s.startsAt} type="button" aria-pressed={active} aria-label={`Select ${booking.service} at ${label}`} onClick={() => setBooking(b => ({ ...b, slotStart: s.startsAt, slotEnd: s.endsAt }))} className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition ${active ? 'bg-[var(--indigo)] text-white' : 'bg-[var(--s3)] text-t2 hover:bg-[var(--b1)]'}`}>{label}</button>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="text-[11px] text-amber-v">{slotsError ?? 'No open slots.'}</p>
                  )}
                </div>
              )}

              {!booking.providerId && <p className="text-[11px] text-t3">Select a provider to load conflict-checked open slots. A confirmed appointment is never created without a provider.</p>}
            </div>
            <div className="flex gap-2 mt-4">
              <button type="button" disabled={saving || !booking.patientId || !booking.providerId || !booking.service.trim() || !booking.slotStart} onClick={bookAppointment} className="flex-1 py-2 rounded-lg bg-[var(--indigo)] text-white text-xs font-semibold hover:opacity-90 transition disabled:opacity-40">{saving ? 'Booking…' : 'Book provider slot'}</button>
              <button type="button" onClick={closeBooking} className="px-4 py-2 rounded-lg border border-[var(--b1)] text-t2 text-xs font-semibold hover:bg-[var(--s3)] transition">Cancel</button>
            </div>
          </div>
        </div>
      )}

      <div className="grid gap-3 grid-cols-2 sm:grid-cols-4">
        <StatCard title="Appointments on Date" value={todayAppts.length} subtitle={selectedBranch === 'all' ? 'Each branch local day' : branchRecords.find(branch => branch.id === selectedBranch)?.timezone ?? 'Branch local day'} icon={<CalendarDays className="w-4 h-4" />} accent="blue" />
        <StatCard title="Confirmed / Arrived" value={confirmedCount} subtitle="On track" icon={<CheckCircle2 className="w-4 h-4" />} accent="emerald" />
        <StatCard title="No-Show Risk" value={riskyCount} subtitle="AI flagged today" icon={<AlertCircle className="w-4 h-4" />} accent="red" />
        <StatCard title="Selected Date Value" value={formatCurrency(totalValue)} subtitle="Appointment revenue" icon={<DollarSign className="w-4 h-4" />} accent="violet" />
      </div>

      {loadError && (
        <div role="alert" className="rounded-2xl border border-[rgba(220,38,38,0.18)] bg-red-soft px-4 py-3 text-xs font-semibold text-red-v">
          Scheduling data could not be loaded from the live API: {loadError}
        </div>
      )}

      <div role="note" className="rounded-xl border border-[var(--b1)] bg-[var(--s2)] px-4 py-3 text-xs text-t2">
        {selectedBranch === 'all'
          ? `The civil date ${selectedDate} is evaluated separately in every authorized branch timezone. Each appointment displays its own timezone.`
          : `The civil date ${selectedDate} and all edits are interpreted in ${branchRecords.find(branch => branch.id === selectedBranch)?.timezone ?? 'the selected branch timezone'}.`}
      </div>

      {/* Filters */}
      <div className="flex items-center gap-3 flex-wrap">
        <div className="flex items-center gap-1 bg-[var(--s2)] border border-[var(--b1)] p-1 rounded-xl">
          {dateOptions.map(opt => (
            <button key={opt.value} type="button" onClick={() => setSelectedDate(opt.value)} className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${selectedDate === opt.value ? 'bg-[var(--indigo)] text-white' : 'text-t3 hover:text-t1'}`}>{opt.label}</button>
          ))}
          {/* Pick any day server-side (not just Today/Tomorrow/+2). */}
          <input type="date" aria-label="Pick a date" value={selectedDate} onChange={e => setSelectedDate(e.target.value || dateOptions[0]!.value)} className={`px-2 py-1.5 rounded-lg text-xs font-semibold bg-transparent outline-none ${dateOptions.some(o => o.value === selectedDate) ? 'text-t3' : 'bg-[var(--indigo)] text-white'}`} />
        </div>
        <div className="flex items-center gap-1 bg-[var(--s2)] border border-[var(--b1)] p-1 rounded-xl">
          <button type="button" onClick={() => chooseBranch('all')} className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${selectedBranch === 'all' ? 'bg-[var(--s3)] text-t1' : 'text-t3 hover:text-t1'}`}>All Branches</button>
          {branchRecords.map(b => (
            <button key={b.id} type="button" onClick={() => chooseBranch(b.id)} className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all truncate max-w-[120px] ${selectedBranch === b.id ? 'bg-[var(--s3)] text-t1' : 'text-t3 hover:text-t1'}`}>
              {b.name.split(' ')[0]}
            </button>
          ))}
        </div>
      </div>

      <div className="grid gap-4 xl:grid-cols-[1fr_360px]">
        {/* Appointment timeline */}
        <div className="space-y-4">
          <BentoCard
            title="Insurance Verification Queue"
            subtitle="Patient appointments that need a real eligibility check"
            headerRight={<span className="text-xs font-semibold text-t3">{queueMode}</span>}
          >
            <select aria-label="Eligibility service type" value={eligibilityServiceTypeCode} onChange={event => setEligibilityServiceTypeCode(event.target.value)} className="mb-3 rounded-lg border border-[var(--b1)] bg-[var(--s1)] px-3 py-2 text-xs text-t1">
              {ELIGIBILITY_SERVICE_TYPE_OPTIONS.map(option => <option key={option.code} value={option.code}>{option.code} — {option.label}</option>)}
            </select>
            {queueError && <p className="mb-3 text-xs text-red-v">{queueError}</p>}
            {queueLoading ? (
              <div className="py-8 text-center text-sm text-t3">Loading verification queue…</div>
            ) : insuranceQueue.length === 0 ? (
              <div className="py-8 text-center text-sm text-t3">No appointments found for this clinic scope.</div>
            ) : (
              <div className="overflow-hidden rounded-2xl border border-[var(--b1)]">
                <table className="min-w-full text-sm">
                  <thead className="bg-[var(--s2)] text-left text-xs text-t3">
                    <tr>
                      <th className="px-4 py-3">Patient</th>
                      <th className="px-4 py-3">Appointment</th>
                      <th className="px-4 py-3">Payer</th>
                      <th className="px-4 py-3">Member ID</th>
                      <th className="px-4 py-3">Eligibility</th>
                      <th className="px-4 py-3">Copay</th>
                      <th className="px-4 py-3">Deductible</th>
                      <th className="px-4 py-3">Prior Auth</th>
                      <th className="px-4 py-3">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {insuranceQueue.map(row => {
                      const active = row.eligibilityStatus === 'Active';
                      return (
                        <tr key={row.id} className="border-t border-[var(--b1)]">
                          <td className="px-4 py-3">
                            <p className="font-semibold text-t1">{row.patientName}</p>
                            <p className="text-[11px] text-t3">{row.branchName}</p>
                          </td>
                          <td className="px-4 py-3">
                            <p className="font-semibold text-t1">{row.appointmentTimeLocal ? `${row.appointmentTimeLocal.time} ${row.appointmentTimeLocal.timezoneLabel}` : row.appointmentTime}</p>
                            <p className="text-[11px] text-t3">{row.appointmentTimeLocal?.date} · {row.branchTimezone ?? 'Timezone unavailable'}</p>
                            <p className="text-[11px] text-t3">{row.serviceType}</p>
                          </td>
                          <td className="px-4 py-3 text-t2">{row.payerName}</td>
                          <td className="px-4 py-3 text-t2">{row.memberId}</td>
                          <td className="px-4 py-3">
                            <span className={`badge ${active ? 'badge-emerald' : 'badge-amber'}`}>{row.eligibilityStatus}</span>
                            <p className="mt-1 text-[11px] text-t3">{row.coverageStatus}</p>
                          </td>
                          <td className="px-4 py-3 text-t2">{active ? row.copay == null ? 'Unknown' : formatCurrency(row.copay) : '—'}</td>
                          <td className="px-4 py-3 text-t2">{active ? row.deductibleRemaining == null ? 'Unknown' : formatCurrency(row.deductibleRemaining) : '—'}</td>
                          <td className="px-4 py-3">
                            <span className={`badge ${row.priorAuthStatus === 'Not Required' ? 'badge-emerald' : row.priorAuthStatus.toLowerCase().includes('pending') ? 'badge-amber' : 'badge-blue'}`}>{row.priorAuthStatus}</span>
                          </td>
                          <td className="px-4 py-3">
                            <button
                              type="button"
                              disabled={queueBusy === row.id}
                              onClick={() => void verifyInsurance(row)}
                              className="inline-flex items-center gap-2 rounded-xl bg-[var(--indigo)] px-3 py-2 text-xs font-semibold text-white hover:opacity-90 transition disabled:opacity-50"
                            >
                              <RefreshCw className="w-3.5 h-3.5" />
                              {queueBusy === row.id ? 'Verifying…' : row.eligibilityStatus === 'Active' ? 'Re-verify' : 'Verify Insurance'}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </BentoCard>

          <BentoCard title="Appointment Timeline" subtitle={`${calendarTimezone && selectedDate === dateOptions[0]?.value ? "Today's " : ''}schedule`} headerRight={
            <span className="text-xs font-semibold text-t3">{todayAppts.length} appointments · {formatCurrency(totalValue)}</span>
          }>
            <div className="space-y-2">
              {appointmentsLoading ? (
                <div className="py-8 text-center text-sm text-t3">Loading the branch-local calendar…</div>
              ) : todayAppts.length === 0 ? (
                <div className="py-8 text-center text-sm text-t3">No appointments for this date / branch.</div>
              ) : todayAppts.map((appt) => {
                const sc = statusConfig[appt.status] ?? statusConfig['confirmed'];
                const isRisky = appt.noShowRisk >= 50;
                return (
                  <div key={appt.id} data-appointment-id={appt.id} className={`flex items-start gap-3 p-3.5 rounded-xl border transition-all hover:bg-[var(--s3)] ${isRisky ? 'border-[var(--b2)] bg-[var(--red-soft)]' : 'border-[var(--b1)]'}`}>
                    <div className="text-center shrink-0 w-14">
                      <p className="text-sm font-bold text-t1">{appt.time}</p>
                      <p className="text-[10px] font-semibold text-t3">{appt.timezoneLabel}</p>
                      <p className="text-[10px] text-t3">{appt.value ? formatCurrency(Number(appt.value)) : ''}</p>
                    </div>
                    <div className="w-px self-stretch bg-[var(--b1)] shrink-0" />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-2 mb-0.5">
                        <p className="text-sm font-bold text-t1">{appt.patientName}</p>
                        <div className="flex items-center gap-2">
                          {isRisky && <RiskBadge level="high" label={`${appt.noShowRisk}% risk`} size="sm" />}
                          <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${sc.bg} ${sc.text}`}>{sc.label}</span>
                        </div>
                      </div>
                      <p className="text-xs text-t3">{appt.service} · {appt.doctorName}</p>
                      {(() => {
                        const act = availableActions(appt.status);
                        const busy = rowBusy === appt.id;
                        return (
                          <>
                            <div className="flex items-center gap-1.5 mt-2 flex-wrap">
                              <span className="text-[10px] text-t3 capitalize mr-1">{appt.channel}</span>
                              {act.checkIn && (
                                <button type="button" disabled={busy} onClick={() => void setLifecycle(appt.id, 'ARRIVED', 'Checked in.')} className="inline-flex items-center gap-1 text-[10px] font-semibold text-blue-v bg-[var(--blue-soft)] px-2 py-0.5 rounded-full hover:opacity-80 transition-colors disabled:opacity-40">
                                  <LogIn className="w-2.5 h-2.5" /> Check-in
                                </button>
                              )}
                              {act.complete && (
                                <button type="button" disabled={busy} onClick={() => void setLifecycle(appt.id, 'COMPLETED', 'Marked completed.')} className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-v bg-[var(--emerald-soft)] px-2 py-0.5 rounded-full hover:opacity-80 transition-colors disabled:opacity-40">
                                  <CheckCheck className="w-2.5 h-2.5" /> Complete
                                </button>
                              )}
                              {act.noShow && (
                                <button type="button" disabled={busy} onClick={() => void setLifecycle(appt.id, 'NO_SHOW', 'Marked no-show.')} className="inline-flex items-center gap-1 text-[10px] font-semibold text-amber-v bg-[var(--amber-soft)] px-2 py-0.5 rounded-full hover:opacity-80 transition-colors disabled:opacity-40">
                                  <UserX className="w-2.5 h-2.5" /> No-show
                                </button>
                              )}
                              {act.reschedule && (
                                <button type="button" disabled={busy || !appt.timezone} aria-expanded={rescheduleFor === appt.id} aria-controls={`reschedule-${appt.id}`} onClick={() => { setRescheduleFor(prev => (prev === appt.id ? null : appt.id)); setRescheduleForm({ date: appt.date, time: appt.time }); }} className="inline-flex items-center gap-1 text-[10px] font-semibold text-t2 bg-[var(--s2)] border border-[var(--b1)] px-2 py-0.5 rounded-full hover:bg-[var(--s3)] transition-colors disabled:opacity-40">
                                  <CalendarClock className="w-2.5 h-2.5" /> {rescheduleFor === appt.id ? 'Close' : 'Reschedule'}
                                </button>
                              )}
                              {act.cancel && (
                                <button type="button" disabled={busy} onClick={() => void cancelAppointment(appt.id)} className="inline-flex items-center gap-1 text-[10px] font-semibold text-red-v bg-[var(--red-soft)] px-2 py-0.5 rounded-full hover:opacity-80 transition-colors disabled:opacity-40">
                                  <XCircle className="w-2.5 h-2.5" /> Cancel
                                </button>
                              )}
                              <button type="button" disabled={intakeBusy === appt.id} onClick={() => void sendIntake(appt)} className="inline-flex items-center gap-1 text-[10px] font-semibold text-violet-v bg-[var(--violet-soft)] px-2 py-0.5 rounded-full hover:opacity-80 transition-colors disabled:opacity-40">
                                <Zap className="w-2.5 h-2.5" /> {intakeBusy === appt.id ? 'Sending…' : 'Send intake'}
                              </button>
                              {/* Deposit-evaluate excludes FRONT_DESK by design — hide rather than 403. */}
                              {!isFrontDesk && (
                                <button type="button" onClick={() => setPaymentApptId(prev => (prev === appt.id ? null : appt.id))} className="inline-flex items-center gap-1 text-[10px] font-semibold text-t2 bg-[var(--s2)] border border-[var(--b1)] px-2 py-0.5 rounded-full hover:bg-[var(--s3)] transition-colors">
                                  <CreditCard className="w-2.5 h-2.5" /> {paymentApptId === appt.id ? 'Hide deposit' : 'Deposit'}
                                </button>
                              )}
                            </div>
                            {rowNotice?.id === appt.id && (
                              <p role={rowNotice.kind === 'error' ? 'alert' : 'status'} className={`mt-1.5 text-[10px] font-semibold ${rowNotice.kind === 'ok' ? 'text-emerald-v' : 'text-red-v'}`}>{rowNotice.text}</p>
                            )}
                            {rescheduleFor === appt.id && (
                              <div id={`reschedule-${appt.id}`} role="group" aria-label={`Reschedule ${appt.patientName} in ${appt.timezone}`} className="mt-2 flex items-center gap-1.5 flex-wrap">
                                <p className="w-full text-[10px] font-semibold text-t3">Enter branch-local time ({appt.timezone}). DST gaps and repeated times are rejected.</p>
                                <input type="date" aria-label="New date" value={rescheduleForm.date} onChange={e => setRescheduleForm(f => ({ ...f, date: e.target.value }))} className="px-2 py-1 rounded-lg border border-[var(--b1)] bg-[var(--s2)] text-[11px] text-t1 outline-none focus:border-[var(--b3)]" />
                                <input type="time" aria-label="New time" value={rescheduleForm.time} onChange={e => setRescheduleForm(f => ({ ...f, time: e.target.value }))} className="px-2 py-1 rounded-lg border border-[var(--b1)] bg-[var(--s2)] text-[11px] text-t1 outline-none focus:border-[var(--b3)]" />
                                <button type="button" disabled={busy} onClick={() => void submitReschedule(appt.id)} className="px-2.5 py-1 rounded-lg bg-[var(--indigo)] text-white text-[11px] font-semibold hover:opacity-90 disabled:opacity-40">{busy ? 'Saving…' : 'Confirm'}</button>
                              </div>
                            )}
                          </>
                        );
                      })()}
                      {!isFrontDesk && paymentApptId === appt.id && (
                        <div className="mt-2.5 space-y-2.5">
                          <InsuranceIntakeCard appointmentId={appt.id} />
                          <AppointmentPaymentCard appointmentId={appt.id} />
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            {nextAppointmentCursor && (
              <button type="button" disabled={loadingMoreAppointments} onClick={() => void loadMoreAppointments()} className="mt-4 w-full rounded-xl border border-[var(--b1)] bg-[var(--s2)] px-3 py-2 text-xs font-semibold text-t2 hover:bg-[var(--s3)] disabled:opacity-50">
                {loadingMoreAppointments ? 'Loading more appointments…' : `Load more appointments (${todayAppts.length} shown)`}
              </button>
            )}
          </BentoCard>
        </div>

        {/* Right sidebar */}
        <div className="space-y-4">
          {/* Deposit payment requests queue */}
          <PaymentRequestsPanel />

          {/* Provider utilisation */}
          <BentoCard title="Provider Utilisation" subtitle="Today's capacity">
            <div className="space-y-3">
              {providerRecords.slice(0, 5).map((doc) => (
                <div key={doc.id}>
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <div className="flex items-center gap-2">
                      <div className="w-6 h-6 rounded-full bg-[var(--indigo-soft)] flex items-center justify-center text-indigo text-[9px] font-bold shrink-0">
                        {doc.name.split(' ').slice(-1)[0][0]}
                      </div>
                      <p className="text-xs font-semibold text-t1 truncate max-w-[120px]">{doc.name}</p>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Clock className="w-3 h-3 text-t3" />
                      <span className="text-xs font-bold text-t2">{doc.utilization}%</span>
                    </div>
                  </div>
                  <ProgressBar value={doc.utilization} />
                  <div className="flex items-center justify-between mt-1">
                    <p className="text-[10px] text-t3">{doc.specialty}</p>
                    <p className="text-[10px] text-t3">{doc.appointmentsToday} appts today</p>
                  </div>
                </div>
              ))}
              <button type="button" onClick={() => navigate('/doctor-workspace')} className="w-full text-xs font-semibold text-indigo flex items-center justify-center gap-1 py-2 border border-dashed border-[var(--b2)] rounded-xl hover:bg-[var(--s3)] transition-colors">
                <Users className="w-3.5 h-3.5" /> View all providers
              </button>
            </div>
          </BentoCard>

        </div>
      </div>
    </div>
  );
}
