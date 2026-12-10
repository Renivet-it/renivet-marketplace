import {
    CreateRewearPickupRequest,
    ProcessRewearPickupRequest,
    rewearPickupRequestSchema,
} from "@/lib/validations";
import { calculateRewearPoints } from "@/lib/rewear/karma";
import { getRewearRegisteredEmail, isSyntheticRewearEmail, normalizeRewearPhone } from "@/lib/rewear/whatsapp";
import { and, desc, eq, ilike, inArray, lte, or, sql } from "drizzle-orm";
import { db } from "..";
import {
    karmaEmailOutbox,
    karmaLedger,
    karmaWallets,
    rewearPickupRequests,
    users,
} from "../schema";

const MAX_POINTS = BigInt(10) ** BigInt(38) - BigInt(1);

function digits(value: string) {
    return value.replace(/\D/g, "");
}

function phonesMatch(first: string, second: string) {
    const a = digits(first);
    const b = digits(second);
    return a === b || (a.length >= 10 && b.length >= 10 && (a.endsWith(b) || b.endsWith(a)));
}

class RewearPickupQuery {
    async create(values: CreateRewearPickupRequest) {
        return db
            .insert(rewearPickupRequests)
            .values(values)
            .returning()
            .then((rows) => rows[0]);
    }

    async list({
        limit,
        page,
        search,
    }: {
        limit: number;
        page: number;
        search?: string;
    }) {
        const where = search?.length
            ? or(
                  ilike(rewearPickupRequests.fullName, `%${search}%`),
                  ilike(rewearPickupRequests.mobileNumber, `%${search}%`),
                  ilike(rewearPickupRequests.locality, `%${search}%`),
                  ilike(rewearPickupRequests.registeredEmail, `%${search}%`)
              )
            : undefined;

        const data = await db.query.rewearPickupRequests.findMany({
            where,
            limit,
            offset: (page - 1) * limit,
            orderBy: [desc(rewearPickupRequests.createdAt)],
            extras: {
                count: db
                    .$count(rewearPickupRequests, where)
                    .as("rewear_pickup_count"),
            },
        });

        const requestIds = data.map((request) => request.id);
        const outboxes = requestIds.length
            ? await db
                  .select({
                      requestId: karmaEmailOutbox.pickupRequestId,
                      id: karmaEmailOutbox.id,
                      status: karmaEmailOutbox.status,
                      channel: karmaEmailOutbox.channel,
                  })
                  .from(karmaEmailOutbox)
                  .where(inArray(karmaEmailOutbox.pickupRequestId, requestIds))
            : [];
        const outboxByRequest = new Map(
            outboxes.map((outbox) => [outbox.requestId, outbox])
        );
        const parsed = rewearPickupRequestSchema.array().parse(data);
        return {
            data: parsed.map((request) => ({
                ...request,
                emailOutboxId: outboxByRequest.get(request.id)?.id ?? null,
                emailStatus: outboxByRequest.get(request.id)?.status ?? null,
                notificationChannel: outboxByRequest.get(request.id)?.channel ?? null,
            })),
            count: Number(data[0]?.count ?? 0),
        };
    }

    async process(input: ProcessRewearPickupRequest, actorUserId: string) {
        if (input.status !== "completed") {
            return db.transaction(async (tx) => {
                const [request] = await tx
                    .select()
                    .from(rewearPickupRequests)
                    .where(eq(rewearPickupRequests.id, input.requestId))
                    .for("update");
                if (!request) throw new Error("Pickup request was not found");
                if (request.status === "completed") {
                    throw new Error("Completed pickup outcomes cannot be changed");
                }
                const [updated] = await tx
                    .update(rewearPickupRequests)
                    .set({ status: input.status, updatedAt: new Date() })
                    .where(eq(rewearPickupRequests.id, input.requestId))
                    .returning();
                return { request: updated, points: "0", emailOutboxId: null, notificationChannel: null };
            });
        }

        const impact = calculateRewearPoints(input);

        return db.transaction(async (tx) => {
            const [request] = await tx
                .select()
                .from(rewearPickupRequests)
                .where(eq(rewearPickupRequests.id, input.requestId))
                .for("update");
            if (!request) throw new Error("Pickup request was not found");
            if (request.status === "completed" || request.awardedPoints !== null) {
                throw new Error("Karma Points have already been allocated for this request");
            }

            const email = input.registeredEmail?.toLowerCase() || null;
            const verifiedPhone = email ? null : normalizeRewearPhone(input.mobileNumber);
            if (email && isSyntheticRewearEmail(email)) {
                throw new Error("Enter a registered email or leave it blank to use the verified mobile number.");
            }
            if (!email && (!verifiedPhone || verifiedPhone !== normalizeRewearPhone(request.mobileNumber))) {
                throw new Error("Enter the verified mobile number from the pickup request.");
            }
            const phoneDigits = verifiedPhone?.slice(1) ?? "";
            const localDigits = /^91[6-9]\d{9}$/.test(phoneDigits) ? phoneDigits.slice(2) : phoneDigits;
            const matches = await tx
                .select({
                    id: users.id,
                    email: users.email,
                    phone: users.phone,
                    rewearPhoneGeneration: users.rewearPhoneGeneration,
                    firstName: users.firstName,
                    lastName: users.lastName,
                })
                .from(users)
                .where(email
                    ? sql`lower(${users.email}) = ${email}`
                    : and(
                        eq(users.isPhoneVerified, true),
                        sql`regexp_replace(${users.phone}, '[^0-9]', '', 'g') IN (${phoneDigits}, ${localDigits})`,
                    ))
                .limit(2)
                .for("update");
            if (matches.length !== 1) {
                throw new Error(
                    matches.length
                        ? "More than one account matches. Resolve the customer identity before processing."
                        : "No customer matches the registered email or verified mobile number provided."
                );
            }
            const customer = matches[0];
            if (input.customerId && input.customerId !== customer.id) {
                throw new Error("Customer ID conflicts with the matched account.");
            }
            if (customer.phone && !phonesMatch(input.mobileNumber, customer.phone)) {
                throw new Error("Mobile number conflicts with the matched customer account");
            }
            const registeredEmail = getRewearRegisteredEmail(customer);
            if (email && !registeredEmail) {
                throw new Error("This account has no registered email. Leave the email blank to use its verified mobile number.");
            }
            if (!email && normalizeRewearPhone(customer.phone) !== verifiedPhone) {
                throw new Error("The verified account number must match the pickup number.");
            }
            if (!registeredEmail && !customer.email.toLowerCase().endsWith("@phone.renivet.com")) {
                throw new Error("No active customer account matches this number.");
            }
            const notificationChannel = registeredEmail ? "email" as const : "whatsapp" as const;
            const recipientPhone = registeredEmail ? null : verifiedPhone;

            const points = impact.points;
            if (points === BigInt(0)) {
                throw new Error("The pickup outcome must earn at least one Karma Point.");
            }
            if (points > MAX_POINTS) {
                throw new Error("Calculated points exceed the supported range");
            }

            await tx
                .insert(karmaWallets)
                .values({ userId: customer.id })
                .onConflictDoNothing();
            const [wallet] = await tx
                .select({ balance: karmaWallets.balance })
                .from(karmaWallets)
                .where(eq(karmaWallets.userId, customer.id))
                .for("update");
            if (!wallet) throw new Error("Could not initialize the customer wallet");
            const nextBalance = BigInt(wallet.balance) + points;
            if (nextBalance > MAX_POINTS) {
                throw new Error("Customer Karma balance would exceed the supported range");
            }

            const now = new Date();
            await tx
                .update(karmaWallets)
                .set({ balance: nextBalance.toString(), updatedAt: now })
                .where(eq(karmaWallets.userId, customer.id));
            await tx.insert(karmaLedger).values({
                userId: customer.id,
                type: "rewear_credit",
                pointsDelta: points.toString(),
                sourceType: "rewear_pickup_request",
                sourceId: request.id,
                idempotencyKey: `rewear-credit:${request.id}`,
                actorUserId,
                reason: "ReWear pickup outcome completed",
                metadata: {
                    totalCollectedKg: impact.totalCollectedKg,
                    recycledKg: impact.recycledKg,
                    upcycledKg: impact.upcycledKg,
                    recycledPercentage: impact.recycledPercentage,
                    upcycledPercentage: impact.upcycledPercentage,
                    valueRupees: points.toString(),
                },
                createdAt: now,
                updatedAt: now,
            });

            const [outbox] = await tx
                .insert(karmaEmailOutbox)
                .values({
                    pickupRequestId: request.id,
                    userId: customer.id,
                    channel: notificationChannel,
                    recipientEmail: registeredEmail,
                    recipientPhone,
                    phoneGeneration: recipientPhone ? customer.rewearPhoneGeneration : null,
                    payload: {
                        customerName: notificationChannel === "whatsapp" && customer.firstName !== "User"
                            ? customer.firstName : input.customerName,
                        totalCollectedKg: impact.totalCollectedKg,
                        recycledKg: impact.recycledKg,
                        upcycledKg: impact.upcycledKg,
                        recycledPercentage: impact.recycledPercentage,
                        upcycledPercentage: impact.upcycledPercentage,
                        points: points.toString(),
                        rupeeValue: points.toString(),
                    },
                    createdAt: now,
                    updatedAt: now,
                })
                .returning({ id: karmaEmailOutbox.id });

            const [updated] = await tx
                .update(rewearPickupRequests)
                .set({
                    fullName: input.customerName,
                    status: "completed",
                    customerUserId: customer.id,
                    registeredEmail,
                    collectedWeightKg: impact.totalCollectedKg,
                    recycledWeightKg: impact.recycledKg,
                    upcycledWeightKg: impact.upcycledKg,
                    recycledPercentage: impact.recycledPercentage,
                    upcycledPercentage: impact.upcycledPercentage,
                    awardedPoints: points.toString(),
                    processedBy: actorUserId,
                    processedAt: now,
                    updatedAt: now,
                })
                .where(eq(rewearPickupRequests.id, request.id))
                .returning();

            return {
                request: updated,
                points: points.toString(),
                emailOutboxId: outbox.id,
                notificationChannel,
            };
        });
    }

    async getWallet(userId: string) {
        const [wallet] = await db
            .select({ balance: karmaWallets.balance })
            .from(karmaWallets)
            .where(eq(karmaWallets.userId, userId));
        const entries = await db
            .select()
            .from(karmaLedger)
            .where(eq(karmaLedger.userId, userId))
            .orderBy(desc(karmaLedger.createdAt))
            .limit(100);
        return { balance: wallet?.balance ?? "0", transactions: entries };
    }

    async updateEmailDelivery(
        id: string,
        input: { status: "sent" | "retryable" | "exhausted"; error?: string }
    ) {
        const [outbox] = await db
            .select()
            .from(karmaEmailOutbox)
            .where(eq(karmaEmailOutbox.id, id));
        if (!outbox || outbox.channel !== "email" || outbox.status !== "sending") return outbox;
        const attempts = outbox.attempts + 1;
        const exhausted = input.status !== "sent" && attempts >= 8;
        const backoffMinutes = Math.min(60, 2 ** Math.min(attempts, 6));
        const [updated] = await db
            .update(karmaEmailOutbox)
            .set({
                status: input.status === "sent" ? "sent" : exhausted ? "exhausted" : "retryable",
                attempts,
                lastError: input.error ?? null,
                sentAt: input.status === "sent" ? new Date() : null,
                nextAttemptAt: new Date(Date.now() + backoffMinutes * 60_000),
                updatedAt: new Date(),
            })
            .where(eq(karmaEmailOutbox.id, id))
            .returning();
        return updated;
    }

    async finishWhatsAppAttempt(
        id: string,
        attempt: number,
        status: "sent" | "retryable" | "exhausted" | "skipped" | "needs_review",
        details: { error?: string; providerMessageId?: string } = {},
    ) {
        const finalStatus = status === "retryable" && attempt >= 8 ? "exhausted" : status;
        const now = new Date();
        const [updated] = await db.update(karmaEmailOutbox)
            .set({
                status: finalStatus,
                lastError: details.error ?? null,
                providerMessageId: details.providerMessageId ?? null,
                sentAt: status === "sent" ? now : null,
                updatedAt: now,
                nextAttemptAt: new Date(now.getTime() + Math.min(60, 2 ** attempt) * 60_000),
            })
            .where(and(
                eq(karmaEmailOutbox.id, id),
                eq(karmaEmailOutbox.channel, "whatsapp"),
                eq(karmaEmailOutbox.status, "sending"),
                eq(karmaEmailOutbox.attempts, attempt),
            ))
            .returning({ status: karmaEmailOutbox.status });
        return updated;
    }

    async holdExpiredWhatsAppAttempts() {
        const cutoff = new Date(Date.now() - 15 * 60_000);
        return db.update(karmaEmailOutbox)
            .set({ status: "needs_review", lastError: "The sending attempt ended without a recorded provider outcome.", updatedAt: new Date() })
            .where(and(
                eq(karmaEmailOutbox.channel, "whatsapp"),
                eq(karmaEmailOutbox.status, "sending"),
                lte(karmaEmailOutbox.updatedAt, cutoff),
            ))
            .returning({ id: karmaEmailOutbox.id });
    }

    async claimEmail(id: string) {
        const staleSendingBefore = new Date(Date.now() - 15 * 60_000);
        const [claimed] = await db
            .update(karmaEmailOutbox)
            .set({
                status: "sending",
                updatedAt: new Date(),
                attempts: sql`CASE WHEN ${karmaEmailOutbox.channel} = 'whatsapp' THEN ${karmaEmailOutbox.attempts} + 1 ELSE ${karmaEmailOutbox.attempts} END`,
            })
            .where(
                and(
                    eq(karmaEmailOutbox.id, id),
                    or(
                        and(
                            or(
                                eq(karmaEmailOutbox.status, "pending"),
                                eq(karmaEmailOutbox.status, "retryable")
                            ),
                            lte(karmaEmailOutbox.nextAttemptAt, new Date())
                        ),
                        and(
                            eq(karmaEmailOutbox.channel, "email"),
                            eq(karmaEmailOutbox.status, "sending"),
                            lte(karmaEmailOutbox.updatedAt, staleSendingBefore)
                        )
                    ),
                )
            )
            .returning();
        return claimed;
    }

    async queueEmailRetry(id: string) {
        const [updated] = await db
            .update(karmaEmailOutbox)
            .set({
                status: "retryable",
                nextAttemptAt: new Date(),
                updatedAt: new Date(),
                attempts: sql`CASE WHEN ${karmaEmailOutbox.channel} = 'whatsapp' THEN 0 ELSE ${karmaEmailOutbox.attempts} END`,
            })
            .where(
                and(
                    eq(karmaEmailOutbox.id, id),
                    eq(karmaEmailOutbox.status, "exhausted")
                )
            )
            .returning();
        return updated;
    }

    async claimDueEmails(limit = 50) {
        return db.transaction(async (tx) => {
            const staleSendingBefore = new Date(Date.now() - 15 * 60_000);
            const due = await tx
                .select({ id: karmaEmailOutbox.id })
                .from(karmaEmailOutbox)
                .where(
                    or(
                        and(
                            or(
                                eq(karmaEmailOutbox.status, "pending"),
                                eq(karmaEmailOutbox.status, "retryable")
                            ),
                            lte(karmaEmailOutbox.nextAttemptAt, new Date())
                        ),
                        and(
                            eq(karmaEmailOutbox.channel, "email"),
                            eq(karmaEmailOutbox.status, "sending"),
                            lte(karmaEmailOutbox.updatedAt, staleSendingBefore)
                        ),
                    )
                )
                .orderBy(karmaEmailOutbox.nextAttemptAt)
                .limit(limit)
                .for("update", { skipLocked: true });
            if (!due.length) return [];
            const claimed = [];
            for (const row of due) {
                const [item] = await tx
                    .update(karmaEmailOutbox)
                    .set({
                        status: "sending",
                        updatedAt: new Date(),
                        attempts: sql`CASE WHEN ${karmaEmailOutbox.channel} = 'whatsapp' THEN ${karmaEmailOutbox.attempts} + 1 ELSE ${karmaEmailOutbox.attempts} END`,
                    })
                    .where(eq(karmaEmailOutbox.id, row.id))
                    .returning();
                if (item) claimed.push(item);
            }
            return claimed;
        });
    }

    async getEmailOutbox(id: string) {
        const [outbox] = await db
            .select()
            .from(karmaEmailOutbox)
            .where(eq(karmaEmailOutbox.id, id));
        return outbox;
    }
}

export const rewearPickupQueries = new RewearPickupQuery();
