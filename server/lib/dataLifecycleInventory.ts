export type DataLifecycleAction =
  | 'ARCHIVE_PATIENT_IDENTITY_ONLY'
  | 'PRESERVE_UNTIL_APPROVED_POLICY_AND_LEGAL_REVIEW'
  | 'APPEND_ONLY_PRESERVE'
  | 'FIELD_LEVEL_RECEPTIONIST_ARTIFACT_PURGE'
  | 'POLICY_REQUIRED_NO_AUTOMATION'
  | 'PLATFORM_GOVERNANCE_ONLY';

export interface DataLifecycleInventoryEntry {
  model: string;
  policyClasses: string[];
  action: DataLifecycleAction;
  automation: 'none' | 'receptionist_recording_transcript_fields_only';
  legalHoldRequirement: 'destructive_action_must_be_blocked';
  legalHoldEnforcement: 'receptionist_call_scoped_only' | 'not_implemented';
  patientErasureDisposition: 'review_required' | 'not_directly_patient_scoped';
  notes: string;
}

function entries(
  models: readonly string[],
  fields: Omit<DataLifecycleInventoryEntry, 'model' | 'legalHoldRequirement' | 'legalHoldEnforcement'>,
): DataLifecycleInventoryEntry[] {
  return models.map(model => ({
    model,
    legalHoldRequirement: 'destructive_action_must_be_blocked',
    legalHoldEnforcement: model === 'ReceptionistCallLog' ? 'receptionist_call_scoped_only' : 'not_implemented',
    ...fields,
  }));
}

const PATIENT_IDENTITY = ['Patient'] as const;

const REGULATED_PATIENT_RECORDS = [
  'Appointment', 'Lead', 'Review', 'PartnerReport', 'Conversation', 'RevenueLeak',
  'Opportunity', 'PatientInsurancePolicy', 'EligibilityVerification',
  'BenefitSnapshot', 'PriorAuthorization', 'PatientResponsibilityEstimate',
  'PaymentRequest', 'PaymentTransaction', 'DepositRequirement',
  'PaymentProviderReference', 'PaymentAuthorityIntent',
  'PaymentReconciliationCase', 'PaymentOperationCase',
  'RevenueProtectionAlert', 'ReputationCase', 'ReviewRequest', 'ReviewRequestDeliveryIntent',
  'ReceptionistAppointmentRequest', 'ReceptionistOutboundProviderIntent',
  'ReceptionistOutboundProviderSubmission', 'ReceptionistCallTarget',
  'AppointmentRequest', 'OperationalSignal', 'AIRecommendation',
  'CampaignDelivery', 'CampaignProviderIntent', 'CampaignDeliveryCallbackEvent',
  'PatientIntakePacket', 'PatientIntakeSection', 'PatientIntakeDocument',
  'PatientPortalAccount', 'MonitoringRule', 'DeviceReading', 'ReadingAlert',
  'NotificationEvent', 'NotificationDeliveryAttempt', 'MorningBriefingSignal',
  'PatientDeviceEnrollment', 'RPMBillingReadiness',
] as const;

const CONSENT_AND_SUPPRESSION_EVIDENCE = [
  'ConsentEvent', 'ReceptionistRecordingConsentEvent', 'ReceptionistOptOut',
  'ReceptionistVoiceConsentEvent', 'CommunicationConsent', 'CampaignSuppression',
  'CampaignDestinationSuppression', 'CampaignConsentEvidenceEvent',
  'PatientConsentRecord', 'PatientConsent',
] as const;

const PATIENT_LINKED_DELIVERY_EVIDENCE = [
  'ReviewRequestDeliveryDisposition',
] as const;

const AUDIT_AND_COMPLIANCE_EVIDENCE = [
  'AuditEvent', 'ReceptionistArtifactLifecycleEvent', 'ReceptionistCallLegalHold',
  'ComplianceFramework', 'ComplianceControl', 'ComplianceEvidence',
  'ComplianceControlEvidence', 'ComplianceEvidenceVersion', 'CompliancePolicy',
  'ComplianceRisk', 'ComplianceTask', 'ComplianceException', 'VendorRisk',
  'SecurityIncident', 'AccessReview', 'DataRetentionPolicy', 'BackupVerification',
  'SecurityScanResult', 'BusinessEvent', 'CampaignInboundEvent',
  'CampaignLegacyIntegrityEvent', 'CampaignLegacyApprovalSnapshot',
  'ReputationLegacyIntegrityEvent', 'ReviewRequestDeliveryCallbackEvent',
  'PlatformAuditEvent', 'DeviceEvent', 'DeviceProviderSyncLog', 'AIUsageLog',
  'AIEvaluation',
] as const;

const RECEPTIONIST_ARTIFACT_CONTAINER = ['ReceptionistCallLog'] as const;

const SECURITY_AND_IDENTITY = [
  'User', 'RoleDefinition', 'UserClinicAccess', 'IdempotencyKey',
  'TenantSecurityPolicy', 'PasswordResetToken', 'PlatformUser',
  'SupportAccessSession', 'PatientPortalToken', 'PortalAccessRequest',
] as const;

const TENANT_OPERATIONAL_AND_CONFIGURATION = [
  'Tenant', 'Branch', 'AutopilotPlaybook', 'AutopilotApproval', 'Campaign',
  'InventoryItem', 'InventoryCreationReceipt', 'InventoryCutoverState', 'Integration', 'ProviderProfile', 'ProviderAvailability',
  'SchedulingPolicy', 'ProviderTimeOff', 'StaffProfile', 'StaffTask',
  'RevenueSnapshot', 'InsurancePayer', 'PaymentProviderConnection', 'DepositRule',
  'IntegrationRunLog', 'Competitor', 'CompetitorReviewInsight',
  'NotificationTemplate', 'AiGuardrail', 'CustomerPreference',
  'ReceptionistClinic', 'ReceptionistLocation', 'ReceptionistAgent',
  'ReceptionistCampaign', 'ReceptionistIntakeField', 'ReceptionistOutboundCampaign',
  'ServiceCatalogItem', 'CampaignProviderIngressMapping',
  'TenantBilling', 'TenantUsageLimit', 'TenantAiUsage', 'PilotImportPreset',
  'PilotStatusShare', 'PlatformIntegration', 'AutomationRule', 'Device',
  'InsuranceProvider', 'DeviceProvider',
] as const;

const PROVIDER_ATTESTATION_EVIDENCE = ['IntegrationVerificationAttestation'] as const;

const SUBSCRIPTION_AND_PLATFORM_CATALOG = [
  'SubscriptionPlan', 'SubscriptionPlanFeature', 'SubscriptionAddon',
  'TenantSubscription', 'TenantSubscriptionAddon', 'TenantFeatureEntitlement',
  'TenantSubscriptionRequest', 'PlatformConfig', 'PlatformAnnouncement',
] as const;

export const DATA_LIFECYCLE_INVENTORY: readonly DataLifecycleInventoryEntry[] = [
  ...entries(PATIENT_IDENTITY, {
    policyClasses: ['patient'],
    action: 'ARCHIVE_PATIENT_IDENTITY_ONLY',
    automation: 'none',
    patientErasureDisposition: 'review_required',
    notes: 'API deletion is archive-only. Hard deletion is prohibited without record-class, jurisdiction, hold, vendor, and backup review.',
  }),
  ...entries(REGULATED_PATIENT_RECORDS, {
    policyClasses: ['patient', 'appointment', 'payment'],
    action: 'PRESERVE_UNTIL_APPROVED_POLICY_AND_LEGAL_REVIEW',
    automation: 'none',
    patientErasureDisposition: 'review_required',
    notes: 'No repository-wide deletion job exists; clinical, financial, communications, and derived records require class-specific review.',
  }),
  ...entries(CONSENT_AND_SUPPRESSION_EVIDENCE, {
    policyClasses: ['patient', 'evidence'],
    action: 'APPEND_ONLY_PRESERVE',
    automation: 'none',
    patientErasureDisposition: 'review_required',
    notes: 'Consent, withdrawal, opt-out, and suppression evidence is preserved so erasure cannot reactivate outreach or destroy accountability.',
  }),
  ...entries(PATIENT_LINKED_DELIVERY_EVIDENCE, {
    policyClasses: ['patient', 'audit', 'evidence'],
    action: 'APPEND_ONLY_PRESERVE',
    automation: 'none',
    patientErasureDisposition: 'review_required',
    notes: 'Immutable review-delivery disposition evidence is linked to a patient through its governed delivery intent and is exported with bounded provenance; erasure requires legal, safety, and accountability review.',
  }),
  ...entries(AUDIT_AND_COMPLIANCE_EVIDENCE, {
    policyClasses: ['audit', 'evidence', 'security'],
    action: 'APPEND_ONLY_PRESERVE',
    automation: 'none',
    patientErasureDisposition: 'not_directly_patient_scoped',
    notes: 'Append-oriented accountability evidence is not a patient hard-delete target; minimize identifiers and apply approved evidence policy.',
  }),
  ...entries(RECEPTIONIST_ARTIFACT_CONTAINER, {
    policyClasses: ['receptionist_recording', 'receptionist_transcript'],
    action: 'FIELD_LEVEL_RECEPTIONIST_ARTIFACT_PURGE',
    automation: 'receptionist_recording_transcript_fields_only',
    patientErasureDisposition: 'review_required',
    notes: 'Only recordingUrl/transcriptSummary fields have implemented expiry and call-scoped legal-hold checks; call evidence is preserved.',
  }),
  ...entries(SECURITY_AND_IDENTITY, {
    policyClasses: ['security'],
    action: 'POLICY_REQUIRED_NO_AUTOMATION',
    automation: 'none',
    patientErasureDisposition: 'not_directly_patient_scoped',
    notes: 'Security lifecycle requires token/session expiry or account disablement; never export or erase credentials as ordinary patient data.',
  }),
  ...entries(TENANT_OPERATIONAL_AND_CONFIGURATION, {
    policyClasses: ['patient', 'appointment', 'payment', 'security'],
    action: 'POLICY_REQUIRED_NO_AUTOMATION',
    automation: 'none',
    patientErasureDisposition: 'not_directly_patient_scoped',
    notes: 'Tenant operations/configuration may aggregate many subjects and require model-specific policy before destructive processing.',
  }),
  ...entries(PROVIDER_ATTESTATION_EVIDENCE, {
    policyClasses: ['evidence', 'security'],
    action: 'POLICY_REQUIRED_NO_AUTOMATION',
    automation: 'none',
    patientErasureDisposition: 'not_directly_patient_scoped',
    notes: 'Provider attestations are immutable to application roles. Tenant deletion is RESTRICTed until an owner-governed retention/legal-hold review explicitly deletes this evidence; branch deletion retains evidence and nulls branchId.',
  }),
  ...entries(SUBSCRIPTION_AND_PLATFORM_CATALOG, {
    policyClasses: ['evidence', 'security'],
    action: 'PLATFORM_GOVERNANCE_ONLY',
    automation: 'none',
    patientErasureDisposition: 'not_directly_patient_scoped',
    notes: 'Platform/catalog records are governed independently and are not patient erasure targets.',
  }),
];

export function prismaModelNames(schema: string): string[] {
  return [...schema.matchAll(/^model\s+([A-Za-z][A-Za-z0-9_]*)\s*\{/gm)].map(match => match[1]!);
}

export function validateDataLifecycleCoverage(schema: string): {
  models: number;
  entries: number;
  missing: string[];
  extra: string[];
  duplicates: string[];
} {
  const models = prismaModelNames(schema);
  const counts = new Map<string, number>();
  for (const entry of DATA_LIFECYCLE_INVENTORY) counts.set(entry.model, (counts.get(entry.model) ?? 0) + 1);
  const modelSet = new Set(models);
  return {
    models: models.length,
    entries: DATA_LIFECYCLE_INVENTORY.length,
    missing: models.filter(model => !counts.has(model)).sort(),
    extra: [...counts.keys()].filter(model => !modelSet.has(model)).sort(),
    duplicates: [...counts.entries()].filter(([, count]) => count > 1).map(([model]) => model).sort(),
  };
}

export function assertDataLifecycleCoverage(schema: string): void {
  const result = validateDataLifecycleCoverage(schema);
  if (result.missing.length || result.extra.length || result.duplicates.length) {
    throw new Error(`Data lifecycle inventory drift: ${JSON.stringify(result)}`);
  }
}
