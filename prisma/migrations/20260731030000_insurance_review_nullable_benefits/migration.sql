-- Preserve the semantic difference between a confirmed zero-dollar benefit and
-- a benefit the payer did not return. Only rows carrying explicit per-field
-- missingness evidence are converted from the historical zero sentinel.
ALTER TABLE "EligibilityVerification"
  ALTER COLUMN "copay" DROP DEFAULT,
  ALTER COLUMN "copay" DROP NOT NULL,
  ALTER COLUMN "deductibleRemaining" DROP DEFAULT,
  ALTER COLUMN "deductibleRemaining" DROP NOT NULL,
  ALTER COLUMN "coinsurance" DROP DEFAULT,
  ALTER COLUMN "coinsurance" DROP NOT NULL,
  ADD COLUMN "reviewedAt" TIMESTAMP(3),
  ADD COLUMN "reviewedByUserId" UUID,
  ADD COLUMN "decisionSource" TEXT,
  ADD COLUMN "expiresAt" TIMESTAMP(3);

UPDATE "EligibilityVerification"
SET "copay" = NULL
WHERE "copay" = 0
  AND jsonb_typeof("normalizedResponse"->'missingBenefitFields') = 'array'
  AND ("normalizedResponse"->'missingBenefitFields') ? 'copay';

UPDATE "EligibilityVerification"
SET "deductibleRemaining" = NULL
WHERE "deductibleRemaining" = 0
  AND jsonb_typeof("normalizedResponse"->'missingBenefitFields') = 'array'
  AND ("normalizedResponse"->'missingBenefitFields') ? 'deductibleRemaining';

UPDATE "EligibilityVerification"
SET "coinsurance" = NULL
WHERE "coinsurance" = 0
  AND jsonb_typeof("normalizedResponse"->'missingBenefitFields') = 'array'
  AND ("normalizedResponse"->'missingBenefitFields') ? 'coinsurance';

-- Historical provider modes are mapped conservatively. The prior
-- "production" branch generated simulated data, so it must never be relabeled
-- as payer-live evidence.
UPDATE "EligibilityVerification"
SET "decisionSource" = CASE lower(btrim("providerMode"))
  WHEN 'live' THEN 'payer_live'
  WHEN 'manual' THEN 'manual'
  WHEN 'sandbox' THEN 'sandbox'
  WHEN 'production' THEN 'sandbox'
  ELSE 'mock'
END;

-- Human-review time is first-class. A defensive parser prevents malformed
-- legacy JSON from blocking the deployment; checkedAt is the conservative
-- fallback when neither legacy timestamp is a real PostgreSQL instant.
CREATE FUNCTION "_insurance_try_timestamptz_20260731"(value TEXT)
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
IMMUTABLE
STRICT
AS $$
BEGIN
  RETURN value::timestamptz;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

UPDATE "EligibilityVerification"
SET "reviewedAt" = COALESCE(
  "_insurance_try_timestamptz_20260731"("normalizedResponse"#>>'{manualOverride,reviewedAt}'),
  "_insurance_try_timestamptz_20260731"("normalizedResponse"#>>'{manualOverride,occurredAt}'),
  "checkedAt"
)
WHERE "decisionSource" = 'manual'
  AND lower(btrim("coverageStatus")) IN ('active', 'inactive', 'verified');

DROP FUNCTION "_insurance_try_timestamptz_20260731"(TEXT);

-- Backfill reviewer identity only when the legacy value is a valid UUID and
-- resolves to a user in the same tenant. No cross-tenant provenance is allowed.
UPDATE "EligibilityVerification" verification
SET "reviewedByUserId" = (verification."normalizedResponse"#>>'{manualOverride,reviewedByUserId}')::uuid
WHERE verification."decisionSource" = 'manual'
  AND verification."reviewedAt" IS NOT NULL
  AND (verification."normalizedResponse"#>>'{manualOverride,reviewedByUserId}') ~*
      '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  AND EXISTS (
    SELECT 1
    FROM "User" reviewer
    WHERE reviewer."tenantId" = verification."tenantId"
      AND reviewer.id = (verification."normalizedResponse"#>>'{manualOverride,reviewedByUserId}')::uuid
  );

UPDATE "EligibilityVerification"
SET "expiresAt" = COALESCE("reviewedAt", "checkedAt") + interval '30 days'
WHERE lower(btrim("coverageStatus")) IN ('active', 'inactive', 'verified');

ALTER TABLE "EligibilityVerification"
  ALTER COLUMN "decisionSource" SET NOT NULL,
  ADD CONSTRAINT "EligibilityVerification_decisionSource_check"
    CHECK ("decisionSource" IN ('payer_live', 'manual', 'sandbox', 'mock')),
  ADD CONSTRAINT "EligibilityVerification_decision_expiry_check"
    CHECK (
      (lower(btrim("coverageStatus")) IN ('active', 'inactive', 'verified')
        AND "expiresAt" IS NOT NULL
        AND "expiresAt" > COALESCE("reviewedAt", "checkedAt"))
      OR
      (lower(btrim("coverageStatus")) NOT IN ('active', 'inactive', 'verified')
        AND "expiresAt" IS NULL)
    ),
  ADD CONSTRAINT "EligibilityVerification_manual_review_check"
    CHECK (
      ("decisionSource" = 'manual'
        AND (
          (lower(btrim("coverageStatus")) IN ('active', 'inactive', 'verified') AND "reviewedAt" IS NOT NULL)
          OR
          (lower(btrim("coverageStatus")) NOT IN ('active', 'inactive', 'verified') AND "reviewedAt" IS NULL AND "reviewedByUserId" IS NULL)
        ))
      OR
      ("decisionSource" <> 'manual' AND "reviewedAt" IS NULL AND "reviewedByUserId" IS NULL)
    ),
  ADD CONSTRAINT "EligibilityVerification_reviewer_time_check"
    CHECK ("reviewedByUserId" IS NULL OR "reviewedAt" IS NOT NULL),
  ADD CONSTRAINT "EligibilityVerification_reviewer_fkey"
    FOREIGN KEY ("tenantId", "reviewedByUserId") REFERENCES "User"("tenantId", "id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "EligibilityVerification_patient_expiry_idx"
  ON "EligibilityVerification"("tenantId", "patientId", "expiresAt", "checkedAt");
CREATE INDEX "EligibilityVerification_appointment_expiry_idx"
  ON "EligibilityVerification"("tenantId", "appointmentId", "expiresAt", "checkedAt");

ALTER TABLE "RevenueProtectionAlert"
  ALTER COLUMN "estimatedValue" DROP DEFAULT,
  ALTER COLUMN "estimatedValue" DROP NOT NULL;

-- Only insurance alerts carrying explicit unknown-value evidence are changed.
-- All legitimate zero-dollar alerts, including non-insurance alerts, survive.
UPDATE "RevenueProtectionAlert" alert
SET "estimatedValue" = NULL
WHERE alert."estimatedValue" = 0
  AND (
    (alert."sourceType" = 'insurance_denial_risk'
      AND alert.evidence->>'estimatedPatientResponsibilityKnown' = 'false')
    OR
    (alert."sourceType" = 'eligibility'
      AND (
        alert.evidence->>'monetaryEstimateKnown' = 'false'
        OR EXISTS (
          SELECT 1
          FROM "EligibilityVerification" verification
          WHERE verification.id::text = alert.evidence->>'verificationId'
            AND verification."tenantId" = alert."tenantId"
            AND jsonb_typeof(verification."normalizedResponse"->'missingBenefitFields') = 'array'
            AND jsonb_array_length(verification."normalizedResponse"->'missingBenefitFields') > 0
        )
      ))
  );
