import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router';
import { CalendarDays, CalendarPlus, Search, Zap, AlertCircle, AlertTriangle, CheckCircle2, CircleAlert, Clock, Users, DollarSign, RefreshCw, CreditCard, Info, LogIn, UserX, CheckCheck, X, XCircle, CalendarClock, UserCheck, PhoneCall } from 'lucide-react';
import AppointmentPaymentCard from '../components/payments/AppointmentPaymentCard';
import PaymentRequestsPanel from '../components/payments/PaymentRequestsPanel';
import ProviderSetupPanel from '../components/scheduling/ProviderSetupPanel';
import ServiceCatalogPanel from '../components/scheduling/ServiceCatalogPanel';
import AppointmentReminderControl from '../components/scheduling/AppointmentReminderControl';
import { activeServices, durationLabel, servicesApi, type ServiceCatalogItem } from '../lib/services';
import InsuranceIntakeCard from '../components/insurance/InsuranceIntakeCard';
import PageHeader from '../components/ui/PageHeader';
import StatCard from '../components/ui/StatCard';
import BentoCard from '../components/ui/BentoCard';
import RiskBadge from '../components/ui/RiskBadge';
import ProgressBar from '../components/ui/ProgressBar';
import { formatCurrency } from '../utils/formatters';
import { useApiResource } from '../hooks/useApiResource';
import { mapAppointment, mapProviderProfile, mapPatient, type ApiAppointment, type ApiProviderProfile, type ApiPatient } from '../lib/apiAdapters';
import { ApiError, apiRequest } from '../lib/api';
import { useResource } from '../hooks/useResource';
import { receivedData } from '../lib/resourceState';
import { GROWTH_POLICY_PATH } from '../lib/growthPolicy';
import { appointmentCommunicationOutcome, appointmentsApi, schedulingApi, type AppointmentCommunicationMode, type AppointmentCommunicationOutcomeTone, type LifecycleStatus, type ProviderSlot } from '../lib/appointments';
import { intakeApi, intakeLink } from '../lib/intake';
import { useDebouncedValue } from '../hooks/useDebouncedValue';
import { clinicDateLabel, clinicDayRangeUtc, clinicTimeToUtc, resolveTimezone, shiftClinicDate, todayInZone } from '../lib/clinicTime';
import { useSession } from '../hooks/useSession';
import { checkEligibility, fetchAppointmentVerificationQueue, type AppointmentVerificationQueueRow } from '../lib/revenueProtection';
import { hasPermission } from '../lib/access';
import { PATIENT_CONFIRMED_BADGE, PATIENT_CONFIRMED_EXPLANATION, patientConfirmationDetail, patientConfirmedSummary } from '../lib/patientConfirmation';

// Dates are clinic-local and therefore cannot be module constants: the zone is
// not known until the branches load. Computing them here with toISOString()
// meant the board opened on tomorrow every evening for any clinic west of UTC.
const emptyBooking = (today: string) => ({ patientId: '', providerId: '', service: '', date: today, channel: 'EMAIL', slotStart: '', slotEnd: '', reminderMode: 'NONE' as AppointmentCommunicationMode });

const REMINDER_OPTIONS: Array<{ value: AppointmentCommunicationMode; label: string; description: string }> = [
  { value: 'NONE', label: 'None', description: 'No automatic reminder' },
  { value: 'SMS', label: 'Text', description: 'Text reminder' },
  { value: 'VOICE', label: 'Call', description: 'Call reminder' },
  { value: 'BOTH', label: 'Both', description: 'Text and call reminders' },
];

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
  // 'Booked', not 'Confirmed'. CONFIRMED is the status every appointment is
  // created in, so labelling it "Confirmed" put a green Confirmed badge on a
  // row nobody had spoken to — and next to the patient's own confirmation it
  // would read as the same claim twice. The clinic's booking and the patient's
  // answer are different facts and now say so.
  confirmed:  { label: 'Booked',     dot: 'bg-emerald-500', bg: 'bg-[var(--emerald-soft)]',  text: 'text-emerald-v' },
  arrived:    { label: 'Arrived',    dot: 'bg-blue-500',    bg: 'bg-[var(--blue-soft)]',     text: 'text-blue-v' },
  risky:      { label: 'High Risk',  dot: 'bg-red-500 animate-pulse', bg: 'bg-[var(--red-soft)]', text: 'text-red-v' },
  'no-show':  { label: 'No-Show',   dot: 'bg-[var(--b2)]',   bg: 'bg-[var(--s3)]',   text: 'text-t3' },
  completed:  { label: 'Completed', dot: 'bg-teal-500',     bg: 'bg-[var(--emerald-soft)]',     text: 'text-emerald-v' },
  canceled:   { label: 'Canceled',  dot: 'bg-[var(--b1)]',   bg: 'bg-[var(--s2)]',    text: 'text-t3' },
  waitlist:   { label: 'Waitlist',  dot: 'bg-amber-500',   bg: 'bg-[var(--amber-soft)]',    text: 'text-amber-v' },
};

interface ApiBranchOption { id: string; name: string; timezone?: string | null }

function clinicTimeInput(startsAt: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(startsAt));
}

function clinicTimeLabelForAppointment(startsAt: string, timeZone: string, showZone = false): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
    ...(showZone ? { timeZoneName: 'short' as const } : {}),
  }).format(new Date(startsAt));
}

/**
 * The tenant's configured "high no-show risk" threshold, from the same
 * `GET /v1/growth/policy` document ClinicRadar and Reviews band with.
 * INCLUSIVE lower bound (noShowRisk >= noShowRiskHigh), per the register in
 * server/modules/growth/defaults.ts — and the SAME rule the advisory engine
 * counts (and prices) with, so the board and the advisor flag identical rows.
 *
 * This page used to hardcode `>= 50` while the advisor counted `>= 60` and
 * revenue-protection escalated at `> 65`. There is deliberately no local
 * fallback threshold here: a risk flag drawn from a guessed number is a clinic
 * rule the clinic never set, presented as if it had. No policy, no flags —
 * and the failure is named next to the timeline instead.
 */
interface NoShowRiskPolicy { source: 'tenant' | 'default'; noShowRiskHigh: number }

/** Module-scope loader: useResource keys the request by this identity. */
const loadNoShowRiskPolicy = async (signal: AbortSignal): Promise<NoShowRiskPolicy> => {
  const raw = await apiRequest<unknown>(GROWTH_POLICY_PATH, { signal });
  const row = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const field = row.noShowRiskHigh;
  // Decimal columns serialise as strings on some paths; absent/unparseable is
  // a policy this screen cannot flag with, and it says so rather than coercing
  // (Number(undefined) is NaN, and NaN >= x is always false — every flag would
  // silently disappear while the page kept rendering).
  const value = typeof field === 'number' && Number.isFinite(field)
    ? field
    : typeof field === 'string' && field.trim() !== '' && Number.isFinite(Number(field))
      ? Number(field)
      : null;
  if (value === null) {
    throw new Error('The configured no-show risk threshold could not be read, so appointments cannot be risk-flagged.');
  }
  return { source: row.source === 'tenant' ? 'tenant' : 'default', noShowRiskHigh: value };
};

export default function Scheduling() {
  const navigate = useNavigate();
  const location = useLocation();
  const bookingDialogTitleId = useId();
  const bookingTriggerRef = useRef<HTMLButtonElement | null>(null);
  const bookingDialogRef = useRef<HTMLDivElement | null>(null);
  const bookingFirstInputRef = useRef<HTMLInputElement | null>(null);
  const { user } = useSession();
  const isFrontDesk = user?.role === 'FRONT_DESK';
  const canWriteAppointments = hasPermission(user, 'appointment:write');
  const [selectedBranch, setSelectedBranch] = useState('all');
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [insuranceQueue, setInsuranceQueue] = useState<AppointmentVerificationQueueRow[]>([]);
  const [queueLoading, setQueueLoading] = useState(true);
  const [queueError, setQueueError] = useState<string | null>(null);
  const [queueTruncated, setQueueTruncated] = useState(false);
  const [queueBusy, setQueueBusy] = useState<string | null>(null);
  const { data: branchRecords, error: branchError, loading: branchesLoading, reload: reloadBranches } = useApiResource<ApiBranchOption, ApiBranchOption>('/v1/branches?limit=100', [], row => row);
  // The rule every risk flag on this page is decided by. Same contract as
  // ClinicRadar's policy feed: until it answers, no row is flagged — not even
  // provisionally — and a failed load is named next to the timeline.
  const noShowPolicy = useResource<NoShowRiskPolicy>(loadNoShowRiskPolicy);
  const receivedNoShowPolicy = receivedData(noShowPolicy.state);

  // The schedule belongs to the clinic, so every date on this screen is read in
  // the clinic's zone. With one branch chosen that is its zone; across all
  // branches the first is the practice's own, and the viewer's zone is the last
  // resort. Before this the board used the browser: "today" came from
  // toISOString(), which is UTC, so a Chicago clinic opened on tomorrow every
  // evening and its post-19:00 appointments fell outside the day it fetched.
  const clinicTimezone = useMemo(() => {
    const chosen = selectedBranch === 'all' ? branchRecords[0] : branchRecords.find(b => b.id === selectedBranch);
    return resolveTimezone(chosen?.timezone ?? branchRecords[0]?.timezone);
  }, [branchRecords, selectedBranch]);

  const branchTimezoneById = useMemo(
    () => new Map(branchRecords.map(branch => [branch.id, resolveTimezone(branch.timezone)])),
    [branchRecords],
  );
  const timezoneForBranch = useCallback(
    (branchId: string) => branchTimezoneById.get(branchId) ?? clinicTimezone,
    [branchTimezoneById, clinicTimezone],
  );

  const branchDisplayNames = useMemo(() => {
    const counts = new Map<string, number>();
    branchRecords.forEach(branch => counts.set(branch.name.trim(), (counts.get(branch.name.trim()) ?? 0) + 1));
    return new Map(branchRecords.map(branch => {
      const name = branch.name.trim() || 'Unnamed clinic';
      const duplicate = (counts.get(branch.name.trim()) ?? 0) > 1;
      return [branch.id, duplicate ? `${name} · ${resolveTimezone(branch.timezone)}` : name];
    }));
  }, [branchRecords]);
  const scheduleScopeReady = !branchesLoading && !branchError && branchRecords.length > 0;

  const todayDate = useMemo(() => todayInZone(clinicTimezone), [clinicTimezone]);
  const activeDate = selectedDate ?? todayDate;
  const dateOptions = useMemo(() => [0, 1, 2].map(offset => {
    const value = shiftClinicDate(todayDate, offset, clinicTimezone);
    return {
      value,
      label: offset === 0 ? 'Today'
        : offset === 1 ? 'Tomorrow'
        : clinicDateLabel(value, clinicTimezone, { weekday: 'short', day: 'numeric' }),
    };
  }), [todayDate, clinicTimezone]);

  // Server-side day/branch filtering: fetch only the selected CLINIC day (and
  // branch) instead of the first 100 rows ordered by id. The window is the
  // clinic's midnight-to-midnight expressed as UTC instants, which is 23 or 25
  // hours long on a DST changeover — a fixed 24h span drops or duplicates an hour.
  const scopeDayRange = useMemo(() => {
    const zones = selectedBranch === 'all'
      ? [...new Set(branchRecords.map(branch => resolveTimezone(branch.timezone)))]
      : [clinicTimezone];
    const effectiveZones = zones.length > 0 ? zones : [clinicTimezone];
    const ranges = effectiveZones.map(zone => clinicDayRangeUtc(activeDate, zone));
    return {
      from: new Date(Math.min(...ranges.map(range => range.from.getTime()))),
      to: new Date(Math.max(...ranges.map(range => range.to.getTime()))),
    };
  }, [activeDate, branchRecords, clinicTimezone, selectedBranch]);

  const appointmentsPath = useMemo(() => {
    const branchParam = selectedBranch === 'all' ? '' : `&branchId=${selectedBranch}`;
    return `/v1/appointments?limit=100&from=${scopeDayRange.from.toISOString()}&to=${scopeDayRange.to.toISOString()}${branchParam}`;
  }, [scopeDayRange, selectedBranch]);
  const { data: appointmentRecords, source, error: appointmentError, reload } = useApiResource<ApiAppointment, ReturnType<typeof mapAppointment>>(
    appointmentsPath,
    [],
    mapAppointment,
    { allPages: true, maxPages: 20, enabled: scheduleScopeReady },
  );
  const { data: providerRecords, error: providerError, loading: providersLoading, reload: reloadProviders } = useApiResource<ApiProviderProfile, ReturnType<typeof mapProviderProfile>>('/v1/providers/overview?limit=100', [], mapProviderProfile);
  // The booking picker searches on the SERVER. It used to list the first 100
  // patients ordered by UUID, so in a clinic with more than that the caller on
  // the phone simply was not in the dropdown and could not be booked at all.
  const [patientQuery, setPatientQuery] = useState('');
  const debouncedPatientQuery = useDebouncedValue(patientQuery);
  const patientsPath = useMemo(() => {
    const params = new URLSearchParams({ limit: '100' });
    if (debouncedPatientQuery.trim()) params.set('search', debouncedPatientQuery.trim());
    return `/v1/patients?${params.toString()}`;
  }, [debouncedPatientQuery]);
  const { data: patientRecords, error: patientError, reload: reloadPatients } = useApiResource<ApiPatient, ReturnType<typeof mapPatient>>(patientsPath, [], mapPatient);
  // The service catalog governs booking as soon as it holds one active entry
  // (resolveSchedulingService is fail-closed on a configured catalog), so this
  // screen has to know before it offers a free-text box the server will refuse.
  const [serviceCatalog, setServiceCatalog] = useState<ServiceCatalogItem[]>([]);
  const reloadServices = useCallback(() => {
    void servicesApi.list().then(setServiceCatalog).catch(() => setServiceCatalog([]));
  }, []);
  useEffect(() => { reloadServices(); }, [reloadServices]);
  const bookableServices = useMemo(() => activeServices(serviceCatalog), [serviceCatalog]);
  const catalogGoverns = bookableServices.length > 0;
  const [showBooking, setShowBooking] = useState(false);
  const [paymentApptId, setPaymentApptId] = useState<string | null>(null);
  const [booking, setBooking] = useState(() => emptyBooking(''));
  // Resolved after the booking state exists, since it reads the chosen name.
  const chosenService = useMemo(
    () => bookableServices.find(item => item.name === booking.service) ?? null,
    [bookableServices, booking.service],
  );
  const [saving, setSaving] = useState(false);
  const [bookingError, setBookingError] = useState<string | null>(null);
  const [bookingNotice, setBookingNotice] = useState<{ tone: AppointmentCommunicationOutcomeTone; text: string } | null>(null);
  // Real provider slots for the conflict-safe booking path.
  const [slots, setSlots] = useState<ProviderSlot[]>([]);
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [slotsError, setSlotsError] = useState<string | null>(null);
  // Per-row lifecycle action state.
  const [rowBusy, setRowBusy] = useState<string | null>(null);
  const [rowNotice, setRowNotice] = useState<{ id: string; kind: 'error' | 'ok'; text: string } | null>(null);
  // The verification queue is a separate read model from the appointment
  // timeline. Successful appointment mutations must explicitly revalidate it;
  // otherwise a same-day reschedule can show two different times on one page.
  const [insuranceQueueRevision, setInsuranceQueueRevision] = useState(0);
  const [rescheduleFor, setRescheduleFor] = useState<string | null>(null);
  const [rescheduleForm, setRescheduleForm] = useState<{ date: string | null; time: string }>({ date: null, time: '10:00' });
  const [intakeBusy, setIntakeBusy] = useState<string | null>(null);
  // The call that evidences a confirmation lives in the Receptionist Studio's
  // call queue. Offering the link to someone who cannot open either the call
  // record (receptionist:call-artifacts:read) or the Studio itself
  // (receptionist:manage, see ROUTES in src/lib/access.ts) is a door that
  // closes on arrival, so it is hidden rather than shown-and-403'd.
  const canOpenConfirmingCall = hasPermission(user, 'receptionist:call-artifacts:read') && hasPermission(user, 'receptionist:manage');

  // Providers bookable for the chosen patient (same branch — the book route
  // requires the patient to belong to the provider's clinic).
  // Pin the chosen patient. Once a selection is made the search can be retyped
  // for a different field, and the picked patient may drop out of the current
  // results — the branch-scoped provider list below must not collapse because
  // of that.
  const [pinnedPatient, setPinnedPatient] = useState<ReturnType<typeof mapPatient> | null>(null);
  const bookingPatient = patientRecords.find(p => p.id === booking.patientId)
    ?? (pinnedPatient?.id === booking.patientId ? pinnedPatient : undefined);
  const bookingTimezone = bookingPatient ? timezoneForBranch(bookingPatient.branchId) : clinicTimezone;
  const clinicProviders = useMemo(
    () => (bookingPatient ? providerRecords.filter(p => p.branchId === bookingPatient.branchId) : []),
    [providerRecords, bookingPatient],
  );
  // Only offer a provider the booking route can actually accept: on the schedule,
  // and with working hours behind them. A provider with no hours has no open slot
  // on any day, so offering them would be one more control that cannot do what it
  // offers. `availabilityWindows === null` means the list did not carry the count,
  // and an unknown is not a reason to hide someone.
  const bookableProviders = useMemo(
    () => clinicProviders.filter(p => p.active && p.availabilityWindows !== 0),
    [clinicProviders],
  );
  const unbookableInClinic = clinicProviders.length - bookableProviders.length;

  // Load real open slots whenever a provider + date are chosen.
  useEffect(() => {
    if (!showBooking || !booking.providerId || !booking.date) {
      return;
    }
    let active = true;
    void (async () => {
      setSlotsLoading(true);
      setSlotsError(null);
      try {
        const res = await schedulingApi.slots(booking.providerId, booking.date, {
          serviceCatalogItemId: chosenService?.id,
          service: chosenService ? undefined : booking.service.trim() || undefined,
        });
        if (!active) return;
        setSlots(res.slots);
        if (res.slots.length === 0) setSlotsError('No open slots for this provider on this day. Pick another day, or change their working hours in Providers & availability.');
      } catch (err) {
        if (!active) return;
        setSlots([]);
        setSlotsError(err instanceof Error ? err.message : 'Unable to load slots');
      } finally {
        if (active) setSlotsLoading(false);
      }
    })();
    return () => { active = false; };
    // chosenService changes the duration the slot grid is computed for, so a
    // service change must re-ask rather than show slots sized for the last one.
  }, [showBooking, booking.providerId, booking.date, booking.service, chosenService]);

  useEffect(() => {
    if (!scheduleScopeReady) return;
    let active = true;
    void (async () => {
      setQueueLoading(true);
      setQueueError(null);
      try {
        const response = await fetchAppointmentVerificationQueue(selectedBranch === 'all' ? undefined : selectedBranch, scopeDayRange);
        if (!active) return;
        setInsuranceQueue(response.appointments.filter(row =>
          todayInZone(timezoneForBranch(row.branchId), new Date(row.appointmentTime)) === activeDate
        ));
        setQueueTruncated(response.truncated === true);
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
  }, [selectedBranch, activeDate, scheduleScopeReady, scopeDayRange, timezoneForBranch, insuranceQueueRevision]);

  const closeBooking = useCallback(() => {
    setBooking(emptyBooking(todayDate));
    // The next booking starts from a clean search, not the last caller's name.
    setPatientQuery('');
    setPinnedPatient(null);
    setShowBooking(false);
    setSlots([]);
    setSlotsError(null);
  }, [todayDate]);

  useEffect(() => {
    if (!showBooking) return;
    const previouslyFocused = bookingTriggerRef.current
      ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    bookingFirstInputRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeBooking();
        return;
      }
      if (event.key !== 'Tab' || !bookingDialogRef.current) return;
      const focusable = [...bookingDialogRef.current.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])')];
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      previouslyFocused?.focus();
    };
  }, [closeBooking, showBooking]);

  function openBooking() {
    // The schedule date is already the front desk's working context. Requiring
    // a second native date-picker interaction before the first slot request is
    // needless friction, and the initial booking state used to contain an empty
    // date even though emptyBooking explicitly expects a clinic-local day.
    // Always start a new booking on the date currently selected on the board;
    // changing provider/service below still clears only the chosen slot.
    setBooking(current => ({ ...current, date: activeDate, slotStart: '', slotEnd: '' }));
    setShowBooking(true);
  }

  // Other screens (a patient record, video appointments) send staff here to
  // book. Open the form with what they already chose, once clinic dates exist.
  useEffect(() => {
    const intent = location.state as { openBooking?: boolean; patientId?: string; channel?: string } | null;
    if (!intent?.openBooking || !scheduleScopeReady) return;
    void (async () => {
      await Promise.resolve();
      navigate(location.pathname, { replace: true, state: null });
      setBooking({ ...emptyBooking(activeDate), channel: intent.channel ?? 'EMAIL', patientId: intent.patientId ?? '' });
      setShowBooking(true);
      if (!intent.patientId) return;
      try {
        setPinnedPatient(mapPatient(await apiRequest<ApiPatient>(`/v1/patients/${intent.patientId}`)));
      } catch {
        setBooking(current => ({ ...current, patientId: '' }));
      }
    })();
  }, [activeDate, location.pathname, location.state, navigate, scheduleScopeReady]);

  async function bookAppointment() {
    const patient = bookingPatient;
    if (!patient || !patient.branchId || !booking.service.trim() || !booking.providerId || !booking.slotStart) {
      setBookingError('Pick a patient, service, provider, and an available time before booking.');
      return;
    }
    setSaving(true);
    setBookingError(null);
    setBookingNotice(null);
    try {
      // Available-time booking sets providerProfileId and is guarded by the
      // shared database exclusion constraint used by every booking channel.
      const durationMin = booking.slotEnd
        ? Math.max(5, Math.round((new Date(booking.slotEnd).getTime() - new Date(booking.slotStart).getTime()) / 60000))
        : 30;
      const created = await schedulingApi.book(booking.providerId, {
        patientId: patient.id,
        startsAt: booking.slotStart,
        durationMin,
        service: booking.service.trim(),
        serviceCatalogItemId: chosenService?.id,
        channel: booking.channel,
      });
      let nextBookingNotice: { tone: AppointmentCommunicationOutcomeTone; text: string };
      try {
        const plan = await appointmentsApi.saveCommunicationPlan(created.id, {
          mode: booking.reminderMode,
          appointmentVersion: created.version,
          revision: null,
        });
        const outcome = appointmentCommunicationOutcome(plan);
        nextBookingNotice = {
          tone: outcome.tone,
          text: outcome.tone === 'warning' ? `${outcome.text} Appointment booked.` : `Appointment booked. ${outcome.text}.`,
        };
      } catch (error) {
        nextBookingNotice = {
          tone: 'error',
          text: `Reminder choice was not saved. The appointment is booked. Open it and try again${error instanceof ApiError && error.status === 409 ? ' after refreshing' : ''}.`,
        };
      }
      const bookedDate = booking.date;
      closeBooking();
      setSelectedDate(bookedDate);
      setBookingNotice(nextBookingNotice);
      reload();
    } catch (err) {
      // Two different 409s arrive here. Only one of them is a taken slot; saying
      // "that slot was just taken" about a provider who was deactivated mid-flight
      // would send the receptionist hunting for another time that does not exist.
      if (err instanceof ApiError && err.status === 409 && err.code === 'provider_inactive') {
        setBookingError(err.message);
        setSlots([]);
      } else if (err instanceof ApiError && err.status === 409) {
        setBookingError('That slot was just taken. Pick another open slot.');
        // Refresh slots so the taken one drops off.
        if (booking.providerId) {
          try {
            const res = await schedulingApi.slots(booking.providerId, booking.date, {
              serviceCatalogItemId: chosenService?.id,
              service: chosenService ? undefined : booking.service.trim() || undefined,
            });
            setSlots(res.slots);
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
      setInsuranceQueueRevision(current => current + 1);
      return true;
    } catch (err) {
      const text = err instanceof ApiError && err.status === 409
        ? (err.message.startsWith('API request failed') ? "You can't do that from the appointment's current state." : err.message)
        : err instanceof Error ? err.message : 'Action failed';
      setRowNotice({ id, kind: 'error', text });
      return false;
    } finally {
      setRowBusy(null);
    }
  }

  const setLifecycle = (id: string, status: LifecycleStatus, ok: string) => runRowAction(id, () => appointmentsApi.setStatus(id, status), ok);
  const cancelAppointment = (id: string) => runRowAction(id, () => appointmentsApi.cancel(id), 'Appointment canceled.');

  async function submitReschedule(id: string) {
    // Typed as clinic wall time. Parsing this with `new Date()` read it in the
    // staff member's own zone, so a reschedule from anywhere but the clinic
    // wrote a different hour than the one on screen — silently.
    const appointment = appointmentRecords.find(row => row.id === id);
    const appointmentTimezone = appointment ? timezoneForBranch(appointment.branchId) : clinicTimezone;
    const startsAt = clinicTimeToUtc(rescheduleForm.date ?? todayDate, rescheduleForm.time, appointmentTimezone);
    // Moving a visit keeps its length.
    const lengthMs = appointment?.endsAt ? new Date(appointment.endsAt).getTime() - new Date(appointment.startsAt).getTime() : 0;
    const endsAt = new Date(startsAt.getTime() + (lengthMs > 0 ? lengthMs : 30 * 60000));
    const moved = await runRowAction(id, () => appointmentsApi.reschedule(id, startsAt.toISOString(), endsAt.toISOString()), 'Appointment rescheduled.');
    if (!moved) return;
    setRescheduleFor(null);
    setSelectedDate(rescheduleForm.date ?? todayDate);
  }

  // ----- Originate an intake link for an appointment's patient ---------------
  async function createAndCopyIntake(appt: ReturnType<typeof mapAppointment>) {
    setIntakeBusy(appt.id);
    setRowNotice(null);
    try {
      const packet = await intakeApi.createPacket({ appointmentId: appt.id, source: 'staff' });
      const link = intakeLink(packet.publicUrl, packet.publicToken);
      const copied = link ? await navigator.clipboard.writeText(link).then(() => true, () => false) : false;
      setRowNotice({ id: appt.id, kind: 'ok', text: copied ? 'Intake link created and copied to clipboard.' : link ? `Intake link created but not copied. Copy it here: ${link}` : 'Intake packet created.' });
    } catch (err) {
      setRowNotice({ id: appt.id, kind: 'error', text: err instanceof Error ? err.message : 'Failed to create intake' });
    } finally {
      setIntakeBusy(null);
    }
  }

  // All-clinic mode queries the union of every branch's UTC day window, then
  // keeps each row only when its own branch-local calendar date matches.
  const todayAppts = useMemo(() =>
    (scheduleScopeReady ? appointmentRecords : [])
      .filter(appt => todayInZone(timezoneForBranch(appt.branchId), new Date(appt.startsAt)) === activeDate)
      .sort((a, b) => {
        const localTime = clinicTimeInput(a.startsAt, timezoneForBranch(a.branchId))
          .localeCompare(clinicTimeInput(b.startsAt, timezoneForBranch(b.branchId)));
        return localTime || a.startsAt.localeCompare(b.startsAt);
      }),
    [activeDate, appointmentRecords, scheduleScopeReady, timezoneForBranch]
  );

  const totalValue = todayAppts.reduce((s, a) => s + a.value, 0);
  const riskyCount = todayAppts.filter(a => a.status === 'risky').length;
  const bookedCount = todayAppts.filter(a => a.status === 'confirmed' || a.status === 'arrived').length;
  // The other half of the same day: how many of these people have told US they
  // are coming. Counted from `patientConfirmation`, which mapAppointment only
  // sets from a timestamp the response actually carried — never from `status`.
  const patientConfirmedCount = todayAppts.filter(a => a.patientConfirmation).length;
  const visibleInsuranceQueue = scheduleScopeReady ? insuranceQueue : [];
  const eligibilityModes = [...new Set(visibleInsuranceQueue.map(row => row.providerMode).filter(Boolean))];
  const queueMode = !scheduleScopeReady
    ? 'Waiting for clinic scope'
    : eligibilityModes.length === 0
    ? 'Provider mode unavailable'
    : eligibilityModes.length === 1
      ? `Recorded mode: ${eligibilityModes[0]}`
      : `Mixed recorded modes: ${eligibilityModes.join(', ')}`;
  const loadError = appointmentError || providerError || patientError || branchError;

  function retryScheduleData() {
    reloadBranches();
    reload();
    reloadProviders();
    reloadPatients();
  }

  async function verifyInsurance(row: AppointmentVerificationQueueRow) {
    setQueueBusy(row.id);
    setQueueError(null);
    try {
      await checkEligibility({
        patientId: row.patientId,
        appointmentId: row.id,
        branchId: row.branchId,
        serviceType: row.serviceType,
      });
      const refreshed = await fetchAppointmentVerificationQueue(selectedBranch === 'all' ? undefined : selectedBranch, scopeDayRange);
      setInsuranceQueue(refreshed.appointments.filter(item =>
        todayInZone(timezoneForBranch(item.branchId), new Date(item.appointmentTime)) === activeDate
      ));
      setQueueTruncated(refreshed.truncated === true);
    } catch (err) {
      setQueueError(err instanceof Error ? err.message : 'Unable to verify insurance');
    } finally {
      setQueueBusy(null);
    }
  }

  return (
    <div className="space-y-6 pb-8 min-w-0 max-w-full">
      <PageHeader
        title="Scheduling"
        subtitle="Review appointments, provider availability, recorded risk flags, and front-office follow-up tasks."
        badge={loadError ? 'Data unavailable' : source === 'live' ? 'Schedule loaded' : 'Loading schedule'}
        badgeColor={loadError ? 'red' : source === 'live' ? 'emerald' : 'blue'}
        actions={
          <div className="flex gap-2">
            <button ref={bookingTriggerRef} type="button" onClick={openBooking} disabled={!scheduleScopeReady} title={!scheduleScopeReady ? 'Clinic timezone data must load before booking' : undefined} className="inline-flex items-center gap-2 rounded-xl bg-[var(--indigo)] px-4 py-2 text-sm font-semibold text-white hover:opacity-90 transition disabled:cursor-not-allowed disabled:opacity-40">
              <CalendarDays className="w-4 h-4" /> Book appointment
            </button>
          </div>
        }
      />

      {bookingNotice && (
        <div
          role={bookingNotice.tone === 'error' ? 'alert' : 'status'}
          className={`flex items-start gap-2 rounded-xl border px-4 py-3 text-sm font-semibold text-t1 ${bookingNotice.tone === 'warning' ? 'border-amber-500/60 bg-[var(--amber-soft)]' : bookingNotice.tone === 'error' ? 'border-red-500/60 bg-[var(--red-soft)]' : bookingNotice.tone === 'success' ? 'border-emerald-500/60 bg-[var(--emerald-soft)]' : 'border-[var(--b2)] bg-[var(--s2)]'}`}
        >
          {bookingNotice.tone === 'warning' ? <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-v" aria-hidden="true" /> : bookingNotice.tone === 'error' ? <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-red-v" aria-hidden="true" /> : bookingNotice.tone === 'success' ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-v" aria-hidden="true" /> : <Info className="mt-0.5 h-4 w-4 shrink-0 text-t2" aria-hidden="true" />}
          <span>{bookingNotice.text}</span>
        </div>
      )}

      {showBooking && createPortal(
        <div className="fixed inset-0 z-[100] grid place-items-center p-4 overflow-y-auto" role="dialog" aria-modal="true" aria-labelledby={bookingDialogTitleId}>
          <button
            type="button"
            aria-label="Close booking dialog"
            onClick={closeBooking}
            className="fixed inset-0 bg-black/50 backdrop-blur-sm transition-opacity animate-fade-in"
          />
          <div
            ref={bookingDialogRef}
            className="relative my-auto w-full max-w-xl overflow-hidden rounded-2xl border border-[var(--b2)] bg-[var(--s1)] shadow-2xl animate-fade-up flex flex-col max-h-[92vh]"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-[var(--b1)] p-5 shrink-0">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--indigo-soft)] text-indigo">
                  <CalendarPlus className="h-5 w-5" aria-hidden="true" />
                </div>
                <div>
                  <h2 id={bookingDialogTitleId} className="text-base font-bold text-t1">Book appointment</h2>
                  <p className="mt-0.5 text-xs text-t3">Schedule a patient visit, select clinician, date, and reminders.</p>
                </div>
              </div>
              <button
                type="button"
                aria-label="Close booking dialog"
                onClick={closeBooking}
                className="rounded-lg p-1.5 text-t3 hover:bg-[var(--s2)] hover:text-t1 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--indigo)]"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4 flex-1">
              {bookingError && (
                <div role="alert" className="flex items-start gap-2.5 rounded-xl border border-red-500/40 bg-[var(--red-soft)] px-3.5 py-2.5 text-xs font-semibold text-red-v">
                  <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-red-v" aria-hidden="true" />
                  <span>{bookingError}</span>
                </div>
              )}

              <div>
                <label htmlFor="booking-patient-search" className="block text-xs font-semibold text-t2 mb-1.5">
                  Patient <span className="text-red-v">*</span>
                </label>
                <div className="space-y-2">
                  <div className="relative">
                    <Search className="absolute left-3 top-2.5 h-4 w-4 text-t3 pointer-events-none" />
                    <input
                      ref={bookingFirstInputRef}
                      id="booking-patient-search"
                      aria-label="Search patients"
                      value={patientQuery}
                      onChange={e => setPatientQuery(e.target.value)}
                      placeholder="Search patients by name, phone, or email…"
                      className="w-full pl-9 pr-3 py-2 rounded-xl border border-[var(--b1)] bg-[var(--s2)] text-xs text-t1 outline-none transition focus:border-[var(--indigo)] focus:ring-2 focus:ring-[var(--indigo)]/20 placeholder:text-t3 font-medium"
                    />
                  </div>
                  <select
                    id="booking-patient"
                    aria-label="Patient"
                    title="Patient"
                    value={booking.patientId}
                    onChange={e => {
                      const chosen = patientRecords.find(p => p.id === e.target.value) ?? null;
                      setPinnedPatient(chosen);
                      setBooking(b => ({ ...b, patientId: e.target.value, providerId: '', slotStart: '', slotEnd: '' }));
                    }}
                    className="w-full px-3 py-2 rounded-xl border border-[var(--b1)] bg-[var(--s2)] text-xs text-t1 outline-none transition focus:border-[var(--indigo)] focus:ring-2 focus:ring-[var(--indigo)]/20 font-medium"
                  >
                    <option value="">Select patient…</option>
                    {pinnedPatient && !patientRecords.some(p => p.id === pinnedPatient.id) && (
                      <option value={pinnedPatient.id}>{pinnedPatient.name}</option>
                    )}
                    {patientRecords.map(p => (
                      <option key={p.id} value={p.id}>{p.name} {p.phone ? `(${p.phone})` : ''}</option>
                    ))}
                  </select>
                  {debouncedPatientQuery.trim() && patientRecords.length === 0 && (
                    <p className="text-[11px] text-t3">No patient matches that search. Registering a new patient is on the Patients screen.</p>
                  )}
                </div>
              </div>

              <div>
                <label htmlFor="booking-service" className="block text-xs font-semibold text-t2 mb-1.5">
                  Service <span className="text-red-v">*</span>
                </label>
                {catalogGoverns ? (
                  <select
                    id="booking-service"
                    aria-label="Service"
                    title="Service"
                    value={booking.service}
                    onChange={e => setBooking(b => ({ ...b, service: e.target.value, slotStart: '', slotEnd: '' }))}
                    className="w-full px-3 py-2 rounded-xl border border-[var(--b1)] bg-[var(--s2)] text-xs text-t1 outline-none transition focus:border-[var(--indigo)] focus:ring-2 focus:ring-[var(--indigo)]/20 font-medium"
                  >
                    <option value="">Select service…</option>
                    {bookableServices.map(item => (
                      <option key={item.id} value={item.name}>{item.name} · {durationLabel(item.defaultDurationMinutes)}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    id="booking-service"
                    aria-label="Service"
                    value={booking.service}
                    onChange={e => setBooking(b => ({ ...b, service: e.target.value }))}
                    placeholder="Service (e.g. Dermatology Review, Routine Consultation)"
                    className="w-full px-3 py-2 rounded-xl border border-[var(--b1)] bg-[var(--s2)] text-xs text-t1 outline-none transition focus:border-[var(--indigo)] focus:ring-2 focus:ring-[var(--indigo)]/20 placeholder:text-t3 font-medium"
                  />
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="booking-provider" className="block text-xs font-semibold text-t2 mb-1.5">
                    Provider <span className="text-red-v">*</span>
                  </label>
                  <select
                    id="booking-provider"
                    aria-label="Provider"
                    title="Provider"
                    disabled={!booking.patientId}
                    value={booking.providerId}
                    onChange={e => setBooking(b => ({ ...b, providerId: e.target.value, slotStart: '', slotEnd: '' }))}
                    className="w-full px-3 py-2 rounded-xl border border-[var(--b1)] bg-[var(--s2)] text-xs text-t1 outline-none transition focus:border-[var(--indigo)] focus:ring-2 focus:ring-[var(--indigo)]/20 disabled:opacity-40 font-medium"
                  >
                    <option value="">{booking.patientId ? 'Select provider…' : 'Pick patient first'}</option>
                    {bookableProviders.map(p => <option key={p.id} value={p.id}>{p.name} · {p.specialty}</option>)}
                  </select>
                </div>
                <div>
                  <label htmlFor="booking-date" className="block text-xs font-semibold text-t2 mb-1.5">
                    Date <span className="text-red-v">*</span>
                  </label>
                  <input
                    id="booking-date"
                    type="date"
                    aria-label="Date"
                    value={booking.date}
                    onChange={e => setBooking(b => ({ ...b, date: e.target.value, slotStart: '', slotEnd: '' }))}
                    className="w-full px-3 py-2 rounded-xl border border-[var(--b1)] bg-[var(--s2)] text-xs text-t1 outline-none transition focus:border-[var(--indigo)] focus:ring-2 focus:ring-[var(--indigo)]/20 font-medium"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="booking-channel" className="block text-xs font-semibold text-t2 mb-1.5">
                  Booking channel
                </label>
                <select
                  id="booking-channel"
                  aria-label="Channel"
                  title="Channel"
                  value={booking.channel}
                  onChange={e => setBooking(b => ({ ...b, channel: e.target.value }))}
                  className="w-full px-3 py-2 rounded-xl border border-[var(--b1)] bg-[var(--s2)] text-xs text-t1 outline-none transition focus:border-[var(--indigo)] focus:ring-2 focus:ring-[var(--indigo)]/20 font-medium"
                >
                  {['WHATSAPP', 'SMS', 'EMAIL', 'CALL', 'VIDEO'].map(c => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>

              <fieldset>
                <legend className="text-xs font-semibold text-t1">Reminders</legend>
                <p className="mt-0.5 text-[11px] text-t3">Choose notification channel for pre-visit reminders.</p>
                <div className="mt-2 grid grid-cols-2 gap-2">
                  {REMINDER_OPTIONS.map(option => (
                    <label
                      key={option.value}
                      className={`flex min-h-[52px] cursor-pointer items-start gap-2.5 rounded-xl border p-2.5 transition ${
                        booking.reminderMode === option.value
                          ? 'border-[var(--indigo)] bg-[var(--indigo-soft)] ring-1 ring-[var(--indigo)]/30'
                          : 'border-[var(--b1)] bg-[var(--s2)] hover:bg-[var(--s3)]'
                      }`}
                    >
                      <input
                        type="radio"
                        name="booking-reminder-mode"
                        aria-label={option.label}
                        value={option.value}
                        checked={booking.reminderMode === option.value}
                        onChange={() => setBooking(current => ({ ...current, reminderMode: option.value }))}
                        className="mt-0.5 accent-[var(--indigo)]"
                      />
                      <div className="min-w-0 flex-1">
                        <span className="block text-xs font-semibold text-t1">{option.label}</span>
                        <span className="block text-[10px] leading-snug text-t3 mt-0.5">{option.description}</span>
                      </div>
                    </label>
                  ))}
                </div>
              </fieldset>

              {/* Conflict-safe slot picker (real backend availability) */}
              {booking.providerId && (
                <div className="rounded-xl border border-[var(--b1)] bg-[var(--s2)] p-3.5 space-y-2">
                  <div className="flex items-center justify-between">
                    <p className="text-[10px] font-bold uppercase tracking-wider text-t3">Available slots</p>
                    {slots.length > 0 && (
                      <span className="text-[10px] font-semibold text-indigo">{slots.length} available</span>
                    )}
                  </div>
                  {slotsLoading ? (
                    <p className="text-xs text-t3 py-1">Loading open slots…</p>
                  ) : slots.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5 max-h-36 overflow-y-auto">
                      {slots.map(s => {
                        const label = clinicTimeLabelForAppointment(s.startsAt, bookingTimezone);
                        const active = booking.slotStart === s.startsAt;
                        return (
                          <button
                            key={s.startsAt}
                            type="button"
                            onClick={() => setBooking(b => ({ ...b, slotStart: s.startsAt, slotEnd: s.endsAt }))}
                            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition ${
                              active
                                ? 'bg-[var(--indigo)] text-white shadow-sm ring-2 ring-[var(--indigo)]/30'
                                : 'bg-[var(--s1)] border border-[var(--b1)] text-t2 hover:bg-[var(--s3)] hover:text-t1'
                            }`}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="text-xs text-amber-v">{slotsError ?? 'No open slots for this provider and date.'}</p>
                  )}
                </div>
              )}

              {booking.patientId && bookableProviders.length === 0 && (
                <div role="alert" className="flex items-start gap-2.5 rounded-xl border border-amber-500/40 bg-[var(--amber-soft)] p-3 text-xs font-semibold text-amber-v">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-amber-v mt-0.5" aria-hidden="true" />
                  <span>
                    {clinicProviders.length === 0
                      ? "No provider is set up in this patient's clinic yet. Add one in Providers & availability, then set their working hours."
                      : "Every provider in this patient's clinic is deactivated or has no working hours, so no appointment can be booked here yet. Set that up in Providers & availability."}
                  </span>
                </div>
              )}
              {booking.patientId && bookableProviders.length > 0 && unbookableInClinic > 0 && (
                <p className="text-xs text-t3">
                  {unbookableInClinic} other {unbookableInClinic === 1 ? 'provider' : 'providers'} in this clinic {unbookableInClinic === 1 ? 'is' : 'are'} not on the schedule (deactivated, or no working hours set).
                </p>
              )}
            </div>

            <div className="flex items-center justify-end gap-2.5 border-t border-[var(--b1)] p-5 shrink-0 bg-[var(--s1)]">
              <button
                type="button"
                onClick={closeBooking}
                className="rounded-xl border border-[var(--b1)] px-4 py-2 text-xs font-semibold text-t2 hover:bg-[var(--s2)] transition"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={saving || !booking.patientId || !booking.providerId || !booking.slotStart || !booking.service.trim()}
                onClick={bookAppointment}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--indigo)] px-5 py-2 text-xs font-semibold text-white shadow-sm hover:opacity-90 transition disabled:opacity-40"
              >
                <CalendarPlus className="h-4 w-4" aria-hidden="true" />
                {saving ? 'Booking…' : 'Book appointment'}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      <div className="grid gap-3 grid-cols-2 sm:grid-cols-4">
        <StatCard title="Appointments" value={scheduleScopeReady ? todayAppts.length : '—'} subtitle={scheduleScopeReady ? 'Selected date and branches' : 'Clinic scope unavailable'} icon={<CalendarDays className="w-4 h-4" />} accent="blue" />
        <StatCard title="Booked or arrived" value={scheduleScopeReady ? bookedCount : '—'} subtitle={scheduleScopeReady ? "The clinic's own booking status" : 'Clinic scope unavailable'} icon={<CheckCircle2 className="w-4 h-4" />} accent="emerald" />
        <StatCard title="Risk flagged" value={scheduleScopeReady ? riskyCount : '—'} subtitle={scheduleScopeReady ? 'Stored no-show score' : 'Clinic scope unavailable'} icon={<AlertCircle className="w-4 h-4" />} accent="red" />
        <StatCard title="Recorded value" value={scheduleScopeReady ? formatCurrency(totalValue) : '—'} subtitle={scheduleScopeReady ? 'Selected appointments' : 'Clinic scope unavailable'} icon={<DollarSign className="w-4 h-4" />} accent="violet" />
      </div>

      {loadError && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[rgba(220,38,38,0.18)] bg-red-soft px-4 py-3 text-xs font-semibold text-red-v">
          <span>{branchError ? 'Clinic timezone data is unavailable, so timezone-dependent schedule results are hidden.' : `Scheduling data is unavailable. ${loadError}`}</span>
          <button type="button" onClick={retryScheduleData} className="rounded-lg border border-current px-3 py-1.5">Try again</button>
        </div>
      )}

      {/* One calendar label, evaluated inside each clinic's own timezone. */}
      <section aria-label="Schedule scope" className="glass-card overflow-hidden p-4 sm:p-5">
        <div className="relative z-[1] flex flex-col gap-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-[10px] font-bold uppercase tracking-[0.18em] text-indigo">Schedule scope</p>
              <p className="mt-1 text-sm font-bold text-t1">
                {!scheduleScopeReady ? 'Loading clinic scope' : selectedBranch === 'all' ? `All ${branchRecords.length} clinics` : branchDisplayNames.get(selectedBranch) ?? 'Selected clinic'}
                <span className="font-medium text-t3"> · {clinicDateLabel(activeDate, clinicTimezone, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}</span>
              </p>
            </div>
            <p className="max-w-md text-xs leading-5 text-t3">
              {!scheduleScopeReady
                ? 'Appointments remain hidden until clinic timezones are available.'
                : selectedBranch === 'all'
                ? `Each clinic is shown in its own local day. “Today” is anchored to ${branchDisplayNames.get(branchRecords[0]?.id) ?? 'the primary clinic'}.`
                : `Times and date boundaries use ${clinicTimezone}.`}
            </p>
          </div>
          <div className="flex items-center gap-3 flex-wrap">
            <div className="flex max-w-full items-center gap-1 overflow-x-auto rounded-xl border border-white/70 bg-white/60 p-1 shadow-sm">
              {dateOptions.map(opt => (
                <button key={opt.value} type="button" onClick={() => setSelectedDate(opt.value)} className={`whitespace-nowrap px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${activeDate === opt.value ? 'bg-[var(--indigo)] text-white' : 'text-t3 hover:text-t1'}`}>{opt.label}</button>
              ))}
              <input type="date" aria-label="Pick a date" value={activeDate} onChange={e => setSelectedDate(e.target.value || todayDate)} className={`px-2 py-1.5 rounded-lg text-xs font-semibold bg-transparent outline-none ${dateOptions.some(o => o.value === activeDate) ? 'text-t3' : 'bg-[var(--indigo)] text-white'}`} />
            </div>
            <div className="flex max-w-full items-center gap-1 overflow-x-auto rounded-xl border border-white/70 bg-white/60 p-1 shadow-sm">
              <button type="button" onClick={() => setSelectedBranch('all')} className={`whitespace-nowrap px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${selectedBranch === 'all' ? 'bg-[var(--s3)] text-t1' : 'text-t3 hover:text-t1'}`}>All branches</button>
              {branchRecords.map(b => (
                <button key={b.id} type="button" aria-label={`${branchDisplayNames.get(b.id) ?? b.name}, ${resolveTimezone(b.timezone)}`} onClick={() => setSelectedBranch(b.id)} className={`whitespace-nowrap px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${selectedBranch === b.id ? 'bg-[var(--s3)] text-t1' : 'text-t3 hover:text-t1'}`}>
                  {branchDisplayNames.get(b.id) ?? b.name}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px] min-w-0 max-w-full">
        {/* Main scheduling column */}
        <div className="space-y-4 min-w-0 max-w-full">
          <BentoCard
            title="Appointment timeline"
            subtitle={activeDate === todayDate ? "Today's schedule" : clinicDateLabel(activeDate, clinicTimezone, { month: 'short', day: 'numeric', year: 'numeric' })}
            headerRight={
              <span className="text-xs font-semibold text-t3">{scheduleScopeReady ? `${todayAppts.length} appointments · ${formatCurrency(totalValue)}` : 'Schedule unavailable'}</span>
            }
          >
            {/* The rule the red flags below are asserted against, stated as the
                value actually used — or the named failure when it could not be
                read. Never a hardcoded number presented as configured. */}
            {receivedNoShowPolicy ? (
              <p className="mb-2 text-[11px] text-t3">
                Appointments are flagged high no-show risk at a stored risk ≥ {receivedNoShowPolicy.noShowRiskHigh}.
                {' '}{receivedNoShowPolicy.source === 'tenant' ? 'Configured for this workspace.' : 'Product default — this workspace has not set its own thresholds yet.'}
              </p>
            ) : noShowPolicy.state.status === 'error' ? (
              <p role="alert" className="mb-2 text-[11px] font-semibold text-amber-v">
                The configured no-show risk threshold could not be loaded, so risk flags are hidden.
                {' '}<button type="button" onClick={noShowPolicy.reload} className="underline">Retry</button>
              </p>
            ) : null}
            {/* How many of the people on this list have told US they are
                coming, as distinct from how many the clinic has booked. Both
                numbers come from the SAME received response — `source` is only
                'live' once one has landed — so a failed or in-flight load
                renders no sentence at all rather than "0 of 0". */}
            {source === 'live' && !appointmentError && todayAppts.length > 0 && (
              <p className="mb-3 text-[11px] text-t3">
                {patientConfirmedSummary(patientConfirmedCount, todayAppts.length)}
                {patientConfirmedCount === 0 ? ' Nobody has answered a reminder yet.' : ''}
              </p>
            )}
            <div className="space-y-3">
              {!scheduleScopeReady ? (
                <div className="py-8 text-center text-sm text-t3">Appointments are unavailable until clinic timezones load.</div>
              ) : todayAppts.length === 0 ? (
                <div className="py-8 text-center text-sm text-t3">No appointments match the selected date and branch.</div>
              ) : todayAppts.map((appt) => {
                const sc = statusConfig[appt.status] ?? statusConfig['confirmed'];
                const appointmentTimezone = timezoneForBranch(appt.branchId);
                const appointmentBranchName = branchDisplayNames.get(appt.branchId) ?? 'Clinic';
                const isRisky = receivedNoShowPolicy !== null && appt.noShowRisk >= receivedNoShowPolicy.noShowRiskHigh;
                const confirmation = appt.patientConfirmation ?? null;
                const confirmationDetailId = `appt-${appt.id}-patient-confirmation`;
                const confirmingCallLogId = confirmation?.callLogId ?? null;
                return (
                  <div
                    key={appt.id}
                    data-appointment-id={appt.id}
                    className={`p-4 rounded-2xl border transition-all duration-150 hover:border-[var(--b3)] hover:shadow-sm ${
                      isRisky ? 'border-red-500/30 bg-[var(--red-soft)]/40' : 'border-[var(--b1)] bg-[var(--s2)]/40'
                    }`}
                  >
                    {/* Header: Time, Patient, Badges */}
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-[var(--b1)]/60">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="shrink-0 px-2.5 py-1.5 rounded-xl bg-[var(--s3)] border border-[var(--b1)] text-center min-w-[96px]">
                          <p className="text-xs font-bold text-t1 whitespace-nowrap">
                            {clinicTimeLabelForAppointment(appt.startsAt, appointmentTimezone, selectedBranch === 'all')}
                          </p>
                          {Number(appt.value) > 0 && (
                            <p className="text-[10px] font-semibold text-emerald-v mt-0.5">
                              {formatCurrency(Number(appt.value))}
                            </p>
                          )}
                        </div>

                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <p className="text-sm font-bold text-t1 truncate">{appt.patientName}</p>
                            <span className="text-[10px] font-medium px-2 py-0.5 rounded-full uppercase tracking-wider bg-[var(--s3)] text-t3 border border-[var(--b1)] shrink-0">
                              {appt.channel}
                            </span>
                          </div>
                          <p className="text-xs text-t3 mt-0.5 truncate">
                            <span className="font-medium text-t2">{appt.service || 'General Consultation'}</span>
                            <span className="mx-1.5 text-t3/60">·</span>
                            <span>{appt.doctorName || 'Assigned Provider'}</span>
                            {selectedBranch === 'all' && (
                              <>
                                <span className="mx-1.5 text-t3/60">·</span>
                                <span className="text-t3">{appointmentBranchName}</span>
                              </>
                            )}
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0 flex-wrap">
                        {isRisky && <RiskBadge level="high" label={`${appt.noShowRisk}% risk`} size="sm" />}
                        {confirmation && (
                          <span
                            title={PATIENT_CONFIRMED_EXPLANATION}
                            className="inline-flex items-center gap-1 text-[10px] font-bold px-2.5 py-1 rounded-full bg-[var(--emerald-soft)] text-emerald-v border border-emerald-500/20"
                          >
                            <UserCheck className="w-3 h-3" aria-hidden="true" /> {PATIENT_CONFIRMED_BADGE}
                          </span>
                        )}
                        <span className={`inline-flex items-center gap-1.5 text-[10px] font-bold px-2.5 py-1 rounded-full ${sc.bg} ${sc.text} border border-current/20`}>
                          <span className={`w-1.5 h-1.5 rounded-full ${sc.dot}`} />
                          {sc.label}
                        </span>
                      </div>
                    </div>

                    {/* Confirmation Call Link */}
                    {confirmation && (
                      <p className="mt-2.5 flex flex-wrap items-center gap-2 text-xs text-emerald-v">
                        <span id={confirmationDetailId}>{patientConfirmationDetail(confirmation, appointmentTimezone)}</span>
                        {confirmingCallLogId && canOpenConfirmingCall && (
                          <button
                            type="button"
                            aria-describedby={confirmationDetailId}
                            onClick={() => navigate(`/receptionist-studio?tab=activity&callId=${encodeURIComponent(confirmingCallLogId)}`)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--b1)] bg-[var(--s2)] px-2.5 py-1 text-xs font-semibold text-t2 hover:bg-[var(--s3)] transition-colors"
                          >
                            <PhoneCall className="w-3 h-3" aria-hidden="true" /> Open the call
                          </button>
                        )}
                      </p>
                    )}

                    {/* Reminder Control */}
                    <div className="mt-2">
                      <AppointmentReminderControl
                        appointmentId={appt.id}
                        appointmentVersion={appt.version}
                        canEdit={canWriteAppointments}
                        eligible={['confirmed', 'risky'].includes(appt.status) && new Date(appt.startsAt).getTime() > Date.now()}
                      />
                    </div>

                    {/* Action Buttons */}
                    {(() => {
                      const act = availableActions(appt.status);
                      const busy = rowBusy === appt.id;
                      return (
                        <>
                          <div className="flex items-center gap-2 mt-3 pt-2.5 border-t border-[var(--b1)]/40 flex-wrap">
                            {act.checkIn && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void setLifecycle(appt.id, 'ARRIVED', 'Checked in.')}
                                className="inline-flex items-center gap-1.5 text-xs font-semibold text-blue-v bg-[var(--blue-soft)] hover:bg-blue-500/20 px-3 py-1.5 rounded-xl transition-all disabled:opacity-40"
                              >
                                <LogIn className="w-3 h-3" /> Check-in
                              </button>
                            )}
                            {act.complete && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void setLifecycle(appt.id, 'COMPLETED', 'Marked completed.')}
                                className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-v bg-[var(--emerald-soft)] hover:bg-emerald-500/20 px-3 py-1.5 rounded-xl transition-all disabled:opacity-40"
                              >
                                <CheckCheck className="w-3 h-3" /> Complete
                              </button>
                            )}
                            {act.noShow && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void setLifecycle(appt.id, 'NO_SHOW', 'Marked no-show.')}
                                className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-v bg-[var(--amber-soft)] hover:bg-amber-500/20 px-3 py-1.5 rounded-xl transition-all disabled:opacity-40"
                              >
                                <UserX className="w-3 h-3" /> No-show
                              </button>
                            )}
                            {act.reschedule && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  setRescheduleFor(prev => (prev === appt.id ? null : appt.id));
                                  setRescheduleForm({
                                    date: todayInZone(appointmentTimezone, new Date(appt.startsAt)),
                                    time: clinicTimeInput(appt.startsAt, appointmentTimezone),
                                  });
                                }}
                                className="inline-flex items-center gap-1.5 text-xs font-semibold text-t2 bg-[var(--s2)] border border-[var(--b1)] hover:bg-[var(--s3)] px-3 py-1.5 rounded-xl transition-all disabled:opacity-40"
                              >
                                <CalendarClock className="w-3 h-3" /> {rescheduleFor === appt.id ? 'Close' : 'Reschedule'}
                              </button>
                            )}
                            {act.cancel && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void cancelAppointment(appt.id)}
                                className="inline-flex items-center gap-1.5 text-xs font-semibold text-red-v bg-[var(--red-soft)] hover:bg-red-500/20 px-3 py-1.5 rounded-xl transition-all disabled:opacity-40"
                              >
                                <XCircle className="w-3 h-3" /> Cancel
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={intakeBusy === appt.id}
                              onClick={() => void createAndCopyIntake(appt)}
                              className="inline-flex items-center gap-1.5 text-xs font-semibold text-violet-v bg-[var(--violet-soft)] hover:bg-violet-500/20 px-3 py-1.5 rounded-xl transition-all disabled:opacity-40"
                            >
                              <Zap className="w-3 h-3" /> {intakeBusy === appt.id ? 'Creating…' : 'Create & copy intake link'}
                            </button>
                            {!isFrontDesk && (
                              <button
                                type="button"
                                onClick={() => setPaymentApptId(prev => (prev === appt.id ? null : appt.id))}
                                className="inline-flex items-center gap-1.5 text-xs font-semibold text-t2 bg-[var(--s2)] border border-[var(--b1)] hover:bg-[var(--s3)] px-3 py-1.5 rounded-xl transition-all"
                              >
                                <CreditCard className="w-3 h-3" /> {paymentApptId === appt.id ? 'Hide deposit' : 'Deposit'}
                              </button>
                            )}
                          </div>
                          {rowNotice?.id === appt.id && (
                            <p role={rowNotice.kind === 'error' ? 'alert' : 'status'} className={`mt-2 rounded-lg px-2.5 py-1 text-xs font-semibold ${rowNotice.kind === 'ok' ? 'bg-[var(--emerald-soft)] text-emerald-v' : 'bg-[var(--red-soft)] text-red-v'}`}>{rowNotice.text}</p>
                          )}
                          {rescheduleFor === appt.id && (
                            <div className="mt-3 p-3 rounded-xl bg-[var(--s3)] border border-[var(--b1)] flex items-center gap-2 flex-wrap">
                              <input type="date" aria-label="New date" value={rescheduleForm.date ?? todayDate} onChange={e => setRescheduleForm(f => ({ ...f, date: e.target.value }))} className="px-2.5 py-1.5 rounded-lg border border-[var(--b1)] bg-[var(--s1)] text-xs text-t1 outline-none focus:border-[var(--b3)]" />
                              <input type="time" aria-label="New time" value={rescheduleForm.time} onChange={e => setRescheduleForm(f => ({ ...f, time: e.target.value }))} className="px-2.5 py-1.5 rounded-lg border border-[var(--b1)] bg-[var(--s1)] text-xs text-t1 outline-none focus:border-[var(--b3)]" />
                              <button type="button" disabled={busy} onClick={() => void submitReschedule(appt.id)} className="px-3 py-1.5 rounded-lg bg-[var(--indigo)] text-white text-xs font-semibold hover:opacity-90 disabled:opacity-40">{busy ? 'Saving…' : 'Confirm'}</button>
                            </div>
                          )}
                        </>
                      );
                    })()}
                    {!isFrontDesk && paymentApptId === appt.id && (
                      <div className="mt-3 space-y-3">
                        <InsuranceIntakeCard appointmentId={appt.id} />
                        <AppointmentPaymentCard appointmentId={appt.id} />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </BentoCard>

          <BentoCard
            title="Insurance Verification Queue"
            subtitle="Point-in-time eligibility responses; provider mode is shown exactly as recorded"
            headerRight={
              <div className="flex items-center gap-2">
                {visibleInsuranceQueue.length > 0 && (
                  <span className="badge badge-blue text-[11px]">{visibleInsuranceQueue.length} {visibleInsuranceQueue.length === 1 ? 'record' : 'records'}</span>
                )}
                <span className="text-xs font-semibold text-t3">{queueMode}</span>
              </div>
            }
          >
            {queueError && <p role="alert" className="mb-3 rounded-lg bg-[var(--red-soft)] px-3 py-2 text-xs font-semibold text-red-v">{queueError}</p>}
            {scheduleScopeReady && queueTruncated && <p role="alert" className="mb-3 rounded-lg bg-[var(--amber-soft)] px-3 py-2 text-xs font-semibold text-amber-v">The first 100 verification rows are shown. Select one clinic to narrow this queue before acting.</p>}
            {scheduleScopeReady && queueLoading ? (
              <div className="py-8 text-center text-sm text-t3">Loading verification queue…</div>
            ) : !scheduleScopeReady ? (
              <div className="py-8 text-center text-sm text-t3">Insurance appointments are unavailable until clinic timezones load.</div>
            ) : visibleInsuranceQueue.length === 0 ? (
              <div className="py-8 text-center text-sm text-t3">No appointments found for this clinic scope.</div>
            ) : (
              <div className="overflow-x-auto rounded-2xl border border-[var(--b1)] max-w-full w-full">
                <table className="w-full min-w-[780px] text-sm">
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
                    {visibleInsuranceQueue.map(row => {
                      const active = row.eligibilityStatus === 'Active';
                      return (
                        <tr key={row.id} className="border-t border-[var(--b1)]">
                          <td className="px-4 py-3">
                            <p className="font-semibold text-t1">{row.patientName}</p>
                            <p className="text-[11px] text-t3">{row.branchName}</p>
                          </td>
                          <td className="px-4 py-3">
                            <p className="font-semibold text-t1">{clinicTimeLabelForAppointment(row.appointmentTime, timezoneForBranch(row.branchId), selectedBranch === 'all')}</p>
                            <p className="text-[11px] text-t3">{row.serviceType}</p>
                          </td>
                          <td className="px-4 py-3 text-t2">{row.payerName}</td>
                          <td className="px-4 py-3 text-t2">{row.memberId}</td>
                          <td className="px-4 py-3">
                            <span className={`badge ${active ? 'badge-emerald' : 'badge-amber'}`}>{active ? 'Eligibility active' : row.eligibilityStatus}</span>
                            <p className="mt-1 text-[11px] text-t3">{row.coverageStatus}</p>
                          </td>
                          <td className="px-4 py-3 text-t2">{active ? formatCurrency(row.copay) : '—'}</td>
                          <td className="px-4 py-3 text-t2">{active ? formatCurrency(row.deductibleRemaining) : '—'}</td>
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
                              {queueBusy === row.id ? 'Requesting…' : row.eligibilityStatus === 'Active' ? 'Request updated response' : 'Request eligibility response'}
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
        </div>

        {/* Right sidebar */}
        <div className="space-y-4 min-w-0">
          {/* Provider records + working hours — what every booking resolves against */}
          <ProviderSetupPanel
            user={user}
            providers={providerRecords}
            loading={providersLoading}
            error={providerError}
            branches={branchRecords}
            onProvidersChanged={reloadProviders}
          />

          {/* What the clinic offers. Empty here means free-text bookings. */}
          <ServiceCatalogPanel user={user} onCatalogChanged={reloadServices} />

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
                      {!doc.active && <span className="badge badge-red shrink-0">Off schedule</span>}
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
