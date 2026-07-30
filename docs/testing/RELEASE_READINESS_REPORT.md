# Release Readiness Report

## Verdict

**NO-GO for real PHI, production launch, or unattended autonomous receptionist operation.**

The covered local functional demonstration journeys are green for a supervised, synthetic-data-only app demonstration. This does not include a live or browser-driven receptionist call. Local receptionist fail-closed controls are verified by service-level tests, but connected telephony and approved legal/clinical policy evidence remain external blockers for unattended autonomy. This is a technical readiness assessment, not a HIPAA, SOC 2, GDPR, BAA, DPA, legal, or clinical certification.

## Gate status

| Gate | Status | Evidence / blocker |
|---|---|---|
| 1. Install, lint, typecheck, builds | PASS | final `npm run check` |
| 2. Unit and integration tests | PASS | final regression repeated: 168 suites / 340 tests |
| 3. API/service/database/queue/contracts | PARTIAL | broad integration suite green; live providers and some operational failure proof remain external |
| 4. Complete PostgreSQL RLS | **FAIL** | structural ENABLE + FORCE is 119/119, but `app_rls` has four global platform privilege mismatches, 118 tables lack exhaustive CRUD proof, and Prisma drift can remove isolation constraints |
| 5. Auth/roles/portal/platform | PARTIAL | repaired session, tenant login and monitoring RBAC; full role/session-family/SSO proof incomplete |
| 6. Real-browser critical workflows | PASS for covered journey | 4/4 desktop/mobile Chromium tests; authentication, portal, scheduling, payment and monitoring journey green |
| 7. Security/privacy/audit | **FAIL** | DOM PHI translation fixed, but high dependency advisory and incomplete PHI RLS remain |
| 8. Backup/restore | PASS locally | isolated 59-migration backup/restore plus final clean 64-migration deploy/seed |
| 9. Accessibility | PARTIAL | core keyboard/landmark checks added; no full WCAG audit |
| 10. Repeatable full regression | PASS locally | post-remediation checkpoints passed at 56/315 and 57/318; immutable clean-RC run still required before release |
| 11. Clean and upgrade migrations | **FAIL release gate** | clean 64-migration deploy/seed passes; Prisma schema diff exits 2 with 120 foreign-key and 144 index removals |
| 12. Independent release audit | PASS for NO-GO verdict | consultant independently confirmed blockers; no unsupported GO claim |

## Open release blockers

- Separate the global platform control plane from `app_rls`, remove its four excessive privileges, and close the false-zero/500 platform behavior.
- Reconcile the 120 composite tenant foreign keys and 144 supporting indexes with the Prisma schema/migration strategy.
- Add exhaustive same/cross-tenant CRUD evidence for the remaining 118 protected tables.
- Resolve first-inbound Retell tenant mapping before an unattended pilot.
- Connected telephony evidence and remaining receptionist safety/operational controls.
- A clean immutable release-candidate commit; the current worktree includes substantial uncommitted work.
- Resolution or formally approved, expiring non-applicability exception for the current React Router advisory.
- Managed encrypted backup/restore, monitoring/alerting, vendor BAA/DPA and organizational compliance evidence.
- Broader browser, responsive and accessibility coverage beyond the current golden journey.

## Scope boundaries

- The product is an operational clinic-management system, not an EHR, diagnostic, treatment, prescribing or autonomous clinical-decision system.
- No deployment, production migration, production data access, real call, message, claim, payment or other external transaction was performed.
- Mock/contract evidence is not represented as proof of a live vendor integration.

## Current RLS checkpoint

The current catalog contains 127 application tables plus the Prisma migration ledger. Of these, 119 tenant/PHI tables have RLS enabled and forced, with 471 policies; eight are explicit global/shared exemptions. The restricted runtime role is not a superuser, has no `BYPASSRLS`, owns no protected tables and cannot create databases or schemas. This structural result supersedes the earlier 6/119 snapshot, but it does not change the **NO-GO** verdict because the platform plane, exhaustive CRUD evidence and Prisma drift gates remain red.
