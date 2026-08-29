import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function source(path: string): string {
  return readFileSync(path, 'utf8');
}

describe('general app content integrity', () => {
  it('does not present a local Autopilot toggle as a tenant-wide pause control', () => {
    const page = source('src/pages/Autopilot.tsx');

    expect(page).toContain('A tenant-wide pause control is not available on this page.');
    expect(page).not.toContain('Pause Autopilot');
    expect(page).not.toContain('Resume Autopilot');
    expect(page).not.toContain('Live Autopilot');
  });

  it('does not mutate inventory while claiming to place a purchase order', () => {
    const page = source('src/pages/Inventory.tsx');

    expect(page).toContain('Purchasing is not configured in this workspace.');
    expect(page).not.toContain('Place All Reorders');
    expect(page).not.toContain('Reorder now');
    expect(page).not.toContain("apiRequest(`/v1/inventory/${id}`");
  });

  it('keeps review records distinct from external publication and removes fixed metrics', () => {
    const page = source('src/pages/Reviews.tsx');

    expect(page).toContain('External delivery is not confirmed here.');
    // The canned-compliment button became a real composer: staff must type the
    // response, so the label changed. What must NOT change is that recording a
    // response never claims the platform published it.
    expect(page).toContain('Record response');
    expect(page).not.toContain('Thank you so much for taking the time to share your feedback');
    expect(page).not.toContain('Send AI Response');
    expect(page).not.toContain('Response sent');
    expect(page).not.toContain('18 referrals');
    expect(page).not.toContain('6400');
  });

  it('uses explicit unavailable states instead of fabricated identities and zero KPIs', () => {
    const adapters = source('src/lib/apiAdapters.ts');
    const reviews = source('src/pages/Reviews.tsx');
    const labs = source('src/pages/Labs.tsx');
    const providers = source('src/pages/DoctorWorkspace.tsx');

    // GET /v1/reviews loads no author relation, so ReviewRow carries no author
    // field at all rather than stamping one invented name on every row. The
    // remaining gaps stay visible as null instead of being coerced into a
    // plausible value (NaN rating, 'internal' platform, 'neutral' sentiment).
    expect(adapters).not.toContain("'Reviewer name unavailable'");
    expect(adapters).toContain('rating: Number.isFinite(rating) ? rating : null');
    expect(adapters).toContain('platform,');
    expect(adapters).toContain("patientName: row.patient ? `${row.patient.firstName} ${row.patient.lastName}` : 'Patient not linked'");
    expect(adapters).not.toContain('Live DB Customer');
    expect(adapters).not.toContain("doctorName: row.providerRef ?? 'Assigned provider'");
    // The per-value readiness ternaries became a structural gate: the figures
    // live inside ResourceSection render props, which only run in the ready
    // state, so a loading or failed fetch cannot reach a number at all.
    expect(reviews).toContain('state={reviews.state}');
    expect(reviews).toContain('state={reputation.state}');
    expect(reviews).toContain("avgRating ?? 'No ratings recorded'");
    // An unrecognised sentiment is unclassified, never counted as positive.
    expect(reviews).toContain("sentimentPct === null ? 'Not classified'");
    expect(labs).toContain("value={metricsReady ? openCount : '—'}");
    // DoctorWorkspace no longer needs a `metricsReady` guard expression: every
    // figure now lives inside a ResourceSection render prop, which runs only in
    // the ready state, so a loading or failed fetch has no path to a number.
    // The stronger claim is that the guard is structural rather than a ternary.
    expect(providers).toContain('<ResourceSection');
    expect(providers).toContain('state={state}');
    expect(providers).not.toContain('metricsReady');
    // And a metric that was not measured is a dash carrying its reason, never 0.
    expect(providers).toContain('function Metric(');
    expect(providers).toContain('doc.unavailable.utilization');
    expect(providers).toContain('doc.unavailable.followUpRate');
  });

  it('keeps successful dashboard panels visible when an optional module is unavailable', () => {
    const dashboard = source('src/pages/Dashboard.tsx');

    // The property under test is panel independence, not the mechanism that
    // delivers it. That mechanism changed: a single Promise.allSettled batch
    // whose results were switched on per panel became one resource hook per
    // feed. The guarantee is now stronger — there is no shared await left for a
    // single failing module to poison — so assert it at the new seam.
    const feeds = dashboard.match(/useResource</g) ?? [];
    expect(feeds.length).toBeGreaterThanOrEqual(5);

    // Every panel is bound to its own state, never to one page-wide result.
    const boundStates = new Set(dashboard.match(/state=\{(\w+)\.state\}/g) ?? []);
    expect(boundStates.size).toBeGreaterThanOrEqual(5);

    // No panel may be gated behind another panel's request settling, and no
    // single message may stand in for the whole page.
    expect(dashboard).not.toMatch(/Promise\.all\(/);
    expect(dashboard).not.toContain('Dashboard summary and operational panels are unavailable');
  });

  it('keeps patient insurance content point-in-time, masked, and fact based', () => {
    const profile = source('src/pages/PatientProfile.tsx');

    expect(profile).toContain('not a coverage or payment guarantee');
    expect(profile).toContain('maskMemberId(policyRow?.memberId ?? latestEligibility?.memberId)');
    expect(profile).toContain('Run Eligibility Check');
    expect(profile).toContain('No payer message recorded.');
    expect(profile).not.toContain("planName: policyForm.planName.trim() || `${payer.name} Plan`");
    expect(profile).not.toContain('No consent issues detected');
    expect(profile).not.toContain('Follow-up task pending for service rebook');
    expect(profile).not.toContain('strong lifetime value');
    expect(profile).not.toContain('ideal opportunity');
  });

  it('removes fixed trend arrows and unexplained tenant health scoring', () => {
    const staff = source('src/pages/StaffWorkflow.tsx');
    const providers = source('src/pages/DoctorWorkspace.tsx');
    const platform = source('src/pages/PlatformConsole.tsx');

    expect(staff).not.toContain('trend={3}');
    expect(providers).not.toMatch(/trend=\{/);
    expect(platform).not.toContain('healthScore');
    expect(platform).not.toContain('Derived health score');
    expect(platform).toContain('title="Stored setup status"');
  });

  it('uses patient terminology and qualifies portal and credential claims', () => {
    const patients = source('src/pages/Patients.tsx');
    const staff = source('src/pages/StaffWorkflow.tsx');
    const providers = source('src/pages/DoctorWorkspace.tsx');
    const portal = source('src/pages/client/ClientLayout.tsx');
    const platform = source('src/pages/PlatformConsole.tsx');

    expect(patients).toContain('title="Patients"');
    expect(patients).not.toMatch(/Customer|customer/);
    expect(staff).toContain("confirm the patient's identity");
    expect(providers).toContain('repeat-visit rates');
    expect(portal).toContain('Patient portal · clinic-managed workspace');
    expect(portal).not.toContain('Secure patient portal');
    expect(platform).toContain('Deployment owners must separately verify encryption-key custody');
    expect(platform).not.toContain('credentials encrypted at rest');
    for (const operationalPage of [patients, staff, providers]) {
      expect(operationalPage).not.toContain('Live DB');
      expect(operationalPage).not.toContain('Live Data Error');
      expect(operationalPage).not.toContain('live API');
    }
    expect(source('src/pages/client/ClientSections.tsx')).not.toContain('live portal handoff');
  });

  it('uses patient terminology in scheduling and patient outreach workflows', () => {
    const scheduling = source('src/pages/Scheduling.tsx');
    const autopilot = source('src/pages/Autopilot.tsx');
    const revenue = source('src/pages/Revenue.tsx');

    expect(scheduling).toContain('Select patient…');
    expect(scheduling).toContain('Book canonical slot');
    expect(scheduling).not.toContain('unconstrained fallback');
    expect(scheduling).not.toContain("status: 'CONFIRMED'");
    expect(scheduling).not.toMatch(/customer/i);
    expect(autopilot).toContain('patient fit, recorded signals');
    expect(autopilot).not.toContain('customer fit');
    // The "Revenue Action Plan" card this line used to pin was an invented
    // scenario badged "Illustrative example" — a fabricated figure shipped as
    // the page's closing call to action. It is gone, and must not come back.
    expect(revenue).not.toMatch(/illustrative example/i);
    expect(revenue).not.toMatch(/example scenario/i);
    expect(revenue).not.toContain('additional associated value after operational follow-up');
    // What replaced it: figures derived from recorded transactions, and an
    // explicit refusal to add four different measures into one total.
    expect(revenue).toContain('/v1/revenue/summary');
    expect(revenue).toContain('never added together');
    // That disclaimer existed to hedge the invented scenario above it. With the
    // fabrication removed there is nothing left to hedge — so the guard becomes
    // the claim itself: the page may not assert causation or forecast anything,
    // and it must say where each figure came from.
    expect(revenue).not.toMatch(/forecast/i);
    expect(revenue).not.toMatch(/attribut(ed|ion) to|caused by/i);
    expect(revenue).toContain('Collected is money received');
    expect(revenue).toContain('what was on the schedule, not what was collected');
  });

  it('does not fabricate ClinicRadar value, confidence, dates, or control success', () => {
    const page = source('src/pages/ClinicRadar.tsx');

    expect(page).toContain('Signals loaded');
    expect(page).not.toContain('Signal Confidence');
    expect(page).not.toContain('Math.round(caseRow.badReviewRisk * 45)');
    expect(page).not.toContain('theme.length + 2024');
    expect(page).not.toContain('All guardrails operational');
    expect(page).not.toContain('No violations detected');
  });

  it('does not advertise unproven security, autonomy, or outcome claims at sign in', () => {
    const page = source('src/pages/Login.tsx');

    expect(page).toContain('Role-based access · recorded account activity');
    expect(page).toContain('Remember email on this device');
    // Production mints no reset token and sends no mail, so the screen states
    // the recovery that actually exists instead of a self-service promise.
    expect(page).toContain('Ask a clinic administrator to set a new password for you from Control Plane → Users.');
    expect(page).not.toContain('We’ve sent you a reset link');
    expect(page).toContain('Generate local reset token');
    expect(page).not.toContain('audit-ready');
    expect(page).not.toContain('Answers calls & books 24/7');
    expect(page).not.toContain('Finds & recovers lost revenue');
    expect(page).not.toContain('Prevent denials before they happen');
  });

  it('does not show fabricated command counts or unsupported keyboard help', () => {
    const palette = source('src/components/ui/CommandPalette.tsx');

    expect(palette).toContain('role="dialog"');
    expect(palette).not.toContain('214 customers at churn risk');
    expect(palette).not.toContain('↑↓</kbd> Navigate');
  });

  it('qualifies control and pilot checklist scores', () => {
    const controlPlane = source('src/pages/ControlPlane.tsx');
    const platformConsole = source('src/pages/PlatformConsole.tsx');
    const platformPilot = source('src/pages/PlatformPilot.tsx');
    const pilotShare = source('src/pages/PilotStatusShare.tsx');

    expect(controlPlane).toContain('It is not a security assessment, compliance certification, or authorization to launch.');
    expect(controlPlane).not.toContain('Security posture is clean');
    expect(platformConsole).not.toContain('monitored live');
    expect(platformConsole).not.toContain('Every operator action recorded');
    expect(platformConsole).not.toContain('Immutable record of operator actions');
    expect(platformConsole).not.toContain('no PHI');
    expect(platformPilot).toContain('This checklist summarizes recorded setup tasks.');
    expect(platformPilot).toContain("item.done ? 'Complete' : 'Pending'");
    expect(platformPilot).not.toContain('Customer-ready onboarding');
    expect(pilotShare).toContain('It is not a security assessment, compliance certification, or authorization to launch.');
    expect(pilotShare).toContain("item.done ? 'Complete' : 'Pending'");
    expect(pilotShare).not.toContain('What’s ready for go-live');
  });

  it('labels advisory output provenance, scores, and estimates truthfully', () => {
    const page = source('src/pages/AdvisoryRoom.tsx');
    const types = source('src/types/index.ts');

    expect(types).toContain("answerSource: 'model' | 'rule-based'");
    expect(page).toContain("currentAnswer.answerSource === 'model'");
    expect(page).toContain('unvalidated planning heuristics');
    expect(page).toContain('Operational assessment');
    expect(page).not.toContain('Live Advisory');
    expect(page).not.toContain('% confidence</span>');
    expect(page).not.toContain('>Diagnosis</p>');
  });
});
