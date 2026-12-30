# Compliance pack

> **DRAFT: FOR LEGAL REVIEW.** Nothing in this folder is approved or in force. Nothing here states or implies that CareCommand is compliant with HIPAA or any other law.

Prepared 28 December 2026 against `main` at commit `659564f`. It assumes a **US-first** launch, which the owner has not yet confirmed. Arabic, GCC payments, ZATCA and health exchanges are out of scope.

## Documents

| Document | What it is |
| --- | --- |
| [Owner and counsel actions](owner-and-counsel-actions.md) | Start here. What only a person with authority, or a lawyer, can do |
| [Subprocessor register](subprocessor-register.md) | Each vendor, the patient data it receives, and its BAA position |
| [HIPAA risk analysis](hipaa-risk-analysis.md) | Where patient data lives, what can go wrong, and what to do about it |
| [Access control policy](access-control-policy.md) | Who may see what, and how the product behaves today |
| [Retention policy](retention-policy.md) | How long data is kept, and what is actually deleted |
| [Incident and breach response plan](incident-breach-response-plan.md) | What to do when something goes wrong, and who to tell |
| [Clinic BAA template](clinic-baa-template.md) | Draft agreement between a clinic and CareCommand |

## The rule until the blockers close

**Use synthetic data only.** Do not put real patient information into any environment until:

1. A BAA is signed with every vendor that would receive it, on a plan that the BAA covers.
2. A BAA is signed with the clinic.
3. Security and privacy officers are named.
4. The risks rated **High** in the risk analysis are fixed, or accepted in writing by the owner with counsel's advice.

## Policy and product are different things

Each policy separates what CareCommand **will** do from what the product does **today**. A policy statement is a commitment to be met, not a description of a working control.

## How the facts were checked

| Mark | Meaning |
| --- | --- |
| **C** | Confirmed by reading the code at `659564f`. Not reproduced by a test |
| **U** | Cannot be verified from the repository (production settings, contracts, people) |

No production system, vendor console or contract was inspected. No application test was run for this pack; it changes documents only. #84 (dependency audit) merged the same day. The dependency figures come from `npm audit` of the lockfile at `a929a86`; the rest of the pack describes `659564f`, and the only other change between the two is one end-to-end test.

Findings first taken from an earlier internal review were re-checked against `main` at `659564f` on the same day. That review had been made on a copy 80 commits behind.

## Keeping it current

- Open and unmerged on 28 December 2026: #81 (login, sessions, access), #82 (screens and reported numbers), #83 (retention, legal holds, patient export), #85 (clinic isolation), #88 (messaging consent), #89 (data sent to Stripe and Stedi). None was reviewed for this pack. After each merges, re-check the statements it affects.
- Review the whole pack at least once a year, and after any new vendor, new patient data type, incident or major release.
- Related engineering records: [PHI data flow register](../security/PHI_DATA_FLOW_REGISTER.md), [incident and integration failure runbook](../INCIDENT_AND_INTEGRATION_FAILURE_RUNBOOK.md), [backup and restore runbook](../BACKUP_RESTORE_ROLLBACK_RUNBOOK.md). Where [the P0 control matrix](../P0_COMPLIANCE_CONTROL_MATRIX.md) (July 2026) differs from this pack, check the code.
