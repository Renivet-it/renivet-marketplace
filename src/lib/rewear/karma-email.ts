import { env } from "@/../env";
import { rewearPickupQueries } from "@/lib/db/queries";
import { resend } from "@/lib/resend";
import { createOperationalAlert } from "@/lib/monitoring-sla/audit";
import RewearKarmaImpactEmail, {
    type RewearKarmaImpactEmailData,
} from "@/lib/resend/emails/rewear-karma-impact";

async function sendClaimedEmail(outbox: NonNullable<Awaited<ReturnType<typeof rewearPickupQueries.getEmailOutbox>>>) {
    const impact = outbox.payload as unknown as RewearKarmaImpactEmailData;

    try {
        const result = await resend.emails.send({
            from: env.RESEND_EMAIL_FROM,
            to: outbox.recipientEmail,
            subject: "Your ReWear impact earned you Karma Points",
            react: RewearKarmaImpactEmail({ impact }),
        });
        if (result.error) throw new Error(result.error.message);
        await rewearPickupQueries.updateEmailDelivery(outbox.id, {
            status: "sent",
        });
        return { sent: true, claimed: true };
    } catch (error) {
        const message =
            error instanceof Error ? error.message : "Email delivery failed";
        const saved = await rewearPickupQueries.updateEmailDelivery(outbox.id, {
            status: "retryable",
            error: message,
        });
        if (saved?.status === "exhausted") {
            console.error("ReWear Karma impact email exhausted retries", {
                outboxId: outbox.id,
                error: message,
            });
            try {
                await createOperationalAlert({
                    actorId: "rewear-karma-email-worker",
                    type: "rewear_karma_email_exhausted",
                    severity: "critical",
                    entityType: "karma_email_outbox",
                    entityId: outbox.id,
                    title: "ReWear Karma email retries exhausted",
                    message: `Impact email for pickup request ${outbox.pickupRequestId} exhausted automatic retries. Karma credit remains intact.`,
                    ownerRole: "admin",
                    channels: ["admin", "email"],
                    dedupeKey: `rewear-karma-email-exhausted:${outbox.id}`,
                    metadata: { pickupRequestId: outbox.pickupRequestId, attempts: saved.attempts },
                });
            } catch (alertError) {
                console.error("Failed to create ReWear Karma email exhaustion alert", alertError);
            }
        }
        return { sent: false, claimed: true, error: message };
    }
}

export async function deliverRewearKarmaEmail(outboxId: string) {
    const outbox = await rewearPickupQueries.claimEmail(outboxId);
    if (!outbox) return { sent: false, claimed: false };
    return sendClaimedEmail(outbox);
}

export async function deliverClaimedRewearKarmaEmail(outboxId: string) {
    const outbox = await rewearPickupQueries.getEmailOutbox(outboxId);
    if (!outbox || outbox.status !== "sending") {
        return { sent: false, claimed: false };
    }
    return sendClaimedEmail(outbox);
}
