import { describe, expect, test } from "bun:test";
import {
    calculateRewearPoints,
    parseBoundedDecimal,
    parsePercentage,
    RewearKarmaValidationError,
} from "./karma";

describe("ReWear Karma calculation", () => {
    test("calculates decimal recycled and upcycled weights and rounds only the combined total", () => {
        const result = calculateRewearPoints({
            totalCollectedKg: "2.5",
            recycledKg: "1.01",
            upcycledKg: "1.49",
            recycledPercentage: "40.4",
            upcycledPercentage: "59.6",
        });
        // 1.01 × 15 + 1.49 × 20 = 44.95, rounded once to 45.
        expect(result.points).toBe(45n);
    });

    test("uses half-up rounding for an exact half point", () => {
        expect(calculateRewearPoints({
            totalCollectedKg: "1",
            recycledKg: "0.1",
            upcycledKg: "0",
            recycledPercentage: "10",
            upcycledPercentage: "0",
        }).points).toBe(2n);
    });

    test("rejects weights whose combined outcome exceeds collected weight", () => {
        expect(() => calculateRewearPoints({
            totalCollectedKg: "1",
            recycledKg: "0.6",
            upcycledKg: "0.41",
            recycledPercentage: "60",
            upcycledPercentage: "41",
        })).toThrow("cannot exceed total collected weight");
    });

    test("rejects combined percentages over 100 and malformed or out-of-range values", () => {
        expect(() => calculateRewearPoints({
            totalCollectedKg: "2",
            recycledKg: "1",
            upcycledKg: "1",
            recycledPercentage: "60",
            upcycledPercentage: "40.01",
        })).toThrow("cannot exceed 100% combined");
        expect(() => parseBoundedDecimal("-0.1", "weight")).toThrow(RewearKarmaValidationError);
        expect(() => parsePercentage("100.01", "share")).toThrow("must not exceed 100%");
    });
});
