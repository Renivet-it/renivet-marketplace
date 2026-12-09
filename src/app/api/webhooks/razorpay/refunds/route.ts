import crypto from "crypto";
import { env } from "@/../env";
import { BRAND_EVENTS } from "@/config/brand";
import { karmaQueries, orderQueries, refundQueries } from "@/lib/db/queries";
import { writeFinanceAuditEvent } from "@/lib/finance/audit";
import { createOperationalAlert } from "@/lib/monitoring-sla/audit";
import { analytics, revenue, userCache } from "@/lib/redis/methods";
import { resend } from "@/lib/resend";
import { OrderRefundFailed, OrderRefundProcessed } from "@/lib/resend/emails";
import { swapRewardService } from "@/lib/services/swap-reward";
import {
    AppError,
    convertPaiseToRupees,
    CResponse,
    formatPriceTag,
    handleError,
} from "@/lib/utils";
import { razorPayRefundWebhookSchema } from "@/lib/validations";
import { NextRequest } from "next/server";

export async function POST(req: NextRequest) {
    try {
        const body = await req.text();
        const signature = req.headers.get("x-razorpay-signature");

        const secret = env.RAZOR_PAY_WEBHOOK_SECRET;

        const isValid = validateWebhookSignature(body, signature, secret);
        if (!isValid) throw new AppError("Invalid signature", "BAD_REQUEST");

        const payload = razorPayRefundWebhookSchema.parse(JSON.parse(body));

        const orderId = payload.payload.payment.entity.order_id;
        const checkoutOrderIds = await orderQueries.getOrderIdsByProviderOrderId(orderId);
        const checkoutOrders = (await Promise.all(checkoutOrderIds.map(({ id }) => orderQueries.getOrderById(id))))
            .filter((order): order is NonNullable<typeof order> => !!order);
        const existingOrder = checkoutOrders[0] ?? await orderQueries.getOrderById(orderId);
        if (!existingOrder) throw new AppError("Order not found", "NOT_FOUND");

        switch (payload.event) {
            case "refund.processed":
                {
                    const recorded = await refundQueries.recordRefundEvent({
                        refundId: payload.payload.refund.entity.id,
                        gatewayRefundId: payload.payload.refund.entity.id,
                        userId: existingOrder.userId,
                        orderId: existingOrder.id,
                        paymentId: payload.payload.payment.entity.id,
                        amount: payload.payload.refund.entity.amount,
                        status: "processed",
                        paymentMethod: payload.payload.payment.entity.method,
                        orderStatus: "cancelled",
                        cancellationReasonCode: "RTN_GOODWILL",
                        manualOverrideReason:
                            "Refund processed by Razorpay webhook",
                    });
                    const redemption = await karmaQueries.getReservedByProviderOrder(orderId);
                    if (redemption) {
                        const refundAmountPaise = Number(payload.payload.refund.entity.amount);
                        const originalPaymentPaise = Number(payload.payload.payment.entity.amount);
                        await karmaQueries.flagRefundForReview(
                            orderId,
                            refundAmountPaise === originalPaymentPaise
                                ? `Full checkout refund ${payload.payload.refund.entity.id} is ready for automatic restoration`
                                : `Refund ${payload.payload.refund.entity.id} needs merchandise attribution before Karma restoration`
                        );
                        if (refundAmountPaise === originalPaymentPaise) {
                            await karmaQueries.resolveRefundReview({
                                redemptionId: redemption.id,
                                eligibleMerchandiseRefundedPaise: redemption.eligibleMerchandisePaise,
                                actorUserId: "razorpay-webhook",
                                reason: `Full checkout refund ${payload.payload.refund.entity.id}`,
                            });
                        }
                    }
                    if (!recorded.statusChanged) break;
                    await writeFinanceAuditEvent({
                        actorId: "razorpay-webhook",
                        actionType: "refund_processed",
                        entityType: "refund",
                        entityId: payload.payload.refund.entity.id,
                        beforeValue: {
                            orderPaymentStatus: existingOrder.paymentStatus,
                        },
                        afterValue: {
                            orderId: existingOrder.id,
                            paymentStatus: "refunded",
                            refundStatus: payload.payload.refund.entity.status,
                            amount: payload.payload.refund.entity.amount,
                            gatewayTransactionId: payload.payload.refund.entity.id,
                        },
                        reason: "razorpay_refund_processed",
                    });

                    const uniqueBrandIds = [
                        ...new Set(
                            existingOrder.items.map(
                                (item) => item.product.brandId
                            )
                        ),
                    ];

                    await Promise.all(
                        uniqueBrandIds.map((brandId) => {
                            const brandItems = existingOrder.items.filter(
                                (item) => item.product.brandId === brandId
                            );

                            const brandRevenue = brandItems.reduce(
                                (total, item) => {
                                    const itemPrice =
                                        item.variant?.price ||
                                        item.product.price ||
                                        0;
                                    return total + itemPrice * item.quantity;
                                },
                                0
                            );

                            analytics.track({
                                namespace: BRAND_EVENTS.REFUND.COMPLETED,
                                brandId,
                                event: {
                                    orderId: existingOrder.id,
                                    refundId: payload.payload.refund.entity.id,
                                    paymentId:
                                        payload.payload.payment.entity.id,
                                    amount: formatPriceTag(
                                        +convertPaiseToRupees(
                                            payload.payload.refund.entity.amount
                                        ),
                                        true
                                    ),
                                    brandRevenue: formatPriceTag(
                                        +convertPaiseToRupees(brandRevenue),
                                        true
                                    ),
                                    items: brandItems.map((item) => ({
                                        productId: item.product.id,
                                        quantity: item.quantity,
                                        variantId: item.variant?.id,
                                        price: formatPriceTag(
                                            +convertPaiseToRupees(
                                                item.variant?.price ||
                                                    item.product.price ||
                                                    0
                                            ),
                                            true
                                        ),
                                    })),
                                },
                            });

                            revenue.track(brandId, {
                                type: "refund",
                                amount: payload.payload.refund.entity.amount,
                                orderId: existingOrder.id,
                                paymentId: payload.payload.payment.entity.id,
                                refundId: payload.payload.refund.entity.id,
                                success: true,
                            });
                        })
                    );

                    const existingUser = await userCache.get(
                        existingOrder.userId
                    );
                    if (existingUser) {
                        await resend.emails.send({
                            from: env.RESEND_EMAIL_FROM,
                            to: existingUser.email,
                            subject: "Refund Processed Successfully",
                            react: OrderRefundProcessed({
                                user: {
                                    name: `${existingUser.firstName} ${existingUser.lastName}`,
                                },
                                order: {
                                    id: existingOrder.id,
                                    amount: payload.payload.refund.entity
                                        .amount,
                                },
                            }),
                        });
                    }

                    try {
                        await swapRewardService.revokeStampForOrder(
                            existingOrder.id,
                            "refund_processed"
                        );
                    } catch (error) {
                        console.error("swap reward revoke failed", error);
                    }
                }
                break;

            case "refund.failed":
                {
                    const recorded = await refundQueries.recordRefundEvent({
                        refundId: payload.payload.refund.entity.id,
                        gatewayRefundId: payload.payload.refund.entity.id,
                        userId: existingOrder.userId,
                        orderId: existingOrder.id,
                        paymentId: payload.payload.payment.entity.id,
                        amount: payload.payload.refund.entity.amount,
                        status: "failed",
                        paymentMethod: payload.payload.payment.entity.method,
                        orderStatus: "cancelled",
                        cancellationReasonCode: "RTN_GOODWILL",
                        manualOverrideReason:
                            "Refund failed by Razorpay webhook",
                    });
                    const redemption = await karmaQueries.getReservedByProviderOrder(orderId);
                    if (redemption && Number(payload.payload.refund.entity.amount) === Number(payload.payload.payment.entity.amount) && redemption.refundedMerchandisePaise > 0) {
                        await karmaQueries.flagRefundForReview(orderId, `Refund reversal ${payload.payload.refund.entity.id} requires Karma correction`);
                        await karmaQueries.resolveRefundReview({
                            redemptionId: redemption.id,
                            eligibleMerchandiseRefundedPaise: 0,
                            actorUserId: "razorpay-webhook",
                            reason: `Full checkout refund reversal ${payload.payload.refund.entity.id}`,
                        });
                    } else if (redemption && redemption.refundedMerchandisePaise > 0) {
                        await karmaQueries.flagRefundForReview(orderId, `Refund reversal ${payload.payload.refund.entity.id} needs cumulative refund review`);
                    }
                    if (!recorded.statusChanged) break;
                    await writeFinanceAuditEvent({
                        actorId: "razorpay-webhook",
                        actionType: "refund_failed",
                        entityType: "refund",
                        entityId: payload.payload.refund.entity.id,
                        beforeValue: {
                            orderPaymentStatus: existingOrder.paymentStatus,
                        },
                        afterValue: {
                            orderId: existingOrder.id,
                            paymentStatus: "refund_failed",
                            refundStatus: payload.payload.refund.entity.status,
                            amount: payload.payload.refund.entity.amount,
                            errorCode: payload.payload.refund.entity.status,
                        },
                        reason: "razorpay_refund_failed",
                    });
                    await createOperationalAlert({
                        actorId: "razorpay-webhook",
                        type: "refund_failed_gateway",
                        severity: "critical",
                        entityType: "refund",
                        entityId: payload.payload.refund.entity.id,
                        title: "Refund failed at gateway",
                        message: `Refund ${payload.payload.refund.entity.id} failed for order ${existingOrder.id}.`,
                        ownerRole: "admin",
                        channels: ["admin", "email", "whatsapp"],
                        dedupeKey: `refund:gateway-failed:${payload.payload.refund.entity.id}`,
                    });

                    const uniqueBrandIds = [
                        ...new Set(
                            existingOrder.items.map(
                                (item) => item.product.brandId
                            )
                        ),
                    ];

                    await Promise.all(
                        uniqueBrandIds.map((brandId) => {
                            const brandItems = existingOrder.items.filter(
                                (item) => item.product.brandId === brandId
                            );

                            const brandRevenue = brandItems.reduce(
                                (total, item) => {
                                    const itemPrice =
                                        item.variant?.price ||
                                        item.product.price ||
                                        0;
                                    return total + itemPrice * item.quantity;
                                },
                                0
                            );

                            analytics.track({
                                namespace: BRAND_EVENTS.REFUND.FAILED,
                                brandId,
                                event: {
                                    orderId: existingOrder.id,
                                    refundId: payload.payload.refund.entity.id,
                                    paymentId:
                                        payload.payload.payment.entity.id,
                                    amount: formatPriceTag(
                                        +convertPaiseToRupees(
                                            payload.payload.refund.entity.amount
                                        ),
                                        true
                                    ),
                                    brandRevenue: formatPriceTag(
                                        +convertPaiseToRupees(brandRevenue),
                                        true
                                    ),
                                    items: brandItems.map((item) => ({
                                        productId: item.product.id,
                                        quantity: item.quantity,
                                        variantId: item.variant?.id,
                                        price: formatPriceTag(
                                            +convertPaiseToRupees(
                                                item.variant?.price ||
                                                    item.product.price ||
                                                    0
                                            ),
                                            true
                                        ),
                                    })),
                                },
                            });

                            revenue.track(brandId, {
                                type: "refund",
                                amount: payload.payload.refund.entity.amount,
                                orderId: existingOrder.id,
                                paymentId: payload.payload.payment.entity.id,
                                refundId: payload.payload.refund.entity.id,
                                success: false,
                            });
                        })
                    );

                    const existingUser = await userCache.get(
                        existingOrder.userId
                    );
                    if (existingUser) {
                        await resend.batch.send([
                            {
                                from: env.RESEND_EMAIL_FROM,
                                to: existingUser.email,
                                subject: "Refund Processing Failed",
                                react: OrderRefundFailed({
                                    user: {
                                        name: `${existingUser.firstName} ${existingUser.lastName}`,
                                    },
                                    order: {
                                        id: existingOrder.id,
                                        amount: payload.payload.refund.entity
                                            .amount,
                                    },
                                }),
                            },
                            {
                                from: env.RESEND_EMAIL_FROM,
                                to: env.RENIVET_EMAIL_1,
                                subject: "Refund Processing Failed",
                                react: OrderRefundFailed({
                                    user: {
                                        name: `${existingUser.firstName} ${existingUser.lastName}`,
                                    },
                                    order: {
                                        id: existingOrder.id,
                                        amount: payload.payload.refund.entity
                                            .amount,
                                    },
                                }),
                            },
                            {
                                from: env.RESEND_EMAIL_FROM,
                                to: env.RENIVET_EMAIL_2,
                                subject: "Refund Processing Failed",
                                react: OrderRefundFailed({
                                    user: {
                                        name: `${existingUser.firstName} ${existingUser.lastName}`,
                                    },
                                    order: {
                                        id: existingOrder.id,
                                        amount: payload.payload.refund.entity
                                            .amount,
                                    },
                                }),
                            },
                        ]);
                    }

                    try {
                        await swapRewardService.revokeStampForOrder(
                            existingOrder.id,
                            "refund_failed_order_cancelled"
                        );
                    } catch (error) {
                        console.error("swap reward revoke failed", error);
                    }
                }
                break;
        }

        return CResponse({
            message: "OK",
        });
    } catch (err) {
        console.log(err);
        return handleError(err);
    }
}

function validateWebhookSignature(
    body: string,
    signature: string | null,
    secret: string | undefined
): boolean {
    if (!signature || !secret) return false;

    const expectedSignature = crypto
        .createHmac("sha256", secret)
        .update(body)
        .digest("hex");

    return crypto.timingSafeEqual(
        Buffer.from(signature),
        Buffer.from(expectedSignature)
    );
}
