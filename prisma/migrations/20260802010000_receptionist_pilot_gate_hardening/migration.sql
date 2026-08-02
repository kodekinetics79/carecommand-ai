ALTER TABLE "ReceptionistCallLog"
  ADD COLUMN "providerAgentId" text,
  ADD COLUMN "providerAgentVersion" integer;

ALTER TABLE "ReceptionistCallLog"
  ADD CONSTRAINT "ReceptionistCallLog_provider_deployment_pair_check"
  CHECK (("providerAgentId" IS NULL) = ("providerAgentVersion" IS NULL));

CREATE INDEX "ReceptionistCallLog_provider_deployment_idx"
  ON "ReceptionistCallLog" ("tenantId", "providerAgentId", "providerAgentVersion");

ALTER TABLE "ReceptionistCallLegalHold"
  ADD COLUMN "policyVersion" text NOT NULL DEFAULT 'legacy-v1',
  ADD COLUMN "version" integer NOT NULL DEFAULT 1;

ALTER TABLE "ReceptionistCallLegalHold"
  ALTER COLUMN "policyVersion" DROP DEFAULT;

ALTER TABLE "ReceptionistCallLegalHold"
  ADD CONSTRAINT "ReceptionistCallLegalHold_policy_version_check"
    CHECK (length(btrim("policyVersion")) BETWEEN 1 AND 100),
  ADD CONSTRAINT "ReceptionistCallLegalHold_reason_check"
    CHECK (length(btrim(reason)) BETWEEN 10 AND 1000),
  ADD CONSTRAINT "ReceptionistCallLegalHold_authority_check"
    CHECK (length(btrim(authority)) BETWEEN 3 AND 200),
  ADD CONSTRAINT "ReceptionistCallLegalHold_release_state_check"
    CHECK (
      (status = 'ACTIVE' AND "releasedAt" IS NULL AND "releasedByUserId" IS NULL AND "releaseReason" IS NULL)
      OR
      (status = 'RELEASED' AND "releasedAt" IS NOT NULL
       AND ("releasedByUserId" IS NOT NULL OR "policyVersion" = 'legacy-v1')
       AND length(btrim("releaseReason")) BETWEEN 10 AND 1000)
    );

CREATE UNIQUE INDEX "ReceptionistCallLegalHold_active_typed_scope_key"
  ON "ReceptionistCallLegalHold" ("tenantId", "callLogId", scope)
  WHERE status = 'ACTIVE' AND scope IS NOT NULL;

CREATE UNIQUE INDEX "ReceptionistCallLegalHold_active_all_scope_key"
  ON "ReceptionistCallLegalHold" ("tenantId", "callLogId")
  WHERE status = 'ACTIVE' AND scope IS NULL;
