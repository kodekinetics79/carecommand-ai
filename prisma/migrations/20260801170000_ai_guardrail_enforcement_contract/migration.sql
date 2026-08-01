-- Tenant guardrails previously stored unactionable prose. Make their runtime
-- semantics explicit without interpreting administrator text as a regular
-- expression or code. Existing rows remain system-prompt instructions.
ALTER TABLE "AiGuardrail"
  ADD COLUMN "enforcementMode" TEXT NOT NULL DEFAULT 'INSTRUCTION',
  ADD COLUMN "matchValue" TEXT;

ALTER TABLE "AiGuardrail"
  ADD CONSTRAINT "AiGuardrail_enforcement_contract_check"
  CHECK (
    ("enforcementMode" = 'INSTRUCTION' AND "matchValue" IS NULL)
    OR
    ("enforcementMode" = 'BLOCK_CONTAINS'
      AND length(btrim("matchValue")) BETWEEN 2 AND 160)
  );
