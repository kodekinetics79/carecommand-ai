-- New or otherwise unconfigured tenants must not become patient-self-bookable
-- merely because a SchedulingPolicy row was absent or partially created.
-- ALTER DEFAULT is backward-compatible: it does not rewrite existing explicit
-- true/false values.
ALTER TABLE "SchedulingPolicy"
  ALTER COLUMN "selfBookEnabled" SET DEFAULT false;
