# Inventory Epoch-2 Cutover Runbook

Purpose: safely move each tenant branch from legacy inventory writers to governed epoch-2 creation receipts. Run once per branch with legacy rows. This is an operator-controlled change and must be rehearsed in a production-like environment first.

## Preconditions

1. Record tenant ID, branch ID, release SHA, migration checksum, operator, approver, start time, and change ticket.
2. Confirm the migration is applied and application health is stable.
3. Confirm `INVENTORY_IDEMPOTENCY_KEYRING` contains approved versioned 256-bit keys and `INVENTORY_IDEMPOTENCY_ACTIVE_VERSION` selects the active key. Never place keys in the ticket or logs.
4. Stop and drain every old binary, worker, replay job, retry queue, and external client capable of issuing legacy inventory creates. Verify by deployment inventory and traffic/queue telemetry.
5. Export counts only—not PHI or inventory free text—for epoch-1 items and cutover state. Back up according to the approved database recovery procedure.

## Reconcile known legacy retries

For every legacy create whose original idempotency key and exact original request are known and reviewed, an authorized OWNER/ADMIN/MANAGER calls:

`POST /v1/inventory/{itemId}/legacy-receipt`

Required headers/body:

- `Idempotency-Key`: the original UUIDv4 or canonical 32-byte base64url key.
- `originalCreation`: the exact original normalized creation payload.
- `stockHistoryReviewed: true`.
- `evidenceReference`: non-PHI change/ticket reference, 8–80 allowed characters.
- `confirmation: BIND_REVIEWED_LEGACY_ITEM_TO_THIS_KEY`.

Expect HTTP 201 and `state: legacy_receipt_bound`. A conflict, authorization error, mismatched request, missing evidence, or unknown key is a stop condition; do not invent or reuse a key.

## Activate the branch

After all old writers are proven drained and all known retriable creates are bound, an authorized manager calls:

`POST /v1/inventory/cutover/activate`

with:

```json
{
  "branchId": "<branch-uuid>",
  "confirmation": "OLD_WRITERS_DRAINED_AND_LEGACY_RETRIES_REQUIRE_EXPLICIT_BINDING"
}
```

Expect HTTP 200, `activated: true`, and `state: active_with_legacy_ambiguity`. Retain the reconciled-row count and corresponding `inventory.cutoverActivated` audit-event ID.

`active_with_legacy_ambiguity` is intentional: unknown legacy retries are never silently deduplicated. They require an explicit reviewed binding or a clearly identified new-create intent.

## Post-cutover verification

1. Confirm no epoch-1 rows remain in the activated branch.
2. Confirm every bound/new epoch-2 item has exactly one immutable creation receipt.
3. Confirm direct application-role DML remains denied.
4. Create one approved non-production-equivalent canary using a fresh idempotency key and explicit `X-Inventory-Intent: new`; repeat it and verify 201 then 200 with one item/receipt.
5. Reuse the key with a changed payload and verify 409. Submit two same-version stock updates concurrently and verify one success and one 409.
6. Verify cross-tenant, unauthorized branch, inactive user, inactive branch, and direct-DML attempts fail closed.
7. Monitor inventory 4xx/5xx, database errors, audit events, and duplicate reports for the approved observation window.

## Stop and recovery

Stop on unexpected row counts, receipt mismatch, authorization bypass, unexplained duplicate, missing audit event, elevated error rate, or database health degradation. Disable inventory writes at the application/traffic-control layer, preserve logs and request IDs, and escalate under the incident/change procedure.

There is no routine downgrade to an old writer after activation: the migration deliberately has no database default for `writerEpoch`, so an old binary fails closed. Database restore or data repair requires database/security owner approval and a tested recovery plan; do not manually update receipts or writer epochs.

## Evidence to retain

Retain the change approval, drained-writer proof, sanitized before/after counts, API response metadata, audit-event IDs, canary/concurrency results, monitoring window, incidents/exceptions, approver sign-off, and completion time. Do not retain idempotency secrets, credential material, PHI, or raw provider payloads.
