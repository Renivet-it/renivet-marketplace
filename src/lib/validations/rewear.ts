import { z } from "zod";

export const rewearPickupRequestSchema = z.object({
    id: z.string().uuid(),
    fullName: z.string().min(1),
    mobileNumber: z.string().min(10),
    locality: z.string().min(1),
    garmentCount: z.string().min(1),
    contactMethod: z.enum(["WhatsApp", "Phone call", "SMS"]),
    categoryNote: z.string().nullable(),
    consent: z.literal(true),
    status: z.enum(["pending", "in_progress", "completed", "cancelled"]),
    customerUserId: z.string().nullable(),
    registeredEmail: z.string().nullable(),
    collectedWeightKg: z.string().nullable(),
    recycledWeightKg: z.string().nullable(),
    upcycledWeightKg: z.string().nullable(),
    recycledPercentage: z.string().nullable(),
    upcycledPercentage: z.string().nullable(),
    awardedPoints: z.string().nullable(),
    processedBy: z.string().nullable(),
    emailOutboxId: z.string().uuid().nullable().optional(),
    emailStatus: z.enum(["pending", "sending", "sent", "retryable", "exhausted"]).nullable().optional(),
    processedAt: z.union([z.string(), z.date()]).nullable().transform((value) =>
        value === null ? null : new Date(value)
    ),
    createdAt: z.union([z.string(), z.date()]).transform((value) => new Date(value)),
    updatedAt: z.union([z.string(), z.date()]).transform((value) => new Date(value)),
});

export const createRewearPickupRequestSchema = z.object({
    fullName: z.string().trim().min(1, "Full name is required"),
    mobileNumber: z
        .string()
        .trim()
        .regex(/^[+\d][\d\s()-]{9,}$/, "Enter a valid mobile number"),
    locality: z.string().trim().min(1, "Locality or PIN code is required"),
    garmentCount: z.string().min(1, "Select an approximate garment count"),
    contactMethod: z.enum(["WhatsApp", "Phone call", "SMS"]),
    categoryNote: z.string().trim().max(500).optional(),
    consent: z.literal(true, {
        errorMap: () => ({ message: "Consent is required" }),
    }),
});

export type RewearPickupRequest = z.infer<typeof rewearPickupRequestSchema>;
export type CreateRewearPickupRequest = z.infer<
    typeof createRewearPickupRequestSchema
>;

const processRewearOutcomeFields = {
    customerName: z.string().trim().min(1).max(200),
    registeredEmail: z.string().trim().email(),
    mobileNumber: z.string().trim().min(10).max(32),
    customerId: z.string().trim().max(128).optional(),
    totalCollectedKg: z.string().trim().regex(/^\d{1,20}(\.\d{1,18})?$/, "Enter up to 20 whole and 18 decimal digits"),
    recycledKg: z.string().trim().regex(/^\d{1,20}(\.\d{1,18})?$/, "Enter up to 20 whole and 18 decimal digits"),
    upcycledKg: z.string().trim().regex(/^\d{1,20}(\.\d{1,18})?$/, "Enter up to 20 whole and 18 decimal digits"),
    recycledPercentage: z.string().trim().regex(/^\d{1,3}(\.\d{1,18})?$/, "Enter a percentage from 0 to 100 with up to 18 decimals"),
    upcycledPercentage: z.string().trim().regex(/^\d{1,3}(\.\d{1,18})?$/, "Enter a percentage from 0 to 100 with up to 18 decimals"),
};

export const processRewearPickupRequestSchema = z.discriminatedUnion("status", [
    z.object({ requestId: z.string().uuid(), status: z.literal("completed"), ...processRewearOutcomeFields }),
    z.object({ requestId: z.string().uuid(), status: z.literal("in_progress") }),
    z.object({ requestId: z.string().uuid(), status: z.literal("cancelled") }),
]);

export type ProcessRewearPickupRequest = z.infer<
    typeof processRewearPickupRequestSchema
>;
