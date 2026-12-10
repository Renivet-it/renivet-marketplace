import { describe, expect, test } from "bun:test";
import { processRewearPickupRequestSchema } from "@/lib/validations/rewear";
import {
    getRewearRegisteredEmail,
    hasRewearWhatsAppConsent,
    isSyntheticRewearEmail,
    normalizeRewearPhone,
    rewearWhatsAppVariables,
} from "./whatsapp";

describe("ReWear WhatsApp", () => {
    test("finds the registered email independently of how the account was matched", () => {
        expect(getRewearRegisteredEmail({ id: "user_123", email: "customer@example.com" })).toBe("customer@example.com");
        expect(getRewearRegisteredEmail({ id: "user_123", email: "919876543210@phone.renivet.com" })).toBeNull();
        expect(getRewearRegisteredEmail({ id: "user_123", email: "user_123@renivet.com" })).toBeNull();
    });
    test("normalizes Indian phone formats without matching arbitrary suffixes", () => {
        expect(normalizeRewearPhone("98765 43210")).toBe("+919876543210");
        expect(normalizeRewearPhone("+91 (98765) 43210")).toBe("+919876543210");
        expect(normalizeRewearPhone("919876543210")).toBe("+919876543210");
        expect(normalizeRewearPhone("+4412349876543210")).toBeNull();
        expect(normalizeRewearPhone("+919876543210 ext 1")).toBeNull();
    });

    test("matches only an active opt-in bound to the current phone generation", () => {
        const consent = {
            consentGiven: true,
            revokedAt: null,
            metadata: { rewearPhoneGeneration: "original" },
        };
        expect(hasRewearWhatsAppConsent(consent, "original")).toBe(true);
        expect(hasRewearWhatsAppConsent(consent, "reverified")).toBe(false);
        expect(hasRewearWhatsAppConsent({ ...consent, metadata: {} }, "original")).toBe(false);
        expect(hasRewearWhatsAppConsent({ ...consent, revokedAt: new Date() }, "original")).toBe(false);
        expect(hasRewearWhatsAppConsent(undefined, "original")).toBe(false);
    });

    test("maps the approved template variables in order", () => {
        expect(rewearWhatsAppVariables({
            customerName: "Ayan Example",
            totalCollectedKg: "20",
            recycledKg: "12",
            upcycledKg: "8",
            recycledPercentage: "60",
            upcycledPercentage: "40",
            points: "340",
            rupeeValue: "340",
        })).toEqual({ 1: "Ayan", 2: "340", 3: "20", 4: "12", 5: "60", 6: "8", 7: "40" });
    });

    test("allows a blank email for completion and distinguishes synthetic identities", () => {
        const input = {
            requestId: "9c7ca185-958c-4038-99ce-2f60eb6b9051",
            status: "completed",
            registeredEmail: "",
            customerName: "Ayan Example",
            mobileNumber: "+919876543210",
            totalCollectedKg: "20",
            recycledKg: "12",
            upcycledKg: "8",
        };
        expect(processRewearPickupRequestSchema.safeParse(input).success).toBe(true);
        expect(processRewearPickupRequestSchema.safeParse({ ...input, registeredEmail: "bad" }).success).toBe(false);
        expect(isSyntheticRewearEmail("919876543210@phone.renivet.com")).toBe(true);
        expect(isSyntheticRewearEmail("customer@example.com")).toBe(false);
    });
});
