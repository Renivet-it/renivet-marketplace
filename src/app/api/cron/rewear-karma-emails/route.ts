import { karmaQueries, rewearPickupQueries } from "@/lib/db/queries";
import { deliverClaimedRewearKarmaEmail } from "@/lib/rewear/karma-email";
import { createOperationalAlert } from "@/lib/monitoring-sla/audit";
import { NextRequest, NextResponse } from "next/server";

export async function GET(request: NextRequest) {
    const secret = process.env.CRON_SECRET;
    if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
        return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
    }

    try {
        const heldWhatsApp = await rewearPickupQueries.holdExpiredWhatsAppAttempts();
        const releasedReservations = await karmaQueries.releaseExpiredUnboundReservations();
        const stuckReservations = await karmaQueries.listStuckReservations(60, 100);
        await Promise.all(stuckReservations.map((reservation) => createOperationalAlert({
            actorId: "rewear-karma-settlement-monitor",
            type: "rewear_karma_reservation_stuck",
            severity: "critical",
            entityType: "karma_redemption",
            entityId: reservation.id,
            title: "Karma checkout reservation needs settlement review",
            message: `Reservation for provider order ${reservation.providerOrderId ?? "unbound"} has remained active for over 60 minutes. Verify the authoritative payment state before releasing or settling points.`,
            ownerRole: "admin",
            channels: ["admin", "email"],
            dedupeKey: `rewear-karma-reservation-stuck:${reservation.id}`,
            metadata: { providerOrderId: reservation.providerOrderId, userId: reservation.userId },
        })));
        const due = await rewearPickupQueries.claimDueEmails(50);
        const outcomes = await Promise.allSettled(
            due.map(deliverClaimedRewearKarmaEmail)
        );
        const results = outcomes.flatMap((outcome) => outcome.status === "fulfilled" ? [outcome.value] : []);
        return NextResponse.json({
            ok: true,
            claimed: due.length,
            sent: results.filter((result) => result.sent).length,
            retryable: results.filter((result) => result.deliveryStatus === "retryable").length,
            heldWhatsApp: heldWhatsApp.length,
            workerErrors: outcomes.length - results.length,
            releasedUnboundReservations: releasedReservations.length,
            stuckReservationsAlerted: stuckReservations.length,
        });
    } catch (error) {
        console.error("ReWear Karma email outbox worker failed", error);
        return NextResponse.json(
            { ok: false, error: "Could not process ReWear Karma email outbox" },
            { status: 500 }
        );
    }
}
