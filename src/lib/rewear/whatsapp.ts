import type { RewearKarmaImpactEmailData } from "@/lib/resend/emails/rewear-karma-impact";

export const REWEAR_WHATSAPP_CONTENT_SID = "HX8edb898f957daf25953d2b547efe2dc7";

export function normalizeRewearPhone(value: string | null | undefined) {
    const phone = value?.trim().replace(/[\s()-]/g, "");
    if (!phone) return null;
    if (/^[6-9]\d{9}$/.test(phone)) return `+91${phone}`;
    if (/^91[6-9]\d{9}$/.test(phone)) return `+${phone}`;
    return /^\+[1-9]\d{7,14}$/.test(phone) ? phone : null;
}

export function isSyntheticRewearEmail(email: string, userId?: string) {
    const address = email.toLowerCase();
    return address.endsWith("@phone.renivet.com") ||
        address.endsWith("@invalid.renivet") ||
        (userId !== undefined && address === `${userId.toLowerCase()}@renivet.com`);
}

export function getRewearRegisteredEmail(customer: { id: string; email: string }) {
    return isSyntheticRewearEmail(customer.email, customer.id) ? null : customer.email;
}

export function hasRewearWhatsAppConsent(
    consent: { consentGiven: boolean; revokedAt: Date | null; metadata: Record<string, unknown> } | null | undefined,
    phoneGeneration: string,
) {
    return consent?.consentGiven === true && consent.revokedAt === null &&
        consent.metadata.rewearPhoneGeneration === phoneGeneration;
}

export function rewearWhatsAppVariables(impact: RewearKarmaImpactEmailData) {
    return {
        1: impact.customerName.trim().split(/\s+/)[0] || "there",
        2: impact.points,
        3: impact.totalCollectedKg,
        4: impact.recycledKg,
        5: impact.recycledPercentage,
        6: impact.upcycledKg,
        7: impact.upcycledPercentage,
    };
}
