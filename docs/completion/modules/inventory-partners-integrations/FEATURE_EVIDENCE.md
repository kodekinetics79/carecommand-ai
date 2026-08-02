# M18 Feature Evidence

Evidence date: 2026-08-02. Baseline: `d1d64ea11bdefc4aba5b98c9c6f2c4e8f8e869bf`. Scope: isolated Inventory and integration-readiness remediation.

## Implemented evidence

- Migration `20260802022000_m18_inventory_integration_hardening` adds writer epochs, immutable creation receipts, per-branch cutover state, database-governed inventory primitives, IntegrationRunLog minimization, and RLS/grant boundaries. Migration `20260802023000_m18_provider_attestation_boundary` separates provider verification evidence behind a dedicated database role and function.
- `server/test/m18WriterEpoch.integration.test.ts` exercises actual PostgreSQL concurrency, branch/role/active-user authorization, legacy receipt binding, explicit activation, direct DML denial, and historical non-object JSON minimization.
- `server/test/m18ProviderAttestationBoundary.integration.test.ts` proves copied-fingerprint IntegrationRunLog telemetry cannot create readiness; FORCE-RLS and catalog posture; direct-role DML, function, membership, and role-escalation denial; exact-session function-only appends; pending-attempt-bound terminal ordering with stale-result rejection; tenant isolation; pool shutdown; and explicit evidence retention lifecycle.
- `server/test/m18InventoryIntegrationHardening.unit.test.ts` covers receipt key domains, key-ring validation, configuration fingerprints, freshness, configuration-versus-health semantics, public log serialization, and configuration-check/result separation.
- `server/test/inventoryFrontendTruthfulness.unit.test.tsx` covers restock delta semantics, partial bulk failure, source failure, retry, and non-fabricated recommendation language.
- `server/test/integrationsFrontendTruthfulness.unit.test.tsx` covers configured/contacted/verified/operational distinctions, configuration-check language, source-failure rendering, and Control Plane loading/error/action-feedback source contracts.
- `server/scripts/verifyIntegrationRunLogBoundary.ts` prevents unreviewed direct IntegrationRunLog writes and statically prevents generic telemetry from becoming a readiness authority.

## Security and privacy properties

- Inventory mutation authorization is rechecked inside database functions under tenant, branch, role, active-user, and active-branch context.
- `app_rls` cannot directly insert/update/delete governed inventory receipt/cutover rows or InventoryItem.
- Integration request and response summaries retain only controlled, bounded scalar evidence. Arbitrary strings, nested objects, arrays, identifiers, free-text errors, and historical scalar/array JSON are discarded or replaced by controlled values.
- The IntegrationRunLog guard is a narrowly scoped `SECURITY DEFINER` trigger with a fixed `pg_catalog,public` search path so restricted application roles cannot bypass or break minimization.
- Readiness requires a fresh, successful provider-contact record bound to the exact tenant/provider/mode/implementation/credential/durable-row fingerprint. Configuration alone contributes no operational readiness credit.
- Payment/refund workflow correlation uses a tenant/operation-scoped HMAC digest rather than retaining raw operation identifiers inside integration summaries; the focused payment regression suite verifies the retained lifecycle behavior.

## Explicit exclusions and residual risk

- No external provider was contacted as part of the local gate. Stripe is the only implemented live connectivity probe on the Control Plane endpoint.
- Retell, Twilio, SendGrid, WhatsApp, Google Business Profile, Meta, insurance providers, and non-Stripe payment providers still need approved sandbox/live acceptance matrices.
- Tenant-managed integration CRUD and encrypted credential storage are not implemented in this remediation.
- A generic retry worker, circuit breaker, dead-letter queue, replay workflow, and recovery drill remain outstanding.
- Partner-report PHI minimization and end-to-end acceptance were not completed in this remediation.
- Browser evidence is local and does not replace supported-device, accessibility, penetration, disaster-recovery, or production observability acceptance.
- These controls support HIPAA/SOC 2/GDPR readiness; they do not establish certification, a legal conclusion, or production authorization.

## Release decision

Inventory code can proceed only after the branch-by-branch epoch-2 runbook is executed and its evidence retained. M18 integrations remain **PARTIAL** and must not be marketed as fully live or fully autonomous until the exclusions above are closed.
