# REN-292 independent Critic review

**Reviewer:** Independent fresh-context Critic subagent
**Mode:** Read-only; no files edited by reviewer
**Scope:** SPEC.md, work-item.yaml, repository evidence in the isolated REN-292 worktree
**Result:** Not ready for development. The task remains BLOCKED.

## Findings

### DESIGN_BLOCKER — full points can exceed payable amount

REQ-292-007, BR-292-002, and SCN-292-009 do not define what happens when the full point balance is greater than the order amount remaining before Karma. Rejecting, reducing the discount, or consuming all points for a smaller discount have different financial outcomes. Approve a policy before implementation. Evidence: src/lib/checkout/shared.ts, src/lib/db/schema/order.ts, src/actions/process-order-after-payment.ts.

### DESIGN_BLOCKER — reservation availability and late payment transitions

FLOW-292-002 reserves points, but the spec does not define whether active reservations reduce the available balance or whether they are ledger entries. It also lacks a policy for a captured payment arriving after a reservation was released/expired. Define the reservation state machine and which transition wins under callback/expiry races. Evidence: src/lib/payments/payment-reconciliation.ts uses receipt states and atomic order transitions. Relevant IDs: REQ-292-008, SCN-292-008, SCN-292-009, INV-292-001, INV-292-005, INV-292-006.

### MAJOR — durable retry and reservation recovery operations

REQ-292-005, INT-292-003, SCN-292-005, and FLOW-292-002 promise durable retries and releases but do not define worker ownership, attempt exhaustion/dead-letter state, alert/replay mechanism, or operator-visible recovery for stuck outbox/reservations. Add minimum operational recovery requirements. Evidence: src/lib/trpc/routes/general/rewear.ts currently logs failed admin notification delivery only.

### MAJOR — percentage denominator and relation to weights

REQ-292-002 and BR-292-004 validate only that percentages add to at most 100, but do not define whether percentages are derived from measured kilograms or manually entered portions of total collected weight. This can produce an email with inconsistent impact metrics. Define the relationship and validation rule. Evidence: src/lib/db/schema/rewear-pickup-request.ts stores no measured metrics or percentage definition.

### MINOR — duplicate email on at-least-once retries

If Resend accepts an email and the worker crashes before persisting delivery success, a retry may send a duplicate. Record the delivery guarantee as at-least-once or select a provider-supported idempotency strategy; do not promise impossible atomic exactly-once email. Relevant IDs: REQ-292-005, INV-292-007, SCN-292-005, INT-292-003.

### MINOR — migration rollout and rollback

The proposal adds schema and modifies checkout/payment handling without a deployment order, compatibility window, or rollback plan. Add an expand/contract rollout and clarify that no historical credits are backfilled without source measurements. Evidence: drizzle/0294_rewear_pickup_requests.sql, src/lib/db/schema/index.ts.

## Category coverage

- Requirement/scenario completeness: reviewed; see blockers and percentage semantics finding.
- Edge cases and failure/recovery: reviewed; invalid input, retries, duplicate submissions, failure release, and refunds are represented; reservation race and recovery gaps are above.
- Authentication, authorization, security, privacy: reviewed. REQ-292-009, SEC-292-001–003, and SCN-292-011 cover the boundary, and pending decisions correctly block the choice. Evidence: src/lib/trpc/routes/general/rewear.ts currently uses VIEW_FEEDBACK; the admin table displays phone, locality, and notes in src/components/dashboard/general/rewear-requests/index.tsx.
- State transitions/data consistency: reviewed; atomic pickup credit is clear, but reservation availability and late capture need definition.
- Integration/retry/idempotency: reviewed; payment receipts/refund lifecycle are recognized; durable recovery and email delivery guarantee need completion. Evidence: src/lib/payments/payment-reconciliation.ts, src/app/api/webhooks/razorpay/refunds/route.ts.
- Backward compatibility/migration implications: reviewed; regression expectations exist, but migration rollout/rollback is missing.
- Observability, operability, testability: reviewed; test expectations are detailed, but retry/recovery operational ownership is missing.
- Assumptions, dependencies, unresolved decisions: reviewed; seven Class C decisions correctly block approval; add the two checkout/reservation financial decisions and clarify percentage semantics.

## Required spec changes

1. Add explicit decisions and scenarios for points exceeding payable amount, active reservation accounting, callback-after-release handling, and percentage semantics.
2. Add operational retry/replay and stuck-reservation recovery behavior with alerting/ownership; specify email delivery as at-least-once if using a normal outbox.
3. Add an expand/contract migration and rollback plan with no historical allocation backfill absent approved evidence.
4. Keep all high-consequence decisions unresolved and the item BLOCKED until approved.

## Architect response

- **CRIT-292-001:** Remains a design blocker tracked as DEC-292-008. The recommendation is documented, but the financial rule awaits product approval.
- **CRIT-292-002:** Remains a design blocker tracked as DEC-292-009. The proposed reservation model is documented, but the late-capture/release policy awaits product approval.
- **CRIT-292-003:** Addressed in the spec rollout/recovery section, SCN-292-016, and TEXP-292-004/006/010. Durable retries, bounded attempts, alerting, operator replay/release, and idempotency are now required; exact worker ownership is an implementation planning dependency.
- **CRIT-292-004:** Addressed by DEC-292-010 and SCN-292-015. The user explicitly requested admin-entered percentage fields; the spec now preserves them, validates individual/combined bounds, and prohibits silent recomputation. It does not claim that entered values are derived from measured kg.
- **CRIT-292-005:** Addressed by specifying at-least-once email delivery and disclosing possible duplicate email after provider acceptance/process crash. Points remain independently idempotent.
- **CRIT-292-006:** Addressed in the rollout/recovery section: expand/contract deployment, history-preserving rollback, and no historical credit backfill without approved source evidence.

The independent review remains a record of the design as reviewed. The two DESIGN_BLOCKER findings remain unresolved, so approval remains BLOCKED.

## Final fresh-context re-review — 2026-12-09

**Reviewer:** Independent fresh-context Critic subagent
**Mode:** Read-only; no files edited by reviewer
**Scope:** Current SPEC.md, work-item.yaml, and repository integration evidence
**Result:** No remaining DESIGN_BLOCKER, MAJOR, or MINOR findings. All eight required Critic categories passed.

### Findings resolved in the final contract

- **CRIT-292-001 / CRIT-292-002:** Full-balance-over-payable behavior and reservation/capture race rules are resolved by DEC-292-008/009.
- **CRIT-292-003 / CRIT-292-005 / CRIT-292-006:** Durable email/reservation recovery, at-least-once email limits, and expand/contract rollout with history-preserving rollback are recorded in scenarios, invariants, and test expectations.
- **CRIT-292-004:** Manual percentages, validation bounds, and supported decimal precision are explicit in DEC-292-010/011 and SCN-292-015/017.
- **CRIT-292-007:** Weight/percentage input bounds and NUMERIC storage bounds align; invalid precision and overflow reject before mutation.
- **CRIT-292-008:** Account-merge preservation is approved in DEC-292-012 and covered by SCN-292-018 / TEXP-292-012.
- **CRIT-292-009 / CRIT-292-010:** Stale pending language in the SPEC and dependency descriptions was reconciled with resolved permission, identity, checkout, merge, and refund decisions.
- **CRIT-292-011:** Percentage exact-preservation claims are bounded to at most 18 fractional digits, matching NUMERIC(38,18); excess precision is rejected.
- **CRIT-292-012:** Payment-capture wording now matches the approved DEC-292-009 atomic authoritative transition.
- **CRIT-292-013:** User approved a single redemption for the shared checkout payment linked to its item orders. Eligible merchandise is after allocated product/coupon discounts and excludes delivery, tax, fees, and Karma. Refund restoration is cumulative across the checkout group, half-up rounded and net of prior restores; unattributable refunds wait for authorized review. This is recorded in DEC-292-005, SCN-292-010, and TEXP-292-006.

### Category coverage

- Requirement/scenario completeness: reviewed; item-level orders and shared checkout redemption/refund are covered.
- Edge cases and failure/recovery: reviewed; duplicate callbacks, overflow, attribution gaps, refund reversal, and review recovery are covered.
- Authentication, authorization, security, privacy: reviewed; MANAGE_REWEAR, canonical identity, and session-scoped wallet reads are specified.
- State transitions and data consistency: reviewed; atomic wallet/ledger, reservations, refunds, and account merge are specified.
- Integrations, retries, and idempotency: reviewed; database, payment, and email recovery behavior is specified.
- Backward compatibility and migration: reviewed; expand/contract and existing-flow regression expectations are specified.
- Observability, operability, and testability: reviewed; alerting, operator recovery, and linked test expectations are specified.
- Assumptions, dependencies, and unresolved decisions: reviewed; no remaining unresolved Class C decisions or dependency approval gaps.
# Independent Critic follow-up: phone-only WhatsApp

Fresh-context reviewer `rewear_whatsapp_critic` performed a read-only review of the ReWear follow-up, covering requirements, edge cases, privacy and authorization, state consistency, integrations, compatibility, observability, and dependencies. The review identified gaps in consent scope, phone verification changes, provider logging, and retries after uncertain outcomes. The revised SPEC binds a separate ReWear opt-in to the phone verification generation, removes message payload logging, and holds uncertain sends without retry. The work item records these rules and provider metadata confirmed the template is approved as Utility. Existing percentages are already derived from weight per the user's separate approval, now reflected in DEC-292-010.
# Independent Critic follow-up for invoice disclosure

The fresh-context Critic `karma_invoice_critic` reviewed checkout and invoice disclosure. The revised contract resolves the review's authorization and evidence concerns with server-owned order totals, wallet debit and applied capture proof, exact allocation, and the existing signed-link and logistics access checks. The Critic cleared this disclosure scope. Existing settlement defects remain separate review findings.
