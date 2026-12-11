import { describe, expect, test } from "bun:test";
import {
    updateUserGeneralSchema,
    userWithAddressesRolesAndBrandSchema,
} from "./user";

const user = {
    id: "user_fixture",
    firstName: "Asha",
    lastName: "Patel",
    email: "asha@example.com",
    phone: null,
    avatarUrl: null,
    isEmailVerified: true,
    isPhoneVerified: false,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    roles: [],
    addresses: [],
    brand: null,
};

describe("admin user records", () => {
    test("keeps users with a blank stored last name in the same page as other users", () => {
        const page = [
            user,
            { ...user, id: "user_without_surname", email: null, lastName: "" },
        ];

        expect(userWithAddressesRolesAndBrandSchema.array().parse(page)).toEqual([
            user,
            { ...page[1], email: "" },
        ]);
    });

    test("still rejects invalid stored types and a blank last name in profile updates", () => {
        expect(userWithAddressesRolesAndBrandSchema.safeParse({ ...user, lastName: null }).success).toBe(false);
        expect(updateUserGeneralSchema.safeParse({ lastName: "" }).success).toBe(false);
    });
});
