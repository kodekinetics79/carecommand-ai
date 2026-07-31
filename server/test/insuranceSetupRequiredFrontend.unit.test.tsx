// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../src/lib/api';

const getIntake = vi.hoisted(() => vi.fn());
const runEligibilityCheck = vi.hoisted(() => vi.fn());
const runDenialPrevention = vi.hoisted(() => vi.fn());

vi.mock('../../src/lib/insurance', () => ({
  insuranceApi: { getIntake, runEligibilityCheck, runDenialPrevention },
  RISK_META: { NONE: { label: 'No insurance risk', badge: 'badge-emerald' } },
  ELIGIBILITY_STATUS_META: { not_checked: { label: 'Not checked', badge: 'badge-blue' } },
  REASON_LABEL: {},
}));
vi.mock('../../src/lib/revenueProtection', () => ({
  ELIGIBILITY_SERVICE_TYPE_OPTIONS: [{ code: '30', label: 'Health benefit plan coverage' }],
}));

import InsuranceIntakeCard from '../../src/components/insurance/InsuranceIntakeCard';

const intake = {
  appointmentId: 'appointment-1', patientId: 'patient-1', eligibilityVerificationId: null,
  priorAuthorizationId: null, patientResponsibilityEstimateId: null, insuranceProfileId: 'policy-1',
  eligibilityStatus: 'not_checked', priorAuthStatus: 'not_required', estimatedPatientResponsibility: null,
  denialRiskScore: 25, denialRiskLevel: 'NONE', reasons: [], recommendedActions: [],
  staffReviewRequired: false, setupRequired: false, allowedActions: ['run_eligibility_check'],
  deepLinkTarget: 'appointment/appointment-1',
};

beforeEach(() => {
  getIntake.mockReset().mockResolvedValue(intake);
  runEligibilityCheck.mockReset();
  runDenialPrevention.mockReset();
});
afterEach(cleanup);

describe('insurance setup-required UI interaction', () => {
  it('shows setup guidance and performs no success refresh when the 409 is thrown', async () => {
    runEligibilityCheck.mockRejectedValue(new ApiError(409, 'Configure Stedi before running real checks.', 'setup_required', {
      status: 'setup_required', provider: 'stedi', missing: ['STEDI_API_KEY'],
    }));
    render(<InsuranceIntakeCard appointmentId="appointment-1" />);

    fireEvent.click(await screen.findByRole('button', { name: 'Run eligibility check' }));

    expect(await screen.findByText('Configure stedi (STEDI_API_KEY) before running a real eligibility check.')).toBeTruthy();
    await waitFor(() => expect(runEligibilityCheck).toHaveBeenCalledTimes(1));
    expect(getIntake).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Eligibility check completed.')).toBeNull();
  });
});
