import { env } from "@/../env";
import { rewearPickupQueries } from "@/lib/db/queries";
import { financeComplianceQueries } from "@/lib/db/queries/finance-compliance";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { resend } from "@/lib/resend";
import { createOperationalAlert } from "@/lib/monitoring-sla/audit";
import { sendRewearKarmaWhatsApp } from "@/lib/whatsapp";
import { eq } from "drizzle-orm";
import { hasRewearWhatsAppConsent, isSyntheticRewearEmail, normalizeRewearPhone, rewearWhatsAppVariables } from "./whatsapp";
import RewearKarmaImpactEmail, {
    type RewearKarmaImpactEmailData,
} from "@/lib/resend/emails/rewear-karma-impact";

type ClaimedNotification = NonNullable<Awaited<ReturnType<typeof rewearPickupQueries.getEmailOutbox>>>;

async function sendClaimedWhatsApp(claim: ClaimedNotification) {
    const [customer, consent] = await Promise.all([
        db.query.users.findFirst({ where: eq(users.id, claim.userId) }),
        financeComplianceQueries.getLatestConsent(claim.userId, "rewear_whatsapp_notifications"),
    ]);
    const current = await rewearPickupQueries.getEmailOutbox(claim.id);
    if (!current || current.status !== "sending" || current.attempts !== claim.attempts) {
        return { sent: false, claimed: false, deliveryStatus: current?.status ?? null };
    }
    const phone = normalizeRewearPhone(customer?.phone);
    if (current.userId !== claim.userId || !phone || !customer?.isPhoneVerified ||
        phone !== current.recipientPhone || customer.rewearPhoneGeneration !== current.phoneGeneration ||
        !hasRewearWhatsAppConsent(consent, customer.rewearPhoneGeneration)) {
        const result = await rewearPickupQueries.finishWhatsAppAttempt(
            claim.id, claim.attempts, "skipped", { error: "ReWear opt-in or verified destination is no longer valid." },
        );
        return { sent: false, claimed: true, deliveryStatus: result?.status ?? null };
    }
    const impact = current.payload as unknown as RewearKarmaImpactEmailData;
    const result = await sendRewearKarmaWhatsApp(phone, rewearWhatsAppVariables(impact));
    const saved = await rewearPickupQueries.finishWhatsAppAttempt(claim.id, claim.attempts, result.status, result);
    return { sent: result.status === "sent", claimed: true, deliveryStatus: saved?.status ?? null };
}

async function sendClaimedEmail(outbox: ClaimedNotification) {
    if (outbox.channel === "whatsapp") return sendClaimedWhatsApp(outbox);
    const impact = outbox.payload as unknown as RewearKarmaImpactEmailData;

    try {
        if (!outbox.recipientEmail || isSyntheticRewearEmail(outbox.recipientEmail, outbox.userId)) {
            throw new Error("A registered email address is required for delivery.");
        }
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
        return { sent: true, claimed: true, deliveryStatus: "sent" as const };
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
        return { sent: false, claimed: true, error: message, deliveryStatus: saved?.status ?? null };
    }
}

export async function deliverRewearKarmaEmail(outboxId: string) {
    const outbox = await rewearPickupQueries.claimEmail(outboxId);
    if (!outbox) return { sent: false, claimed: false, deliveryStatus: null };
    return sendClaimedEmail(outbox);
}

export async function deliverClaimedRewearKarmaEmail(outbox: ClaimedNotification) {
    return sendClaimedEmail(outbox);
}
