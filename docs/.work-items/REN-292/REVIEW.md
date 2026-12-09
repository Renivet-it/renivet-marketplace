# REVIEW: REN-292 — Build ReWear Karma Points across pickup processing, wallet, email, and checkout

## Executive Result

**REVIEW_FAILED — NO_DRIFT.** The primary workflow and safeguards are implemented on branch `ayanganguly333/ren-292-build-rewear-karma-points-across`. The approved feature contract is not fully evidenced: operator recovery for stale provider-bound reservations is incomplete, and most required feature-specific tests are missing. Base and HEAD are both `d0274dba77a064a074f05af13990a5a31d33f8a1`; governance re-entry is not required.

## Review Scope and Git Evidence

- Retrieved Linear issue REN-292 (High priority, Backlog) and compared the current branch with `origin/master`.
- Repository root: `C:/Personal Projects/renivet-marketplace/.worktrees/rewear-karma-points`.
- Merge base and HEAD: `d0274dba77a064a074f05af13990a5a31d33f8a1`. No PR URL. Application and governance changes are uncommitted on the feature branch.
- Work item `docs/.work-items/REN-292/work-item.yaml` is `READY_FOR_DEV`, `APPROVED`, has no design blockers, and passed governance validation before this review update.
- The implementation adds the request workflow and schema, wallet and ledger, email outbox/worker, checkout reservation and settlement, checkout-group refund handling, account merge migration, and admin/customer UI.
- Static typecheck was attempted but did not finish within the available execution window. A previous attempt reported repository TypeScript diagnostics, including legacy payment/order paths; this review does not claim a clean typecheck.
- Tests were executed outside the review: a full `bun test` run passed with 902 passed and 4 skipped; a later rerun had 901 passed, 4 skipped, and one unrelated festive UI test timed out. The focused ReWear calculation and permission tests passed (8 passed). The review itself did not execute tests.

## Requirement Reconciliation

- `REQ-292-001`–`REQ-292-006`: **PASS** for row-action status/outcome input, validated decimal calculation, additive customer wallet and ledger, retryable impact email, and customer wallet/history UI. Evidence: `src/components/dashboard/general/rewear-requests/index.tsx`, `src/lib/db/queries/rewear-pickup.ts`, `src/lib/rewear/karma.ts`, `src/lib/rewear/karma-email.ts`, and `src/app/(protected)/profile/karma/`.
- `REQ-292-007`–`REQ-292-010`: **PARTIAL**. Server-side basket pricing determines the pre-redemption threshold; order/payment reconciliation verifies checkout group amount and eligible merchandise, and checkout-group capture/refund logic is idempotent. Payment/refund behavior is not covered by the required integration tests. Rupee-valued persisted order totals are converted to paise before comparison in `src/lib/db/queries/karma.ts`, `src/actions/process-order-after-payment.ts`, and `src/app/api/webhooks/razorpay/payments/route.ts`.
- `REQ-292-009`: **PASS** for the dedicated `MANAGE_REWEAR` permission and authenticated self-scoped wallet query; static authorization tests for the new endpoints are absent.
- `REQ-292-011`: **FAIL**. Retry exhaustion and stale reservations generate operational alerts; an admin page displays stuck reservations and instructs staff to verify Razorpay state. There is no authorized, audited resolution action to settle or release a provider-bound reservation after that verification. See REV-001.
- `REQ-292-012`–`REQ-292-013`: **PARTIAL**. Fixed-scale BigInt calculations and merge movement of wallet, ledger, redemptions, pickup ownership, and outbox (including surviving recipient email) are implemented. Merge rollback/conservation and numeric overflow scenarios lack tests.

## Scenario Reconciliation

- `SCN-292-001`–`SCN-292-006`, `SCN-292-011`, `SCN-292-015`, and `SCN-292-017`: **PARTIAL**; core validation and workflow are present, but required API, persistence, authorization, outbox, and overflow tests are absent.
- `SCN-292-007`–`SCN-292-010`, `SCN-292-012`–`SCN-292-014`: **PARTIAL**; server-priced full-balance reservations, grouped payment, and cumulative refund review are implemented, but no checkout/payment/refund integration tests establish callback, concurrency, and compatibility behavior.
- `SCN-292-016`: **FAIL** for the missing authorized recovery action for stuck provider-bound reservations (REV-001); email retry and exhaustion alerts are present.
- `SCN-292-018`: **PARTIAL**; merge state movement and recipient reassignment are present, but atomic overflow/rollback and reservation conservation lack tests.

## Invariant Reconciliation

- `INV-292-001`–`INV-292-008` and `INV-292-011`–`INV-292-012`: **PARTIAL** overall. Transactions, row locks, unique idempotency keys, permission checks, self-scoped reads, merge updates, and bounded arithmetic are visible in code, but financial, access-control, and merge test expectations are missing.
- `INV-292-009`–`INV-292-010`: **FAIL** because stuck reservations are alerted but cannot be resolved through a dedicated authorized, audited operator workflow; retry idempotency is implemented, with no feature-specific retry tests. See REV-001 and REV-002.

## Flow and Architecture Review

- `FLOW-292-001`: **PASS** for processing an existing pickup row, resolving one registered customer, atomically recording the outcome/credit/ledger/outbox, and sending independently retryable email.
- `FLOW-292-002`: **PARTIAL**. Reservation, shared provider-order binding, grouped capture, and unbound expiration exist; the alert/dashboard does not provide a bound-reservation resolution path.
- `FLOW-292-003`: **PARTIAL**. Full refunds restore the redemption; unattributable partial refunds enter authorized cumulative-basis review; reversal shortfalls remain nonnegative and flagged. These paths lack integration/idempotency tests.
- `DEP-292-001`–`DEP-292-006` and `INT-292-001`–`INT-292-003`: **PARTIAL** overall. PostgreSQL transactions, Razorpay callbacks, Resend outbox retries, and merge migration are integrated, but payment/refund recovery and persistence failure cases have insufficient direct test evidence.

## Security and Integration Review

- `SEC-292-001`–`SEC-292-003`: **PARTIAL**. The inspected code enforces `MANAGE_REWEAR`, resolves account identity on the server, and derives wallet ownership from the authenticated user. No new authorization/IDOR feature test covers these boundaries.
- Payment integrations reconcile the provider order, payment ID, currency, checkout amount, and server-persisted eligible merchandise before capture. Duplicate capture is guarded by redemption state and ledger idempotency. These assertions need dedicated callback and concurrency tests.
- Refund integrations group child orders by provider checkout and place unattributable partial refunds into authorized review. Cumulative restoration and reversal corrections are present but lack repeated/out-of-order event tests.
- Email provider failures do not undo point issuance; the outbox supports retry and exhaustion alerts. Delivery retry/replay tests are missing.

## Scope and Drift Review

The implementation changes remain within REN-292's approved scope: existing ReWear row action, permission, wallet/ledger, checkout/payment/refund behavior, account merge, schema/migration, and email worker. The grouped payment and cumulative refund behavior match approved decisions, including the user's approved partial-refund basis and merged-account policy. **NO_DRIFT**; the findings are incomplete implementation/recovery and test coverage, not changed product decisions.

## Test Expectation Review

- `TEXP-292-001` has focused calculation coverage in `src/lib/rewear/karma.test.ts` for decimal arithmetic, half-up rounding, bounds, and invalid inputs.
- `TEXP-292-002`–`TEXP-292-012` remain required but do not have corresponding feature API, database/concurrency, email, checkout/payment/refund, UI/security, or merge integration coverage in the changed diff. Overall test coverage is **FAIL** (REV-002).
- Test execution evidence is recorded above; the full suite's second run hit one unrelated 5-second festive UI timeout while typechecking was also running. No complete typecheck result is available.

## Findings

### REV-001

- Severity: HIGH
- Category: operability
- Description: Stale provider-bound Karma reservations are alerted and shown in the ReWear admin view, but authorized staff cannot resolve them through an audited settle/release operation after checking authoritative payment state.
- Evidence: `REQ-292-011`, `SCN-292-016`, `INV-292-009`–`INV-292-010`; `src/app/api/cron/rewear-karma-emails/route.ts`, `src/lib/db/queries/karma.ts` (`listStuckReservations`), and the stuck-reservation panel in `src/components/dashboard/general/rewear-requests/index.tsx`.
- Impact: Points can remain reserved and unavailable after payment settlement needs operator intervention.
- Recommendation: Add an authorized audited resolution action that verifies authoritative payment/order state and atomically settles or releases without relying on age alone.

### REV-002

- Severity: BLOCKER
- Category: test
- Description: Most required REN-292 feature test expectations have no matching feature-specific test evidence; only point calculation has focused new unit tests.
- Evidence: `TEXP-292-001`–`TEXP-292-012`; new coverage is limited to `src/lib/rewear/karma.test.ts` and the updated existing sidebar assertion in `src/config/site.test.ts`.
- Impact: Allocation idempotency, identity/auth boundaries, email retry, checkout concurrency, payment callbacks, refunds/reversals, merge rollback, and migration behavior remain unproven.
- Recommendation: Add and run the applicable unit, API, database/concurrency, integration, UI/security, and account-merge tests specified by the approved contract.

## Decisions Requiring Attention

None. Refund basis, reversal handling, row-action workflow, rounding, minimum-cart basis, and account-merge behavior are resolved in the approved contract and user decisions.

## Final Recommendation

Do not mark REN-292 ready to ship yet. Resolve REV-001 and add the required coverage in REV-002. Re-run typechecking and the full Bun suite without unrelated timeouts, then rerun `renivet-review REN-292`. Governance re-entry is not required because no material drift or unresolved product decision was found.
