# Miami check-in: implementation and launch procedure

This branch adds the staff workflow to the existing athlete/Race Admin application. It does not modify the separate photo app, production Sheets, sender configuration or scheduler merely by installing/building/previewing it. Defaults are read-only and email disabled. No sample athletes exist in production paths.

## Local verification

```sh
npm ci
npm test
npm run check
npm run check-in:readiness
npm run check-in:preview
```

The last command serves fictional athletes on **127.0.0.1:4187/races only**. Its check-in changes live in process memory and disappear on restart. Email actions cannot send. It removes the production analytics script. This standalone script is never exposed as a deployed route and never loads Google, database, or email credentials. It is not a production-mode fallback.

This is a plain JavaScript/static Vercel app. There is no Next.js build or transpilation step. `check` validates every deployed API/browser module and local operational script; tests verify state transitions and authorization. Mocked Sheets/provider tests are not proof of actual Google permissions, database/session pooling behavior, inbox delivery, or race-day load.

## Admin-first rollout

Staff check-in is the first release priority. Email delivery, domain verification, provider plans, campaign approvals and scheduler setup are a separate second phase; keep all mail/scheduler flags false during the admin pilot. A racer can identify themselves at the desk by name/bib without an email pass.

The admin release still requires a restricted direct/session database connection, reviewed keyed-row migration and backup, approved waiver baseline, source protections and successful check-in/undo on the private staging copy. Missing/ambiguous heat assignments remain visible and require individual reconciliation before their check-in action can be enabled. Do not borrow another registration’s heat details merely because they share an email address.

The standalone feature-branch preview exposes a branch-gated sign-in page using the existing admin password; production continues using the central admin portal. Advanced setup controls review and apply rows/waivers with a fresh plan version and explicit approval.

## Configuration review

Add keys from `.env.check-in.example` to the ATHLETE project's deployment settings, separately for staging/production. Do not paste secrets into chat, logs, source control or a browser preview. Do not assume photo-project credentials are available to this project.

- `CHECK_IN_DATABASE_URL`: dedicated PostgreSQL database/application credentials with certificate validation enabled. Use a direct endpoint or a **session-mode** pool endpoint. Transaction pooling breaks session advisory locks and is unsupported.
- `CHECK_IN_DATABASE_SESSION_MODE`: explicitly `direct` or `session` only after endpoint verification.
- `CHECK_IN_WRITES_ENABLED`: initially `false`; explicit operational gate for mutations/migrations. GET and initialization/waiver dry-runs remain read-only.
- `CHECK_IN_SHEET_EDITOR_EMAIL`: the existing OIDC Google service-account editor, not a staff person's email. Protected identity/source ranges allow this editor. The account needs the necessary Sheets write/protection permissions.
- `CHECK_IN_WAIVER_EXCEPTIONS_JSON`: the approved private exception list; required before waiver baseline review/import. Keep athlete names/statuses out of this public repository.
- `CHECK_IN_EMAIL_PROVIDER`: `resend` or `sendgrid`; missing retains the original Resend default, while empty/unknown values fail closed.
- `CHECK_IN_RESEND_API_KEY` or `CHECK_IN_SENDGRID_API_KEY`: private API credential for the selected provider only. Keeping another provider credential does not enable automatic fallback. Never use a mailbox password.
- `CHECK_IN_EMAIL_FROM`, `CHECK_IN_EMAIL_REPLY_TO`: independent sender identity and reply destination. Use a provider-verified address such as `Urban Iron <passes@urbaniron.co>` for From; Reply-To may stay `jake@urbaniron.co`. These are examples, not addresses provisioned by this branch.
- `CHECK_IN_EMAIL_FROM_VERIFIED=true`: ops attestation after provider domain verification and SPF/DKIM/DMARC review. This flag does not itself inspect DNS.
- `CHECK_IN_EMAIL_ENABLED`: initially `false`. Test sends require this plus verified sender and durable ledger; production campaigns additionally require per-campaign approval.
- `CHECK_IN_EMAIL_TEST_RECIPIENTS`: defaults to jake@urbaniron.co. Test action requires the explicitly entered authorized address and sends only there; no BCC.
- `CRON_SECRET`: independently generated scheduler Bearer credential.
- `CHECK_IN_EMAIL_SCHEDULER_ENABLED`, `CHECK_IN_EMAIL_SCHEDULER_VERIFIED`: initially `false`. Verify actual scheduler configuration, precision, plan/runtime and request authorization before attesting. Arming/automated sends require both flags and the secret.

`npm run check-in:readiness` checks presence and gates only; it does not connect, migrate, send or prove external readiness. All authenticated admins may approve launch after the readiness checks and successful test. No new roles or named-staff attribution are introduced.

## Durable coordination migration

Review/apply `migrations/0001_check_in_runtime.sql` through the database's approved migration channel. No automatic application migration runs on app start. The private schema/table contains coordination intents, waiver provenance, audit and email claims; the operational Sheet remains authoritative for effective check-in. It is not a second participant database.

Grant the runtime role only schema USAGE and table SELECT/INSERT/UPDATE, not schema creation, table deletion, superuser or unrelated tables. Example after creating an actual dedicated application role (replace `checkin_app_role` with the reviewed role identifier):

```sql
GRANT USAGE ON SCHEMA urban_iron_checkin TO checkin_app_role;
GRANT SELECT, INSERT, UPDATE ON urban_iron_checkin.runtime_state TO checkin_app_role;
```

The primary key is `(race_id, namespace, state_key)`. RLS is enabled/forced against the race scope set on the pinned session. Every query also binds race ID explicitly. A two-connection application pool bounds each instance's connections. Session advisory locks serialize work per race; intents are autocommitted before Sheets/provider calls so crashes cannot roll them back. Unknown outcomes remain reviewable, never blindly retried. The application discards a DB connection if lock cleanup fails. Prove this on the selected database with two independent staging clients before launch.

## Source and identity reconciliation

Canonical registry resolves the workbook and tabs server-side. User-approved rule: **every nonblank Raw Data registration is eligible**, including free/test/refunded-looking rows; payment/status fields never silently exclude people. Malformed rows and valid registrations without assignments remain visible with issues. Counts are event-wide and independent of table filters.

Preflight read on Dec16 found 126 raw registrations and 123 assignment rows. Seven named missing-waiver entries match uniquely. One purchaser's second-ticket guest is a placeholder sharing the purchaser's email; an assigned provisional name is not identity confirmation. Duplicate/shared emails and identical registration records need reviewed individual mapping; do not choose a first bib/name/email match. Identical rows without an immutable identifier cannot safely be auto-disambiguated.

1. Open the authenticated Check-in setup/reconciliation details and run initialization dry-run (`PATCH admin-check-in`, action `initialize`, `apply:false`). It returns plan hash, safe projection, counts, blockers and identity review.
2. Confirm explicit `identityMappings` for shared-email records using the reported registration fingerprint, corroborated assignment row/source row, matching check-in row and `identityConfirmed` status. Source row alone is not identity. Do not mark the placeholder guest confirmed until ops verifies the actual person.
3. Export the reviewed dry-run and current A/J effective state to approved private operations storage; review the complete workbook backup/permissions. Apply only after staging validation with `confirmation:true`, `apply:true`, and the exact fresh `expectedPlanVersion` (plus reviewed mappings).
4. The first atomic Sheets request duplicates the existing Check-in Morning tab as a named backup and freezes its captured values before materialization. The same batch replaces B:H moving formulas with fixed identity/details values and adds the twelve-column Check-in Keys mapping. Existing live A/J inputs and I/K formulas are preserved. New stable rows receive I/K formulas. Neither Raw Data nor heat assignment values are rewritten by initialization.
5. Identity projection/key mapping ranges are protected; checked-in raw/assignment rows also get protection. Google Sheet owners can bypass protection, and authorized service automation can still edit. Brief ops and the heat agent to respect checked-in locks; source mismatch blocks safe action rather than silently redistributing flags. Do not sort/reorder protected rows or bypass protection during operation.
6. Re-run reviewed initialization to append newly eligible registrations without shifting existing keyed rows/flags. For unchecked changed details, staff can review the from/to values and Refresh registration details from the canonical workbook. Checked-in details require confirmed undo first. Guest identity reconciliation uses the explicit reviewed reconciliation API in [the reconciliation guide](../check-in-reconciliation.md); never edit raw names in the check-in tab.

## Waiver baseline

The private, user-approved exception list contains seven named registrations and one second-ticket guest whose identity is unconfirmed. Keep individual waiver status and names out of this public repository. Load the reviewed list through the private operational configuration described in the reconciliation guide.

Run `PATCH admin-check-in-waiver` with `action:'import'`, `apply:false` after identity initialization. Review all exact matches and the guest's stable placeholder key. Apply requires the fresh returned plan version, explicit confirmation and `baselineApproved:true`. It fills only previously unset waiver records; individual physical-receipt confirmations or reflags are not overwritten. Unknown remains required, and signed is not inferred from price or a SweatPals checkbox. A physical receipt changes only operational waiver provenance; no signature images/documents are stored. Do not claim the provisional guest name was verified.

## Staff operation

- In Overview, manually open/close Check-in. Pickup hours: Saturday Dec19 approximately 08:00–16:00 EST; Sunday Dec20 approximately 06:00–10:00 EST. Email times are separate.
- Find the athlete by name/bib, confirm identity, collect paper waiver if required, distribute materials, then Check in. Server verifies the gate, race, stable key, current version and waiver. Check in writes only J; I remains OR(A,J).
- Done opens the exact reversal prompt with name/bib. Confirm clears both A and J in one batch and verifies I is false. Waiver receipt remains signed; athlete detail lock is removed.
- A checkbox entered manually in the Sheet is authoritative and appears on refresh. Legacy manual timestamps are reported unavailable, never fabricated. Manual A edits cannot synchronously trigger app locks or audit; refresh before acting. Google owner edits cannot be serialized by an application DB lock.
- Public Miami race tokens cannot mutate check-in. Existing athlete pass stays readable with staff-directed instructions. Other races' public endpoint behavior is preserved; the legacy browser UI is read-only.
- Stale/error states disable actions. No offline success is fabricated. If unavailable use the controlled paper roster or existing A checkbox, verify stable identities and reconcile before app/email use resumes.

## Email launch and operation

Default schedules in America/New_York:

| Campaign | Local start | UTC | Expiry |
| --- | --- | --- | --- |
| Saturday | Dec19 07:00 EST | 2026-12-19T12:00Z | Dec19 17:00 EST |
| Sunday | Dec20 05:00 EST | 2026-12-20T10:00Z | Dec20 10:00 EST |

These are campaign START times, not a promise that the whole audience is accepted instantaneously. Jobs process at most ten recipients or 45 seconds per invocation, checking fresh source status before each send and resuming durably. Metadata + batched values + formula validation currently cost about three Sheets calls per snapshot (additional canonical-registry reads apply). Polling coalesces for five seconds per warm instance; all mutations/mail remain fresh. Measure real quota use, latency and staff-device concurrency. At ten recipients/minute, 123 athletes take about 13 minutes only if actual quota and latency allow it. This implementation has not been race-load validated.

Audience totals labeled **currently eligible** and **need attention** are live previews of the latest roster, including on completed campaign cards; they are not stored snapshots of the original campaign audience. Accepted, failed, unknown, skipped, invalid and attempted totals come from the durable historical attempt ledger and include separately reviewed retry attempts. Duplicate sends are prevented by durable claims, but a count of suppressed duplicate requests is not measured or exposed.

1. Preview the exact shared renderer for current athletes, including long names/bibs, single-word names, images off and mobile. Test Jake's inbox only. Verify Gmail and iOS Mail in dark/light mode; the HTML is real text with an equivalent plain-text alternative.
2. Verify sender/provider feedback. Provider acceptance is logged as **Accepted**, not Delivered. Delivery/bounce webhooks are not connected in this pilot; use the provider dashboard to verify actual outcomes. Never fabricate Delivered status.
3. Opt in to the minutely scheduler by merging the cron entry from `vercel.check-in-cron.example.json` into the reviewed production Vercel config on a plan supporting minutely precision. The sample is not automatically deployed. Endpoint is `/api/check-in-email-job`, GET/POST with `Authorization: Bearer <CRON_SECRET>`. Existing config sets 120s maximum duration; verify the actual plan supports it. Set scheduler flags only after observed staging execution.
4. Review fresh audience counts, invalid rows, sender/template and race. Any authenticated admin can Approve launch. A successful test tied to the current sender/template is required. Send now uses the same campaign identity as scheduled work, preventing a second scheduled send to an accepted recipient.
5. Missing waivers do not suppress valid pass emails. Missing/ambiguous identity, invalid contact, missing assignment or unsafe source skips live sends with a visible reason. Sunday reevaluates current check-in independently. Undo requalifies for a FUTURE campaign, not an automatic replay of a completed campaign.
6. Pause/cancel stops subsequent batches; already accepted mail cannot be recalled. Retry only a confirmed failure. Unknown/interrupted outcomes require provider reconciliation; individual resend cannot bypass an unknown acceptance. Repeated intentional resends require a new operation and confirmation; checked-in resend requires explicit override.
7. No blind automatic provider retry. Resend additionally offers a 24-hour provider idempotency window. The SendGrid adapter has no provider idempotency guarantee; both use the same permanent application ledger. Losing the coordinator or deleting attempt history would invalidate duplicate protection.

## Release and rollback

Before the admin-only release: resolve the identity report, verify backup and stable row protections, approve the waiver baseline, validate physical waiver actions and both-source undo in staging on two devices, run the full regression suite, check 360/390/430 mobile and 1024/1440 desktop, and measure Sheets latency/quotas. Keep email and scheduler disabled. The later email release separately requires sender/domain verification, an appropriate provider plan, scheduler/provider quotas, observed test delivery and explicit campaign launch approval.

Rollback: close Check-in, disable write/email/scheduler flags, cancel/pause pending campaigns and stop scheduler invocations. Keep the new audit/claim records and worksheet backup. Return to controlled manual A-column/paper operations. Do not wholesale restore a workbook over live check-ins or delete accepted mail claims. Reconcile per athlete before reopening. The public pass stays read-only. Production has not been modified by the implementation/testing steps.

## Verification record — Dec16 implementation review

- Full Node suite: **100 tests passed**, no failures. Covers admin/origin denial, cross-race token rejection, keyed migration/backup freezing, baseline configuration fail-closed, waiver gate, two-source undo, stale versions, unknown/replayed writes, source changes, durable claim ordering, email idempotency, failed-only retries, unknown-outcome blocking, pauses and bounded jobs.
- `npm run check`: 38 JavaScript modules parsed; `git diff --check` clean. This static Vercel application has no compilation command.
- Synthetic browser: 360/390/430px phones and 1024/1440px desktop/tablet; no page overflow at tested widths, 44px row action targets, keyboard focus, empty search, required waiver denial, physical receipt, check-in and confirmed undo. Exact shared email renderer visually checked on desktop/mobile, including Create branding; replacing the hidden initial iframe fixed a blank preview lifecycle issue without relaxing its sandbox.
- No real athlete email, workbook mutation, production database migration or production deployment was performed. Runtime concurrency tests use independent mocked sessions, not a selected live PostgreSQL service. Actual Sheet formula/protection behavior, session pooling, concurrent staff devices, quotas, runtime precision and inbox delivery require staging proof.
- Dependency audit reports the existing baseline of 8 advisories (4 moderate, 3 high, 1 critical) in pre-existing Vercel/Google dependency chains, including cross-spawn's Windows-specific issue. None are attributed to the added pg dependency. Dependency upgrades remain the repository's existing maintenance task; this pilot does not claim a clean dependency audit.
- Deferred: delivery/bounce webhooks, historical audience snapshot reporting, automated unknown-outcome reconciliation and load certification. Accepted provider requests are never labeled Delivered. Shared/duplicate identities and an unconfirmed second-ticket guest require explicit operational review.

## Changing sender or provider

The sender mailbox is independent of the delivery service. The administration screen displays the selected provider, From and Reply-To without exposing credentials. Edit the private deployment settings to change these; the UI intentionally does not collect API keys.

1. Pause active campaigns and verify any in-flight or unknown requests with the original provider.
2. Set `CHECK_IN_EMAIL_PROVIDER=resend` or `sendgrid`, the matching credential, and the desired From/Reply-To. Set email/scheduler gates disabled and sender-verification attestation false while configuring. Verify the owned domain/sender with the selected provider before attesting again.
3. Deploy the updated configuration to staging, enable email for an authorized test, and send the pass to the approved test inbox. A provider, From or Reply-To change invalidates previous test/launch approval. Active campaign cards show Review required; accepted/skipped/unknown history is retained. Completed campaigns cannot be re-armed.
4. Review and approve the remaining campaign. Already accepted athletes are not replayed when the provider changes; unknown outcomes still require reconciliation. Sender changes do not change athlete eligibility, templates or campaign claim keys.

Resend adapter uses its [Emails API](https://resend.com/docs/api-reference/emails/send-email) with an Idempotency-Key. SendGrid adapter uses its [Mail Send API](https://www.twilio.com/docs/sendgrid/api-reference/mail-send/mail-send), including plain text and HTML, and records 202 as provider acceptance. No automatic provider failover, provider SDK or new dependency is required. A future service adds one adapter plus explicit capability/configuration validation and outcome tests.

Beehiiv was evaluated against its [Send API guide](https://www.beehiiv.com/support/article/36759164012439-using-the-send-api-and-create-post-endpoint) and [Create post endpoint](https://developers.beehiiv.com/api-reference/posts/create). These create publication posts using subscriber audiences and a fixed email wrapper/footer; they are not a drop-in arbitrary-recipient HTML transaction contract. Beehiiv remains a candidate for newsletter communications or a separately reviewed automation integration. It is not an enabled pass provider, and this work creates no subscribers or automations. Before adding it, prove shared-email/individual athlete separation, current heat personalization, timely suppression/cancellation, permissions/subscription behavior and reconciliation of unknown sends.

Provider follow-up verification: **116 tests pass**, including real adapter HTTP payload normalization and distinct old/new deployment instances. All 40 JavaScript modules parse. No live provider or environment operation was performed; selected-service domain verification and inbox delivery remain staging gates.

## Admin-first staging update — Dec17

The private staging registry and workbook are separate copies with access restricted to the owner and existing portal service account. A free Neon staging database is provisioned with the reviewed schema and a dedicated non-owner runtime role. Direct TLS connections were verified with two independent client pools: concurrent race mutation denial, cross-race read/write isolation, committed intent readback and release/recovery after a disconnected session all passed. Synthetic proof rows were removed; no athlete records were written during those database checks.

The exact feature branch has staging-only registry/database/waiver configuration; email and scheduler remain disabled. Hosted inspection caught the flattened-public-output asset routing and missing standalone preview login. Follow-up fixes add scoped preview login, reviewed setup controls and explicit unassigned shared-email identities without borrowing another registration’s assignment. The current full suite passes **132 tests**, with **41 JavaScript modules** syntax checked. Actual hosted Sheets initialization/protection and staff-device check-in/undo are still pending; this is not production acceptance or load validation.

Hosted setup follow-up: a dedicated keyless staging Google identity now has only copied-workbook sharing and preview-workload impersonation. Production workload bindings were not expanded. The authenticated hosted roster read succeeds. Initialization's first unverified apply created no durable intent, backup or keyed worksheet. Follow-up fixes release the race lock before responding and pause background polling during setup; pre-initialization warnings are summarized, with details kept in Advanced setup. Curated setup errors remain visible. Regression suite: **140 tests pass**, 41 modules parse. Re-test the real staging apply before any production migration.
