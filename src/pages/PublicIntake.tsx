import { useEffect, useState } from 'react';
import { useParams } from 'react-router';
import { ShieldCheck, Loader2, CheckCircle2, AlertCircle } from 'lucide-react';
import { ApiError } from '../lib/api';
import { intakeApi, SECTION_LABEL, type PublicIntakeSection, type PublicIntakeView } from '../lib/intake';

type FieldErrors = Record<string, string>;

function intakeFieldErrors(error: unknown): FieldErrors {
  if (!(error instanceof ApiError) || !Array.isArray(error.details?.fieldErrors)) return {};
  return Object.fromEntries(error.details.fieldErrors.flatMap(issue => {
    if (!issue || typeof issue !== 'object') return [];
    const field = 'field' in issue && typeof issue.field === 'string' ? issue.field : '';
    const message = 'message' in issue && typeof issue.message === 'string' ? issue.message : '';
    return field && message ? [[field, message]] : [];
  }));
}

function initialSectionData(section: PublicIntakeSection): Record<string, unknown> {
  const saved = section.data && typeof section.data === 'object' ? section.data : {};
  if (section.sectionType === 'communication_consent') {
    return { sms: false, email: false, voice: false, acknowledged: false, ...saved };
  }
  if (section.sectionType === 'insurance_card' || section.sectionType === 'photo_id') {
    return { hasFront: false, hasBack: false, ...saved };
  }
  return { ...saved };
}

function sectionPayload(sectionType: string, form: Record<string, unknown>, acknowledgementId?: string): Record<string, unknown> {
  const nonBlank = (key: string) => typeof form[key] === 'string' && String(form[key]).trim() ? { [key]: form[key] } : {};
  switch (sectionType) {
    case 'demographics': return { firstName: form.firstName, lastName: form.lastName, ...nonBlank('email'), ...nonBlank('phone') };
    case 'communication_consent': return { sms: form.sms === true, email: form.email === true, voice: form.voice === true, acknowledged: form.acknowledged === true };
    case 'insurance': return { ...nonBlank('payerName'), ...nonBlank('planName'), memberId: form.memberId, ...nonBlank('groupNumber') };
    case 'insurance_card':
    case 'photo_id': return { hasFront: form.hasFront === true, hasBack: form.hasBack === true, ...nonBlank('fileName') };
    case 'payment_policy':
    case 'estimate_acknowledgement':
    case 'consent_forms': return { accepted: form.accepted === true, acknowledgementId };
    default: return { accepted: form.accepted === true };
  }
}

// Patient-facing intake page reached via a hashed, expiring token. It renders
// only the patient-safe response contract and never stores the token or form
// values in browser storage.
export default function PublicIntake() {
  const { token = '' } = useParams();
  const [view, setView] = useState<PublicIntakeView | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const v = await intakeApi.publicGet(token);
        if (active) setView(v);
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : 'This intake link is invalid or has expired.');
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [token]);

  async function saveSection(sectionType: string, data: Record<string, unknown>) {
    const v = await intakeApi.publicSubmitSection(token, sectionType, data);
    setView(v);
    setNotice(`${SECTION_LABEL[sectionType] ?? 'Section'} saved.`);
  }

  async function finish() {
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const r = await intakeApi.publicSubmit(token);
      setNotice(r.message);
      // Drop all saved form data from anonymous-token memory once the packet
      // becomes final; a subsequent GET also returns only this minimal shape.
      setView({ status: r.status, editable: false, finalMessage: r.message });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not submit this intake.');
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) return <CenterCard><div role="status" aria-live="polite" className="flex items-center gap-2 text-sm text-t2"><Loader2 aria-hidden="true" className="w-6 h-6 animate-spin text-indigo" /> Loading secure intake…</div></CenterCard>;
  if (error && !view) return <CenterCard><div className="text-center" role="alert"><AlertCircle aria-hidden="true" className="w-8 h-8 text-red-v mx-auto mb-2" /><p className="text-sm text-t2">{error}</p></div></CenterCard>;
  if (!view) return null;

  const readiness = view.readinessScore ?? 0;
  const sections = view.sections ?? [];
  const readyToSubmit = readiness === 100;
  const final = !view.editable;
  const incompleteRequired = sections.filter(section => section.required && !['completed', 'waived'].includes(section.status));

  return (
    <div className="min-h-screen bg-[var(--s1)] py-10 px-4">
      <main className="max-w-xl mx-auto space-y-5">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo grid place-items-center"><ShieldCheck aria-hidden="true" className="w-5 h-5 text-white" /></div>
          <div>
            <h1 className="text-lg font-bold text-t1">{view.clinicName ?? 'Secure intake'}</h1>
            <p className="text-xs text-t3">Pre-visit intake{view.appointment ? ` · ${view.appointment.service} on ${new Date(view.appointment.startsAt).toLocaleDateString()}` : ''}</p>
          </div>
        </div>

        {final && (
          <div className="cc-card p-4 flex items-start gap-3" role="status" aria-live="polite">
            <CheckCircle2 aria-hidden="true" className="w-5 h-5 text-emerald-v shrink-0" />
            <div><p className="text-sm font-semibold text-t1">Intake {view.status.replaceAll('_', ' ')}</p><p className="mt-1 text-xs text-t3">{view.finalMessage ?? 'This intake is read-only.'}</p></div>
          </div>
        )}

        {!final && <div className="cc-card p-4">
          <div className="flex items-center justify-between text-xs text-t3 mb-2"><span id="intake-progress-label">Readiness</span><span className="font-semibold text-t2">{readiness}%</span></div>
          <div role="progressbar" aria-labelledby="intake-progress-label" aria-valuemin={0} aria-valuemax={100} aria-valuenow={readiness} className="h-2 rounded-full bg-[var(--s3)] overflow-hidden"><div className="h-full bg-emerald-v" style={{ width: `${readiness}%` }} /></div>
        </div>}

        {sections.map(s => (
          <SectionCard key={s.sectionType} section={s} storage={Boolean(view.objectStorageEnabled)} editable={view.editable} onSave={saveSection} />
        ))}

        <div aria-live="polite" aria-atomic="true" className="min-h-5 text-center text-xs text-emerald-v">{notice}</div>
        {error && <p role="alert" className="text-center text-xs text-red-v">{error}</p>}
        {!final && (
          <button type="button" disabled={!readyToSubmit || submitting} aria-describedby={!readyToSubmit ? 'submit-guidance' : undefined} onClick={() => void finish()} className="w-full rounded-xl bg-indigo px-4 py-3 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-40">
            {submitting ? 'Submitting securely…' : readyToSubmit ? 'Submit to clinic' : 'Complete required sections to submit'}
          </button>
        )}
        {!final && !readyToSubmit && <p id="submit-guidance" className="text-center text-[11px] text-t3">Complete every required section planned by the clinic{incompleteRequired.length ? `: ${incompleteRequired.map(section => SECTION_LABEL[section.sectionType] ?? section.sectionType).join(', ')}` : ''}.</p>}
        <p className="text-center text-[10px] text-t3">Your information is sent securely to the clinic for review. This is not a medical or emergency service.</p>
      </main>
    </div>
  );
}

function CenterCard({ children }: { children: React.ReactNode }) {
  return <div className="min-h-screen grid place-items-center bg-[var(--s1)] p-4"><div className="cc-card p-8">{children}</div></div>;
}

function SectionCard({ section, storage, editable, onSave }: {
  section: PublicIntakeSection; storage: boolean; editable: boolean;
  onSave: (t: string, d: Record<string, unknown>) => Promise<void>;
}) {
  const [form, setForm] = useState<Record<string, unknown>>(() => initialSectionData(section));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const saved = section.status === 'completed';
  const prefix = `intake-${section.sectionType}`;

  const set = (key: string, value: unknown) => {
    setForm(previous => ({ ...previous, [key]: value }));
    setFieldErrors(previous => {
      if (!(key in previous)) return previous;
      const next = { ...previous }; delete next[key]; return next;
    });
  };
  const errorId = (key: string) => fieldErrors[key] ? `${prefix}-${key}-error` : undefined;

  async function save() {
    setBusy(true); setErr(null); setFieldErrors({});
    const data = sectionPayload(section.sectionType, form, section.acknowledgement?.id);
    try { await onSave(section.sectionType, data); }
    catch (e) {
      const next = intakeFieldErrors(e);
      setFieldErrors(next);
      setErr(Object.keys(next).length ? 'Please correct the highlighted fields.' : e instanceof Error ? e.message : 'Could not save this section.');
    } finally { setBusy(false); }
  }

  const input = 'w-full rounded-lg border border-[var(--b1)] bg-[var(--s3)] px-3 py-2 text-sm text-t1 outline-none focus:border-indigo disabled:opacity-75';
  const textValue = (key: string) => typeof form[key] === 'string' ? form[key] as string : '';
  const textField = (key: string, label: string, type = 'text', autoComplete?: string) => (
    <label className="block space-y-1">
      <span className="text-xs font-semibold text-t2">{label}</span>
      <input id={`${prefix}-${key}`} className={input} type={type} autoComplete={autoComplete} value={textValue(key)} disabled={!editable || busy} aria-invalid={Boolean(fieldErrors[key])} aria-describedby={errorId(key)} onChange={e => set(key, e.target.value)} />
      {fieldErrors[key] && <span id={errorId(key)} className="block text-[11px] text-red-v">{fieldErrors[key]}</span>}
    </label>
  );
  const checkbox = (key: string, label: React.ReactNode) => (
    <div>
      <label className="flex items-start gap-2 text-sm text-t2"><input id={`${prefix}-${key}`} type="checkbox" className="mt-1" checked={form[key] === true} disabled={!editable || busy} aria-invalid={Boolean(fieldErrors[key])} aria-describedby={errorId(key)} onChange={e => set(key, e.target.checked)} /> <span>{label}</span></label>
      {fieldErrors[key] && <p id={errorId(key)} className="ml-6 text-[11px] text-red-v">{fieldErrors[key]}</p>}
    </div>
  );

  return (
    <section className="cc-card p-4 space-y-3" aria-labelledby={`${prefix}-heading`}>
      <div className="flex items-center justify-between">
        <h2 id={`${prefix}-heading`} className="text-sm font-bold text-t1">{SECTION_LABEL[section.sectionType] ?? section.sectionType}</h2>
        {saved && <span className="badge badge-emerald inline-flex items-center gap-1"><CheckCircle2 aria-hidden="true" className="w-3 h-3" /> Saved</span>}
        {section.status === 'waived' && <span className="badge badge-blue">Handled by clinic</span>}
      </div>
      <p className="text-xs text-t3">{section.acknowledgement?.text ?? section.prompt}</p>
      {section.configurationError && <p role="alert" className="rounded-lg bg-amber-50/10 px-3 py-2 text-xs text-amber-v">{section.configurationError}</p>}
      {!section.configurationError && <div className="space-y-2">
        {section.sectionType === 'demographics' && <div className="grid sm:grid-cols-2 gap-2">{textField('firstName', 'First name', 'text', 'given-name')}{textField('lastName', 'Last name', 'text', 'family-name')}{textField('email', 'Email', 'email', 'email')}{textField('phone', 'Phone', 'tel', 'tel')}</div>}
        {section.sectionType === 'communication_consent' && <div className="space-y-1.5">{checkbox('sms', 'Allow SMS reminders')}{checkbox('email', 'Allow email updates')}{checkbox('voice', 'Allow voice calls')}{checkbox('acknowledged', 'I reviewed all three choices, including channels I did not select.')}</div>}
        {section.sectionType === 'insurance' && <div className="grid sm:grid-cols-2 gap-2">{textField('payerName', 'Payer name')}{textField('planName', 'Plan name')}{textField('memberId', 'Member ID')}{textField('groupNumber', 'Group number (optional)')}</div>}
        {(section.sectionType === 'insurance_card' || section.sectionType === 'photo_id') && (
          <div className="rounded-lg border border-dashed border-[var(--b2)] p-3 space-y-2 text-xs text-t3">
            <p>{storage ? 'Secure upload metadata is enabled.' : 'No image is uploaded or stored. Confirm only the sides you actually have ready for clinic collection.'}</p>
            {checkbox('hasFront', `${section.sectionType === 'photo_id' ? 'Photo ID' : 'Insurance card'} front is ready`)}
            {checkbox('hasBack', `${section.sectionType === 'photo_id' ? 'Photo ID' : 'Insurance card'} back is ready`)}
            {textField('fileName', 'Reference / document type (optional)')}
          </div>
        )}
        {section.sectionType === 'estimate_acknowledgement' && checkbox('accepted', <>I understand the amount shown is an <strong>estimate</strong>, not a guarantee, and may change based on my insurance.</>)}
        {section.sectionType === 'payment_policy' && checkbox('accepted', 'I have read and accept the clinic payment / deposit policy.')}
        {(section.sectionType === 'pre_visit_checklist' || section.sectionType === 'consent_forms' || section.sectionType === 'custom') && checkbox('accepted', 'I confirm this section.')}
      </div>}
      {err && <p role="alert" aria-live="assertive" className="text-[11px] text-red-v">{err}</p>}
      {editable && !section.configurationError && <button type="button" disabled={busy} onClick={() => void save()} className="rounded-lg bg-indigo px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50">{busy ? 'Saving securely…' : saved ? 'Save changes' : 'Save section'}</button>}
    </section>
  );
}
