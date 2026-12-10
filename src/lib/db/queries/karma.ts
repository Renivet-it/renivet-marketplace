import { TRPCError } from "@trpc/server";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "..";
import { computeCheckoutTaxLines } from "@/lib/finance/calculations";
import { DELIVERY_CHARGE, FREE_DELIVERY_THRESHOLD } from "@/config/const";
import { coupons, hsnMaster, karmaLedger, karmaRedemptions, karmaWallets, orders, productVariants, products } from "../schema";

const MAX_POINTS = BigInt(10) ** BigInt(38) - BigInt(1);

export class KarmaQuery {
    async reserveCheckout(input: {
        userId: string;
        checkoutId: string;
        items: Array<{ productId: string; variantId?: string | null; quantity: number; isSwapRewardItem?: boolean; rewardValue?: number }>;
        couponCode?: string;
    }) {
        if (!input.items.length || input.items.length > 100 || input.items.some((item) => !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 100)) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid checkout items" });
        }

        return db.transaction(async (tx) => {
            const [existing] = await tx
                .select()
                .from(karmaRedemptions)
                .where(eq(karmaRedemptions.checkoutId, input.checkoutId))
                .for("update");
            if (existing) {
                if (existing.userId !== input.userId) {
                    throw new TRPCError({ code: "CONFLICT", message: "This checkout belongs to another customer" });
                }
                if (existing.status !== "reserved") {
                    throw new TRPCError({ code: "CONFLICT", message: "This checkout reservation is no longer active" });
                }
                if (existing.providerOrderId) return existing;
                // Reused checkout IDs must be bound to the same server-priced basket.
                const prices = await this.priceCheckout(tx, input.items, input.couponCode);
                if (prices.payablePaise !== existing.checkoutPayablePaise || prices.eligibleMerchandisePaise !== existing.eligibleMerchandisePaise) {
                    throw new TRPCError({ code: "CONFLICT", message: "Checkout contents changed; start a new checkout" });
                }
                return existing;
            }

            const prices = await this.priceCheckout(tx, input.items, input.couponCode);

            await tx
                .insert(karmaWallets)
                .values({ userId: input.userId })
                .onConflictDoNothing();
            const [wallet] = await tx
                .select({ balance: karmaWallets.balance })
                .from(karmaWallets)
                .where(eq(karmaWallets.userId, input.userId))
                .for("update");
            const reservations = await tx
                .select({ points: karmaRedemptions.points })
                .from(karmaRedemptions)
                .where(
                    and(
                        eq(karmaRedemptions.userId, input.userId),
                        eq(karmaRedemptions.status, "reserved")
                    )
                );
            const reserved = reservations.reduce(
                (sum, row) => sum + BigInt(row.points),
                BigInt(0)
            );
            const available = BigInt(wallet?.balance ?? "0") - reserved;
            if (available <= BigInt(0)) {
                throw new TRPCError({ code: "BAD_REQUEST", message: "There are no available Karma Points to redeem" });
            }
            if (available > MAX_POINTS) {
                throw new TRPCError({ code: "BAD_REQUEST", message: "Karma balance exceeds the supported range" });
            }

            const thresholdPaise = available <= BigInt(200) ? 149_900 : 249_900;
            if (BigInt(prices.eligibleMerchandisePaise) < BigInt(thresholdPaise)) {
                throw new TRPCError({
                    code: "BAD_REQUEST",
                    message: `Your cart needs at least ₹${thresholdPaise / 100} eligible merchandise to use these points`,
                });
            }
            const discountPaise = available * BigInt(100);
            if (discountPaise >= BigInt(prices.payablePaise)) {
                throw new TRPCError({
                    code: "BAD_REQUEST",
                    message: "Your available Karma Points exceed the payable amount; use a larger cart to redeem the full balance",
                });
            }
            if (discountPaise > BigInt(Number.MAX_SAFE_INTEGER)) {
                throw new TRPCError({ code: "BAD_REQUEST", message: "Karma discount exceeds the supported checkout amount" });
            }

            const [redemption] = await tx
                .insert(karmaRedemptions)
                .values({
                    checkoutId: input.checkoutId,
                    userId: input.userId,
                    points: available.toString(),
                    discountPaise: Number(discountPaise),
                    eligibleMerchandisePaise: prices.eligibleMerchandisePaise,
                    checkoutPayablePaise: prices.payablePaise,
                    status: "reserved",
                })
                .returning();
            return redemption;
        });
    }

    private async priceCheckout(tx: any, items: Array<{ productId: string; variantId?: string | null; quantity: number; isSwapRewardItem?: boolean; rewardValue?: number }>, couponCode?: string) {
        const priced = [] as Array<{ price: number; compareAtPrice: number; categoryId: string; subCategoryId: string; productTypeId: string; hsnCode: string; quantity: number }>;
        for (const item of items) {
            const [product] = await tx.select({
                id: products.id,
                price: products.price,
                compareAtPrice: products.compareAtPrice,
                categoryId: products.categoryId,
                subCategoryId: products.subcategoryId,
                productTypeId: products.productTypeId,
                hsCode: products.hsCode,
                isAvailable: products.isAvailable,
                isActive: products.isActive,
                isDeleted: products.isDeleted,
                isPublished: products.isPublished,
            }).from(products).where(eq(products.id, item.productId));
            if (!product || !product.isAvailable || !product.isActive || product.isDeleted || !product.isPublished) {
                throw new TRPCError({ code: "BAD_REQUEST", message: "A checkout item is no longer available" });
            }
            let unitPrice = product.price ?? 0;
            let compareAt = product.compareAtPrice ?? unitPrice;
            let hsnCode = product.hsCode ?? "";
            if (item.variantId) {
                const [variant] = await tx.select({ price: productVariants.price, compareAtPrice: productVariants.compareAtPrice, hsCode: productVariants.hsCode })
                    .from(productVariants).where(and(eq(productVariants.id, item.variantId), eq(productVariants.productId, item.productId), eq(productVariants.isDeleted, false)));
                if (!variant) throw new TRPCError({ code: "BAD_REQUEST", message: "A selected product option is unavailable" });
                unitPrice = variant.price;
                compareAt = variant.compareAtPrice ?? compareAt;
                hsnCode = variant.hsCode ?? hsnCode;
            }
            if (item.isSwapRewardItem) {
                unitPrice = 0;
                compareAt = item.rewardValue ?? 0;
            }
            priced.push({
                price: unitPrice,
                compareAtPrice: Math.max(compareAt, unitPrice),
                categoryId: product.categoryId,
                subCategoryId: product.subCategoryId,
                productTypeId: product.productTypeId,
                hsnCode,
                quantity: item.quantity,
            });
        }

        const sellingSubtotal = priced.reduce((sum, item) => sum + item.price * item.quantity, 0);
        const originalSubtotal = priced.reduce((sum, item) => sum + item.compareAtPrice * item.quantity, 0);
        let rawCouponDiscount = 0;
        if (couponCode) {
            const [coupon] = await tx.select().from(coupons).where(and(eq(coupons.code, couponCode.toUpperCase()), eq(coupons.isActive, true)));
            if (!coupon || (coupon.expiresAt && coupon.expiresAt <= new Date()) || (coupon.maxUses !== 0 && coupon.uses >= coupon.maxUses) || sellingSubtotal < coupon.minOrderAmount) {
                throw new TRPCError({ code: "BAD_REQUEST", message: "Coupon is no longer valid for this checkout" });
            }
            const eligibleSubtotal = priced.filter((item) =>
                (!coupon.categoryId || item.categoryId === coupon.categoryId) &&
                (!coupon.subCategoryId || item.subCategoryId === coupon.subCategoryId) &&
                (!coupon.productTypeId || item.productTypeId === coupon.productTypeId)
            ).reduce((sum, item) => sum + item.price * item.quantity, 0);
            rawCouponDiscount = coupon.discountType === "percentage"
                ? eligibleSubtotal * coupon.discountValue / 100
                : Math.min(coupon.discountValue, eligibleSubtotal);
            if (coupon.maxDiscountAmount && coupon.maxDiscountAmount > 0) rawCouponDiscount = Math.min(rawCouponDiscount, coupon.maxDiscountAmount);
        }
        const roundRupee = (value: number) => Math.round(value / 100) * 100;
        const couponDiscountPaise = roundRupee(rawCouponDiscount);
        const productDiscount = originalSubtotal - sellingSubtotal;
        let payablePaise = roundRupee(originalSubtotal) - roundRupee(productDiscount) - couponDiscountPaise;
        if (payablePaise > 0 && payablePaise < FREE_DELIVERY_THRESHOLD) payablePaise += DELIVERY_CHARGE;
        payablePaise = Math.max(0, payablePaise);

        const rates = await tx.select({ hsnCode: hsnMaster.hsnCode, gstRateBps: hsnMaster.gstRateBps }).from(hsnMaster).where(eq(hsnMaster.isActive, true));
        const lineTaxes = computeCheckoutTaxLines(priced.map((item, index) => ({
            lineId: String(index), hsnCode: item.hsnCode, unitPricePaise: item.price, quantity: item.quantity,
        })), { totalDiscountPaise: couponDiscountPaise, hsnRateByCode: new Map(rates.map((rate: { hsnCode: string; gstRateBps: number }) => [rate.hsnCode.trim(), rate.gstRateBps])) });
        const eligibleMerchandisePaise = lineTaxes.reduce((sum, line) => sum + line.taxableValuePaise, 0);
        return { eligibleMerchandisePaise, payablePaise };
    }

    async bindProviderOrder(checkoutId: string, userId: string, providerOrderId: string) {
        return db.transaction(async (tx) => {
            const [reservation] = await tx.select().from(karmaRedemptions).where(and(
                eq(karmaRedemptions.checkoutId, checkoutId),
                eq(karmaRedemptions.userId, userId),
                eq(karmaRedemptions.status, "reserved")
            )).for("update");
            if (!reservation) throw new TRPCError({ code: "NOT_FOUND", message: "Karma reservation was not found" });
            if (reservation.providerOrderId && reservation.providerOrderId !== providerOrderId) {
                throw new TRPCError({ code: "CONFLICT", message: "Karma reservation is already bound to another payment" });
            }
            if (reservation.providerOrderId === providerOrderId) return reservation;
            const [bound] = await tx.update(karmaRedemptions)
                .set({ providerOrderId, updatedAt: new Date() })
                .where(eq(karmaRedemptions.id, reservation.id)).returning();
            return bound;
        });
    }

    async attachCheckoutOrders(checkoutId: string, userId: string, orderIds: string[]) {
        if (!orderIds.length) return null;
        return db.transaction(async (tx) => {
            const [existing] = await tx.select().from(karmaRedemptions).where(and(
                eq(karmaRedemptions.checkoutId, checkoutId),
                eq(karmaRedemptions.userId, userId),
                eq(karmaRedemptions.status, "reserved")
            )).for("update");
            if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Karma checkout reservation was not found" });
            const allOrderIds = [...new Set([...existing.orderIds, ...orderIds])];
            const persistedOrders = await tx.select({
                id: orders.id,
                totalAmount: orders.totalAmount,
                taxAmount: orders.taxAmount,
                deliveryAmount: orders.deliveryAmount,
            }).from(orders).where(and(eq(orders.userId, userId), inArray(orders.id, allOrderIds)));
            const eligibleMerchandisePaise = persistedOrders.reduce(
                (sum, order) => sum + Math.max(0, Math.round((order.totalAmount - order.taxAmount - order.deliveryAmount) * 100)),
                0
            );
            const [updated] = await tx.update(karmaRedemptions).set({
                orderIds: allOrderIds,
                eligibleMerchandisePaise,
                updatedAt: new Date(),
            }).where(eq(karmaRedemptions.id, existing.id)).returning();
            return updated;
        });
    }

    async assertCheckoutBinding(checkoutId: string, userId: string, providerOrderId: string) {
        const [reservation] = await db.select().from(karmaRedemptions).where(and(
            eq(karmaRedemptions.checkoutId, checkoutId),
            eq(karmaRedemptions.userId, userId),
            eq(karmaRedemptions.providerOrderId, providerOrderId),
            eq(karmaRedemptions.status, "reserved")
        ));
        if (!reservation) throw new TRPCError({ code: "CONFLICT", message: "Karma reservation does not match this payment checkout" });
        return reservation;
    }

    async getReservedByProviderOrder(providerOrderId: string) {
        const [redemption] = await db
            .select()
            .from(karmaRedemptions)
            .where(eq(karmaRedemptions.providerOrderId, providerOrderId));
        return redemption;
    }

    async flagRefundForReview(providerOrderId: string, reason: string) {
        const [redemption] = await db
            .update(karmaRedemptions)
            .set({ status: "review_required", reviewReason: reason.slice(0, 500), updatedAt: new Date() })
            .where(eq(karmaRedemptions.providerOrderId, providerOrderId))
            .returning();
        return redemption ?? null;
    }

    async listRefundReviews(limit = 100) {
        return db
            .select({
                id: karmaRedemptions.id,
                userId: karmaRedemptions.userId,
                providerOrderId: karmaRedemptions.providerOrderId,
                points: karmaRedemptions.points,
                eligibleMerchandisePaise: karmaRedemptions.eligibleMerchandisePaise,
                refundedMerchandisePaise: karmaRedemptions.refundedMerchandisePaise,
                restoredPoints: karmaRedemptions.restoredPoints,
                reviewReason: karmaRedemptions.reviewReason,
                createdAt: karmaRedemptions.createdAt,
            })
            .from(karmaRedemptions)
            .where(eq(karmaRedemptions.status, "review_required"))
            .limit(limit);
    }

    async resolveRefundReview(input: {
        redemptionId: string;
        eligibleMerchandiseRefundedPaise: number;
        actorUserId: string;
        reason: string;
    }) {
        if (!Number.isSafeInteger(input.eligibleMerchandiseRefundedPaise) || input.eligibleMerchandiseRefundedPaise < 0) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Refunded eligible merchandise must be a non-negative whole amount in paise" });
        }
        return db.transaction(async (tx) => {
            const [redemption] = await tx.select().from(karmaRedemptions)
                .where(eq(karmaRedemptions.id, input.redemptionId)).for("update");
            if (!redemption || redemption.status !== "review_required") {
                throw new TRPCError({ code: "NOT_FOUND", message: "Karma refund review was not found" });
            }
            const basis = BigInt(input.eligibleMerchandiseRefundedPaise);
            const eligible = BigInt(redemption.eligibleMerchandisePaise);
            if (basis > eligible) throw new TRPCError({ code: "BAD_REQUEST", message: "Refunded merchandise exceeds the checkout's eligible merchandise" });
            const originalPoints = BigInt(redemption.points);
            const targetPoints = eligible === BigInt(0)
                ? BigInt(0)
                : (originalPoints * basis + eligible / BigInt(2)) / eligible;
            const priorPoints = BigInt(redemption.restoredPoints);
            const pointChange = targetPoints - priorPoints;
            let actualDelta = pointChange;
            let shortfall = BigInt(0);
            let effectiveRestoredPoints = targetPoints;
            if (pointChange < BigInt(0)) {
                const [wallet] = await tx.select({ balance: karmaWallets.balance }).from(karmaWallets)
                    .where(eq(karmaWallets.userId, redemption.userId)).for("update");
                const available = BigInt(wallet?.balance ?? "0");
                const requestedDebit = -pointChange;
                const debit = available < requestedDebit ? available : requestedDebit;
                actualDelta = -debit;
                shortfall = requestedDebit - debit;
                effectiveRestoredPoints = priorPoints - debit;
                if (wallet && debit > BigInt(0)) {
                    await tx.update(karmaWallets).set({ balance: (available - debit).toString(), updatedAt: new Date() })
                        .where(eq(karmaWallets.userId, redemption.userId));
                }
            } else if (pointChange > BigInt(0)) {
                await tx.insert(karmaWallets).values({ userId: redemption.userId }).onConflictDoNothing();
                const [wallet] = await tx.select({ balance: karmaWallets.balance }).from(karmaWallets)
                    .where(eq(karmaWallets.userId, redemption.userId)).for("update");
                const next = BigInt(wallet?.balance ?? "0") + pointChange;
                if (next > MAX_POINTS) throw new TRPCError({ code: "CONFLICT", message: "Restoring points would exceed the wallet limit" });
                await tx.update(karmaWallets).set({ balance: next.toString(), updatedAt: new Date() })
                    .where(eq(karmaWallets.userId, redemption.userId));
            }
            if (actualDelta !== BigInt(0)) {
                await tx.insert(karmaLedger).values({
                    userId: redemption.userId,
                    type: actualDelta > BigInt(0) ? "refund_credit" : "adjustment",
                    pointsDelta: actualDelta.toString(),
                    sourceType: "karma_refund_review",
                    sourceId: redemption.id,
                    idempotencyKey: `karma-refund-review:${redemption.id}:${basis.toString()}:${effectiveRestoredPoints.toString()}`,
                    actorUserId: input.actorUserId,
                    reason: input.reason,
                    metadata: { eligibleMerchandiseRefundedPaise: input.eligibleMerchandiseRefundedPaise, targetPoints: targetPoints.toString(), shortfallPoints: shortfall.toString() },
                });
            }
            const status = shortfall > BigInt(0)
                ? "review_required"
                : basis === BigInt(0) ? "captured" : basis === eligible ? "refunded" : "partially_refunded";
            const [updated] = await tx.update(karmaRedemptions).set({
                refundedMerchandisePaise: input.eligibleMerchandiseRefundedPaise,
                restoredPoints: effectiveRestoredPoints.toString(),
                status,
                reviewReason: shortfall > BigInt(0) ? `Refund reversal has ${shortfall} point(s) unavailable; authorized review required` : null,
                updatedAt: new Date(),
            }).where(eq(karmaRedemptions.id, redemption.id)).returning();
            return { redemption: updated, shortfallPoints: shortfall.toString() };
        });
    }

    async capture(providerOrderId: string, paymentId: string) {
        return db.transaction(async (tx) => {
            const [redemption] = await tx
                .select()
                .from(karmaRedemptions)
                .where(eq(karmaRedemptions.providerOrderId, providerOrderId))
                .for("update");
            if (!redemption) return null;
            if (["captured", "partially_refunded", "refunded", "review_required"].includes(redemption.status)) {
                if (redemption.paymentId && redemption.paymentId !== paymentId) {
                    throw new TRPCError({ code: "CONFLICT", message: "Karma redemption is bound to another payment" });
                }
                return redemption;
            }
            if (redemption.status !== "reserved") {
                throw new TRPCError({ code: "CONFLICT", message: "Karma reservation is no longer active" });
            }

            const points = BigInt(redemption.points);
            const [wallet] = await tx
                .select({ balance: karmaWallets.balance })
                .from(karmaWallets)
                .where(eq(karmaWallets.userId, redemption.userId))
                .for("update");
            const balance = BigInt(wallet?.balance ?? "0");
            if (balance < points) {
                throw new TRPCError({ code: "CONFLICT", message: "Reserved Karma balance is no longer available" });
            }
            await tx
                .update(karmaWallets)
                .set({ balance: (balance - points).toString(), updatedAt: new Date() })
                .where(eq(karmaWallets.userId, redemption.userId));
            await tx.insert(karmaLedger).values({
                userId: redemption.userId,
                type: "checkout_debit",
                pointsDelta: (-points).toString(),
                sourceType: "checkout_redemption",
                sourceId: redemption.id,
                idempotencyKey: `karma-checkout-debit:${redemption.id}`,
                reason: "Karma points redeemed after confirmed payment",
                metadata: {
                    providerOrderId,
                    paymentId,
                    discountPaise: redemption.discountPaise,
                },
            });
            const [updated] = await tx
                .update(karmaRedemptions)
                .set({
                    status: "captured",
                    paymentId,
                    updatedAt: new Date(),
                })
                .where(eq(karmaRedemptions.id, redemption.id))
                .returning();
            return updated;
        });
    }

    async listStuckReservations(ageMinutes = 60, limit = 100) {
        return db
            .select()
            .from(karmaRedemptions)
            .where(
                and(
                    eq(karmaRedemptions.status, "reserved"),
                    sql`${karmaRedemptions.createdAt} < NOW() - (${ageMinutes} * INTERVAL '1 minute')`
                )
            )
            .limit(limit);
    }

    async releaseExpiredUnboundReservations(ageMinutes = 30) {
        return db.update(karmaRedemptions)
            .set({ status: "released", updatedAt: new Date() })
            .where(and(
                eq(karmaRedemptions.status, "reserved"),
                isNull(karmaRedemptions.providerOrderId),
                sql`${karmaRedemptions.createdAt} < NOW() - (${ageMinutes} * INTERVAL '1 minute')`
            ))
            .returning({ id: karmaRedemptions.id });
    }
}

export const karmaQueries = new KarmaQuery();
