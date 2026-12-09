// File: /actions/process-order-after-payment.ts
"use server";

import { auth } from "@clerk/nextjs/server";
import { karmaQueries, orderQueries, productQueries } from "@/lib/db/queries";
import {
    applyAtomicPaymentTransition,
    reconcilePaymentBinding,
    toAuthoritativeTransactionAmount,
} from "@/lib/payments/payment-reconciliation";
import { razorpay } from "@/lib/razorpay";

export async function processOrderAfterPayment({
    orderDetails,
    paymentId,
    orderIntentId,
}: {
    orderDetails: {
        razorpayOrderId: string;
        items: Array<{
            productId: string;
            variantId: string | null;
            sku: any;
            quantity: number;
            categoryId: string;
            price: number;
            brandId: string;
        }>;
    };
    paymentId: string;
    orderIntentId: string;
}) {
    const { userId } = await auth();
    if (!userId) throw new Error("Unauthorized");

    const candidateIds = await orderQueries.getOrderIdsByProviderOrderId(
        orderDetails.razorpayOrderId
    );
    const candidateOrders = (
        await Promise.all(
            candidateIds.map(({ id }) => orderQueries.getOrderById(id))
        )
    ).filter((order): order is NonNullable<typeof order> => !!order);
    const existingOrder = candidateOrders.find(
        (order) =>
            order.userId === userId &&
            order.items.some((item) =>
                orderDetails.items.some(
                    (requested) => requested.productId === item.product.id
                )
            )
    );

    if (!existingOrder) throw new Error("Order not found");

    const karmaRedemption = await karmaQueries.getReservedByProviderOrder(
        orderDetails.razorpayOrderId
    );
    const serverCheckoutPaise = candidateOrders.reduce(
        (sum, order) => sum + Math.round(Number(order.totalAmount) * 100),
        0
    );
    const eligibleMerchandisePaise = candidateOrders.reduce(
        (sum, order) => sum + Math.max(
            0,
            Math.round((Number(order.totalAmount) - Number(order.taxAmount) - Number(order.deliveryAmount)) * 100)
        ),
        0
    );
    if (karmaRedemption && eligibleMerchandisePaise !== karmaRedemption.eligibleMerchandisePaise) {
        throw new Error("Karma eligibility basis does not match the server-calculated checkout merchandise");
    }
    const expectedCheckoutPaise = serverCheckoutPaise - (karmaRedemption?.discountPaise ?? 0);
    if (expectedCheckoutPaise < 0) {
        throw new Error("Karma discount exceeds the checkout total");
    }

    const providerPayment = await razorpay.payments.fetch(paymentId);
    const reconciledPayment = reconcilePaymentBinding({
        providerOrderId: providerPayment.order_id,
        expectedProviderOrderId:
            existingOrder.providerOrderId ?? providerPayment.order_id,
        providerPaymentId: providerPayment.id,
        expectedPaymentId: existingOrder.paymentId,
        providerAmountPaise: Number(providerPayment.amount),
        expectedAmountPaise: expectedCheckoutPaise,
        providerCurrency: providerPayment.currency,
        expectedCurrency: "INR",
    });
    const amount = toAuthoritativeTransactionAmount({
        providerAmountPaise: reconciledPayment.amountPaise,
        orderTotalRupees: expectedCheckoutPaise / 100,
        currency: reconciledPayment.currency,
    });

    const transition = await applyAtomicPaymentTransition({
        eventType: "payment.captured",
        providerPaymentId: reconciledPayment.providerPaymentId,
        providerOrderId: reconciledPayment.providerOrderId,
        orderId: existingOrder.id,
        orderIntentId,
        amountPaise: amount.transactionAmountPaise,
        currency: amount.currency,
        amountProvenance: amount.amountProvenance,
        lookupSource: "provider_order_reference",
        paymentMethod: "razorpay",
        items: existingOrder.items.map((item) => ({
            productId: item.product.id,
            variantId: item.variant?.id ?? null,
            quantity: item.quantity,
            stockTracked: Boolean(
                item.variant?.quantity != null || item.product.quantity != null
            ),
        })),
    });

    await karmaQueries.capture(orderDetails.razorpayOrderId, paymentId);

    if (!transition.duplicate) {
        for (const item of orderDetails.items) {
            await productQueries.trackPurchase(item.productId, item.brandId, userId);
        }
    }

    return {
        ...transition,
        transactionAmountPaise: amount.transactionAmountPaise,
        currency: amount.currency,
        amountProvenance: amount.amountProvenance,
    };
}
