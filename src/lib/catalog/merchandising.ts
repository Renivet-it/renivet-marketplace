export interface MerchandisingProduct {
    id: string;
    title?: string | null;
    categoryName?: string | null;
    subcategoryName?: string | null;
    price?: number | null;
    compareAtPrice?: number | null;
    variants?: Array<{
        price?: number | null;
        compareAtPrice?: number | null;
    }>;
}

export function buildFestiveCatalogOrdering(
    entries: Array<{ productId: string }>
) {
    return {
        curatedProductIds: Array.from(
            new Set(entries.map((entry) => entry.productId).filter(Boolean))
        ),
        curatedDefaultOrder: Array.from(
            new Set(entries.map((entry) => entry.productId).filter(Boolean))
        ),
    };
}

export function getFestiveCatalogLimit(
    requestedLimit: string | undefined,
    curatedProductCount: number
) {
    const parsedLimit = requestedLimit
        ? Number.parseInt(requestedLimit, 10)
        : Number.NaN;

    if (Number.isFinite(parsedLimit) && parsedLimit > 0) return parsedLimit;

    return 28;
}

export function rankProductIdsBySubcategory(
    products: Array<{ id: string; subcategoryName?: string | null }>,
    priority: string[]
) {
    const priorityMap = new Map(
        priority.map((name, index) => [name.trim().toLowerCase(), index])
    );

    return [...products]
        .sort(
            (a, b) =>
                (priorityMap.get(
                    a.subcategoryName?.trim().toLowerCase() ?? ""
                ) ?? priority.length) -
                (priorityMap.get(
                    b.subcategoryName?.trim().toLowerCase() ?? ""
                ) ?? priority.length)
        )
        .map((product) => product.id);
}

const BAMBOOLOGY_CATEGORY_PRIORITY = new Map([
    ["women", 0],
    ["men", 1],
    ["home & living", 2],
    ["home and living", 2],
    ["beauty", 3],
    ["beauty products", 3],
    ["beauty and personal care", 3],
    ["beauty & personal care", 3],
]);

const BAMBOOLOGY_SUBCATEGORY_PRIORITY = new Map([
    ["women|western wear", 0],
    ["women|women sports and active wear", 1],
    ["women|women sports & active wear", 1],
    ["women|lingerie and sleepwear", 2],
    ["men|topwear", 0],
    ["men|men sports and active wear", 1],
    ["men|men sports & active wear", 1],
    ["men|innerwear and sleepwear", 2],
]);

function normalizedMerchandisingName(value?: string | null) {
    return value?.trim().toLowerCase().replace(/\s+/g, " ") ?? "";
}

export function rankProductIdsByCategoryAndSubcategory(
    subcategories: Array<{
        id: string;
        categoryId: string;
        name: string;
    }>,
    categories: Array<{ id: string; name: string }>
) {
    const categoryNames = new Map(
        categories.map((category) => [
            category.id,
            normalizedMerchandisingName(category.name),
        ])
    );

    return [...subcategories]
        .map((subcategory, index) => {
            const categoryName =
                categoryNames.get(subcategory.categoryId) ?? "";
            const categoryRank =
                BAMBOOLOGY_CATEGORY_PRIORITY.get(categoryName) ?? 4;
            const subcategoryName = normalizedMerchandisingName(
                subcategory.name
            );
            const subcategoryRank =
                BAMBOOLOGY_SUBCATEGORY_PRIORITY.get(
                    `${categoryName}|${subcategoryName}`
                ) ?? 1;

            return {
                id: subcategory.id,
                rank: categoryRank * 100 + subcategoryRank,
                index,
            };
        })
        .sort(
            (left, right) => left.rank - right.rank || left.index - right.index
        )
        .map((subcategory) => subcategory.id);
}
