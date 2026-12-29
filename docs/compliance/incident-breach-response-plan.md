# Incident and breach response plan

> **DRAFT: FOR LEGAL REVIEW.** Not in force and never exercised. Legal deadlines below need counsel's confirmation, including state laws that can be shorter than HIPAA's.

As of 28 December 2026. Technical first steps for outages and integration failures are in the [runbook](../INCIDENT_AND_INTEGRATION_FAILURE_RUNBOOK.md); this plan governs anything that may involve patient information or security.

## 1. People

Fill these in before any real patient data. Keep a printed copy outside the systems.

| Role | Duty | Name and contact | Backup |
| --- | --- | --- | --- |
| Incident commander | Runs the response | | |
| Security Officer | Containment, evidence, technical facts | | |
| Privacy Officer | Breach assessment, clinic notices | | |
| Communicator | Clinic contact and updates | | |
| Scribe | Timeline | | |
| Counsel (external) | Legal duties and wording | | |
| Cyber insurer | Notify as the policy requires | | |

## 2. Words used

- **Security incident:** attempted or successful unauthorised access, use, disclosure, change or destruction of information, or interference with a system (45 CFR 164.304).
- **Breach:** an acquisition, access, use or disclosure of patient information that the Privacy Rule does not permit. It is presumed to be a breach unless a documented assessment shows a low probability that the information was compromised, or an exception applies (164.402).
- **Discovery:** the first day anyone at CareCommand (other than the person who caused it) knows, or with reasonable diligence would have known. Clocks start here, not when the investigation ends.

## 3. Severity and response time

| Level | Examples | Start within |
| --- | --- | --- |
| P0 | Patient data exposed; one clinic sees another's data; stolen credential with patient access; ransomware | 1 hour, any time of day |
| P1 | Suspected exposure not yet confirmed; key security control failed; vendor reports an incident | 4 hours |
| P2 | Blocked attack; policy breach with no data exposed | 1 business day |

Anyone who suspects an incident reports it at once to [reporting address and phone]. No blame for reporting in good faith.

## 4. Steps

1. **Open a record** with the time of discovery, in a company incident log kept outside the product. (The product has a per-clinic manual register; it is not enough on its own.)
2. **Contain.** Choose what applies:
   - Revoke sessions for a clinic; disable an account; suspend a clinic.
   - Stop outbound calling; disable a messaging, payment, eligibility or AI integration.
   - Stop the background worker.
   - Rotate secrets and database credentials.
   - Roll back a release ([runbook](../BACKUP_RESTORE_ROLLBACK_RUNBOOK.md)).
3. **Preserve evidence** before it expires: audit records, host and vendor logs (retention may be days), deployment version, database snapshot, provider event IDs. Do not paste patient data into chat or tickets.
4. **Investigate:** what happened, which clinics and patients, what data, when it started and stopped.
5. **Assess** whether it is a breach (section 5).
6. **Notify** (section 6).
7. **Recover** and verify before re-enabling anything.
8. **Review** within 10 business days: cause, fix, test, owner, date.

## 5. Breach assessment

The Privacy Officer and counsel record, for each incident involving patient information:

1. What information, including identifiers and sensitive content (for example mental health), and how easily a person could be identified.
2. Who used or received it.
3. Whether it was actually acquired or viewed.
4. How far the risk has been reduced.

Then record the decision, the reasoning, any exception relied on, and who decided. Information encrypted to HHS guidance, with the key safe, is not "unsecured"; confirm before relying on this.

## 6. Notices

| From, to | Deadline | Notes |
| --- | --- | --- |
| CareCommand to clinic, security incident | [proposed: 72 hours] from discovery | As set in the BAA |
| CareCommand to clinic, breach | [proposed: 5 business days] for first notice; details by [30 days] | HIPAA's outer limit is 60 days (164.410). Never wait for complete facts |
| Clinic to patients | Without unreasonable delay, at most 60 days from discovery | Clinic's duty unless delegated to CareCommand in writing |
| Clinic to HHS | 500 or more people: with patient notice. Fewer: within 60 days after the calendar year ends | 164.408 |
| Clinic to media | More than 500 residents of one state or jurisdiction | 164.406 |
| State regulators and residents | Varies; some are much shorter | Counsel |
| Vendors, insurer, law enforcement | Per contract or counsel | Law enforcement may ask for delay (164.412) |

If CareCommand is treated as the clinic's **agent**, the clinic's clock starts when CareCommand discovers the breach. Counsel to settle this in the BAA.

### First notice to a clinic

> Subject: Security notice for [Clinic]
>
> On [date and time] we discovered [short description]. It may involve [types of information] for [number or "not yet known"] people. It happened or began on [date]. We have [containment steps]. We are still investigating [open questions]. We will update you by [date and time]. Contact: [name, phone, email].

### Breach details to the clinic

Each affected person, as far as known; what happened and dates of breach and discovery; types of information; steps patients should take; what is being done to investigate, reduce harm and prevent repeat; contacts (164.404(c), 164.410(c)).

Never say the product is "HIPAA compliant" in an incident message. State what is known, what is not, and when the next update comes.

## 7. Records and practice

- Keep incident records and assessments at least six years.
- Run a tabletop exercise before the first real clinic, then yearly. Suggested first scenario: one clinic's staff can see another clinic's patients.

## 8. Gaps to close before this plan works

- No named people or reporting address.
- No confirmed alert or paging route.
- Vendor log retention periods not recorded.
- No restore drill on the hosting stack.
