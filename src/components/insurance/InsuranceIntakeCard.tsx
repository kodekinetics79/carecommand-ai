import { useEffect, useState } from 'react';
import { ShieldCheck, AlertCircle, Loader2, RefreshCw, FileWarning } from 'lucide-react';
import {
  insuranceApi, RISK_META, ELIGIBILITY_STATUS_META, REASON_LABEL,
  type DenialRiskAssessment,
} from '../../lib/insurance';
import { ELIGIBILITY_SERVICE_TYPE_OPTIONS } from '../../lib/revenueProtection';
import { setupRequiredGuidance } from '../../lib/api';

// Pre-visit insurance / denial-risk card for an appointment. Truthful states
// only: setup_required, not_checked, eligible, ineligible, needs_review, prior-
// auth, denial risk. No fake eligible / payer approval shown.
export default function InsuranceIntakeCard({ appointmentId }: { appointmentId: string }) {
  const [data, setData] = useState<DenialRiskAssessment | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [serviceTypeCode, setServiceTypeCode] = useState('30');

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const v = await insuranceApi.getIntake(appointmentId);
        if (active) setData(v);
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : 'Failed to load insurance intake');
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [appointmentId]);

  async function runCheck() {
    setBusy(true); setError(null); setNotice(null);
    try {
      const res = await insuranceApi.runEligibilityCheck({ appointmentId, serviceTypeCode });
      if (res.status === 'setup_required' || res.setupRequired) {
        setNotice(`Eligibility provider not configured (${res.provider ?? 'provider'}). Set it up to run real checks.`);
      } else {
        setNotice('Eligibility check completed.');
        setData(await insuranceApi.getIntake(appointmentId));
      }
    } catch (e) {
      const setupGuidance = setupRequiredGuidance(e);
      if (setupGuidance) setNotice(setupGuidance);
      else setError(e instanceof Error ? e.message : 'Eligibility check failed');
    } finally {
      setBusy(false);
    }
  }

  async function flagForReview() {
    setBusy(true); setError(null); setNotice(null);
    try {
      await insuranceApi.runDenialPrevention(appointmentId);
      setNotice('Flagged for billing review — task and alert created.');
      setData(await insuranceApi.getIntake(appointmentId));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to flag for review');
    } finally {
      setBusy(false);
    }
  }

  if (loading) return <div className="rounded-xl border border-[var(--b1)] p-3 text-xs text-t3"><Loader2 className="inline w-4 h-4 animate-spin" /> Loading insurance status…</div>;
  if (error && !data) return <div className="rounded-xl border border-[var(--b1)] p-3 text-xs text-red-v">{error}</div>;
  if (!data) return null;

  const risk = RISK_META[data.denialRiskLevel];
  const elig = ELIGIBILITY_STATUS_META[data.eligibilityStatus] ?? { label: data.eligibilityStatus, badge: 'badge-blue' };

  return (
    <div className="rounded-xl border border-[var(--b1)] bg-[var(--s2)] p-3 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-indigo" />
          <span className="text-xs font-bold text-t1">Insurance &amp; Denial Risk</span>
        </div>
        <span className={`badge ${risk.badge}`}>{risk.label}{data.denialRiskLevel !== 'NONE' ? ` · ${data.denialRiskScore}` : ''}</span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        <span className={`badge ${elig.badge}`}>{elig.label}</span>
        {data.priorAuthStatus !== 'not_required' && <span className="badge badge-violet">PA: {data.priorAuthStatus.replace('_', ' ')}</span>}
        {data.estimatedPatientResponsibility != null && <span className="text-t2">Est. responsibility ${data.estimatedPatientResponsibility.toFixed(2)}</span>}
        {data.staffReviewRequired && <span className="text-red-v font-semibold inline-flex items-center gap-1"><FileWarning className="w-3 h-3" /> Staff review</span>}
      </div>

      {data.setupRequired && (
        <div className="flex items-center gap-2 rounded-lg border border-amber-v/40 bg-amber-v/5 px-2.5 py-1.5 text-[11px] text-amber-v">
          <AlertCircle className="w-3.5 h-3.5" /> Eligibility provider not configured — checks return setup-required, never a fake eligible result.
        </div>
      )}
      {data.reasons.length > 0 && (
        <ul className="space-y-0.5">
          {data.reasons.map(r => <li key={r} className="text-[11px] text-t3">• {REASON_LABEL[r] ?? r}</li>)}
        </ul>
      )}
      {notice && <p className="text-[11px] text-t2">{notice}</p>}
      {error && <p className="text-[11px] text-red-v">{error}</p>}

      <div className="flex flex-wrap items-center gap-2">
        {data.allowedActions.includes('run_eligibility_check') && (
          <>
            <select aria-label="Eligibility service type" value={serviceTypeCode} onChange={event => setServiceTypeCode(event.target.value)} className="rounded-lg border border-[var(--b1)] bg-[var(--s1)] px-2.5 py-1.5 text-[11px] text-t1">
              {ELIGIBILITY_SERVICE_TYPE_OPTIONS.map(option => <option key={option.code} value={option.code}>{option.code} — {option.label}</option>)}
            </select>
            <button type="button" disabled={busy} onClick={runCheck} className="inline-flex items-center gap-1.5 rounded-lg bg-indigo px-2.5 py-1.5 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-50">
              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />} Run eligibility check
            </button>
          </>
        )}
        {data.allowedActions.includes('flag_for_billing_review') && (
          <button type="button" disabled={busy} onClick={flagForReview} className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--b1)] px-2.5 py-1.5 text-[11px] font-semibold text-t2 hover:bg-[var(--s3)] disabled:opacity-50">
            <FileWarning className="w-3.5 h-3.5" /> Flag for billing review
          </button>
        )}
      </div>
    </div>
  );
}
