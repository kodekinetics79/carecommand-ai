-- Credentials issued before redemption-time exclusive identity validation
-- cannot be proven safe after an upgrade. Expire only outstanding login links;
-- authenticated sessions and already-consumed credentials are unaffected.
UPDATE "PatientPortalToken"
SET "usedAt" = CURRENT_TIMESTAMP
WHERE type IN ('magic_login', 'pending_magic_login')
  AND "usedAt" IS NULL;

-- Capture every legacy checkout authority attached to a cancelled appointment
-- before removing its local URL/token. The durable intent preserves any remote
-- provider cleanup still required after this migration commits.
CREATE TEMPORARY TABLE portal_cancelled_payment_backfill AS
SELECT
  request.id,
  request."tenantId",
  request."branchId",
  request."patientId",
  request."appointmentId",
  request."providerReference",
  CASE
    WHEN connection."providerKey" IS NOT NULL THEN connection."providerKey"
    WHEN request."providerReference" LIKE 'plink\_%' ESCAPE '\' OR request."providerReference" LIKE 'cs\_%' ESCAPE '\' THEN 'stripe'
    WHEN request.mode = 'mock' THEN 'mock'
    ELSE 'unknown'
  END AS provider
FROM "PaymentRequest" request
JOIN "Appointment" appointment
  ON appointment.id = request."appointmentId"
 AND appointment."tenantId" = request."tenantId"
LEFT JOIN "PaymentProviderConnection" connection
  ON connection.id = request."paymentProviderConnectionId"
 AND connection."tenantId" = request."tenantId"
WHERE appointment.status = 'CANCELED'
  AND request.status NOT IN ('collected', 'paid', 'refunded');

INSERT INTO "PaymentAuthorityIntent" (
  id, "tenantId", "branchId", "patientId", "appointmentId",
  "paymentRequestId", operation, provider, "providerReference", status,
  "attemptCount", "completedAt", "createdAt", "updatedAt"
)
SELECT
  gen_random_uuid(), backfill."tenantId", backfill."branchId", backfill."patientId", backfill."appointmentId",
  backfill.id, 'deactivate', backfill.provider, backfill."providerReference",
  CASE WHEN backfill."providerReference" IS NULL OR backfill.provider = 'mock' THEN 'completed' ELSE 'pending' END,
  0,
  CASE WHEN backfill."providerReference" IS NULL OR backfill.provider = 'mock' THEN CURRENT_TIMESTAMP ELSE NULL END,
  CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM portal_cancelled_payment_backfill backfill
ON CONFLICT ("paymentRequestId", operation) DO NOTHING;

UPDATE "DepositRequirement" requirement
SET status = 'cancelled', "paymentRequestId" = NULL, "updatedAt" = CURRENT_TIMESTAMP
FROM portal_cancelled_payment_backfill backfill
WHERE requirement."tenantId" = backfill."tenantId"
  AND requirement."appointmentId" = backfill."appointmentId"
  AND requirement.status NOT IN ('collected', 'waived', 'refunded');

UPDATE "PaymentRequest" request
SET status = 'cancelled',
    "paymentUrl" = NULL,
    "publicToken" = NULL,
    "linkExpiresAt" = CURRENT_TIMESTAMP,
    "updatedAt" = CURRENT_TIMESTAMP
FROM portal_cancelled_payment_backfill backfill
WHERE request.id = backfill.id
  AND request."tenantId" = backfill."tenantId";

INSERT INTO "AuditEvent" (id, "tenantId", action, resource, "resourceId", metadata, "occurredAt")
SELECT gen_random_uuid(), backfill."tenantId", 'payment.authority.legacy_revoked', 'paymentRequest', backfill.id::text,
       jsonb_build_object('appointmentId', backfill."appointmentId", 'provider', backfill.provider, 'migrationBackfill', true),
       CURRENT_TIMESTAMP
FROM portal_cancelled_payment_backfill backfill;

DROP TABLE portal_cancelled_payment_backfill;
