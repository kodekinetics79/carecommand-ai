# HIPAA security risk analysis

> **DRAFT: FOR LEGAL REVIEW.** An initial analysis for 45 CFR 164.308(a)(1)(ii)(A), prepared from source code. It is not complete until the items under "Not yet assessed" are covered and the Security Officer approves it. It does not state that CareCommand is compliant.

| | |
| --- | --- |
| Date and code version | 28 December 2026, `main` at `659564f`; dependency finding (R20) at `a929a86` |
| Owner | [Security Officer: not yet named] |
| Approved by | [not approved] |
| Next review | Before first real patient data, then yearly and after major change |

## 1. Scope

CareCommand is a multi-tenant clinic platform: web app, API, background worker, patient portal, staff mobile app and AI voice receptionist. CareCommand would be each clinic's business associate.

The analysis assumes US clinics and a cloud deployment on the vendors in the [subprocessor register](subprocessor-register.md). No production setting, vendor console or contract was inspected.

## 2. Where electronic patient information lives

| Data | Where | Leaves CareCommand to |
| --- | --- | --- |
| Identity and contact, appointments, intake, consent, insurance, payments | Database (Neon) | Stripe, Stedi, messaging providers |
| Call metadata, transcript summary, recording link, caller name and number | Database | Retell (processes the live call) |
| Messages sent to patients | Database; provider records | Twilio, email provider |
| Queued work | Redis | Redis provider |
| Request and error logs, traces | Host logs; optional collectors | Vercel, Render, Sentry, trace collector |
| Staff sessions on phones | Mobile app secure storage | Staff devices |
| Backups | Database provider | Database provider |

Detail: [PHI data flow register](../security/PHI_DATA_FLOW_REGISTER.md).

## 3. Method

Each risk is rated on likelihood and impact (Low, Medium, High) if real patient data were in the system now. The rating shown is the judgement across both. These ratings are a first proposal for the Security Officer to confirm.

Evidence: **C** confirmed by reading code at `659564f`; **U** cannot be verified from the repository. No risk was reproduced by a test.

## 4. Safeguards already present

These reduce risk. None has been independently tested.

- Each clinic's data is separated in application code, with database row-level security available and tested in CI.
- Role and permission checks on the server, with nine staff roles.
- Passwords hashed with scrypt; optional TOTP two-factor sign-in; session revocation; password-reset links that expire.
- An audit table the database blocks from update or deletion.
- TLS and security headers in transit; MFA secrets and integration credentials encrypted by the application.
- Logs redact credential headers, passwords and tokens, and do not record patient values from request URLs. Error text is not sanitised (R30).
- Versioned voice and recording consent; do-not-contact checks before messages and outbound calls.
- A gateway that blocks patient data to AI text providers unless switched on.
- Secret scanning, dependency audit, row-level security tests and a database backup-and-restore test in CI.
- A daily job that removes expired call recording links and transcript summaries.
- Appointment confirmations and reminders are held between 20:00 and 08:00 branch time by default. Outbound voice campaigns need quiet hours, in clinic time, before they dial.
- Patient portal access is refused for guardians and for anyone not known to be an adult.

## 5. Risk register

"Window" refers to the planned engineering workstreams. Where a pull request is open, its number is given.

### High

| # | Risk | Evidence | Treatment |
| --- | --- | --- | --- |
| R01 | Real patient data reaches vendors with no BAA | U | Sign BAAs and move to covered plans before any real record. Synthetic data until then |
| R02 | The committed Render blueprint runs the demo profile, on free plans, with the restricted database role **not** enforced, so separation between clinics would rest on application code alone | C (file); live settings U | One production deployment on paid, covered plans; enforce the restricted role; prove it ([cutover runbook](../ops/PROD_RLS_CUTOVER.md)) |
| R03 | Payment requests send the patient's full name and the payment reason to Stripe (`server/modules/revenue-protection.ts`) | C | Send an internal reference and a neutral description only. PR #89 (open) targets this; re-check |
| R04 | Patient messages can go through WhatsApp or a SendGrid adapter, neither covered for patient data | C (code path); vendor position from search | Disable both for real clinics; choose a covered email provider. PR #88 (open) gates WhatsApp; re-check |
| R05 | Text messages say "Reply STOP" but nothing receives the reply, so an opt-out by text is not recorded | C | Add the inbound webhook before real texting (TCPA). PR #88 (open) targets this; re-check |
| R06 | New clinics have two-factor sign-in off and account lockout off | C | Require both for real clinics |
| R07 | Privilege escalation: an administrator can make themselves or anyone else an owner, demote an owner and reset an owner's password; a manager can delete a role restriction and so restore broader defaults | C | PR #81 targets access findings; re-check after merge |
| R08 | Patient portal: when the patient record has no email or phone, the access link goes to the contact typed by the person asking (staff approve first); a signed-in patient can change email or phone without verification | C | Deliver only to verified contacts; verify every change |
| R09 | Voice and outbound calling rules not confirmed: recording consent by state, AI disclosure, TCPA consent and revocation; no National Do Not Call screening | C (no screening); law U | Counsel review; keep autonomous outbound off |
| R10 | Eligibility requests send a placeholder date of birth, provider number and **mental-health** service type for every patient, alongside real identifiers | C | Block real eligibility checks until real values are sent. PR #89 (open) targets this; re-check |
| R11 | No restore has been proven on the hosting stack; the backup job records "unverified"; no recovery targets set | C / U | Set recovery targets; run and record a restore drill |
| R12 | No named security or privacy officer, workforce training, sanctions policy or confidentiality agreements on record | U | See [owner actions](owner-and-counsel-actions.md) |

### Medium

| # | Risk | Evidence | Treatment |
| --- | --- | --- | --- |
| R13 | Failed attempts are not counted toward lockout on two-factor code checks, or on sign-in for an email in several clinics; only rate limits apply | C | PR #81; re-check |
| R14 | Signing out ends the refresh token, but an issued access token works until it expires (15 minutes by default, settable to 24 hours) | C | PR #81; cap the setting |
| R15 | Two-factor set-up needs no password; turning it off needs a password but no code; a code can be used more than once within its time window | C | PR #81; re-check |
| R16 | A clinic can save an IP allow-list that is never enforced, and may believe it is protected | C | Enforce it or remove the setting (PR #81, #82) |
| R17 | Analysts, compliance officers and auditors are not limited to their assigned clinic. For any role, some lists have no clinic filter, including appointment requests, opt-outs, outbound target candidates (patient names and phones) and device sync logs | C | Confirm which group-wide access is intended; fix and test per route. PR #85 (open) targets this; re-check after merge |
| R18 | Importing or reading a clinic's pilot data and viewing its staff list need a support session, but any open session for that clinic satisfies the check, including one a colleague opened. Other platform changes to a clinic (company details, mode, status, security settings, plans and billing) need no session | C | Tie the session to the person acting; require one for every change to a clinic; review platform audit |
| R19 | A committed debug script (`server/_dbg.ts`) uses the database owner connection and creates sign-in tokens | C | Remove it and rotate anything it touched |
| R21 | Patient export omits calls, messages, portal and device data and stops at 1,000 rows per category, so access requests cannot be met from it | C | PR #83; re-check |
| R22 | The only scheduled deletion of patient data found covers recording links and transcript summaries; there is no way to place a legal hold; a failed vendor deletion is not retried | C | See [retention policy](retention-policy.md); PR #83 |
| R23 | Audit records have no retention rule, off-site copy or alerting | C / U | Export to protected storage; alert on unusual access |
| R24 | Encryption at rest is not verified for this deployment; patient fields have no application-level encryption. If `AUTH_ENCRYPTION_KEY` is not set, stored secrets are encrypted with a key derived from the sign-in token secret | U / C | Confirm in each vendor account and record it; require the separate key |
| R25 | Alerting exists as files; nobody is confirmed to be paged; the incident process has not been exercised | U | Connect paging; run a tabletop exercise |
| R26 | A merge to `main` deploys and migrates production automatically; required reviews are not verified | C / U | Protect the branch; require review and passing checks |
| R27 | The source repository was public until 28 December 2026, so anything committed before then, including a secret or a weakness visible in code, may have been copied | Visibility checked | Keep it private; scan the whole history for secrets and patient data; rotate anything found |
| R28 | Retell processes caller speech outside CareCommand's AI gateway; its retention and training terms are unreviewed | C / U | Review terms; record the settings actually deployed |
| R29 | Message campaigns have optional quiet hours, judged on server time rather than the clinic's | C | Default quiet hours on, in clinic time, before marketing. PR #88 (open) targets this; re-check |
| R30 | Error messages are written to logs unfiltered and may carry patient values | C (no filtering); contents not observed | Sanitise error text; check log retention |
| R34 | On outbound calls, the patient's name and appointment details go to the voice service when the call is placed, before the person answering is verified, so protection rests on the model following its instructions | C (data sent); call behaviour not tested | Send details only after verification; test on controlled calls |
| R35 | If the test-mode setting (`E2E_TEST_MODE`) is on, asking for a password reset returns the reset token to the requester. Pilot and enterprise profiles refuse to start with it; the demo profile does not | C (code); live setting U | Refuse it on every real deployment |
| R36 | Mobile app: a sign-in token is filled in from any link that opens the app; if signing out fails to reach or is rejected by the server, the server session stays live (up to 30 days); no app lock or screen-capture protection; HTTPS is not forced for a configured server address | C | Fix before the app is given to anyone |
| R37 | The mobile app has no dependency lockfile, so its packages are not pinned and the audit in R20 does not cover them | C | Commit a lockfile and audit it |

### Low

| # | Risk | Evidence | Treatment |
| --- | --- | --- | --- |
| R31 | The campaign delivery and device-vendor webhooks do not check timestamps, allowing replay. The voice and payment webhooks do | C | Add timestamp checks |
| R32 | Exported CSV files can carry spreadsheet formulas | C | Escape formula characters |
| R33 | Eight-character minimum password with no breached-password check | C | Raise the minimum; add the check |
| R20 | Third-party production packages with known flaws. PR #84 cleared the critical and high findings; 2 moderate remain (`bullmq`, `cron-parser`) | `npm audit` of the lockfile at `a929a86`, 28 December 2026 | Track the two; set a fix deadline by severity |

## 6. Not yet assessed

- Actual production configuration of every vendor account, including encryption, logging and who has access.
- Staff laptops and phones, physical security, remote working.
- Security of the mobile app on a lost or shared device.
- Connected-care and remote-monitoring data (no vendor is connected in code today).
- Independent penetration test.
- Each clinic's own obligations and environment.

## 7. Sign-off

| Role | Name | Date | Decision |
| --- | --- | --- | --- |
| Security Officer | | | |
| Privacy Officer | | | |
| Owner | | | |
| Counsel | | | |

Keep every approved version for at least six years (45 CFR 164.316(b)(2)).
