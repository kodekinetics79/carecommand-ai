# Subprocessor register

> **DRAFT: FOR LEGAL REVIEW.** Vendor terms change. Read each vendor's current agreement before relying on any line here.

As of 28 December 2026, `main` at `659564f`. The repository holds **no record of any signed BAA**. The owner must confirm the status of each.

## How far to trust each vendor claim

| Mark | Meaning |
| --- | --- |
| **Page** | Read on the vendor's own page |
| **Summary** | Web-search summary of the vendor's pages. The page itself was not opened |
| **Secondary** | Web-search summary that rests on third-party sources |

What data each vendor receives comes from reading the code, not from watching live traffic.

## Vendors that receive, or can receive, patient data

| Vendor | Purpose | Patient data it gets | BAA offered | What it takes | Trust |
| --- | --- | --- | --- | --- | --- |
| **Neon** | Database | Everything the product stores | Yes | Scale plan. Accept in the console, then enable per project (cannot be undone, restarts compute). Surcharge of 15% announced; Neon pages disagree on whether it is billed yet. The Data API is outside the BAA | Summary ([HIPAA guide](https://neon.com/guides/hipaa-compliant-applications), [plans](https://neon.com/docs/introduction/plans)) |
| **Vercel** | Web app and API | All API traffic; runtime logs | Yes | Pro: buy the HIPAA BAA add-on in Billing settings. Enterprise: through sales | Page ([security and compliance](https://vercel.com/docs/security/compliance)) |
| **Render** | API, background worker, Redis | All API and job traffic; queued job data; logs | Yes | Scale or Enterprise workspace (Scale $499/month) plus a 20% fee on usage. Cannot be reversed. Covers Postgres and Key Value. **The current blueprint uses free plans** | Summary ([HIPAA on Render](https://render.com/docs/hipaa-compliance), [pricing](https://render.com/pricing)) |
| **Redis provider** (if not Render) | Job queue, rate limits | Job envelopes and identifiers | Confirm | Depends on the provider in use. Production choice not verified | U |
| **Retell AI** and its model, speech and telephony sub-vendors | Voice receptionist | Caller speech and voice; names; phone numbers; appointment date, time, clinician, service and location. On outbound calls, name and appointment details are sent before the person answering is verified | Yes, reported | Self-service click-through, reported at no extra cost. Retell's terms on retention and on training with customer data still need review. The code sets agent storage to `basic_attributes_only` | Secondary ([Retell](https://www.retellai.com/blog/do-retell-ais-voice-agents-have-hipaa-compliance-and-baas), [third party](https://telnyx.com/ai-agents/soc-2-compliance)) |
| **Twilio** | SMS, voice | Phone numbers; message text | Yes, for eligible services | **Security or Enterprise Edition** plus the Business Associate Addendum, and Twilio's HIPAA configuration rules. SMS and Voice eligible. US-number limits reported in an older Twilio guide | Summary ([HIPAA accounts](https://www.twilio.com/docs/iam/twilio-editions/hippa), [architecture guide](https://docs-resources.prod.twilio.com/documents/architecting-for-HIPAA.pdf)) |
| **WhatsApp** (Meta, through Twilio) | Messaging | Phone numbers; message text | **No** | Twilio's guide excludes WhatsApp for patient data. **Keep it off** | Summary (same guide) |
| **Email provider** (not yet chosen) | Email, password reset | Addresses; subject and body | Depends | The code supports SMTP or an HTTP email API. **SendGrid is not HIPAA eligible; do not use it for patient email.** Candidates reported to sign a BAA: Amazon SES (through the AWS BAA), Paubox, Mailgun (conditional) | SendGrid: Summary ([SendGrid](https://www.twilio.com/docs/sendgrid/ui/account-and-settings/hipaa-compliant)). Others: Secondary |
| **Stripe** | Payments | Payer contact; amounts; **today also the patient's full name and the payment reason** | None found | Card processing may fall under the HIPAA payment-processing exception (45 U.S.C. 1320d-8). Counsel must confirm. Stripe's terms tell users to keep patient health information out, and prohibit it in Billing and Invoicing. **Remove names and clinical reasons before real use** | Summary ([general terms](https://stripe.com/legal/ssa), [service terms](https://stripe.com/legal/ssa-service-terms)) |
| **Stedi**, then insurers | Eligibility checks | Name, member ID, payer, internal patient ID | Yes, reported | Accept online when moving to a paid plan; limited to accounts marked for HIPAA. Sandbox is not for real data | Secondary, results about two years old ([settings](https://www.stedi.com/docs/healthcare/account-settings), [BAA](https://www.stedi.com/docs/legal/BAA)) |
| **OpenAI** | AI features | None unless `AI_ENABLE_PHI=true` (default off) | Yes | BAA accepted in the account, with the retention setting it requires; only listed endpoints | Summary ([BAA](https://cdn.openai.com/osa/baa.pdf), [eligible products](https://help.openai.com/en/articles/20001069-hipaa-eligible-products-and-functionality)) |
| **Anthropic** | AI features | None unless `AI_ENABLE_PHI=true` | Yes, for eligible organisations | An authorised representative accepts it in the Console (one-way), or through sales. Some features excluded | Summary ([API and data retention](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention)) |
| **Ollama Cloud** | AI features | None unless `AI_ENABLE_PHI=true` | **None found** | Do not send patient data | Secondary ([third party](https://leanopstech.com/blog/local-llm-hipaa/)) |
| **Sentry** (optional, not installed) | Error reports | Should be identifiers only; error text could carry patient values | Yes | Business plan or higher; accept in organisation settings | Summary ([Sentry help](https://help.sentry.io/account/legal/will-you-sign-a-business-associate-agreement/)) |
| **Trace collector** (optional) | Performance traces | Should be identifiers only | Depends | Choose a vendor with a BAA, or host it yourself | [Observability notes](../OBSERVABILITY.md) |

## Should receive no patient data

| Party | Condition to keep it that way |
| --- | --- |
| GitHub and CI | No patient data in code, fixtures, issues or logs. The repository is private since 28 December 2026 and was public before |
| Expo / EAS (mobile builds) | Builds the app only. Re-assess before adding push notifications or crash reporting |
| AI coding assistants | Never used against real patient data or production logs, unless covered by a BAA |
| Translation services (MyMemory, DeepL, Google) | The runtime route is retired; keep it retired |
| Square, Authorize.Net, Meta and Google app settings; device and remote-monitoring vendors | Configuration or demo only in the code today. Add to this register before connecting |

## Owner to complete

List the company's own tools that may receive patient data from clinics: email, chat, help desk, document storage, screen sharing, and any contractor or support staff with production access. Each needs a BAA or a rule that keeps patient data out.

## Before adding or changing a vendor

1. Record what data it gets and why the minimum is that much.
2. Sign the BAA, on a plan it covers, before the first real record.
3. Update this register and Schedule B of the [clinic BAA](clinic-baa-template.md), and give clinics the notice that agreement requires.
