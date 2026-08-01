// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

const intakeMocks = vi.hoisted(() => ({
  publicGet: vi.fn(), publicSubmitSection: vi.fn(), publicSubmit: vi.fn(),
  queue: vi.fn(), listPackets: vi.fn(), getPacket: vi.fn(), createPacket: vi.fn(),
  review: vi.fn(), reopen: vi.fn(), resend: vi.fn(),
}));
const apiRequestMock = vi.hoisted(() => vi.fn());
const portalMocks = vi.hoisted(() => ({
  intake: vi.fn(), intakePacket: vi.fn(), submitIntakeSection: vi.fn(), submitIntakePacket: vi.fn(),
}));

vi.mock('../../src/lib/intake', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/lib/intake')>();
  return { ...actual, intakeApi: intakeMocks };
});
vi.mock('../../src/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, apiRequest: apiRequestMock };
});
vi.mock('../../src/lib/portalClient', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/lib/portalClient')>();
  return { ...actual, portalClient: { ...actual.portalClient, ...portalMocks } };
});

import PublicIntake from '../../src/pages/PublicIntake';
import IntakeQueue from '../../src/pages/IntakeQueue';
import { ClientIntake } from '../../src/pages/client/ClientSections';
import { ApiError } from '../../src/lib/api';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const publicView = {
  clinicName: 'Pilot Clinic', status: 'in_progress', expiresAt: '2026-08-07T00:00:00.000Z', readinessScore: 67,
  appointment: null, objectStorageEnabled: false, editable: true, finalMessage: null,
  sections: [
    { sectionType: 'demographics', status: 'completed', prompt: 'Confirm details', acknowledgement: null, data: { firstName: 'Ava', lastName: 'Patient', email: 'ava@example.test' } },
    { sectionType: 'insurance_card', status: 'pending', prompt: 'Card details', acknowledgement: null, data: { hasFront: false, hasBack: false } },
  ],
};

describe('patient intake frontend lifecycle', () => {
  it('shows canonical saved values, keeps completed sections editable, and maps field errors to their controls', async () => {
    intakeMocks.publicGet.mockResolvedValue(publicView);
    intakeMocks.publicSubmitSection.mockRejectedValue(new ApiError(422, 'Please correct the highlighted fields.', 'intake_section_invalid', {
      fieldErrors: [{ field: 'firstName', message: 'Required' }],
    }));
    render(<MemoryRouter initialEntries={['/intake/token']}><Routes><Route path="/intake/:token" element={<PublicIntake />} /></Routes></MemoryRouter>);

    const firstName = await screen.findByLabelText('First name') as HTMLInputElement;
    expect(firstName.value).toBe('Ava');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeTruthy();
    fireEvent.change(firstName, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(firstName.getAttribute('aria-invalid')).toBe('true'));
    const describedBy = firstName.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toBe('Required');
  });

  it('renders only minimal final token status without retaining saved values', async () => {
    intakeMocks.publicGet.mockResolvedValue({ status: 'approved', editable: false, finalMessage: 'Approved.' });
    render(<MemoryRouter initialEntries={['/intake/token']}><Routes><Route path="/intake/:token" element={<PublicIntake />} /></Routes></MemoryRouter>);

    expect(await screen.findByText('Intake approved')).toBeTruthy();
    expect(screen.queryByLabelText('First name')).toBeNull();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByRole('button', { name: /Save/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Submit to clinic' })).toBeNull();
  });

  it('portal sends explicit document-side truth without fabricating a back side', async () => {
    portalMocks.intake.mockResolvedValue([{ id: 'packet-1', status: 'in_progress', label: 'action_required', readinessScore: 0, createdAt: '2026-08-01T00:00:00.000Z' }]);
    const packet = {
      clinicName: 'Pilot Clinic', status: 'in_progress', expiresAt: null, readinessScore: 0, appointment: null,
      objectStorageEnabled: false, editable: true, finalMessage: null,
      sections: [{ sectionType: 'insurance_card', status: 'pending', prompt: 'Card', acknowledgement: null, data: { hasFront: false, hasBack: false } }],
    };
    portalMocks.intakePacket.mockResolvedValue(packet);
    portalMocks.submitIntakeSection.mockResolvedValue(packet);
    render(<ClientIntake />);

    fireEvent.click(await screen.findByRole('button', { name: 'Complete form' }));
    const front = await screen.findByLabelText('Insurance card front is ready') as HTMLInputElement;
    const back = screen.getByLabelText('Insurance card back is ready') as HTMLInputElement;
    fireEvent.click(front);
    expect(front.checked).toBe(true);
    expect(back.checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Save section' }));

    await waitFor(() => expect(portalMocks.submitIntakeSection).toHaveBeenCalledWith('packet-1', 'insurance_card', { hasFront: true, hasBack: false }));
  });

  it('portal sends explicit communication acknowledgement and every channel choice', async () => {
    portalMocks.intake.mockResolvedValue([{ id: 'packet-1', status: 'in_progress', label: 'action_required', readinessScore: 0, createdAt: '2026-08-01T00:00:00.000Z' }]);
    const packet = {
      clinicName: 'Pilot Clinic', status: 'in_progress', expiresAt: null, readinessScore: 0, appointment: null,
      objectStorageEnabled: false, editable: true, finalMessage: null,
      sections: [{ sectionType: 'communication_consent', status: 'pending', prompt: 'Communication choices', acknowledgement: null, data: { sms: false, email: false, voice: false, acknowledged: false }, required: true, configurationError: null, gapDisposition: null }],
    };
    portalMocks.intakePacket.mockResolvedValue(packet);
    portalMocks.submitIntakeSection.mockResolvedValue(packet);
    render(<ClientIntake />);

    fireEvent.click(await screen.findByRole('button', { name: 'Complete form' }));
    fireEvent.click(await screen.findByLabelText('Allow SMS reminders'));
    fireEvent.click(screen.getByLabelText('I reviewed all three choices, including channels I did not select'));
    fireEvent.click(screen.getByRole('button', { name: 'Save section' }));

    await waitFor(() => expect(portalMocks.submitIntakeSection).toHaveBeenCalledWith('packet-1', 'communication_consent', {
      sms: true, email: false, voice: false, acknowledged: true,
    }));
  });
});

const packet = {
  intakePacketId: 'packet-1', appointmentId: null, appointmentRequestId: null, patientId: 'patient-1', leadId: null,
  status: 'submitted', source: 'staff', readinessScore: 100, revision: 1, reopenedFromPacketId: null,
  updatedAt: '2026-08-01T12:00:00.000Z', submittedAt: '2026-08-01T11:00:00.000Z', reviewedAt: null,
  tokenExpiresAt: '2026-08-08T00:00:00.000Z', createdAt: '2026-08-01T10:00:00.000Z', setupRequired: false,
  sections: [{ sectionType: 'demographics', status: 'completed' }, { sectionType: 'insurance', status: 'pending' }],
  unresolvedRequiredSections: ['insurance'], approvalRequiresOverride: true,
  allowedActions: ['approve', 'mark_needs_review', 'reject', 'reopen'], deepLinkTarget: 'patient/patient-1',
  secureLinkReissueRequired: false, publicStatusLinkLost: false,
  documents: [], consentRecords: [],
};

describe('staff intake decision and token handoff UI', () => {
  it('traps modal focus, closes review and reopen dialogs with Escape, and restores their triggers', async () => {
    intakeMocks.queue.mockResolvedValue([packet]);
    intakeMocks.getPacket.mockResolvedValue(packet);
    apiRequestMock.mockResolvedValue([]);
    render(<IntakeQueue />);

    const reviewTrigger = await screen.findByRole('button', { name: 'Review for approval' });
    reviewTrigger.focus();
    fireEvent.click(reviewTrigger);
    const reviewDialog = screen.getByRole('dialog', { name: 'Approve intake revision' });
    await waitFor(() => expect(reviewDialog.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Approve intake revision' })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(reviewTrigger));

    const reopenTrigger = screen.getByRole('button', { name: 'Reopen for correction' });
    reopenTrigger.focus();
    fireEvent.click(reopenTrigger);
    const reopenDialog = screen.getByRole('dialog', { name: 'Create a correction revision?' });
    await waitFor(() => expect(reopenDialog.contains(document.activeElement)).toBe(true));
    const cancel = within(reopenDialog).getByRole('button', { name: 'Cancel' });
    const confirm = within(reopenDialog).getByRole('button', { name: 'Create revision and link' });
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(confirm);
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Create a correction revision?' })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(reopenTrigger));
  });

  it('traps the secure-link dialog, closes it with Escape, and restores the persistent trigger', async () => {
    const resendPacket = { ...packet, allowedActions: ['resend'] };
    intakeMocks.queue.mockResolvedValue([resendPacket]);
    intakeMocks.getPacket.mockResolvedValue(resendPacket);
    intakeMocks.resend.mockResolvedValue({ resent: true, publicToken: 'secret-token', publicUrl: '/intake/secret-token' });
    apiRequestMock.mockResolvedValue([]);
    render(<IntakeQueue />);

    const trigger = await screen.findByRole('button', { name: 'Replace link' });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: 'Replacement intake link created' });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Replacement intake link created' })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('requires structured gap disposition and authorized override evidence before approval', async () => {
    intakeMocks.queue.mockResolvedValue([packet]);
    intakeMocks.getPacket.mockResolvedValue(packet);
    intakeMocks.review.mockResolvedValue({ ...packet, status: 'approved' });
    apiRequestMock.mockResolvedValue([]);
    render(<IntakeQueue />);

    fireEvent.click(await screen.findByRole('button', { name: 'Review for approval' }));
    const dialog = screen.getByRole('dialog', { name: 'Approve intake revision' });
    fireEvent.change(within(dialog).getByLabelText('Override reason'), { target: { value: 'Reviewed operational exception' } });
    fireEvent.change(within(dialog).getByLabelText('Insurance disposition'), { target: { value: 'deferred_to_visit' } });
    fireEvent.change(within(dialog).getByLabelText('Insurance gap reason'), { target: { value: 'Verify at scheduled visit' } });
    expect((within(dialog).getByRole('button', { name: 'Record approval' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByLabelText('I am authorized to waive or defer these required sections and understand this evidence is audited.'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record approval' }));

    await waitFor(() => expect(intakeMocks.review).toHaveBeenCalledWith('packet-1', 'approve', packet.updatedAt, {
      reasonCode: 'clinical_judgment', reason: 'Reviewed operational exception',
      gaps: [{ sectionType: 'insurance', disposition: 'deferred_to_visit', reason: 'Verify at scheduled visit' }],
    }));
  });

  it('retains a reopened one-time link after the reviewed packet leaves the queue', async () => {
    intakeMocks.queue.mockResolvedValueOnce([packet]).mockResolvedValue([]);
    intakeMocks.getPacket.mockResolvedValue(packet);
    intakeMocks.reopen.mockResolvedValue({ ...packet, intakePacketId: 'packet-2', status: 'sent', revision: 2, publicToken: 'secret-token', publicUrl: null });
    apiRequestMock.mockResolvedValue([]);
    render(<IntakeQueue />);

    fireEvent.click(await screen.findByRole('button', { name: 'Reopen for correction' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create revision and link' }));

    const handoff = await screen.findByRole('dialog', { name: 'Correction revision 2 created' });
    expect(within(handoff).getByDisplayValue(/\/intake\/secret-token/)).toBeTruthy();
    expect(screen.queryByText('Intake packet', { selector: 'h3' })).toBeNull();
    expect(intakeMocks.reopen).toHaveBeenCalledWith('packet-1');
  });
});
