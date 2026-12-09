const SCALE_DIGITS = 18;
const SCALE = BigInt(10) ** BigInt(SCALE_DIGITS);
const MAX_POINT_VALUE = BigInt(10) ** BigInt(38) - BigInt(1);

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

export function parsePercentage(value: string, label: string): bigint {
    if (!/^\d{1,3}(?:\.\d{1,18})?$/.test(value.trim())) {
        throw new RewearKarmaValidationError(
            `${label} must be between 0 and 100 with at most 18 decimal digits`
        );
    }
    const parsed = parseBoundedDecimal(value, label);
    if (parsed > BigInt(100) * SCALE) {
        throw new RewearKarmaValidationError(`${label} must not exceed 100%`);
    }
    return parsed;
}

export function roundHalfUpScaled(value: bigint): bigint {
    return (value + SCALE / BigInt(2)) / SCALE;
}

export function calculateRewearPoints(input: {
    totalCollectedKg: string;
    recycledKg: string;
    upcycledKg: string;
    recycledPercentage: string;
    upcycledPercentage: string;
}) {
    const total = parseBoundedDecimal(input.totalCollectedKg, "Total collected weight");
    const recycled = parseBoundedDecimal(input.recycledKg, "Recycled weight");
    const upcycled = parseBoundedDecimal(input.upcycledKg, "Upcycled weight");
    const recycledPercent = parsePercentage(
        input.recycledPercentage,
        "Recycled percentage"
    );
    const upcycledPercent = parsePercentage(
        input.upcycledPercentage,
        "Upcycled percentage"
    );

    if (recycled + upcycled > total) {
        throw new RewearKarmaValidationError(
            "Recycled and upcycled weight cannot exceed total collected weight"
        );
    }
    if (recycledPercent + upcycledPercent > BigInt(100) * SCALE) {
        throw new RewearKarmaValidationError(
            "Recycled and upcycled percentages cannot exceed 100% combined"
        );
    }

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
        recycledPercentage: input.recycledPercentage.trim(),
        upcycledPercentage: input.upcycledPercentage.trim(),
    };
}

export function formatKarmaPoints(points: bigint): string {
    return points.toString();
}
