# Reviewed check-in operations

All endpoints below use the existing authenticated admin session and same-origin write protection. Workbook IDs are resolved from the canonical race registry. No migration, waiver baseline, identity reconciliation, or live email is applied merely by loading the panel. The production workbook must not be used as a test fixture.

## Stable rows and later registrations

Run `PATCH /api/race-admin/admin-check-in` with `{raceId, action:"initialize", apply:false}`. Review the returned blockers, `identityReview`, projection, and `planVersion`. Every nonblank raw registration counts, including malformed and unassigned registrations; no payment/status filters apply.

Unique individual emails receive race-scoped stable keys. Duplicate/shared-email registrations require explicit reviewed mappings, supplied identically in the dry-run and apply request:

```json
{"registrationFingerprint":"fingerprint from identityReview","assignmentRow":3,"checkInRow":3,"identityConfirmed":false}
```

The mapping is corroborated by email and the assignment's `Source Row`, not selected using a first-name or first-email match. Use `identityConfirmed:false` for an unnamed guest. Identical names/emails/timestamps cannot be mapped safely: obtain an immutable registration ID and reconcile before launch. Do not guess the guest's assigned name.

A distinct raw registration sharing another registration's email can be explicitly reviewed as unassigned with `assignmentRow:null` and `checkInRow:null`. This is accepted only when its unique registration fingerprint resolves and no assignment claims its raw Source Row. Use `identityConfirmed:false` while its individual identity remains unresolved. Initialization allocates its own stable key and blank-assignment row; it never borrows the other registration's bib or heat. Missing assignment/identity issues continue to block check-in and pass email until the existing workbook workflow and reviewed reconciliation resolve them. A conflicting assignment blocks this unassigned review.

Only after review, apply with `{raceId,action:"initialize",identityMappings:[...],apply:true,confirmation:true,expectedPlanVersion:"reviewed hash"}`. This additionally requires the durable coordinator, `CHECK_IN_WRITES_ENABLED=true`, and `CHECK_IN_SHEET_EDITOR_EMAIL` identifying the authorized service-account editor. The first request in the atomic Sheets batch duplicates the original Check-in Morning worksheet as a dated/fingerprinted backup. The second request freezes its captured displayed identity and status values, including A/I/J checkbox booleans; SORT/FILTER/OR and note formulas in the backup become static values before the operational projection changes. Later roster edits therefore cannot rewrite historical backup identities or statuses. The migration records and verifies the backup name and sheet ID. In the live worksheet, A/J status inputs and I/K formulas/formatting are preserved. B:H become materialized, protected, fixed rows. The protected `Check-in Keys` sidecar contains the reviewed key, identity snapshot and source name/timestamps; do not manually sort or edit it.

The same reviewed initialize flow supports new raw registrations after initialization: append new stable rows and keys, preserving every existing athlete's flags and row. It creates another verified backup. It does not move, recycle, or rebind a checked-in row. Ordinary unchecked assignment changes use the panel's explicit **Review updated details** action, which refreshes that person's existing row only.

## Confirming an unnamed guest

The dashboard is not an identity editor. Confirm the guest's actual name with the individual; correct their own records in the existing Raw Data and Heat Assignments workflow. Preserve email, registration timestamps and assignment Source Row. Do not edit the protected check-in projection or key sidecar.

An authenticated operational reviewer then requests:

```json
{"raceId":"miami-2026-12-20","action":"reconcile-identity","participantKey":"existing immutable key","rawRow":3,"assignmentRow":3,"apply":false}
```

Review `from`, `to`, `blockers`, and `planVersion`. Apply the same selection with `apply:true`, `confirmation:true`, `expectedPlanVersion` and a unique `operationId`. Both canonical source names must agree, their email/timestamps and Source Row must corroborate the original reviewed registration, and neither check-in flag may be true. A stale, colliding, checked-in or ambiguous selection is denied. Only an unconfirmed individual identity can use this operation. It updates the keyed identity projection while preserving the immutable participant key and A/J flags; no source registration is edited by the API. The guest's waiver remains required/unknown until staff separately confirm physical receipt.

## Waiver baseline

Set the private deployment secret `CHECK_IN_WAIVER_EXCEPTIONS_JSON` to an approved JSON object with `raceId`, `exceptions` (exact full names), and `pendingGuestRegistrationNames` (exact raw placeholder labels). The baseline fails closed if configuration is absent, malformed, duplicated or belongs to another race. Keep the real approved values out of this public repository and logs. An operator-only file can live under gitignored `.local/` with mode 0600; the application does not automatically read local files or enable a baseline.

Run `PATCH /api/race-admin/admin-check-in-waiver` with `{raceId,action:"import",apply:false}`. The private approved exception list uses unique exact normalized full-name matches. A privately configured raw guest placeholder, once explicitly mapped, is conservatively required/unverified; its assigned name is not treated as confirmed. Alternatively specify reviewed `guestParticipantKeys`. Any unresolved exception blocks applying the baseline.

Apply only an approved complete review with `apply:true,confirmation:true,baselineApproved:true,expectedPlanVersion`. Import fills unset waiver records and never overwrites an individual staff receipt/reflag. Waiver changes are race-scoped coordinator records with provenance; no SweatPals/raw acknowledgment is overwritten.

## Unknown outcomes and source editing

Mutation intents are durable. A timeout is not reported as success. A different operation ID cannot bypass an unresolved prior operation for that athlete. The admin payload includes `pendingMutation` metadata for reconciliation; mail eligibility skips unresolved rows. Replaying the original operation can complete by fresh authoritative readback when the desired state is already persisted, without another Sheets write. If the source disagrees, stop and reconcile the original operation; do not blindly retry using a new ID.

Admin check-in atomically sets J and protects that athlete's raw/assignment rows. Undo atomically clears A and J and removes only that athlete's source protections. A sheet owner can bypass Google protected ranges; source identity/assignment drift is detected and blocks unsafe writes/sends. Manual A-column check-ins remain visible and authoritative, but a manual change cannot synchronously invoke source protections: ops must freeze that person's source rows when using this fallback. Never reorder the protected projection/key mapping or restore a whole backup over live check-ins. Reconcile by identity, keeping the current flags.
