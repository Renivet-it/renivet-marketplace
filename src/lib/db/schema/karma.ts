import { relations, sql } from "drizzle-orm";
import {
    check,
    index,
    integer,
    jsonb,
    numeric,
    pgEnum,
    pgTable,
    text,
    timestamp,
    uniqueIndex,
    uuid,
} from "drizzle-orm/pg-core";
import { timestamps } from "../helper";
import { users } from "./user";

export const karmaLedgerTypeEnum = pgEnum("karma_ledger_type", [
    "rewear_credit",
    "checkout_debit",
    "refund_credit",
    "adjustment",
]);

export const karmaRedemptionStatusEnum = pgEnum("karma_redemption_status", [
    "reserved",
    "captured",
    "released",
    "partially_refunded",
    "refunded",
    "review_required",
]);

export const karmaEmailStatusEnum = pgEnum("karma_email_status", [
    "pending",
    "sending",
    "sent",
    "retryable",
    "exhausted",
    "skipped",
    "needs_review",
]);

export const karmaWallets = pgTable("karma_wallets", {
    userId: text("user_id")
        .primaryKey()
        .references(() => users.id, { onDelete: "cascade" }),
    balance: numeric("balance", { precision: 38, scale: 0 })
        .notNull()
        .default("0"),
    ...timestamps,
}, (table) => ({
    nonnegativeBalance: check("karma_wallets_balance_nonnegative_check", sql`${table.balance} >= 0`),
}));

export const karmaLedger = pgTable(
    "karma_ledger",
    {
        id: uuid("id").primaryKey().notNull().defaultRandom(),
        userId: text("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        type: karmaLedgerTypeEnum("type").notNull(),
        pointsDelta: numeric("points_delta", { precision: 38, scale: 0 }).notNull(),
        sourceType: text("source_type").notNull(),
        sourceId: text("source_id").notNull(),
        idempotencyKey: text("idempotency_key").notNull(),
        actorUserId: text("actor_user_id"),
        reason: text("reason"),
        metadata: jsonb("metadata").$type<Record<string, unknown>>(),
        ...timestamps,
    },
    (table) => ({
        userCreatedIdx: index("karma_ledger_user_created_idx").on(
            table.userId,
            table.createdAt
        ),
        uniqueIdempotency: uniqueIndex("karma_ledger_idempotency_idx").on(
            table.idempotencyKey
        ),
        signedDelta: check("karma_ledger_nonzero_delta_check", sql`${table.pointsDelta} <> 0`),
        sourceIdx: index("karma_ledger_source_idx").on(
            table.sourceType,
            table.sourceId
        ),
    })
);

export const karmaRedemptions = pgTable(
    "karma_redemptions",
    {
        id: uuid("id").primaryKey().notNull().defaultRandom(),
        checkoutId: text("checkout_id").notNull(),
        userId: text("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        providerOrderId: text("provider_order_id"),
        paymentId: text("payment_id"),
        orderIds: jsonb("order_ids").$type<string[]>().notNull().default([]),
        checkoutPayablePaise: integer("checkout_payable_paise").notNull(),
        points: numeric("points", { precision: 38, scale: 0 }).notNull(),
        discountPaise: integer("discount_paise").notNull(),
        eligibleMerchandisePaise: integer("eligible_merchandise_paise").notNull(),
        refundedMerchandisePaise: integer("refunded_merchandise_paise")
            .notNull()
            .default(0),
        restoredPoints: numeric("restored_points", { precision: 38, scale: 0 })
            .notNull()
            .default("0"),
        reviewReason: text("review_reason"),
        status: karmaRedemptionStatusEnum("status").notNull().default("reserved"),
        ...timestamps,
    },
    (table) => ({
        checkoutUnique: uniqueIndex("karma_redemptions_checkout_idx").on(
            table.checkoutId
        ),
        providerOrderIdx: index("karma_redemptions_provider_order_idx").on(
            table.providerOrderId
        ),
        paymentIdx: index("karma_redemptions_payment_idx").on(table.paymentId),
        userIdx: index("karma_redemptions_user_idx").on(table.userId),
        positivePoints: check("karma_redemptions_positive_points_check", sql`${table.points} > 0`),
        validAmounts: check("karma_redemptions_amounts_check", sql`${table.discountPaise} > 0 AND ${table.eligibleMerchandisePaise} >= 0 AND ${table.refundedMerchandisePaise} >= 0 AND ${table.refundedMerchandisePaise} <= ${table.eligibleMerchandisePaise} AND ${table.restoredPoints} >= 0 AND ${table.restoredPoints} <= ${table.points}`),
    })
);

export const karmaEmailOutbox = pgTable(
    "karma_email_outbox",
    {
        id: uuid("id").primaryKey().notNull().defaultRandom(),
        pickupRequestId: uuid("pickup_request_id").notNull().unique(),
        userId: text("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        channel: text("channel", { enum: ["email", "whatsapp"] }).notNull().default("email"),
        recipientEmail: text("recipient_email"),
        recipientPhone: text("recipient_phone"),
        phoneGeneration: uuid("phone_generation"),
        providerMessageId: text("provider_message_id"),
        payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
        status: karmaEmailStatusEnum("status").notNull().default("pending"),
        attempts: integer("attempts").notNull().default(0),
        nextAttemptAt: timestamp("next_attempt_at").notNull().defaultNow(),
        lastError: text("last_error"),
        sentAt: timestamp("sent_at"),
        ...timestamps,
    },
    (table) => ({
        validDestination: check("karma_email_outbox_destination_check", sql`
            (${table.channel} = 'email' AND ${table.recipientEmail} IS NOT NULL AND ${table.recipientPhone} IS NULL AND ${table.phoneGeneration} IS NULL)
            OR (${table.channel} = 'whatsapp' AND ${table.recipientEmail} IS NULL AND ${table.recipientPhone} IS NOT NULL AND ${table.phoneGeneration} IS NOT NULL)
        `),
        dueIdx: index("karma_email_outbox_due_idx").on(
            table.status,
            table.nextAttemptAt
        ),
        userIdx: index("karma_email_outbox_user_idx").on(table.userId),
    })
);

export const karmaWalletRelations = relations(karmaWallets, ({ one }) => ({
    user: one(users, { fields: [karmaWallets.userId], references: [users.id] }),
}));
