import { describe, expect, test } from "bun:test";
import {
    buildFestiveCatalogOrdering,
    getFestiveCatalogLimit,
    rankProductIdsByCategoryAndSubcategory,
    rankProductIdsBySubcategory,
} from "./merchandising";

describe("catalog merchandising", () => {
    test("preserves configured sequence for server render and lazy-loaded pages", () => {
        expect(
            buildFestiveCatalogOrdering(
                [
                    { productId: "men" },
                    { productId: "home" },
                ]
            )
        ).toEqual({
            curatedProductIds: ["men", "home"],
            curatedDefaultOrder: ["men", "home"],
        });
    });

    test("keeps the initial Festive request at the lazy-load page size", () => {
        expect(getFestiveCatalogLimit(undefined, 43)).toBe(28);
        expect(getFestiveCatalogLimit(undefined, 12)).toBe(28);
    });

    test("honors an explicit shopper limit on the Festive catalogue", () => {
        expect(getFestiveCatalogLimit("16", 43)).toBe(16);
    });

    test("orders a brand catalogue by configured subcategory priority", () => {
        expect(
            rankProductIdsBySubcategory(
                [
                    { id: "inner", subcategoryName: "Innerwear" },
                    { id: "men", subcategoryName: "Men" },
                    { id: "bath", subcategoryName: "Bathwear" },
                    { id: "women", subcategoryName: "Women" },
                    { id: "accessories", subcategoryName: "Accessories" },
                ],
                ["Men", "Women", "Accessories", "Bathwear", "Innerwear"]
            )
        ).toEqual(["men", "women", "accessories", "bath", "inner"]);
    });

    test("orders Bamboology subcategories by category and merchandising priority", () => {
        expect(
            rankProductIdsByCategoryAndSubcategory(
                [
                    { id: "beauty", categoryId: "beauty", name: "Skincare" },
                    {
                        id: "men-inner",
                        categoryId: "men",
                        name: "Innerwear and Sleepwear",
                    },
                    {
                        id: "women-western",
                        categoryId: "women",
                        name: "Western Wear",
                    },
                    { id: "home", categoryId: "home", name: "Home Decor" },
                    { id: "men-top", categoryId: "men", name: "Topwear" },
                    {
                        id: "women-inner",
                        categoryId: "women",
                        name: "Lingerie and Sleepwear",
                    },
                    {
                        id: "women-active",
                        categoryId: "women",
                        name: "Women Sports and Active Wear",
                    },
                    { id: "other", categoryId: "other", name: "Other" },
                ],
                [
                    { id: "women", name: "Women" },
                    { id: "men", name: "Men" },
                    { id: "home", name: "Home and Living" },
                    { id: "beauty", name: "Beauty and Personal Care" },
                    { id: "other", name: "Kids" },
                ]
            )
        ).toEqual([
            "women-western",
            "women-active",
            "women-inner",
            "men-top",
            "men-inner",
            "home",
            "beauty",
            "other",
        ]);
    });
});
