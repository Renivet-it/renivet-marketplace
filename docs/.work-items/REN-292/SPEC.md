# REN-292: ReWear Karma Points

## Source and decision

- Linear: [REN-292](https://linear.app/renivet/issue/REN-292/build-rewear-karma-points-across-pickup-processing-wallet-email-and), High priority, Backlog, team Renivet.
- Feature branch: `ayanganguly333/ren-292-build-rewear-karma-points-across`, created from `origin/master` in an isolated worktree and matched to Linear's generated branch context.
- Scope includes admin ReWear pickup processing, customer identity, points ledger/wallet, email delivery, checkout, payment confirmation, cancellation/refund, and authorization. Final risk is L3.
- State is IN_REVIEW after the user approved the recommended product decisions, including account merge. No application code or schema is changed by this SPEC; an independent Critic re-review is required before READY_FOR_DEV.

## User workflow

The existing `/dashboard/general/rewear-requests` table is the processing entry point. Add a per-row action. Opening it must show the submitted request details and allow an authorized admin to update the request status and record the customer/account plus collected/recycled/upcycled weights and percentages. Statuses are Pending, In Progress, Completed, and Cancelled; new requests begin Pending. Completing a request requires a valid impact outcome and atomically persists status/outcome, credits the selected customer's wallet once, and creates an email outbox record. Pending/In Progress/Cancelled transitions do not award points. Completed outcomes are immutable; corrections use an adjustment with actor and reason.

The current request record contains name, mobile, locality, approximate garment count, contact preference, notes, consent, and timestamps. It has no email, customer ID, request status, or measured-impact fields. The public form does not authenticate the submitter. The admin list uses a protected tRPC procedure with `VIEW_FEEDBACK`, a permission described as access to feedback/reviews; implementation must introduce and grant the user-approved dedicated `MANAGE_REWEAR` permission for ReWear operations.

## Requirements

### Explicit business requirements

- Enter/confirm customer name, registered email, mobile number and/or customer ID, total collected kg, recycled kg, upcycled kg, recycled %, and upcycled % in the pickup row action.
- Calculate recycled points as kg × 15 and upcycled points as kg × 20. Add the unrounded values and round only the final total to a whole point. Decimal weights are supported. 1 point equals ₹1.
- On successful admin submission, add points to the existing customer balance and send an impact email. A mail failure must not roll back the credit and must be retryable.
- Persist individual customer balances and transaction history for credits, redemptions, and adjustments. Let customers inspect balance/history.
- Checkout redemption must use the full available pre-redemption balance, at ₹1 per point, with no partial redemption. The minimum cart value is ₹1,499 for 1–200 available points and ₹2,499 for more than 200. A zero balance cannot redeem. The payable amount cannot be negative.
- Deduct only after successful payment confirmation. Repeated callbacks cannot deduct twice. Cancellation/refund restores points per the applicable policy and records the adjustment.
- Validate nonnegative finite input; recycled + upcycled kg ≤ collected kg; recycled + upcycled % ≤ 100. Prevent duplicate allocation.

### Numeric representation and exactness

- Accept weight and percentage inputs as decimal strings with at most 20 integer digits and 18 fractional digits; reject invalid scale/range before any mutation. Percentage limits additionally require each value to be 0–100 and their sum at most 100.
- Store measured weights and percentages as PostgreSQL NUMERIC(38,18), and points/ledger/balance as NUMERIC(38,0). Perform calculation with fixed-scale BigInt: convert weights to 10^-18 kg units, multiply by 15/20, sum, then apply half-up rounding once. Manual percentage values within the supported scale are preserved exactly; values with more than 18 fractional digits are rejected rather than rounded on write.
- Reject any allocation that exceeds the supported numeric range and any additive balance update that would overflow NUMERIC(38,0). Return actionable validation feedback and leave status, ledger, balance, and outbox unchanged.

### Repository-grounded constraints

Percentages are manually entered impact-reporting fields; preserve the entered values, require each within 0-100, and reject combined percentages above 100. Do not silently derive or cross-check them against weights.

- Use the existing ReWear pickup request table/queries and the dashboard route/component as the row-action entry point; retain current request display, search/pagination, and public submission behavior.
- Resolve the customer to an existing `users` row; that table uses Clerk text IDs and unique email/phone. Never trust a client-supplied user ID without server-side identity resolution and permission checks.
- Keep Karma ledger semantics separate from `user_swap_rewards` and `swap_reward_events`: those tables represent stamp-based free-product rewards, not monetary point balances.
- Orders store monetary amounts as integer rupees in `orders.totalAmount` and item prices in paise. Payment callback processing is centralized under Razorpay webhook code with an atomic reconciliation helper and payment event receipts. Any Karma redemption reservation/settlement must integrate with those existing order/payment transitions and avoid weakening their idempotency.
- Existing refund processing emits Razorpay refund events and invokes swap-stamp revocation; that is not a Karma policy and cannot be copied as an assumed policy.
- The customer-facing refund policy page renders policy text from dynamic legal settings. That content was not read from production, so points/cancellation terms cannot be asserted from repository code.
- Customer mail uses Resend. Current order mail is sent as a webhook side effect, with errors logged; retryable Karma mail needs durable delivery state/work scheduling rather than assuming a log is a retry queue.
- Preserve the existing customer profile and rewards features' user account lifecycle; Karma rows must not change that lifecycle or add retention promises beyond existing user foreign-key deletion behavior.
- Account merge runs the migrateAccountData function in a PostgreSQL transaction, migrates orders and swap-reward state/events to the target, and deletes the Clerk source after migration. Karma balance, ledger, pickup outcome, outbox, and active reservations must be explicitly included in this lifecycle.
- Preserve the existing account deletion contract. Karma rows follow the user's existing foreign-key lifecycle; this feature does not change account deletion or define a new retention period.

## Architecture and data flow

1. **Pickup processing:** add durable status and impact/allocation fields or a related outcome record, with row-action query/mutation protected by dedicated `MANAGE_REWEAR` permission. Validate inputs server-side. Resolve by exact registered email to one existing user; if supplied phone/customer ID conflicts, no account matches, or the match is ambiguous, block processing for correction. Compute points with decimal-safe arithmetic and half-up final rounding, then commit status/outcome, balance increment, unique credit ledger entry, and email-outbox record in one transaction.
2. **Ledger and balance:** add Karma-specific balance/ledger persistence. Ledger entries are append-only signed integer point deltas, reference a pickup allocation/order/refund/adjustment, and use unique idempotency keys for source events. Store integer points in NUMERIC(38,0) and use BigInt in application arithmetic. Balance update and ledger append are atomic and concurrency-safe. Do not reuse swap reward state.
3. **Email:** process an outbox/delivery record outside the wallet transaction. Persist pending/sent/failed state and bounded retry metadata; retrying delivery never re-runs credit logic. Use at-least-once delivery and expose exhausted failures for authorized operator replay; duplicate email can occur if the provider accepted a send but the worker failed before recording success. Send in English to the exact registered email matched to the existing user and include every specified impact field and point/rupee total.
4. **Checkout:** obtain the authoritative balance on the server, determine the threshold from the balance before redemption using merchandise subtotal after non-Karma discounts and excluding shipping/tax, and carry a full-balance redemption reservation/reference with checkout/order. If the full balance exceeds the payable amount before Karma, reject redemption and preserve the points. Active reservations reduce available-to-spend balance but do not change posted ledger balance. Keep a reservation while payment may still be captured; release only after authoritative failure/cancellation. Final deduction and ledger event occur exactly once after authoritative payment capture using a conditional order transition.
5. **Refund/cancellation across item orders:** One checkout has one Karma redemption linked to its shared payment and all item-level orders created by that checkout; deduct it once after confirmed payment. For each item order, eligible merchandise value is the item merchandise amount after allocated product/coupon discounts, excluding shipping/delivery, taxes, fees, and Karma discount. For partial refund events, calculate cumulative restoration as the original redemption multiplied by cumulative eligible merchandise refunded across the checkout's item orders divided by the original eligible merchandise subtotal across those orders. Round the cumulative amount half-up to a whole point, subtract points already restored, and cap at the original redemption; this avoids per-event rounding drift. A refund of one item order restores only its proportion of the checkout redemption. A full checkout cancellation/refund restores the full redemption. Apply each authoritative refund event once. If the refund cannot be reliably attributed to eligible merchandise, leave restoration pending and flag it for authorized review rather than estimating. If an already-processed refund is reversed after restored points were spent, do not let the balance go below zero; create an auditable adjustment and flag the case for authorized review.
6. **Account merge (DEC-292-012, user-approved):** lock source and target wallets and, in the existing account-merge transaction, add the source posted balance to the target, reassign source ledger/outcome/outbox/reservation ownership to the target, and direct pending email to the target's registered email. Preserve event IDs, timestamps, and idempotency keys; do not create a new points credit. Abort the merge transaction if the target balance would overflow. Do not delete the source Clerk account until this migration commits.

## Rollout and recovery

- Use an expand/contract rollout: additive schema first, deploy compatible reads/writes, enable allocation/redemption only after schema readiness, then remove legacy paths only in a later release. Rollback must not delete or rewrite ledger history.
- Do not backfill historical points without approved, auditable measured-impact source data.
- Email outbox and point reservations require bounded automatic attempts, durable failure reason/timestamps, alerting when email retries exhaust or a reservation exceeds the configured payment settlement window, and an authorized operator-visible replay/release action. Alerts never release a reservation by themselves. Replays reuse the original idempotency key.
- Do not release a reservation while its payment can still be captured. Resolve local expiry/cancellation against authoritative payment state atomically; a captured-payment event participates in that same conditional transition and cannot be ignored.

The product decisions are approved. Exact schema, endpoint, and callback choices still require implementation planning against repository callers.

## Invariants

- A customer balance equals the sum of committed signed Karma ledger deltas (or any cached balance is transactionally consistent with that ledger).
- One processed pickup outcome yields at most one credit ledger entry.
- Every ledger entry belongs to the resolved user and has a traceable source/idempotency key.
- The displayed preview and server award use the same exact formula and final-rounding rule.
- Collected weights/percentages pass server validation before any status or wallet mutation.
- Unauthenticated/unauthorized callers cannot read sensitive admin request data or mutate a request, balance, ledger, or delivery record.
- A checkout order cannot reserve/debit more than the user's available points; repeated and concurrent payment callbacks cannot debit twice.
- A debit occurs only after authoritative successful payment confirmation; duplicate callbacks do not duplicate ledger activity.
- An approved account merge conserves total posted Karma points, source ledger history, pending email retryability, and active reservations; it cannot create a new credit or make points spendable twice.
- Refund compensation is additive and auditable; the source redemption remains intact.
- Email failures/retries cannot affect committed allocation state or produce another credit.
- Existing stamp-based rewards and existing ordinary checkout/payment/refund behavior remain unchanged.

## Scenarios and failure paths

1. Authorized admin opens a row action, records a valid outcome, sees preview, then submits; status/outcome, balance, ledger, and outbox commit once.
2. Admin enters decimal values producing a fractional total; only the combined final total is rounded half-up once.
3. Weight/percentage is negative, non-finite, out of range, or sum constraints fail; request is rejected without state change.
4. Repeated submit, retry after timeout, or concurrent submit for the same request yields one allocation.
5. Email send succeeds; outbox is marked delivered with required customer impact fields.
6. Email send fails or process crashes after allocation; allocation remains committed and email can be retried without another credit.
7. Customer requests balance/history; only own records are returned, with pagination appropriate to ledger size.
8. Customer has 0, 1, 200, or 201 points; redemption is unavailable at 0 and thresholds follow the pre-redemption balance boundaries.
9. Cart is below/at threshold, redemption is partial, points exceed payable amount, or cart changes after quote; authoritative checkout rejects or safely recomputes without negative payable or overspend.
10. Customer creates competing checkouts or repeats payment callback; only one reservation can spend the points and only one debit commits after capture.
11. Payment fails or reservation expires; no points debit remains.
12. Full/partial cancellation or refund is repeated/out-of-order; the approved policy is applied idempotently and compensation is auditable.
13. Request identity is missing, ambiguous, unregistered, mismatched, or unverified; no wallet is credited until the approved account resolution rule succeeds.
14. Customer account email/phone changes or an account is deleted; ledger ownership and historical attribution remain governed by the user identity retention model.
15. Existing stamp reward purchase, ordinary checkout, payment webhook, return/refund, and ReWear request creation regressions are checked.
16. Full balance exceeds payable amount; apply the approved all-or-nothing policy without creating negative payable or silently consuming a partial value.
17. Reservation release races with payment capture; only the approved authoritative transition may settle or release the reserved points.
18. Percentage values are manually entered and retained exactly within 18 fractional digits; reject unsupported precision, a value outside 0–100, or a combined total above 100, without deriving or cross-checking against weights (including zero collected weight).
19. Email retry attempts exhaust or reservation/outbox work is stuck; alert and operator recovery actions preserve source idempotency.
20. Source and target accounts both hold Karma value/reservations during merge; the target preserves combined value and full ledger history, pending email targets the surviving registered email, reservations remain reserved, and the source account is deleted only after atomic migration succeeds. Overflow aborts without partial merge or source deletion.

## Authorization and privacy

The admin mutation creates a financial-value credit and can expose PII. The user-approved authorization is a dedicated `MANAGE_REWEAR` site permission granted to the approved ReWear operations role; `VIEW_FEEDBACK` alone is insufficient. Apply authorization on the server procedure and any direct API path, not only the UI. Customer wallet/history endpoints must derive the user from the authenticated session, never accept an arbitrary customer ID for self-service reads.

Customer linking uses the approved exact registered-email match to one existing user. Reject no-match, ambiguous matches, or any conflicting supplied phone/customer ID; do not create a customer account from admin-entered data.

## Dependencies and integrations

- PostgreSQL/Drizzle schema and migration chain: request status/outcome and Karma balance/ledger/outbox.
- Existing ReWear request query/router and dashboard row component.
- Existing auth/session, permission/role system, and `users` identity records.
- Existing checkout/order and payment reconciliation/callback paths.
- Existing refund webhook/refund lifecycle and refund policy.
- Resend email provider plus durable retry worker/outbox processing.
- Existing customer profile/account UI for balance and transaction history.

## Out of scope unless approved as follow-up

- Backfilling points for historical pickup requests without measured-impact evidence.
- Replacing the existing swap-reward stamp/free-product program.
- General permission-system redesign.
- Point expiry, transfer, cash-out, or partial redemption.
- Changing general coupon, tax, shipping, product pricing, or order refund behavior beyond Karma discount/refund settlement.

## Required implementation evidence after approval

- Unit-level exact arithmetic and validation cases, including fractional and tie values.
- Database/API coverage for identity, permissions, uniqueness, additive concurrent credits, ledger consistency, and email retry.
- Checkout integration tests for 0/1/200/201 boundaries, full-only redemption, cart amount basis, concurrent reservation, capture idempotency, failed payment release, and refund policy.
- UI/UAT coverage proving each row action is the request-processing entry point and status/outcome/preview are understandable.
- Regression evidence for existing ReWear intake, swap rewards, order payment, refund, and profile behavior.

## Approved decisions

- **DEC-292-001 (Class C, resolved):** Requests start Pending and may move to In Progress, Completed, or Cancelled. Only completing the row action with a valid outcome earns points. Status/outcome, credit ledger, additive balance, and email outbox record commit atomically. Completed outcomes cannot be edited; corrections use an adjustment.
- **DEC-292-002 (Class C, resolved):** Match by exact registered email to one existing user. If the supplied phone or customer ID conflicts, no account matches, or multiple matches remain, block processing for correction. Do not create a new account from admin-entered contact details.
- **DEC-292-003 (Class C, resolved):** Use decimal-safe arithmetic and round half-up once on the combined points total.
- **DEC-292-004 (Class C, resolved):** Determine the minimum cart value from merchandise subtotal after other product/coupon discounts, excluding shipping and tax, before Karma discount.
- **DEC-292-005 (Class C, resolved):** One checkout creates one Karma redemption linked to its shared payment and child item orders, and debits once after confirmed payment. Eligible merchandise is item merchandise after allocated product/coupon discounts, excluding shipping/delivery, tax, fees, and Karma discount. Partial refund restoration uses cumulative eligible merchandise refunded across item orders divided by the original checkout group's eligible merchandise subtotal; calculate cumulative points half-up, subtract previously restored points, and cap at the original redemption. A refund without reliable eligible-merchandise attribution is held for authorized review, not estimated. A full checkout refund/cancellation restores all points. If a refund is reversed after restored points were spent, keep balance nonnegative, record the shortfall, and flag it for authorized review. User approved this basis on 2026-12-09.
- **DEC-292-006 (Class C, resolved):** Use a dedicated MANAGE_REWEAR site permission for processing and adjustment; grant it to the approved ReWear operations role. Do not rely on VIEW_FEEDBACK.
- **DEC-292-007 (Class C, resolved):** Keep awarded outcomes immutable. Corrections append an adjustment with actor, reason, source, and timestamp; do not overwrite the original credit.
- **DEC-292-008 (Class C, resolved):** If the full point balance exceeds payable before Karma, reject redemption and preserve all points. Never cap or silently consume a partial value.
- **DEC-292-009 (Class C, resolved):** Active reservations reduce available-to-spend points but remain outside posted ledger totals. Do not release a reservation while its payment can still be captured. Settle or release through an atomic order/payment transition; a captured-payment event cannot be ignored due to local expiry.
- **DEC-292-010 (Class B, resolved):** Percentages are admin-entered impact-reporting fields, validated individually within 0-100 and combined at no more than 100. Preserve the entered values within the supported decimal scale; do not derive or cross-check them against kilograms.
- **DEC-292-011 (Class B, resolved):** Use exact fixed-scale decimal/BigInt arithmetic with NUMERIC(38,18) measurements and NUMERIC(38,0) point values. Reject weights and percentages over 20 integer or 18 fractional digits and reject customer balance overflow before any write. This provides a large supported domain while preventing precision loss and silent database overflow.
- **DEC-292-012 (Class C, resolved):** During verified account merge, move the source Karma balance, ledger, outcome, email outbox, and active reservations into the surviving target account within the existing merge transaction. Preserve IDs, timestamps, audit history, and idempotency; do not create a new credit. Pending email goes to the target's registered address. Abort on balance overflow before source identity deletion. User approved this recommendation on 2026-12-09.
# WhatsApp confirmation for phone-only accounts

User-approved follow-up for REN-292. Use Twilio template `rewear_karma_points_credited` (`HX8edb898f957daf25953d2b547efe2dc7`) with the existing business sender and the approved static profile button. Existing email outcomes continue using Resend.

- Keep the existing email lookup when an email is supplied. For a blank email, require exactly one existing account with a verified phone. Use its registered email for delivery when available, otherwise use the phone-only WhatsApp policy. Normalize Indian ten-digit numbers and E.164 formatting, match the original pickup phone as well as the admin-entered number, and reject mismatched optional customer IDs. Never send to synthetic addresses. Do not create accounts while processing pickups.
- Wallet credit, outcome, audit entry, and notification outbox insertion remain atomic. Permit a null registered-email snapshot for a phone-only completion. Require positive awarded points before writing a credit, consistent with the ledger constraint.
- Extend the existing outbox with a channel and phone destination. Existing rows default to email. Process WhatsApp with the existing worker and bounded retries. Add a specific, default-off ReWear WhatsApp preference in Privacy Controls that clearly describes pickup and Karma updates. Bind each new opt-in to the current verified phone and require a fresh opt-in after a number change. At delivery time require the account's current verified number, the original outbox number, and the latest affirmative, unrevoked ReWear consent to match. Existing order/offer preferences and pickup contact selection do not qualify. A missing/revoked preference or changed destination becomes terminal “Not sent,” visible in the admin UI. Points remain credited.
- Pass customer first name, points, collected kg, recycled kg, recycled percent, upcycled kg, and upcycled percent as Twilio variables 1–7, in that order. Record Twilio acceptance as submitted to the provider, rather than handset delivery. Use a sender that keeps message payloads, recipient numbers, and provider response bodies out of logs. Use synthetic test data for provider verification.
- After account merge, retain the original WhatsApp destination and recheck the surviving account's number and consent before sending. Preserve existing email reassignment and retry behavior. Keep the existing pickup lock, unique credit source and one outbox per pickup.
- Reject an explicitly supplied synthetic email. Lock the matched account before issuing credit to serialize against account merge. Record the WhatsApp attempt before dispatch, fence results by attempt, and store the accepted provider SID. Retry only an explicit rate limit response. Treat timeouts, uncertain provider errors, and expired in-flight WhatsApp attempts as “Needs review”; they are never replayed automatically. A definitive rejection can be retried by an authorized operator after correction. Keep the existing email retry semantics and return a successful allocation if notification processing fails after the credit commits.
- Keep email destination required for email jobs and phone destination required for WhatsApp jobs. Roll out the additive schema before the updated worker; enable new WhatsApp submissions only after all workers understand both channels.
- Bind ReWear consent and queued delivery to the verified phone's identity generation. A Postgres trigger changes the generation whenever the phone or verification state changes, covering every writer and the case where an old number returns. An uncertain result stays on hold; this release provides no replay path for uncertain sends.
- Validate account matching and delivery rules, check email compatibility, run Bun tests and governance validation. Verify the configured template read-only if credentials are available. Roll out the additive migration before activating the new UI and worker.
# Karma redemption on checkout and invoices

The requester approved itemizing redeemed Karma Points in the checkout summary and retail invoice. Display the redemption as a separate payment credit beneath the existing tax invoice total, and display the remainder paid online. Leave GST, taxable value, product discounts, corporate invoices, and shipment totals unchanged. This is disclosure of how the existing total was paid.

Use the original, captured redemption for the authenticated invoice order and verify its owner, payment reference, linked order group, and matching wallet debit. Refunded or flagged redemptions backed by that debit still describe the original transaction. Uncaptured or released reservations do not add invoice rows. Allocate the original discount proportionally by the persisted pre-Karma order totals in paise across all checkout orders, in stable order, assigning rounding remainders using cumulative integer division. Reject inconsistent linked orders or inconsistent amounts rather than output a misleading breakdown. Do not trust the invoice POST body for Karma or paid amounts. Use both the logistics-generated retail PDF and signed customer download.

Disclosure reads persisted order totals in paise and requires one matching redemption, an applied Razorpay INR capture receipt for the invoice order, and its wallet debit. The recorded capture must equal the aggregate pre-Karma total minus the redeemed amount. Allocate via cumulative floor in stable order-ID order. A linked but inconsistent captured checkout fails invoice rendering for reconciliation. Pending or released reservations still have no disclosure. Preserve authorization of both invoice endpoints, including the signed link. Retail POST uses the persisted amount and verified payment summary for Karma and ignores client-supplied settlement and tax summaries in that case.

Checkout itemizes the selected deduction only when it is included in online payable. This change is disclosure-only. It does not change existing checkout eligibility, settlement, or refund rules. The observed pre-existing paise mismatch in payment callbacks, eligibility flashing, and settlement recovery are separate review findings. No real charge, redemption or refund is part of verification.
