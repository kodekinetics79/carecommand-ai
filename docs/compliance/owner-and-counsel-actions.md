# What only the owner or a lawyer can do

> **DRAFT: FOR LEGAL REVIEW.** Engineering cannot complete these. None is recorded as done.

As of 28 December 2026.

## Decide first

| # | Action | Who | Blocks |
| --- | --- | --- | --- |
| 1 | Confirm the first market is the US | Owner | Everything below |
| 2 | Keep the source repository private (made private 28 December 2026). It was public before, and these documents list weaknesses that are still open | Owner | Keeping this pack confidential |
| 3 | Choose **one** production setup, and budget for covered plans. Render's HIPAA workspace alone is reported as $499/month plus 20% of usage; Twilio needs a higher edition | Owner | Real patient data |

## Before any real patient data

| # | Action | Who |
| --- | --- | --- |
| 4 | Name a Security Officer and a Privacy Officer, in writing, with backups | Owner |
| 5 | Sign BAAs for every vendor in the live path: database, hosting, Redis, voice, texting, email, eligibility, and AI only if switched on ([register](subprocessor-register.md)). Move to the covered plan first | Owner |
| 6 | Choose an email provider that signs a BAA. Keep WhatsApp and SendGrid off for patient data | Owner |
| 7 | Review the [clinic BAA](clinic-baa-template.md), then sign one with each clinic. Signing promises HIPAA Security Rule safeguards, so close the High risks first | Counsel, Owner |
| 8 | Approve the [risk analysis](hipaa-risk-analysis.md) and each policy; accept or fix each High risk in writing | Officers, Owner |
| 9 | Adopt workforce training, confidentiality agreements and a sanctions policy; keep records | Privacy Officer |
| 10 | Buy cyber liability insurance, or record why not | Owner |
| 11 | Commission an independent penetration test, after the High fixes, and fix its findings | Owner |

## Before calls, texts or email to patients

| # | Action | Who |
| --- | --- | --- |
| 12 | Review call recording consent for every state served, including all-party consent states | Counsel |
| 13 | Review AI disclosure wording against current state laws (including California, Texas and Utah measures) | Counsel |
| 14 | TCPA review: consent for automated and AI-voice calls and texts, revocation handling and timing, calling hours, Do Not Call screening, the line between care messages and marketing | Counsel |
| 15 | Register 10DLC brand and campaigns for business texting | Owner |
| 16 | Keep autonomous outbound calling and marketing off until items 12 to 15 and the related risks close | Owner |

## Questions for counsel

1. Is Stripe use within the HIPAA payment-processing exception once names and reasons are removed?
2. Is CareCommand ever the clinic's agent for breach-clock purposes?
3. Are the proposed notice periods (72 hours; 5 business days; 30 days) right?
4. What retention periods apply by state, including minors' records?
5. Do any intended clinics handle substance use disorder records (42 CFR Part 2), psychotherapy notes, or other specially protected data?
6. Which state privacy and breach laws apply, and what terms of service and privacy notice are needed?
7. Do pending HIPAA rule changes affect the plan? A Security Rule overhaul was still a proposal when last searched, and a Privacy Rule amendment was reported in November 2026. Neither was checked on an official source.

## Engineering findings that need an owner

These came up while writing the pack and are open on `main`. The Stripe and eligibility code fixes are reported as taken up by engineering; no pull request for them had been seen on 28 December 2026.

| Finding | Where | Why it matters |
| --- | --- | --- |
| Patient full name and payment reason sent to Stripe | `server/modules/revenue-protection.ts`, `server/modules/payments/checkout.ts` | Patient information to a vendor with no BAA |
| Eligibility requests use placeholder birth date, provider number and mental-health service code | `server/modules/revenue-protection.ts` | Wrong results, and false sensitive data about real people |
| Failed voice-vendor deletions are not retried; calls with nothing stored locally are never deleted at the vendor | `server/lib/receptionist/privacyLifecycle.ts` | Data outlives its retention period. Check against PR #83 |
| No route to export and destroy a departing clinic's data; offboarding is only a plan | Platform routes | The BAA's return-or-destroy clause cannot be met |
| SendGrid adapter usable for patient email | `server/lib/commsProvider.ts` | Not a covered service |
| Any open support session for a clinic lets another platform administrator use it, and most platform changes to a clinic need none | `server/modules/platform/pilot.routes.ts`, `server/modules/platform/routes.ts` | Access to patient data is not tied to a person's own recorded reason |
