-- RLS decides which rows an account can see. It does not stop a row from naming
-- another account's record. These keys include tenantId, so the database refuses
-- such a row. They follow the rls_fk_ keys of 20260730120000_complete_rls_isolation,
-- which covered only the links that had a key at the time.
--
-- Additive. Each key is enforced for new and changed rows as soon as it is added.
-- Existing rows are then validated; if old rows break a key, the deploy goes on
-- and the key stays NOT VALID with a warning naming it.
--
-- AppointmentRequest.campaignId has no key on purpose: the webhook writes a
-- ReceptionistCampaign id there and the outbound handoff writes a
-- ReceptionistOutboundCampaign id, so no single key fits.
DO $record_links$
DECLARE
  link record;
  key_name text;
BEGIN
  FOR link IN
    SELECT * FROM (VALUES
      ('CampaignAttribution',     'campaignId',           'Campaign',             'NO ACTION'),
      ('CampaignDelivery',        'leadId',               'Lead',                 'NO ACTION'),
      ('CampaignDelivery',        'patientId',            'Patient',              'NO ACTION'),
      ('CampaignSubmissionClaim', 'campaignId',           'Campaign',             'NO ACTION'),
      ('CampaignSuppression',     'leadId',               'Lead',                 'NO ACTION'),
      ('CommunicationConsent',    'leadId',               'Lead',                 'NO ACTION'),
      ('DeviceReading',           'branchId',             'Branch',               'NO ACTION'),
      ('DeviceReading',           'deviceId',             'Device',               'NO ACTION'),
      ('DeviceReading',           'patientId',            'Patient',              'NO ACTION'),
      ('LeadActivity',            'actorUserId',          'User',                 'NO ACTION'),
      ('MonitoringRule',          'branchId',             'Branch',               'NO ACTION'),
      ('MonitoringRule',          'patientId',            'Patient',              'NO ACTION'),
      ('MorningBriefingSignal',   'branchId',             'Branch',               'NO ACTION'),
      ('MorningBriefingSignal',   'patientId',            'Patient',              'NO ACTION'),
      ('PatientConsent',          'patientId',            'Patient',              'NO ACTION'),
      ('PatientConsentRecord',    'leadId',               'Lead',                 'NO ACTION'),
      ('PatientDeviceEnrollment', 'branchId',             'Branch',               'NO ACTION'),
      ('PatientDeviceEnrollment', 'deviceId',             'Device',               'NO ACTION'),
      ('PatientDeviceEnrollment', 'patientId',            'Patient',              'NO ACTION'),
      ('PatientIntakePacket',     'appointmentId',        'Appointment',          'NO ACTION'),
      ('PatientIntakePacket',     'appointmentRequestId', 'AppointmentRequest',   'NO ACTION'),
      ('PatientIntakePacket',     'leadId',               'Lead',                 'NO ACTION'),
      -- These two tables have no key to Tenant, so the row must go with its
      -- parent or deleting an account would fail.
      ('PatientPortalAccount',    'patientId',            'Patient',              'CASCADE'),
      ('ProviderAvailability',    'branchId',             'Branch',               'CASCADE'),
      ('RPMBillingReadiness',     'patientId',            'Patient',              'NO ACTION'),
      ('ReadingAlert',            'branchId',             'Branch',               'NO ACTION'),
      ('ReadingAlert',            'deviceId',             'Device',               'NO ACTION'),
      ('ReadingAlert',            'patientId',            'Patient',              'NO ACTION')
    ) AS l(child, child_column, parent, on_delete)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_index i
      WHERE i.indrelid = format('public.%I', link.parent)::regclass AND i.indisunique AND i.indpred IS NULL
        AND i.indnkeyatts = 2
        AND (SELECT array_agg(a.attname::text ORDER BY a.attname)
             FROM pg_attribute a WHERE a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey::int2[])) = ARRAY['id', 'tenantId']
    ) THEN
      EXECUTE format('CREATE UNIQUE INDEX %I ON %I ("tenantId", "id")',
        'rls_uq_' || substr(md5(link.parent || ':id'), 1, 20), link.parent);
    END IF;

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %I ("tenantId", %I)',
      'rls_ix_' || substr(md5(link.child || ':' || link.child_column), 1, 20), link.child, link.child_column);

    key_name := 'rls_fk_' || substr(md5(link.child || ':' || link.child_column), 1, 20);
    EXECUTE format(
      'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY ("tenantId", %I) REFERENCES %I ("tenantId", "id") ON DELETE %s NOT VALID',
      link.child, key_name, link.child_column, link.parent, link.on_delete
    );

    BEGIN
      EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', link.child, key_name);
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE WARNING 'Existing rows break %.% -> %; key % left NOT VALID', link.child, link.child_column, link.parent, key_name;
    END;
  END LOOP;
END
$record_links$;
