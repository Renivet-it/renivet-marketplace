const SCALE_DIGITS = 18;
const SCALE = BigInt(10) ** BigInt(SCALE_DIGITS);
const MAX_POINT_VALUE = BigInt(10) ** BigInt(38) - BigInt(1);
const HUNDRED = BigInt(100);
const FULL_PERCENT_HUNDREDTHS = HUNDRED * HUNDRED;

export class RewearKarmaValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "RewearKarmaValidationError";
    }
}

export function parseBoundedDecimal(value: string, label: string): bigint {
    const normalized = value.trim();
    const match = /^(\d{1,20})(?:\.(\d{1,18}))?$/.exec(normalized);
    if (!match) {
        throw new RewearKarmaValidationError(
            `${label} must have at most 20 whole and 18 decimal digits`
        );
    }
    const fractional = (match[2] ?? "").padEnd(SCALE_DIGITS, "0");
    return BigInt(match[1]) * SCALE + BigInt(fractional || "0");
}

export function roundHalfUpScaled(value: bigint): bigint {
    return (value + SCALE / BigInt(2)) / SCALE;
}

function percentageHundredths(weight: bigint, total: bigint): bigint {
    return total === BigInt(0) ? BigInt(0) : (weight * FULL_PERCENT_HUNDREDTHS + total / BigInt(2)) / total;
}

function formatPercentage(hundredths: bigint): string {
    const whole = String(hundredths / HUNDRED);
    const fraction = String(hundredths % HUNDRED).padStart(2, "0").replace(/0+$/, "");
    return fraction ? `${whole}.${fraction}` : whole;
}

export function calculateRewearPoints(input: {
    totalCollectedKg: string;
    recycledKg: string;
    upcycledKg: string;
}) {
    const total = parseBoundedDecimal(input.totalCollectedKg, "Total collected weight");
    const recycled = parseBoundedDecimal(input.recycledKg, "Recycled weight");
    const upcycled = parseBoundedDecimal(input.upcycledKg, "Upcycled weight");

    if (recycled + upcycled > total) {
        throw new RewearKarmaValidationError(
            "Recycled and upcycled weight cannot exceed total collected weight"
        );
    }
    const recycledPercent = percentageHundredths(recycled, total);
    const upcycledPercent = percentageHundredths(upcycled, total);
    // Complementary shares can both round up at a tie. Cap the second share at the remainder.
    const remainingPercent = FULL_PERCENT_HUNDREDTHS - recycledPercent;

    const points = roundHalfUpScaled(recycled * BigInt(15) + upcycled * BigInt(20));
    if (points > MAX_POINT_VALUE) {
        throw new RewearKarmaValidationError(
            "Calculated Karma Points exceed the supported balance range"
        );
    }

    return {
        points,
        totalCollectedKg: input.totalCollectedKg.trim(),
        recycledKg: input.recycledKg.trim(),
        upcycledKg: input.upcycledKg.trim(),
        recycledPercentage: formatPercentage(recycledPercent),
        upcycledPercentage: formatPercentage(upcycledPercent > remainingPercent ? remainingPercent : upcycledPercent),
    };
}

export function formatKarmaPoints(points: bigint): string {
    return points.toString();
}
