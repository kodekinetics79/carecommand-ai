# Access control policy

> **DRAFT: FOR LEGAL REVIEW.** Not in force. "Policy" is what CareCommand commits to. "Today" is what the product did at `main` `659564f` on 28 December 2026. Where they differ, the control is **not** yet in place.

Owner: [Security Officer: not yet named]. Applies to CareCommand staff and contractors, and to the access features offered to clinics.

## 1. Principles

- Each person has their own account. Accounts are not shared.
- People get the least access their work needs, limited to the clinics they work in.
- Access to patient information is logged.
- Real patient data is never copied into development, testing or AI tools that are not covered by a BAA.

## 2. Sign-in

| Policy | Today |
| --- | --- |
| Two-factor sign-in for every staff and platform account before real patient data | Available (authenticator codes). **Off by default** for new clinics |
| Account locks after repeated failures | Available: 5 failures, 15 minutes. **Off by default**. Not counted on code checks or multi-clinic sign-in |
| Passwords of at least 12 characters, checked against known breaches | Minimum 8. No breach check. Passwords stored with scrypt |
| Idle or short-lived sessions; sign-out ends access | Access token 15 minutes by default, settable up to 24 hours; refresh token 30 days. Sign-out leaves the access token valid until it expires |
| Turning two-factor on or off requires proof of identity | Set-up needs no password; turning off needs the password, not a code |
| Password reset by single-use, expiring link | 30 minutes by default |

PR #81 (open) targets several of these gaps.

## 3. Staff roles in a clinic

Defaults in `server/lib/permissions.ts`. A clinic can change a role's grants; the change replaces the default.

| Role | Patient records | Intake | Billing | Call records | Administration |
| --- | --- | --- | --- | --- | --- |
| Owner, Admin | Read, change, export | Read, change | Read, change | Transcripts and recordings | Full |
| Manager | Read, change | Read, change | Read | Transcripts | Staff and settings |
| Front desk | Read, change | Read, change | Read | Transcripts | None |
| Provider | Read | Read | None | None | None |
| Billing | Read | Read, change | Read, change | None | None |
| Analyst | Read | None | Read | None | Audit log |
| Compliance officer | Export only | None | None | Transcripts and recordings | Compliance, audit |
| Auditor | None | None | None | Transcripts and recordings | Compliance and audit, read only |

Rules:

- Only Owner and Admin may grant roles. No one may raise their own role. *(Today: an Admin can make themselves an Owner, demote an Owner and reset an Owner's password. A Manager, who cannot grant roles, can delete a role restriction and restore broader defaults.)*
- Every user other than Owner and Admin is limited to assigned clinics. *(Today: Manager, Front desk, Provider and Billing need at least one. Analyst, Compliance officer and Auditor see all clinics, even when assigned to one. Some lists have no clinic filter for any role.)*
- Patient export is limited to Owner, Admin and Compliance officer, and each export is logged.

## 4. Patient portal

| Policy | Today |
| --- | --- |
| Links go only to contacts verified and on file | If the record has no contact, the link goes to the one the requester typed, after staff approval |
| Changing email or phone requires verification | No verification |
| Short-lived link and session | Link 15 minutes; session 30 minutes |
| No proxy access without verified authority | Refused for guardians and for anyone not known to be 18 or over |

## 5. CareCommand platform staff

- Platform accounts are separate from clinic accounts.
- Any access to a clinic's data needs a support session that records the reason and expires. *(Today: required to import or read a clinic's pilot data and to view its staff list, though any open session for that clinic will do, including a colleague's. Other platform changes to a clinic do not require one.)*
- The static platform token stays disabled in production. *(Today: refused in production unless a setting turns it on.)*
- The Security Officer reviews platform activity every month.

## 6. Infrastructure and vendor consoles

- Named individuals only, with two-factor sign-in on every console: GitHub, database, hosting, Redis, voice, messaging, email, payments, eligibility, AI, monitoring.
- The running application uses the restricted database role. The owner connection is used only for migrations, by named people or the release pipeline. *(Today: the committed Render blueprint does not enforce this.)*
- Secrets live in the hosting secret store, never in the repository. Rotate them when a person leaves or a secret may be exposed.
- No script that creates sign-in tokens or uses the owner connection is committed. *(Today: `server/_dbg.ts` is committed.)*

## 7. Joining, moving and leaving

| Event | Action | By |
| --- | --- | --- |
| New person | Written request and approval; training before access | Manager, Security Officer |
| Role change | Remove old access before adding new | Manager |
| Leaver | Disable accounts and vendor access the same day; rotate shared secrets | Security Officer |
| Quarterly | Review every account and role, clinic and platform; record the result | Security Officer; clinic admin for clinic staff |

The product has access-review reminders for clinics. No completed review is on record.

## 8. Emergency access

If normal access fails during an emergency, a second named person may use a sealed recovery credential. Record who, when and why; rotate the credential afterwards; review within one business day. **The credential and holders are not yet set up.**

## 9. Devices

Encrypted disks, screen lock, current updates, and the ability to remove access from a lost device. Report loss within 24 hours. **Not yet enforced or recorded.**

## 10. Exceptions and review

The Security Officer records each exception with a reason, an owner and an end date. Review this policy yearly and after incidents.
