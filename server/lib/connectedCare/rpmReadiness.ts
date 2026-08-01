// RPM evidence-completeness rules. This is not reimbursement, coverage, coding,
// or claim-submission logic. Thresholds are configurable product evidence gates;
// a human provider review does not establish payer eligibility.

export const RPM_MIN_READING_DAYS = 16;
export const RPM_MIN_REVIEW_MINUTES = 20;

export type ReadinessStatus = 'READY' | 'NEEDS_REVIEW' | 'MISSING_REQUIREMENTS';

export interface ReadinessInput {
  consentGranted: boolean;
  enrollmentActive: boolean;
  readingDays: number;
  reviewMinutes: number;
  communicationFlag: boolean;
  providerSignoff: boolean;
}

export interface ReadinessResult {
  status: ReadinessStatus;
  missing: string[];
  requirements: { key: string; label: string; met: boolean }[];
}

export function computeRpmReadiness(i: ReadinessInput): ReadinessResult {
  const requirements = [
    { key: 'consent', label: 'Active RPM consent', met: i.consentGranted },
    { key: 'enrollment', label: 'Active enrollment', met: i.enrollmentActive },
    { key: 'reading_days', label: `${RPM_MIN_READING_DAYS} automated device-transmission days`, met: i.readingDays >= RPM_MIN_READING_DAYS },
    { key: 'review_minutes', label: `${RPM_MIN_REVIEW_MINUTES} clinical review minutes`, met: i.reviewMinutes >= RPM_MIN_REVIEW_MINUTES },
    { key: 'communication', label: 'Patient communication this period', met: i.communicationFlag },
  ];
  const missing = requirements.filter(r => !r.met).map(r => r.label);

  // Required evidence is incomplete.
  if (missing.length > 0) {
    return { status: 'MISSING_REQUIREMENTS', missing, requirements };
  }
  // Evidence is complete but has not been reviewed by an authorized provider.
  if (!i.providerSignoff) {
    return { status: 'NEEDS_REVIEW', missing: ['Provider signoff'], requirements };
  }
  return { status: 'READY', missing: [], requirements };
}
