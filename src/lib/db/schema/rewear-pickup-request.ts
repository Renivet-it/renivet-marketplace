import { boolean, check, index, numeric, pgEnum, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { timestamps } from "../helper";
import { users } from "./user";

export const rewearRequestStatusEnum = pgEnum("rewear_request_status", [
    "pending",
    "in_progress",
    "completed",
    "cancelled",
]);

export const rewearPickupRequests = pgTable("rewear_pickup_requests", {
    id: uuid("id").primaryKey().notNull().unique().defaultRandom(),
    fullName: text("full_name").notNull(),
    mobileNumber: text("mobile_number").notNull(),
    locality: text("locality").notNull(),
    garmentCount: text("garment_count").notNull(),
    contactMethod: text("contact_method").notNull(),
    categoryNote: text("category_note"),
    consent: boolean("consent").notNull(),
    status: rewearRequestStatusEnum("status").notNull().default("pending"),
    customerUserId: text("customer_user_id").references(() => users.id, {
        onDelete: "set null",
    }),
    registeredEmail: text("registered_email"),
    collectedWeightKg: numeric("collected_weight_kg", { precision: 38, scale: 18 }),
    recycledWeightKg: numeric("recycled_weight_kg", { precision: 38, scale: 18 }),
    upcycledWeightKg: numeric("upcycled_weight_kg", { precision: 38, scale: 18 }),
    recycledPercentage: numeric("recycled_percentage", { precision: 38, scale: 18 }),
    upcycledPercentage: numeric("upcycled_percentage", { precision: 38, scale: 18 }),
    awardedPoints: numeric("awarded_points", { precision: 38, scale: 0 }),
    processedBy: text("processed_by"),
    processedAt: timestamp("processed_at"),
    ...timestamps,
}, (table) => ({
    statusIdx: index("rewear_pickup_requests_status_idx").on(table.status),
    customerUserIdIdx: index("rewear_pickup_requests_customer_user_id_idx").on(table.customerUserId),
    nonnegativeWeights: check("rewear_pickup_requests_nonnegative_weights_check", sql`
        (${table.collectedWeightKg} IS NULL OR ${table.collectedWeightKg} >= 0) AND
        (${table.recycledWeightKg} IS NULL OR ${table.recycledWeightKg} >= 0) AND
        (${table.upcycledWeightKg} IS NULL OR ${table.upcycledWeightKg} >= 0) AND
        (${table.recycledWeightKg} IS NULL OR ${table.upcycledWeightKg} IS NULL OR ${table.collectedWeightKg} IS NULL OR ${table.recycledWeightKg} + ${table.upcycledWeightKg} <= ${table.collectedWeightKg})
    `),
    percentageBounds: check("rewear_pickup_requests_percentage_bounds_check", sql`
        (${table.recycledPercentage} IS NULL OR ${table.recycledPercentage} BETWEEN 0 AND 100) AND
        (${table.upcycledPercentage} IS NULL OR ${table.upcycledPercentage} BETWEEN 0 AND 100) AND
        (${table.recycledPercentage} IS NULL OR ${table.upcycledPercentage} IS NULL OR ${table.recycledPercentage} + ${table.upcycledPercentage} <= 100)
    `),
    completedOutcome: check("rewear_pickup_requests_completed_outcome_check", sql`
        ${table.status} <> 'completed' OR (
            ${table.customerUserId} IS NOT NULL AND ${table.registeredEmail} IS NOT NULL AND
            ${table.collectedWeightKg} IS NOT NULL AND ${table.recycledWeightKg} IS NOT NULL AND
            ${table.upcycledWeightKg} IS NOT NULL AND ${table.recycledPercentage} IS NOT NULL AND
            ${table.upcycledPercentage} IS NOT NULL AND ${table.awardedPoints} IS NOT NULL AND
            ${table.processedBy} IS NOT NULL AND ${table.processedAt} IS NOT NULL
        )
    `),
}));
