import { db } from "@/lib/db";
import { karmaLedger, karmaRedemptions, orders, paymentEventReceipts } from "@/lib/db/schema";
import { and, eq, inArray } from "drizzle-orm";
import { allocateKarmaInvoicePayments } from "./karma-invoice";

export async function getKarmaInvoicePayment(order: Pick<
    typeof orders.$inferSelect, "id" | "userId" | "providerOrderId" | "paymentId"
>) {
    if (!order.providerOrderId || !order.paymentId) return undefined;
    const redemptions = await db.select().from(karmaRedemptions).where(and(
        eq(karmaRedemptions.userId, order.userId),
        eq(karmaRedemptions.providerOrderId, order.providerOrderId),
    ));
    const linked = redemptions.filter((redemption) => redemption.orderIds.includes(order.id));
    if (linked.length === 0) return undefined;
    if (linked.length !== 1) throw new Error("Ambiguous Karma redemption for invoice.");

    const [redemption] = linked;
    if (!redemption.paymentId || redemption.status === "reserved" || redemption.status === "released") {
        return undefined;
    }
    if (redemption.paymentId !== order.paymentId) throw new Error("Karma invoice payment reference mismatch.");

    const [siblings, [receipt], [debit]] = await Promise.all([
        db.select({ id: orders.id, totalAmount: orders.totalAmount }).from(orders).where(and(
            eq(orders.userId, order.userId),
            eq(orders.providerOrderId, order.providerOrderId),
            eq(orders.paymentId, order.paymentId),
            inArray(orders.id, redemption.orderIds),
        )),
        db.select({ amountPaise: paymentEventReceipts.amountPaise }).from(paymentEventReceipts).where(and(
            eq(paymentEventReceipts.orderId, order.id),
            eq(paymentEventReceipts.provider, "razorpay"),
            eq(paymentEventReceipts.eventType, "payment.captured"),
            eq(paymentEventReceipts.status, "applied"),
            eq(paymentEventReceipts.currency, "INR"),
            eq(paymentEventReceipts.providerOrderId, order.providerOrderId),
            eq(paymentEventReceipts.providerPaymentId, order.paymentId),
        )).limit(1),
        db.select({ pointsDelta: karmaLedger.pointsDelta }).from(karmaLedger).where(and(
            eq(karmaLedger.userId, order.userId),
            eq(karmaLedger.type, "checkout_debit"),
            eq(karmaLedger.sourceType, "checkout_redemption"),
            eq(karmaLedger.sourceId, redemption.id),
            eq(karmaLedger.idempotencyKey, `karma-checkout-debit:${redemption.id}`),
        )).limit(1),
    ]);

    if (!receipt || !debit || siblings.length !== redemption.orderIds.length ||
        BigInt(debit.pointsDelta) * BigInt(-100) !== BigInt(redemption.discountPaise) ||
        redemption.checkoutPayablePaise !== receipt.amountPaise + redemption.discountPaise) {
        throw new Error("Could not verify the captured Karma payment for this invoice.");
    }

    return allocateKarmaInvoicePayments(siblings, redemption.discountPaise, receipt.amountPaise).get(order.id);
}
