# Clinic payment settings

Approved by the owner on 2026-12-29 ("yes" to: per-clinic settings, any other provider by payment link, Stripe as the only automatic provider for now). Code references are to `origin/main` a929a86.

## Why

- Only Stripe works. Square, Authorize.Net, Clover and PayPal are in the code but return "unavailable".
- One platform-wide Stripe key (`providerValue('payments', 'secretKey')`) takes every clinic's patient payments into the same account.
- Clinics use different providers and need their own settings.

## Goals

1. Each clinic has its own payment settings, managed in Platform Admin.
2. Any provider can be used by entering its name and a payment link. Staff mark payments collected.
3. Stripe confirms payments automatically, using the clinic's own secret key and webhook secret.

## Not doing

- No configurable gateway (caller-entered API addresses, field mappings or signature rules).
- No new automatic providers. No settings screen for clinic staff. No currency change (stays USD).

## Approaches considered

| Approach | Trade-off | Verdict |
| --- | --- | --- |
| Payment link per clinic | Works with any provider; no automatic confirmation | Chosen |
| Built-in connection per provider | Automatic confirmation; each provider is separate work and needs a test account | Chosen for Stripe only |
| Configurable gateway | Flexible; cannot be tested, a wrong mapping can show an unpaid bill as paid, and lets a setting make the server call any address | Rejected |

## Design

**Storage.** Reuse `PaymentProviderConnection` (unique per clinic and provider). One active connection per clinic. `providerKey` is `stripe` or `link`; `displayName` is the provider's name. Secrets are encrypted with the existing helper in `server/lib/security.ts` and held in `configuration`. The link is stored in `configuration`, https only, with no patient data added to it.

Confirm before assuming no migration: the table has row-level security that stops one clinic reading another's row, and the runtime and platform database roles can write to it. If not, add an additive migration and say so.

**Platform Admin.** A payment settings panel on the clinic's page: choose Stripe or payment link, enter the values, turn off. Secrets are write-only; reads show only which fields are set. Requires a live support session opened by the acting platform user, and writes an audit event. Put the routes in a new file under `server/modules/platform/` (PR #81 edits `routes.ts` and `auth.ts`).

**Choosing the provider.** The payment provider is picked from the clinic's connection, at every place that calls `createPaymentProvider()`. With no connection: mock mode keeps the mock provider (demo); otherwise the clinic gets "payments not set up". **The platform-wide Stripe key is no longer used for clinic payments.**

**Payment link.** The payment request gets the clinic's link as its URL and stays unpaid until a permitted role marks it collected (`PATCH /payment/:id/status`, already restricted and already writes the ledger). It must never become paid by any other route.

**Stripe webhook.** Each clinic's Stripe account signs with its own secret, so the webhook address must identify the clinic. Verify the signature with that clinic's secret before any write, and refuse an event whose payment belongs to another clinic. Reading the secret may be the only thing done before verification.

**Screens that report "payments configured"** (`operations/routes.ts`, `settings/routes.ts`, `providerRails.ts`, `deposits.ts`, `providerConsole.ts`) must answer per clinic. No response may include `configuration`.

## Tests required (failing first)

- Clinic A's payment uses A's key; clinic B's uses B's; a clinic with none sends nothing.
- No read returns a secret, and clinic A cannot read B's connection.
- A webhook signed with A's secret cannot change B's payment; a bad signature changes nothing.
- A link payment stays unpaid until marked collected; a role that may not collect is refused.
- Saving settings without a support session is refused.

## Known limits (tell the owner, do not hide)

- A payment link is the same for every patient, so it does not fill in the amount or match the payment back. Staff match it by hand.
- The clinic's webhook address must be added in the clinic's own Stripe account. Show it in the panel.

## Left to the builder

Route names, panel layout, and how the webhook address identifies the clinic.
