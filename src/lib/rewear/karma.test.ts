import { describe, expect, test } from "bun:test";
import {
    calculateRewearPoints,
    parseBoundedDecimal,
    RewearKarmaValidationError,
} from "./karma";

describe("ReWear Karma calculation", () => {
    test("calculates decimal recycled and upcycled weights and rounds only the combined total", () => {
        const result = calculateRewearPoints({
            totalCollectedKg: "2.5",
            recycledKg: "1.01",
            upcycledKg: "1.49",
        });
        // 1.01 × 15 + 1.49 × 20 = 44.95, rounded once to 45.
        expect(result.points).toBe(BigInt(45));
        expect(result.recycledPercentage).toBe("40.4");
        expect(result.upcycledPercentage).toBe("59.6");
    });

    test("uses half-up rounding for an exact half point", () => {
        expect(calculateRewearPoints({
            totalCollectedKg: "1",
            recycledKg: "0.1",
            upcycledKg: "0",
        }).points).toBe(BigInt(2));
    });

    test("rejects weights whose combined outcome exceeds collected weight", () => {
        expect(() => calculateRewearPoints({
            totalCollectedKg: "1",
            recycledKg: "0.6",
            upcycledKg: "0.41",
        })).toThrow("cannot exceed total collected weight");
    });

    test("uses the collected weight as the denominator for each share", () => {
        expect(calculateRewearPoints({
            totalCollectedKg: "20",
            recycledKg: "12",
            upcycledKg: "3",
        })).toMatchObject({ recycledPercentage: "60", upcycledPercentage: "15" });
    });

    test("keeps rounded percentages within 100% at complementary ties", () => {
        expect(calculateRewearPoints({
            totalCollectedKg: "20",
            recycledKg: "10.001",
            upcycledKg: "9.999",
        })).toMatchObject({ recycledPercentage: "50.01", upcycledPercentage: "49.99" });
    });

    test("handles a zero collection without dividing by zero", () => {
        expect(calculateRewearPoints({
            totalCollectedKg: "0",
            recycledKg: "0",
            upcycledKg: "0",
        })).toMatchObject({ recycledPercentage: "0", upcycledPercentage: "0" });
    });

    test("rejects malformed weights", () => {
        expect(() => parseBoundedDecimal("-0.1", "weight")).toThrow(RewearKarmaValidationError);
    });
});
