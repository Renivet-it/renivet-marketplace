import { evaluateCatalogQc } from "@/lib/catalog/qc";
import { hasMedia, noMedia } from "@/lib/db/helperfilter";
import {
    auditEntityChange,
    createOperationalAlert,
} from "@/lib/monitoring-sla/audit";
import {
    getEmbedding,
    getEmbedding768,
    preprocessSearchQuery,
} from "@/lib/python/sematic-search";
import { buildEmbeddingServiceUrl } from "@/lib/python/service-url";
import { normalizeBrandSearchIdentity } from "@/lib/search/brand-search-query";
import { toSearchCandidateIds } from "@/lib/search/search-candidates";
import { mediaCache } from "@/lib/redis/methods";
import {
    convertPriceToPaise,
    generateProductSlugCandidate,
    PRODUCT_SLUG_MAX_SUFFIX,
} from "@/lib/utils";
import {
    CreateProduct,
    CreateProductJourney,
    CreateProductValue,
    Product,
    ProductWithBrand,
    productWithBrandSchema,
    UpdateProduct,
    UpdateProductJourney,
    UpdateProductMediaInput,
    UpdateProductValue,
} from "@/lib/validations";
import {
    and,
    asc,
    count,
    desc,
    eq,
    gte,
    ilike,
    inArray,
    or,
    sql,
    sum,
} from "drizzle-orm";
import { db } from "..";
import {
    backInStockRequests,
    beautyNewArrivals,
    beautyTopPicks,
    brands,
    categories,
    festiveSeasonProducts,
    homeandlivingNewArrival,
    homeandlivingTopPicks,
    homeNewArrivals,
    homeProductLoveTheseSection,
    homeProductMayAlsoLikeThese,
    homeProductPageList,
    homeProductSection,
    kidsFreshCollectionSection,
    menPageFeaturedProducts,
    newProductEventPage,
    orderItems,
    orders,
    ordersIntent,
    productEvents,
    productOptions,
    products,
    productsJourney,
    productSpecifications,
    productValues,
    productVariants,
    returnExchangePolicy,
    wishlists,
    womenPageFeaturedProducts,
} from "../schema";
import { brandQueries } from "./brand";
import { categoryQueries } from "./category";
import {
    getSizeChartFilterQuery,
    getVariantPriceFilterQuery,
    SizeChartFilter,
    VariantPriceFilter,
} from "./product-admin-filters";
import {
    getAdminProductSearchPredicate,
    shouldUseSemanticProductSearch,
} from "./product-admin-search";
import {
    buildCatalogMediaPostFilterObservation,
    emitCatalogMediaPostFilterObservation,
    filterProductsByResolvedMedia,
    getCatalogRequireMediaPredicate,
    shouldRequireCatalogMedia,
} from "./product-media-filter";
import {
    buildPriorityProductOrderCase,
    shouldApplySearchRelevanceOrdering,
} from "./product-ordering";
import {
    getCatalogSearchPredicate,
    getCatalogSpacingSearchPredicate,
    getCatalogTextSearchPredicate,
} from "./product-search-predicate";
import { productTypeQueries } from "./product-type";
import { subCategoryQueries } from "./sub-category";

type EventFilters = {
    page?: number;
    limit?: number;
    search?: string;
    brandIds?: string[];
    colors?: string[];
    minPrice?: number | undefined;
    maxPrice?: number | undefined;
    categoryId?: string | undefined;
    subCategoryId?: string | undefined;
    productTypeId?: string | undefined;
    sortBy?: "price" | "createdAt" | undefined;
    sortOrder?: "asc" | "desc" | undefined;
};

type CatalogIssueFilter = "oos_but_live" | "stale_inventory" | "claim_mismatch";

const toNonNegativeInt = (value: unknown) => {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 0;
    return Math.max(0, Math.trunc(numeric));
};

type ProductQuantityInput = {
    quantity?: unknown;
    variants?: unknown;
    [key: string]: unknown;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null;

const sanitizeProductQuantities = (product: ProductQuantityInput) => ({
    ...product,
    quantity:
        product.quantity === null || product.quantity === undefined
            ? product.quantity
            : toNonNegativeInt(product.quantity),
    variants: Array.isArray(product.variants)
        ? product.variants.map((variant) => ({
              ...(isRecord(variant) ? variant : {}),
              quantity: toNonNegativeInt(
                  isRecord(variant) ? variant.quantity : undefined
              ),
          }))
        : product.variants,
});

const parseProductArraySafely = <T extends ProductQuantityInput>(
    productsData: T[]
): ProductWithBrand[] => {
    const sanitizedProducts = productsData.map(sanitizeProductQuantities);
    const parsed = productWithBrandSchema.array().safeParse(sanitizedProducts);

    if (parsed.success) {
        return parsed.data;
    }

    console.error(
        "product query: array validation failed, returning sanitized fallback",
        parsed.error.issues
    );
    return sanitizedProducts as ProductWithBrand[];
};

const parseSingleProductSafely = <T extends ProductQuantityInput>(
    productData: T
): ProductWithBrand => {
    const sanitizedProduct = sanitizeProductQuantities(productData);
    const parsed = productWithBrandSchema.safeParse(sanitizedProduct);

    if (parsed.success) {
        return parsed.data;
    }

    console.error(
        "product query: single validation failed, returning sanitized fallback",
        parsed.error.issues
    );
    return sanitizedProduct as ProductWithBrand;
};

const getProductStockExpression = () => sql<number>`CASE
    WHEN ${products.productHasVariants} = true THEN COALESCE((
        SELECT SUM(${productVariants.quantity})
        FROM ${productVariants}
        WHERE ${productVariants.productId} = ${products.id}
          AND ${productVariants.isDeleted} = false
    ), 0)
    ELSE COALESCE(${products.quantity}, 0)
END`;

const getCatalogIssueFilterQuery = (catalogIssue?: CatalogIssueFilter) => {
    const stockExpr = getProductStockExpression();

    switch (catalogIssue) {
        case "oos_but_live":
            return sql`${products.isAvailable} = true AND ${stockExpr} <= 0`;
        case "stale_inventory":
            return sql`COALESCE(${products.inventoryLastSyncedAt}, ${products.updatedAt}) < NOW() - interval '14 days'`;
        case "claim_mismatch":
            return sql`${products.qcFindings}::text LIKE '%claim_scope_mismatch%' OR ${products.qcFindings}::text LIKE '%claim_without_brand_scope%'`;
        default:
            return undefined;
    }
};

const getCatalogSummarySearchFilter = (search?: string) => {
    const trimmedSearch = search?.trim();
    if (!trimmedSearch) return undefined;

    return or(
        ilike(products.title, `%${trimmedSearch}%`),
        ilike(products.nativeSku, `%${trimmedSearch}%`)
    );
};

const withCatalogQcSnapshot = (product: ProductWithBrand): ProductWithBrand => {
    const snapshot = evaluateCatalogQc(product);

    return {
        ...product,
        qcStatus: snapshot.qcStatus,
        qcScore: snapshot.qcScore,
        qcFindings: snapshot.qcFindings,
        qcSuggestedFixes: snapshot.qcSuggestedFixes,
        qcOwner: snapshot.qcOwner,
        qcEscalatedTo: snapshot.qcEscalatedTo,
        qcLastCheckedAt: product.qcLastCheckedAt ?? new Date(),
    };
};

const withCatalogQcSnapshots = (productsData: ProductWithBrand[]) =>
    productsData.map(withCatalogQcSnapshot);

const publicProductBrandIsActiveFilter = sql`EXISTS (
    SELECT 1
    FROM brands b
    WHERE b.id = ${products.brandId}
      AND b.is_active = true
)`;

const isPublicProductVisible = (product: ProductWithBrand | null | undefined) =>
    !!product &&
    product.isActive === true &&
    product.isAvailable === true &&
    product.isPublished === true &&
    product.isDeleted === false &&
    product.verificationStatus === "approved" &&
    product.brand?.isActive === true;

const isPublicSectionProductRow = (row: { product?: ProductWithBrand }) =>
    isPublicProductVisible(row.product);

interface CreateWomenPageFeaturedProduct {
    productId: string;
}

interface CreateMenPageFeaturedProduct {
    productId: string;
}

interface CreateKidsFeaturedProduct {
    productId: string;
}

interface UpdateWomenPageFeaturedProduct {
    isDeleted?: boolean;
    deletedAt?: Date | null;
}
// async function getEmbedding(text: string): Promise<number[]> {
//     const response = await hf.featureExtraction({
//         model: "sentence-transformers/all-MiniLM-L6-v2",
//         inputs: text,
//     });
//     return response as number[];
// }
class ProductQuery {
    async syncInventoryBySku(
        items: { sku: string; quantity: number }[],
        brandId?: string
    ): Promise<{
        updatedProducts: number;
        updatedVariants: number;
        missingSkus: string[];
    }> {
        if (!items.length) {
            return { updatedProducts: 0, updatedVariants: 0, missingSkus: [] };
        }

        const skus = Array.from(new Set(items.map((i) => i.sku)));

        const [productRows, variantRows] = await Promise.all([
            db
                .select({ id: products.id, sku: products.sku })
                .from(products)
                .where(
                    and(
                        inArray(products.sku, skus),
                        brandId ? eq(products.brandId, brandId) : undefined
                    )
                ),
            db
                .select({
                    id: productVariants.id,
                    sku: productVariants.sku,
                    productId: productVariants.productId,
                })
                .from(productVariants)
                .innerJoin(products, eq(productVariants.productId, products.id))
                .where(
                    and(
                        inArray(productVariants.sku, skus),
                        brandId ? eq(products.brandId, brandId) : undefined
                    )
                ),
        ]);

        const productMap = new Map<string, string>();
        const variantMap = new Map<string, { id: string; productId: string }>();

        productRows.forEach((row) => {
            if (row.sku) productMap.set(row.sku, row.id);
        });
        variantRows.forEach((row) => {
            if (row.sku) variantMap.set(row.sku, row);
        });

        let updatedProducts = 0;
        let updatedVariants = 0;
        const missingSkus: string[] = [];
        const touchedProductIds = new Set<string>();

        await db.transaction(async (tx) => {
            await Promise.all(
                items.map(async (item) => {
                    const sku = item.sku;
                    const quantity = Math.max(0, Math.trunc(item.quantity));

                    if (variantMap.has(sku)) {
                        const variant = variantMap.get(sku)!;
                        await tx
                            .update(productVariants)
                            .set({
                                quantity,
                                updatedAt: new Date(),
                            })
                            .where(eq(productVariants.id, variant.id));
                        updatedVariants += 1;
                        touchedProductIds.add(variant.productId);
                        return;
                    }

                    if (productMap.has(sku)) {
                        const productId = productMap.get(sku)!;
                        await tx
                            .update(products)
                            .set({
                                quantity,
                                updatedAt: new Date(),
                            })
                            .where(eq(products.id, productId));
                        updatedProducts += 1;
                        touchedProductIds.add(productId);
                        return;
                    }

                    missingSkus.push(sku);
                })
            );
        });

        await this.reconcileAvailabilityForProducts(
            Array.from(touchedProductIds),
            "unicommerce"
        );
        await this.refreshManyProductQc(Array.from(touchedProductIds));

        return { updatedProducts, updatedVariants, missingSkus };
    }

    private async markBackInStockRequestsAsNotified(productId: string) {
        await db
            .update(backInStockRequests)
            .set({
                status: "notified",
                updatedAt: new Date(),
            })
            .where(
                and(
                    eq(backInStockRequests.productId, productId),
                    eq(backInStockRequests.status, "active")
                )
            );
    }

    private async reconcileAvailabilityForProducts(
        productIds: string[],
        inventorySource: "manual" | "unicommerce" | "order_adjustment"
    ) {
        if (!productIds.length) return;

        const uniqueProductIds = Array.from(new Set(productIds));
        const inventoryTouchedAt = new Date();
        const rows = await db.query.products.findMany({
            where: inArray(products.id, uniqueProductIds),
            columns: {
                id: true,
                productHasVariants: true,
                quantity: true,
                isAvailable: true,
            },
            with: {
                variants: {
                    columns: {
                        quantity: true,
                        isDeleted: true,
                    },
                },
            },
        });

        for (const row of rows) {
            const stock = row.productHasVariants
                ? row.variants
                      .filter((variant) => !variant.isDeleted)
                      .reduce(
                          (total, variant) =>
                              total + Math.max(variant.quantity ?? 0, 0),
                          0
                      )
                : Math.max(row.quantity ?? 0, 0);
            const shouldBeAvailable = stock > 0;
            const wasUnavailable = row.isAvailable === false;

            await db
                .update(products)
                .set({
                    isAvailable: shouldBeAvailable,
                    inventoryLastSyncedAt: inventoryTouchedAt,
                    inventorySource,
                    updatedAt: new Date(),
                })
                .where(eq(products.id, row.id));

            if (shouldBeAvailable && wasUnavailable) {
                await this.markBackInStockRequestsAsNotified(row.id);
            }
        }
    }

    async refreshProductQc(
        productId: string,
        actorId?: string | null
    ): Promise<ProductWithBrand | null> {
        const product = await this.getProduct({ productId });
        if (!product) return null;

        const snapshot = evaluateCatalogQc(product);
        const previousStatus = product.qcStatus;
        const previousScore = product.qcScore;

        await db
            .update(products)
            .set({
                qcStatus: snapshot.qcStatus,
                qcScore: snapshot.qcScore,
                qcLastCheckedAt: new Date(),
                qcFindings: snapshot.qcFindings,
                qcSuggestedFixes: snapshot.qcSuggestedFixes,
                qcOwner: snapshot.qcOwner,
                qcEscalatedTo: snapshot.qcEscalatedTo,
                updatedAt: new Date(),
            })
            .where(eq(products.id, productId));

        if (
            previousStatus !== snapshot.qcStatus ||
            previousScore !== snapshot.qcScore
        ) {
            await auditEntityChange({
                actorId,
                actionType: "product_qc_refreshed",
                entityType: "product",
                entityId: productId,
                beforeValue: {
                    qcStatus: previousStatus,
                    qcScore: previousScore,
                },
                afterValue: {
                    qcStatus: snapshot.qcStatus,
                    qcScore: snapshot.qcScore,
                },
                reason: "catalog_qc_refresh",
                metadata: {
                    findingCount: snapshot.qcFindings.length,
                },
            });
        }

        if (snapshot.qcStatus === "critical") {
            await createOperationalAlert({
                actorId,
                type: "catalog_qc_critical",
                severity: "critical",
                entityType: "product",
                entityId: productId,
                title: "Critical catalog QC issues detected",
                message: `${product.title} has critical catalog issues that need attention.`,
                ownerRole:
                    snapshot.qcEscalatedTo === "kp" ? "kp" : "catalog_intern",
                dedupeKey: `catalog-qc-critical:${productId}:${snapshot.qcFindings
                    .map((finding) => finding.code)
                    .sort()
                    .join(",")}`,
                metadata: {
                    findings: snapshot.qcFindings,
                    suggestedFixes: snapshot.qcSuggestedFixes,
                },
            });
        }

        return this.getProduct({ productId });
    }

    async refreshManyProductQc(
        productIds: string[],
        actorId?: string | null
    ): Promise<void> {
        const uniqueProductIds = Array.from(new Set(productIds));
        for (const productId of uniqueProductIds) {
            await this.refreshProductQc(productId, actorId);
        }
    }

    async refreshProductAvailabilityAndQc(
        productIds: string[],
        inventorySource:
            | "manual"
            | "unicommerce"
            | "order_adjustment" = "manual",
        actorId?: string | null
    ) {
        const uniqueProductIds = Array.from(new Set(productIds));
        await this.reconcileAvailabilityForProducts(
            uniqueProductIds,
            inventorySource
        );
        await this.refreshManyProductQc(uniqueProductIds, actorId);
    }

    async getProductCount({
        brandId,
        isDeleted,
        isAvailable,
        isPublished,
        isActive,
        verificationStatus,
    }: {
        brandId: string;
        isDeleted?: boolean;
        isAvailable?: boolean;
        isPublished?: boolean;
        isActive?: boolean;
        verificationStatus?: Product["verificationStatus"];
    }) {
        const data = await db.$count(
            products,
            and(
                eq(products.brandId, brandId),
                isDeleted !== undefined
                    ? eq(products.isDeleted, isDeleted)
                    : undefined,
                isAvailable !== undefined
                    ? eq(products.isAvailable, isAvailable)
                    : undefined,
                isPublished !== undefined
                    ? eq(products.isPublished, isPublished)
                    : undefined,
                isActive !== undefined
                    ? eq(products.isActive, isActive)
                    : undefined,
                verificationStatus !== undefined
                    ? eq(products.verificationStatus, verificationStatus)
                    : undefined
            )
        );
        return +data || 0;
    }

    async getAllProducts({
        brandIds,
        categoryId,
        subcategoryId,
        productTypeId,
        isActive,
        isAvailable,
        isPublished,
        isDeleted,
        verificationStatus,
    }: {
        brandIds?: string[];
        categoryId?: string;
        subcategoryId?: string;
        productTypeId?: string;
        isActive?: boolean;
        isAvailable?: boolean;
        isPublished?: boolean;
        isDeleted?: boolean;
        verificationStatus?: Product["verificationStatus"];
    }) {
        const filters = [
            !!brandIds?.length
                ? inArray(products.brandId, brandIds)
                : undefined,
            isActive !== undefined
                ? eq(products.isActive, isActive)
                : undefined,
            isAvailable !== undefined
                ? eq(products.isAvailable, isAvailable)
                : undefined,
            isPublished !== undefined
                ? eq(products.isPublished, isPublished)
                : undefined,
            isDeleted !== undefined
                ? eq(products.isDeleted, isDeleted)
                : undefined,
            categoryId ? eq(products.categoryId, categoryId) : undefined,
            subcategoryId
                ? eq(products.subcategoryId, subcategoryId)
                : undefined,
            productTypeId
                ? eq(products.productTypeId, productTypeId)
                : undefined,
            verificationStatus
                ? eq(products.verificationStatus, verificationStatus)
                : undefined,
        ];

        const data = await db.query.products.findMany({
            with: {
                brand: {
                    with: {
                        confidential: true,
                    },
                },
                variants: true,
                category: true,
                subcategory: true,
                productType: true,
                options: true,
                journey: true,
                values: true,
                returnExchangePolicy: true,
                specifications: {
                    columns: {
                        key: true,
                        value: true,
                    },
                },
            },
            where: and(...filters),
        });

        const mediaIds = new Set<string>();
        for (const product of data) {
            product.media.forEach((media) => mediaIds.add(media.id));
            product.sizeChartMedia?.forEach((media) => mediaIds.add(media.id));
            product.variants.forEach((variant) => {
                if (variant.image) mediaIds.add(variant.image);
            });
            if (product.sustainabilityCertificate)
                mediaIds.add(product.sustainabilityCertificate);
        }

        const mediaItems = await mediaCache.getByIds(Array.from(mediaIds));
        const mediaMap = new Map(
            mediaItems.data.map((item) => [item.id, item])
        );

        const enhancedData = data.map((product) => ({
            ...product,
            media: product.media.map((media) => ({
                ...media,
                mediaItem: mediaMap.get(media.id),
            })),
            sizeChartMedia: (product.sizeChartMedia ?? []).map((media) => ({
                ...media,
                mediaItem: mediaMap.get(media.id),
            })),
            sustainabilityCertificate: product.sustainabilityCertificate
                ? mediaMap.get(product.sustainabilityCertificate)
                : null,
            variants: product.variants.map((variant) => ({
                ...variant,
                mediaItem: variant.image ? mediaMap.get(variant.image) : null,
            })),
            returnable: product.returnExchangePolicy?.returnable ?? false,
            returnDescription:
                product.returnExchangePolicy?.returnDescription ?? null,
            exchangeable: product.returnExchangePolicy?.exchangeable ?? false,
            exchangeDescription:
                product.returnExchangePolicy?.exchangeDescription ?? null,
            specifications: product.specifications.map((spec) => ({
                key: spec.key,
                value: spec.value,
            })),
        }));

        return withCatalogQcSnapshots(parseProductArraySafely(enhancedData));
    }

    async getCatalogQcSummary({
        search,
        brandIds,
        verificationStatus,
        qcStatus,
        catalogIssue,
        categoryId,
        productTypeId,
        sizeChartFilter,
        variantPriceFilter,
        productImage,
        productVisiblity,
    }: {
        search?: string;
        brandIds?: string[];
        verificationStatus?: Product["verificationStatus"];
        qcStatus?: Product["qcStatus"];
        catalogIssue?: CatalogIssueFilter;
        categoryId?: string;
        productTypeId?: string;
        sizeChartFilter?: SizeChartFilter;
        variantPriceFilter?: VariantPriceFilter;
        productImage?: Product["productImageFilter"];
        productVisiblity?: Product["productVisiblityFilter"];
    } = {}) {
        const stockExpr = getProductStockExpression();
        const filters = and(
            eq(products.isDeleted, false),
            getCatalogSummarySearchFilter(search),
            !!brandIds?.length
                ? inArray(products.brandId, brandIds)
                : undefined,
            verificationStatus
                ? eq(products.verificationStatus, verificationStatus)
                : undefined,
            qcStatus ? eq(products.qcStatus, qcStatus) : undefined,
            getCatalogIssueFilterQuery(catalogIssue),
            categoryId ? eq(products.categoryId, categoryId) : undefined,
            productTypeId
                ? eq(products.productTypeId, productTypeId)
                : undefined,
            getSizeChartFilterQuery(sizeChartFilter),
            getVariantPriceFilterQuery(variantPriceFilter),
            productImage
                ? productImage === "with"
                    ? hasMedia(products, "media")
                    : productImage === "without"
                      ? noMedia(products, "media")
                      : undefined
                : undefined,
            productVisiblity
                ? productVisiblity === "public"
                    ? eq(products.isDeleted, false)
                    : productVisiblity === "private"
                      ? eq(products.isDeleted, true)
                      : undefined
                : undefined
        );

        const rows = await db
            .select({
                totalProducts: count(products.id),
                criticalCount: sql<number>`COUNT(*) FILTER (WHERE ${products.qcStatus} = 'critical')`,
                warningCount: sql<number>`COUNT(*) FILTER (WHERE ${products.qcStatus} = 'warning')`,
                passCount: sql<number>`COUNT(*) FILTER (WHERE ${products.qcStatus} = 'pass')`,
                zeroImageCount: sql<number>`COUNT(*) FILTER (WHERE jsonb_array_length(${products.media}) = 0)`,
                lowImageCount: sql<number>`COUNT(*) FILTER (WHERE jsonb_array_length(${products.media}) > 0 AND jsonb_array_length(${products.media}) < 3)`,
                oosAvailableCount: sql<number>`COUNT(*) FILTER (WHERE ${products.isAvailable} = true AND ${stockExpr} <= 0)`,
                staleInventoryCount: sql<number>`COUNT(*) FILTER (WHERE COALESCE(${products.inventoryLastSyncedAt}, ${products.updatedAt}) < NOW() - interval '14 days')`,
                claimMismatchCount: sql<number>`COUNT(*) FILTER (WHERE ${products.qcFindings}::text LIKE '%claim_scope_mismatch%' OR ${products.qcFindings}::text LIKE '%claim_without_brand_scope%')`,
                suspiciousPricingCount: sql<number>`COUNT(*) FILTER (WHERE ${products.qcFindings}::text LIKE '%suspicious_discount%')`,
                avgQcScore: sql<number>`COALESCE(ROUND(AVG(${products.qcScore})), 0)`,
            })
            .from(products)
            .where(filters);

        const duplicateGroups = await db.execute(sql`
            SELECT COUNT(*)::int AS count
            FROM (
                SELECT LOWER(TRIM(${products.title})) AS normalized_title, ${products.brandId}
                FROM ${products}
                WHERE ${filters}
                GROUP BY LOWER(TRIM(${products.title})), ${products.brandId}
                HAVING COUNT(*) > 1
            ) duplicate_groups
        `);

        const duplicateGroupCount = Array.isArray(duplicateGroups)
            ? Number((duplicateGroups[0] as { count?: number })?.count ?? 0)
            : Number(
                  (duplicateGroups as { rows?: Array<{ count?: number }> })
                      ?.rows?.[0]?.count ?? 0
              );

        return {
            totalProducts: Number(rows[0]?.totalProducts ?? 0),
            criticalCount: Number(rows[0]?.criticalCount ?? 0),
            warningCount: Number(rows[0]?.warningCount ?? 0),
            passCount: Number(rows[0]?.passCount ?? 0),
            zeroImageCount: Number(rows[0]?.zeroImageCount ?? 0),
            lowImageCount: Number(rows[0]?.lowImageCount ?? 0),
            oosAvailableCount: Number(rows[0]?.oosAvailableCount ?? 0),
            staleInventoryCount: Number(rows[0]?.staleInventoryCount ?? 0),
            claimMismatchCount: Number(rows[0]?.claimMismatchCount ?? 0),
            suspiciousPricingCount: Number(
                rows[0]?.suspiciousPricingCount ?? 0
            ),
            avgQcScore: Number(rows[0]?.avgQcScore ?? 0),
            duplicateGroupCount,
        };
    }

    // async getProducts({
    //     limit,
    //     page,
    //     search,
    //     brandIds,
    //     minPrice,
    //     maxPrice,
    //     categoryId,
    //     subcategoryId,
    //     productTypeId,
    //     isActive,
    //     isAvailable,
    //     isPublished,
    //     isDeleted,
    //     verificationStatus,
    //     sortBy = "createdAt",
    //     sortOrder = "desc",
    //     productImage,
    //     productVisiblity,
    //         colors,
    //     sizes,
    // }: {
    //     limit: number;
    //     page: number;
    //     search?: string;
    //     brandIds?: string[];
    //     minPrice?: number | null;
    //     maxPrice?: number | null;
    //     categoryId?: string;
    //     subcategoryId?: string;
    //     productTypeId?: string;
    //     isActive?: boolean;
    //     isAvailable?: boolean;
    //     isPublished?: boolean;
    //     isDeleted?: boolean;
    //     verificationStatus?: Product["verificationStatus"];
    //     sortBy?: "price" | "createdAt";
    //     sortOrder?: "asc" | "desc";
    //     productImage?: Product["productImageFilter"];
    //     productVisiblity?: Product["productVisiblityFilter"];
    //         colors?: string[];
    //     sizes?: string[];
    // }) {
    //     // Price conversions
    //     minPrice = !!minPrice ? (minPrice < 0 ? 0 : convertPriceToPaise(minPrice)) : null;
    //     maxPrice = !!maxPrice ? (maxPrice > 10000 ? null : convertPriceToPaise(maxPrice)) : null;

    //     let searchQuery;
    //     if (search?.length) {
    //         const searchEmbedding = await getEmbedding(search);
    //         const highRelevanceThreshold = 0.6;
    //         const lowRelevanceThreshold = 0.8;
    //         const highRelevanceQuery = sql`${products.embeddings} <=> ${JSON.stringify(searchEmbedding)}::vector < ${highRelevanceThreshold}`;
    //         const lowRelevanceQuery = sql`${products.embeddings} <=> ${JSON.stringify(searchEmbedding)}::vector BETWEEN ${highRelevanceThreshold} AND ${lowRelevanceThreshold}`;
    //         searchQuery = sql`(${highRelevanceQuery}) OR (${lowRelevanceQuery})`;
    //     }
    //    const colorOptionNames = ["Colour", "Color", "colour", "color", "COLOUR", "COLOR"];
    //     const sizeOptionNames = ["sizes", "size", "SIZE", "Size", "Sizes"];
    //     const normalizedColors = colors?.map(c => c.toLowerCase());
    // const normalizedSizes = sizes?.map(s => s.toLowerCase());
    //     const filters = [
    //         searchQuery,
    //         !!brandIds?.length ? inArray(products.brandId, brandIds) : undefined,
    //         !!minPrice
    //             ? sql`(
    //                 COALESCE(${products.price}, 0) >= ${minPrice}
    //                 OR EXISTS (
    //                     SELECT 1 FROM ${productVariants} pv
    //                     WHERE pv.product_id = ${products.id}
    //                     AND COALESCE(pv.price, 0) >= ${minPrice}
    //                     AND pv.is_deleted = false
    //                 )
    //             )`
    //             : undefined,
    //         !!maxPrice
    //             ? sql`(
    //                 COALESCE(${products.price}, 0) <= ${maxPrice}
    //                 OR EXISTS (
    //                     SELECT 1 FROM ${productVariants} pv
    //                     WHERE pv.product_id = ${products.id}
    //                     AND COALESCE(pv.price, 0) <= ${maxPrice}
    //                     AND pv.is_deleted = false
    //                 )
    //             )`
    //             : undefined,
    //         isActive !== undefined ? eq(products.isActive, isActive) : undefined,
    //         isAvailable !== undefined ? eq(products.isAvailable, isAvailable) : undefined,
    //         isPublished !== undefined ? eq(products.isPublished, isPublished) : undefined,
    //         isDeleted !== undefined ? eq(products.isDeleted, isDeleted) : undefined,
    //         categoryId ? eq(products.categoryId, categoryId) : undefined,
    //         subcategoryId ? eq(products.subcategoryId, subcategoryId) : undefined,
    //         productTypeId ? eq(products.productTypeId, productTypeId) : undefined,
    //         verificationStatus ? eq(products.verificationStatus, verificationStatus) : undefined,
    //         productImage
    //             ? productImage === "with"
    //                 ? hasMedia(products, "media")
    //                 : productImage === "without"
    //                   ? noMedia(products, "media")
    //                   : undefined
    //             : undefined,
    //         productVisiblity
    //             ? productVisiblity === "public"
    //               ? eq(products.isDeleted, false)
    //               : productVisiblity === "private"
    //               ? eq(products.isDeleted, true)
    //               : undefined
    //             : undefined,
    //              // 🟦 Color filter (for JSON object format)
    //   !!colors?.length
    //     ? sql`
    //         EXISTS (
    //           SELECT 1
    //           FROM ${productOptions} po,
    //                jsonb_to_recordset(po.values) AS item(name text)
    //           WHERE po.product_id = ${products.id}
    //             AND LOWER(po.name) IN (${sql.join(colorOptionNames.map(c => c.toLowerCase()), sql`, `)})
    //             AND LOWER(item.name) IN (${sql.join(normalizedColors!, sql`, `)})
    //         )
    //       `
    //     : undefined,

    //   // 🟩 Size filter (for JSON object format)
    //   !!sizes?.length
    //     ? sql`
    //         EXISTS (
    //           SELECT 1
    //           FROM ${productOptions} po,
    //                jsonb_to_recordset(po.values) AS item(name text)
    //           WHERE po.product_id = ${products.id}
    //             AND LOWER(po.name) IN (${sql.join(sizeOptionNames.map(c => c.toLowerCase()), sql`, `)})
    //             AND LOWER(item.name) IN (${sql.join(normalizedSizes!, sql`, `)})
    //         )
    //       `
    //     : undefined,
    //               // +++ ADDED: Conditionally push the new color and size filters +++
    //     ].filter(Boolean);
    // if (colors?.length) {
    //   filters.push(sql`
    //     EXISTS (
    //       SELECT 1
    //       FROM ${productOptions} po,
    //            jsonb_to_recordset(po.values) AS item(name text)
    //       WHERE po.product_id = ${products.id}
    //         AND LOWER(po.name) IN (${sql.join(colorOptionNames.map(c => c.toLowerCase()), sql`, `)})
    //         AND LOWER(item.name) IN (${sql.join(colors.map(c => c.toLowerCase()), sql`, `)})
    //     )
    //   `);
    // }

    // if (sizes?.length) {
    //   filters.push(sql`
    //     EXISTS (
    //       SELECT 1
    //       FROM ${productOptions} po,
    //            jsonb_to_recordset(po.values) AS item(name text)
    //       WHERE po.product_id = ${products.id}
    //         AND LOWER(po.name) IN (${sql.join(sizeOptionNames.map(c => c.toLowerCase()), sql`, `)})
    //         AND LOWER(item.name) IN (${sql.join(sizes.map(s => s.toLowerCase()), sql`, `)})
    //     )
    //   `);
    // }
    //     const orderBy = [];

    //     if (search?.length) {
    //         const searchEmbedding = await getEmbedding(search);
    //         const highRelevanceThreshold = 0.6;
    //         orderBy.push(
    //             sql`CASE
    //                 WHEN ${products.embeddings} <=> ${JSON.stringify(searchEmbedding)}::vector < ${highRelevanceThreshold} THEN 0
    //                 ELSE 1
    //             END ASC`,
    //             sql`${products.embeddings} <=> ${JSON.stringify(searchEmbedding)}::vector ASC`
    //         );
    //     }

    //     if (sortBy && sortOrder) {
    //         orderBy.push(
    //             sortBy === "price"
    //                 ? sql`
    //                     (
    //                         SELECT COALESCE(
    //                             MIN(COALESCE(pv.price, ${products.price}, 0)),
    //                             COALESCE(${products.price}, 0)
    //                         )
    //                         FROM ${productVariants} pv
    //                         WHERE pv.product_id = ${products.id}
    //                         AND pv.is_deleted = false
    //                     ) ${sortOrder === "asc" ? sql`ASC` : sql`DESC`} NULLS LAST
    //                 `
    //                 : sortOrder === "asc"
    //                   ? asc(products[sortBy])
    //                   : desc(products[sortBy])
    //         );
    //     }

    //     const data = await db.query.products.findMany({
    //         with: {
    //             brand: true,
    //             variants: true,
    //             category: true,
    //             subcategory: true,
    //             productType: true,
    //             options: true,
    //             journey: true,
    //             values: true,
    //             returnExchangePolicy: true,
    //             specifications: {
    //                 columns: {
    //                     key: true,
    //                     value: true,
    //                 },
    //             },
    //         },
    //         where: and(...filters),
    //         limit,
    //         offset: (page - 1) * limit,
    //         orderBy,
    //         extras: {
    //             count: db.$count(products, and(...filters)).as("product_count"),
    //         },
    //     });

    //     // Media handling remains the same
    //     const mediaIds = new Set<string>();
    //     for (const product of data) {
    //         product.media.forEach((media) => mediaIds.add(media.id));
    //         product.variants.forEach((variant) => {
    //             if (variant.image) mediaIds.add(variant.image);
    //         });
    //         if (product.sustainabilityCertificate)
    //             mediaIds.add(product.sustainabilityCertificate);
    //     }
    //     const mediaItems = await mediaCache.getByIds(Array.from(mediaIds));
    //     const mediaMap = new Map(
    //         mediaItems.data.map((item) => [item.id, item])
    //     );

    //     const enhancedData = data.map((product) => ({
    //         ...product,
    //         media: product.media.map((media) => ({
    //             ...media,
    //             mediaItem: mediaMap.get(media.id),
    //         })),
    //         sustainabilityCertificate: product.sustainabilityCertificate
    //             ? mediaMap.get(product.sustainabilityCertificate)
    //             : null,
    //         variants: product.variants.map((variant) => ({
    //             ...variant,
    //             mediaItem: variant.image ? mediaMap.get(variant.image) : null,
    //         })),
    //         returnable: product.returnExchangePolicy?.returnable ?? false,
    //         returnDescription:
    //             product.returnExchangePolicy?.returnDescription ?? null,
    //         exchangeable: product.returnExchangePolicy?.exchangeable ?? false,
    //         exchangeDescription:
    //             product.returnExchangePolicy?.exchangeDescription ?? null,
    //         specifications: product.specifications.map((spec) => ({
    //             key: spec.key,
    //             value: spec.value,
    //         })),
    //     }));

    //     const parsed: ProductWithBrand[] = productWithBrandSchema
    //         .array()
    //         .parse(enhancedData);
    //     return {
    //         data: parsed,
    //         count: +data?.[0]?.count || 0,
    //     };
    // }

    // Database query method
    async getProducts({
        limit,
        page,
        search,
        brandIds,
        minPrice,
        maxPrice,
        categoryId,
        subcategoryId,
        productTypeId,
        isActive,
        isAvailable,
        isPublished,
        isDeleted,
        verificationStatus,
        qcStatus,
        catalogIssue,
        sortBy,
        sortOrder = "desc",
        productImage,
        productVisiblity,
        colors,
        sizes,
        minDiscount,
        prioritizeBestSellers,
        prioritizeNewProducts,
        requireMedia,
        priorityProductIds,
        isSummerCollection,
        isUnder999,
        curatedProductIds,
        curatedDefaultOrder,
        prioritizedSubcategoryIds,
        isFestiveProduct,
        sizeChartFilter,
        variantPriceFilter,
        adminList,
    }: {
        limit: number;
        page: number;
        search?: string;
        brandIds?: string[];
        minPrice?: number | null;
        maxPrice?: number | null;
        categoryId?: string;
        subcategoryId?: string;
        productTypeId?: string;
        isActive?: boolean;
        isAvailable?: boolean;
        isPublished?: boolean;
        isDeleted?: boolean;
        verificationStatus?: Product["verificationStatus"];
        qcStatus?: Product["qcStatus"];
        catalogIssue?: CatalogIssueFilter;
        sortBy?: "price" | "createdAt" | "best-sellers";
        sortOrder?: "asc" | "desc";
        productImage?: Product["productImageFilter"];
        productVisiblity?: Product["productVisiblityFilter"];
        colors?: string[];
        sizes?: string[];
        minDiscount?: number | null;
        prioritizeBestSellers?: boolean;
        prioritizeNewProducts?: boolean;
        requireMedia?: boolean;
        priorityProductIds?: string[];
        isSummerCollection?: boolean | null;
        isUnder999?: boolean | null;
        curatedProductIds?: string[];
        curatedDefaultOrder?: string[];
        prioritizedSubcategoryIds?: string[];
        isFestiveProduct?: boolean;
        sizeChartFilter?: SizeChartFilter;
        variantPriceFilter?: VariantPriceFilter;
        adminList?: boolean;
    }) {
        console.log(
            "[getProducts] search:",
            search,
            "requireMedia:",
            requireMedia
        );
        // --- Price conversions ---
        minPrice = !!minPrice
            ? minPrice < 0
                ? 0
                : convertPriceToPaise(minPrice)
            : null;
        maxPrice = !!maxPrice ? convertPriceToPaise(maxPrice) : null;

        // --- Constants ---
        const colorOptionNames = [
            "Colour",
            "Color",
            "colour",
            "color",
            "COLOUR",
            "COLOR",
        ];
        const sizeOptionNames = ["sizes", "size", "SIZE", "Size", "Sizes"];
        const normalizedColors = colors?.map((c) => c.toLowerCase());
        const normalizedSizes = sizes?.map((s) => s.toLowerCase());
        const shouldRequireMedia = shouldRequireCatalogMedia(requireMedia);

        let topBrandMatch: {
            id: string;
            name: string;
            distance: number;
        } | null = null;

        let processedSearch: string | undefined;
        let searchQuery = undefined;
        let ragProductIds: string[] = [];
        let vectorProductIds: string[] = [];
        let isRagSearchActive = false;

        // --- Search embedding (semantic) ---
        if (adminList && search?.trim()) {
            processedSearch = search.trim();
            searchQuery = getAdminProductSearchPredicate(processedSearch);
        } else if (shouldUseSemanticProductSearch({ adminList, search })) {
            // Preprocess query for better matching
            const semanticSearch = preprocessSearchQuery(search!);
            processedSearch = semanticSearch;
            const normalizedSearch = search!.trim().toLowerCase();
            let exactBrand = await db.query.brands.findFirst({
                columns: {
                    id: true,
                    name: true,
                },
                where: and(
                    eq(brands.isActive, true),
                    sql`LOWER(TRIM(${brands.name})) = ${normalizedSearch}`
                ),
            });

            if (!exactBrand) {
                const activeBrands = await db.query.brands.findMany({
                    columns: { id: true, name: true },
                    where: eq(brands.isActive, true),
                });
                const normalizedBrandIdentity =
                    normalizeBrandSearchIdentity(normalizedSearch);
                const matchingBrands = activeBrands.filter(
                    (brand) =>
                        normalizeBrandSearchIdentity(brand.name) ===
                        normalizedBrandIdentity
                );
                exactBrand = matchingBrands.length === 1 ? matchingBrands[0] : undefined;
            }

            if (exactBrand) {
                topBrandMatch = {
                    id: exactBrand.id,
                    name: exactBrand.name,
                    distance: 0,
                };
                searchQuery = eq(products.brandId, exactBrand.id);
                console.log(
                    `[getProducts] Exact brand search detected: ${exactBrand.name}`
                );
            } else {
                isRagSearchActive = true;

                try {
                    const upstreamUrl = buildEmbeddingServiceUrl("/search/advanced-rag");
                    if (upstreamUrl) {
                        upstreamUrl.searchParams.set("query", semanticSearch);
                        upstreamUrl.searchParams.set("limit", "150");
                        const response = await fetch(upstreamUrl, {
                            cache: "no-store",
                            redirect: "error",
                            signal: AbortSignal.timeout(5000),
                        });
                        if (response.ok) {
                            ragProductIds = toSearchCandidateIds(await response.json());
                        }
                    }
                } catch {
                    // Search continues with local vectors and text when RAG is unavailable.
                }

                // Advanced RAG can be temporarily unavailable or have no indexed
                // candidates. Use the catalog's stored E5 vectors before falling
                // back to literal text matching.
                if (ragProductIds.length === 0) {
                    try {
                        const queryEmbedding = await getEmbedding768(semanticSearch, 4000);
                        const vectorFilters = and(
                            isActive !== undefined ? eq(products.isActive, isActive) : undefined,
                            isAvailable !== undefined ? eq(products.isAvailable, isAvailable) : undefined,
                            isPublished !== undefined ? eq(products.isPublished, isPublished) : undefined,
                            isDeleted !== undefined ? eq(products.isDeleted, isDeleted) : undefined,
                            verificationStatus ? eq(products.verificationStatus, verificationStatus) : undefined,
                            categoryId ? eq(products.categoryId, categoryId) : undefined,
                            subcategoryId ? eq(products.subcategoryId, subcategoryId) : undefined,
                            productTypeId ? eq(products.productTypeId, productTypeId) : undefined,
                            brandIds?.length ? inArray(products.brandId, brandIds) : undefined,
                            isActive === true && isAvailable === true && isPublished === true &&
                            isDeleted === false && verificationStatus === "approved"
                                ? publicProductBrandIsActiveFilter
                                : undefined,
                            getCatalogRequireMediaPredicate(shouldRequireMedia)
                        );
                        const vectorResult = await db.execute(sql`
                            SELECT id::text AS id
                            FROM products
                            WHERE semantic_search_embeddings IS NOT NULL
                              AND ${vectorFilters ?? sql`true`}
                            ORDER BY (semantic_search_embeddings <=> ${JSON.stringify(queryEmbedding)}::vector) + 0 ASC
                            LIMIT 150
                        `);
                        vectorProductIds = toSearchCandidateIds(vectorResult);
                    } catch {
                        // Local text search remains available if embedding lookup fails.
                    }
                }

                searchQuery = getCatalogSearchPredicate({
                    processedSearch: semanticSearch,
                    ragProductIds,
                    vectorProductIds,
                });
            }
        }

        // --- Build filters ---
        const filters = [
            searchQuery,
            isActive === true &&
            isAvailable === true &&
            isPublished === true &&
            isDeleted === false &&
            verificationStatus === "approved"
                ? publicProductBrandIsActiveFilter
                : undefined,
            !!brandIds?.length
                ? inArray(products.brandId, brandIds)
                : undefined,
            !!minPrice
                ? sql`(
          COALESCE(${products.price}, 0) >= ${minPrice}
          OR EXISTS (
            SELECT 1 FROM ${productVariants} pv
            WHERE pv.product_id = ${products.id}
            AND COALESCE(pv.price, 0) >= ${minPrice}
            AND pv.is_deleted = false
          )
        )`
                : undefined,
            !!maxPrice
                ? sql`(
          (${products.price} IS NOT NULL AND ${products.price} > 0 AND ${products.price} <= ${maxPrice})
          OR EXISTS (
            SELECT 1 FROM ${productVariants} pv
            WHERE pv.product_id = ${products.id}
            AND pv.price IS NOT NULL
            AND pv.price > 0
            AND pv.price <= ${maxPrice}
            AND pv.is_deleted = false
          )
        )`
                : undefined,
            isActive !== undefined
                ? eq(products.isActive, isActive)
                : undefined,
            isAvailable !== undefined
                ? eq(products.isAvailable, isAvailable)
                : undefined,
            isPublished !== undefined
                ? eq(products.isPublished, isPublished)
                : undefined,
            isDeleted !== undefined
                ? eq(products.isDeleted, isDeleted)
                : undefined,
            categoryId ? eq(products.categoryId, categoryId) : undefined,
            subcategoryId
                ? eq(products.subcategoryId, subcategoryId)
                : undefined,
            productTypeId
                ? eq(products.productTypeId, productTypeId)
                : undefined,
            getSizeChartFilterQuery(sizeChartFilter),
            getVariantPriceFilterQuery(variantPriceFilter),
            verificationStatus
                ? eq(products.verificationStatus, verificationStatus)
                : undefined,
            qcStatus ? eq(products.qcStatus, qcStatus) : undefined,
            getCatalogIssueFilterQuery(catalogIssue),
            productImage
                ? productImage === "with"
                    ? hasMedia(products, "media")
                    : productImage === "without"
                      ? noMedia(products, "media")
                      : undefined
                : undefined,
            productVisiblity
                ? productVisiblity === "public"
                    ? eq(products.isDeleted, false)
                    : productVisiblity === "private"
                      ? eq(products.isDeleted, true)
                      : undefined
                : undefined,
            !!colors?.length
                ? sql`
          EXISTS (
            SELECT 1
            FROM ${productOptions} po,
                 jsonb_to_recordset(po.values) AS item(name text)
            WHERE po.product_id = ${products.id}
              AND LOWER(po.name) IN (${sql.join(
                  colorOptionNames.map((c) => c.toLowerCase()),
                  sql`, `
              )})
              AND LOWER(item.name) IN (${sql.join(normalizedColors!, sql`, `)})
          )
        `
                : undefined,
            !!sizes?.length
                ? sql`
          EXISTS (
            SELECT 1
            FROM ${productOptions} po,
                 jsonb_to_recordset(po.values) AS item(name text)
            WHERE po.product_id = ${products.id}
              AND LOWER(po.name) IN (${sql.join(
                  sizeOptionNames.map((c) => c.toLowerCase()),
                  sql`, `
              )})
              AND LOWER(item.name) IN (${sql.join(normalizedSizes!, sql`, `)})
          )
        `
                : undefined,
            // Discount filter: only show products with discount >= minDiscount%
            // Discount = ((compare_at_price - price) / compare_at_price) * 100
            minDiscount !== undefined && minDiscount !== null && minDiscount > 0
                ? sql`(
                    -- Product-level discount check (for products without variants)
                    (
                        COALESCE(${products.compareAtPrice}, 0) > 0
                        AND COALESCE(${products.price}, 0) > 0
                        AND COALESCE(${products.compareAtPrice}, 0) > COALESCE(${products.price}, 0)
                        AND (
                            (COALESCE(${products.compareAtPrice}, 0) - COALESCE(${products.price}, 0))::float 
                            / COALESCE(${products.compareAtPrice}, 1)::float * 100
                        ) >= ${minDiscount}
                    )
                    OR
                    -- Variant-level discount check (for products with variants)
                    EXISTS (
                        SELECT 1 FROM product_variants pv
                        WHERE pv.product_id = ${products.id}
                        AND pv.is_deleted = false
                        AND COALESCE(pv.compare_at_price, 0) > 0
                        AND COALESCE(pv.price, 0) > 0
                        AND COALESCE(pv.compare_at_price, 0) > COALESCE(pv.price, 0)
                        AND (
                            (COALESCE(pv.compare_at_price, 0) - COALESCE(pv.price, 0))::float 
                            / COALESCE(pv.compare_at_price, 1)::float * 100
                        ) >= ${minDiscount}
                    )
                )`
                : undefined,
            // Filter for products with media (images) - used by shop page
            getCatalogRequireMediaPredicate(shouldRequireMedia),
            isSummerCollection !== undefined && isSummerCollection !== null
                ? eq(products.isSummerCollection, isSummerCollection)
                : undefined,
            isUnder999 !== undefined && isUnder999 !== null
                ? eq(products.isUnder999, isUnder999)
                : undefined,
            curatedProductIds !== undefined
                ? curatedProductIds.length
                    ? inArray(products.id, curatedProductIds)
                    : sql`false`
                : undefined,
            isFestiveProduct !== undefined
                ? isFestiveProduct
                    ? sql`EXISTS (
                        SELECT 1
                        FROM festive_season_products fsp
                        WHERE fsp.product_id = ${products.id}
                          AND fsp.is_deleted = false
                    )`
                    : sql`NOT EXISTS (
                        SELECT 1
                        FROM festive_season_products fsp
                        WHERE fsp.product_id = ${products.id}
                          AND fsp.is_deleted = false
                    )`
                : undefined,
        ].filter(Boolean);

        // --- OrderBy construction ---
        const orderBy: any[] = [];

        // Curated catalogues use their supplied merchandising sequence by
        // default. Shopper-selected sort values deliberately take precedence
        // while the product-ID scope remains enforced above.
        if (
            curatedDefaultOrder?.length &&
            (!sortBy || sortBy === "recommended") &&
            !search
        ) {
            const cases = curatedDefaultOrder
                .map(
                    (id, index) =>
                        `WHEN products.id::text = '${id.replace(/'/g, "''")}' THEN ${index}`
                )
                .join(" ");
            orderBy.push(sql`CASE ${sql.raw(cases)} ELSE 999999 END ASC`);
        }

        if (prioritizedSubcategoryIds?.length && !search) {
            const cases = prioritizedSubcategoryIds
                .map(
                    (id, index) =>
                        `WHEN products.subcategory_id::text = '${id.replace(/'/g, "''")}' THEN ${index}`
                )
                .join(" ");
            orderBy.push(sql`CASE ${sql.raw(cases)} ELSE 999999 END ASC`);
        }

        // Keep currently tagged NEW products ahead of the older catalogue on
        // the New Arrivals landing page. June 2026 has a one-off 3-month tag;
        // all later products use the normal 2-month tag.
        if (prioritizeNewProducts) {
            orderBy.push(sql`
                CASE
                    WHEN ${products.createdAt} >= TIMESTAMP '2026-05-31 18:30:00'
                        AND ${products.createdAt} <= NOW()
                        AND NOW() < ${products.createdAt} + CASE
                            WHEN ${products.createdAt} < TIMESTAMP '2026-06-30 18:30:00'
                                THEN INTERVAL '3 months'
                            ELSE INTERVAL '2 months'
                        END
                    THEN 0
                    ELSE 1
                END ASC
            `);
        }

        // 🎯 Step -1: prioritize user's personalized products (highest priority)
        if (priorityProductIds && priorityProductIds.length > 0) {
            // Create a CASE statement that gives lower values to priority products
            // Products in the priority list get sorted by their position in the list
            orderBy.push(
                sql`CASE ${sql.raw(buildPriorityProductOrderCase(priorityProductIds))} ELSE 999999 END ASC`
            );
        }

        // 🌟 Step 0: prioritize best sellers
        if (prioritizeBestSellers || sortBy === "best-sellers") {
            orderBy.push(
                sql`CASE WHEN ${products.isBestSeller} = true THEN 0 ELSE 1 END ASC`,
                asc(products.bestSellerPosition)
            );
        }

        if (isUnder999) {
            orderBy.push(
                // Keep explicitly sequenced products first; unsequenced (0) go to the end.
                sql`CASE WHEN COALESCE(${products.under999Position}, 0) > 0 THEN 0 ELSE 1 END ASC`,
                asc(products.under999Position)
            );
        }

        // 🟦 Step 1: prioritize matched brand
        if (topBrandMatch) {
            orderBy.push(
                sql`CASE WHEN ${products.brandId} = ${topBrandMatch.id} THEN 0 ELSE 1 END ASC`
            );
        }

        // 🟩 Step 2: semantic relevance (using RAG or local vector order)
        const semanticProductIds =
            ragProductIds.length > 0 ? ragProductIds : vectorProductIds;
        if (isRagSearchActive && processedSearch && !sortBy) {
            const textMatch = getCatalogTextSearchPredicate(processedSearch);
            if (textMatch) orderBy.push(sql`CASE WHEN ${textMatch} THEN 0 ELSE 1 END ASC`);
        }
        if (
            shouldApplySearchRelevanceOrdering({
                isRagSearchActive,
                hasRagResults: semanticProductIds.length > 0,
                sortBy,
            })
        ) {
            // Preserve the candidate ordering returned by the semantic source.
            const cases = semanticProductIds.map(
                (id, index) => sql`WHEN ${id} THEN ${index}`
            );
            orderBy.push(sql`CASE ${products.id} ${sql.join(cases, sql` `)} ELSE 999999 END ASC`);
        }

        // 🟪 Step 2.5: Sort by discount percentage when discount filter is applied
        // Products with lower discount (e.g., 20%) appear first, then gradually increase
        if (
            minDiscount !== undefined &&
            minDiscount !== null &&
            minDiscount > 0
        ) {
            orderBy.push(
                sql`
                    COALESCE(
                        -- Calculate discount % from product-level pricing
                        CASE 
                            WHEN COALESCE(${products.compareAtPrice}, 0) > 0 
                                AND COALESCE(${products.price}, 0) > 0 
                                AND COALESCE(${products.compareAtPrice}, 0) > COALESCE(${products.price}, 0)
                            THEN (COALESCE(${products.compareAtPrice}, 0) - COALESCE(${products.price}, 0))::float 
                                / COALESCE(${products.compareAtPrice}, 1)::float * 100
                            ELSE NULL
                        END,
                        -- Or calculate from variant with highest discount
                        (
                            SELECT MAX(
                                (COALESCE(pv.compare_at_price, 0) - COALESCE(pv.price, 0))::float 
                                / COALESCE(pv.compare_at_price, 1)::float * 100
                            )
                            FROM product_variants pv
                            WHERE pv.product_id = ${products.id}
                            AND pv.is_deleted = false
                            AND COALESCE(pv.compare_at_price, 0) > COALESCE(pv.price, 0)
                        ),
                        0
                    ) ASC NULLS LAST
                `
            );
        }

        // 🟨 Step 3: user-selected sorting (price or createdAt)
        if (sortBy && sortOrder && sortBy !== "best-sellers") {
            orderBy.push(
                sortBy === "price"
                    ? sql`
            (
              SELECT COALESCE(
                MIN(NULLIF(pv.price, 0)),
                NULLIF(${products.price}, 0),
                0
              )
              FROM ${productVariants} pv
              WHERE pv.product_id = ${products.id}
              AND pv.is_deleted = false
            ) ${sortOrder === "asc" ? sql`ASC` : sql`DESC`} NULLS LAST
          `
                    : sortOrder === "asc"
                      ? asc(products[sortBy])
                      : desc(products[sortBy])
            );
        } else if (!sortBy || sortBy === "best-sellers") {
            orderBy.push(desc(products.createdAt));
        }

        if (curatedProductIds !== undefined) {
            orderBy.push(asc(products.id));
        }
        if (search) orderBy.push(asc(products.id));

        // --- Query the DB ---
        let whereClause = and(...filters);
        let searchFallback = false;
        let searchSimilarOnly = false;
        let searchCountRows: { count: number; textCount?: number }[] | undefined;
        if (!adminList && search?.trim()) {
            const textMatch = getCatalogTextSearchPredicate(processedSearch ?? search);
            searchCountRows = await db.select({
                count: count(),
                textCount: sql<number>`count(*) FILTER (WHERE ${textMatch ?? sql`false`})`,
            }).from(products).where(whereClause);
            searchSimilarOnly = isRagSearchActive && Number(searchCountRows[0]?.textCount ?? 0) === 0;
            const catalogFilters = filters.filter((filter) => filter !== searchQuery);
            const spacingMatch = searchSimilarOnly
                ? getCatalogSpacingSearchPredicate(search)
                : undefined;
            if (spacingMatch) {
                const spacingWhere = and(...catalogFilters, spacingMatch);
                const spacingCounts = await db.select({ count: count() })
                    .from(products).where(spacingWhere);
                if (Number(spacingCounts[0]?.count ?? 0) > 0) {
                    whereClause = spacingWhere;
                    searchCountRows = spacingCounts;
                    searchSimilarOnly = false;
                }
            }
            if (Number(searchCountRows[0]?.count ?? 0) === 0) {
                // Keep the shopper's filters when showing generic results.
                whereClause = and(...catalogFilters);
                searchFallback = true;
                searchSimilarOnly = false;
                searchCountRows = undefined;
            }
        }
        const productRows = adminList
            ? db.query.products.findMany({
                  with: {
                      brand: {
                          with: {
                              confidential: true,
                          },
                      },
                      variants: true,
                      category: true,
                      subcategory: true,
                      productType: true,
                      options: true,
                      journey: true,
                      values: true,
                      festiveSeasonProducts: {
                          columns: { position: true, isDeleted: true },
                      },
                  },
                  where: whereClause,
                  limit,
                  offset: (page - 1) * limit,
                  orderBy,
              })
            : db.query.products.findMany({
                  with: {
                      brand: {
                          with: {
                              confidential: true,
                          },
                      },
                      variants: true,
                      category: true,
                      subcategory: true,
                      productType: true,
                      options: true,
                      journey: true,
                      values: true,
                      returnExchangePolicy: true,
                      specifications: {
                          columns: { key: true, value: true },
                      },
                      festiveSeasonProducts: {
                          columns: { position: true, isDeleted: true },
                      },
                  },
                  where: whereClause,
                  limit,
                  offset: (page - 1) * limit,
                  orderBy,
              });

        const [data, totalRows] = await Promise.all([
            productRows,
            searchCountRows ?? db.select({ count: count() }).from(products).where(whereClause),
        ]);

        // --- Media mapping ---
        const mediaKeys = new Set<string>();
        if (!adminList) {
            for (const product of data) {
                product.media.forEach((m) =>
                    mediaKeys.add(`media:${m.id}:${product.brandId}`)
                );
                product.variants.forEach((v) => {
                    if (v.image)
                        mediaKeys.add(`media:${v.image}:${product.brandId}`);
                });
                if (product.sustainabilityCertificate)
                    mediaKeys.add(
                        `media:${product.sustainabilityCertificate}:${product.brandId}`
                    );
            }
        }

        const mediaMap = adminList
            ? new Map()
            : new Map(
                  (
                      await mediaCache.getByExactKeys(Array.from(mediaKeys))
                  ).data.map((i) => [i.id, i])
              );

        const enhancedData = data.map((product) => ({
            ...product,
            festivePosition:
                product.festiveSeasonProducts.find((entry) => !entry.isDeleted)
                    ?.position ?? null,
            media: product.media.map((m) => ({
                ...m,
                mediaItem: mediaMap.get(m.id),
            })),
            sustainabilityCertificate: product.sustainabilityCertificate
                ? mediaMap.get(product.sustainabilityCertificate)
                : null,
            variants: product.variants.map((v) => ({
                ...v,
                mediaItem: v.image ? (mediaMap.get(v.image) ?? null) : null,
            })),
            returnable:
                ("returnExchangePolicy" in product
                    ? product.returnExchangePolicy?.returnable
                    : undefined) ?? false,
            returnDescription:
                ("returnExchangePolicy" in product
                    ? product.returnExchangePolicy?.returnDescription
                    : undefined) ?? null,
            exchangeable:
                ("returnExchangePolicy" in product
                    ? product.returnExchangePolicy?.exchangeable
                    : undefined) ?? false,
            exchangeDescription:
                ("returnExchangePolicy" in product
                    ? product.returnExchangePolicy?.exchangeDescription
                    : undefined) ?? null,
            specifications:
                "specifications" in product
                    ? product.specifications.map((s) => ({
                          key: s.key,
                          value: s.value,
                      }))
                    : [],
        }));

        const parsed = adminList
            ? parseProductArraySafely(enhancedData)
            : withCatalogQcSnapshots(parseProductArraySafely(enhancedData));

        // Filter out products with no valid media (where media items don't have URLs)
        // This handles cases where media IDs exist but the actual media was deleted
        const filteredData = adminList
            ? parsed
            : filterProductsByResolvedMedia(parsed, shouldRequireMedia);

        const mediaPostFilterObservation =
            buildCatalogMediaPostFilterObservation({
                inputCount: parsed.length,
                outputCount: filteredData.length,
                hasSearch: Boolean(search),
            });
        if (mediaPostFilterObservation) {
            emitCatalogMediaPostFilterObservation(mediaPostFilterObservation);
        }

        return {
            data: filteredData,
            count: Number(totalRows?.[0]?.count ?? 0),
            searchFallback,
            searchSimilarOnly,
            topBrandMatch, // optional — can show in frontend
        };
    }

    async getAllCatalogueProducts({
        search,
        brandIds,
        minPrice,
        maxPrice,
        categoryId,
        subcategoryId,
        productTypeId,
        isActive,
        isAvailable,
        isPublished,
        verificationStatus,
        qcStatus,
        catalogIssue,
        sortBy = "createdAt",
        sortOrder = "desc",
        productImage,
        productVisiblity,
        isFeaturedWomen,
        isFeaturedMen,
        isStyleWithSubstanceWoMen,
        isStyleWithSubstanceMen,
        iskidsFetchSection,
        isHomeAndLivingSectionNewArrival,
        isHomeAndLivingSectionTopPicks,
        isBeautyNewArrival,
        isBeautyTopPicks,
        isHomeNewArrival,
        isAddedInEventProductPage,
    }: {
        search?: string;
        brandIds?: string[];
        minPrice?: number | null;
        maxPrice?: number | null;
        categoryId?: string;
        subcategoryId?: string;
        productTypeId?: string;
        isActive?: boolean;
        isAvailable?: boolean;
        isPublished?: boolean;
        verificationStatus?: Product["verificationStatus"];
        qcStatus?: Product["qcStatus"];
        catalogIssue?: CatalogIssueFilter;
        sortBy?: "price" | "createdAt";
        sortOrder?: "asc" | "desc";
        productImage?: Product["productImageFilter"];
        productVisiblity?: Product["productVisiblityFilter"];
        isFeaturedWomen?: Product["isFeaturedWomen"];
        isFeaturedMen?: Product["isFeaturedMen"];
        isStyleWithSubstanceWoMen?: Product["isStyleWithSubstanceWoMen"];
        isStyleWithSubstanceMen?: Product["isStyleWithSubstanceMen"];
        iskidsFetchSection?: Product["iskidsFetchSection"];
        isHomeAndLivingSectionNewArrival?: Product["isHomeAndLivingSectionNewArrival"];
        isHomeAndLivingSectionTopPicks?: Product["isHomeAndLivingSectionTopPicks"];
        isBeautyNewArrival?: Product["isBeautyNewArrival"];
        isBeautyTopPicks?: Product["isBeautyTopPicks"];
        isHomeNewArrival?: Product["isHomeNewArrival"];
        isAddedInEventProductPage?: Product["isAddedInEventProductPage"];
    }) {
        // Price conversions
        minPrice = !!minPrice
            ? minPrice < 0
                ? 0
                : convertPriceToPaise(minPrice)
            : null;
        maxPrice = !!maxPrice ? convertPriceToPaise(maxPrice) : null;

        let searchQuery;
        if (search?.length) {
            const searchEmbedding = await getEmbedding(search);
            const highRelevanceThreshold = 0.6;
            const lowRelevanceThreshold = 0.8;
            const highRelevanceQuery = sql`${products.embeddings} <=> ${JSON.stringify(searchEmbedding)}::vector < ${highRelevanceThreshold}`;
            const lowRelevanceQuery = sql`${products.embeddings} <=> ${JSON.stringify(searchEmbedding)}::vector BETWEEN ${highRelevanceThreshold} AND ${lowRelevanceThreshold}`;
            searchQuery = sql`(${highRelevanceQuery}) OR (${lowRelevanceQuery})`;
        }

        const filters = [
            // Always exclude deleted products (assuming you have deletedAt field)
            searchQuery,
            isActive === true &&
            isAvailable === true &&
            isPublished === true &&
            verificationStatus === "approved" &&
            productVisiblity === "public"
                ? publicProductBrandIsActiveFilter
                : undefined,
            !!brandIds?.length
                ? inArray(products.brandId, brandIds)
                : undefined,
            !!minPrice
                ? sql`(
                COALESCE(${products.price}, 0) >= ${minPrice} 
                OR EXISTS (
                    SELECT 1 FROM ${productVariants} pv
                    WHERE pv.product_id = ${products.id}
                    AND COALESCE(pv.price, 0) >= ${minPrice}
                    AND pv.is_deleted = false
                )
            )`
                : undefined,
            !!maxPrice
                ? sql`(
                (${products.price} IS NOT NULL AND ${products.price} <= ${maxPrice})
                OR EXISTS (
                    SELECT 1 FROM ${productVariants} pv
                    WHERE pv.product_id = ${products.id}
                    AND pv.price IS NOT NULL
                    AND pv.price <= ${maxPrice}
                    AND pv.is_deleted = false
                )
            )`
                : undefined,
            isActive !== undefined
                ? eq(products.isActive, isActive)
                : undefined,
            isAvailable !== undefined
                ? eq(products.isAvailable, isAvailable)
                : undefined,
            isPublished !== undefined
                ? eq(products.isPublished, isPublished)
                : undefined,
            categoryId ? eq(products.categoryId, categoryId) : undefined,
            subcategoryId
                ? eq(products.subcategoryId, subcategoryId)
                : undefined,
            productTypeId
                ? eq(products.productTypeId, productTypeId)
                : undefined,
            verificationStatus
                ? eq(products.verificationStatus, verificationStatus)
                : undefined,
            qcStatus ? eq(products.qcStatus, qcStatus) : undefined,
            getCatalogIssueFilterQuery(catalogIssue),
            productImage
                ? productImage === "with"
                    ? hasMedia(products, "media")
                    : productImage === "without"
                      ? noMedia(products, "media")
                      : undefined
                : undefined,
            productVisiblity
                ? productVisiblity === "public"
                    ? eq(products.isDeleted, false)
                    : productVisiblity === "private"
                      ? eq(products.isDeleted, true)
                      : undefined
                : undefined,
            isFeaturedWomen !== undefined
                ? eq(products.isFeaturedWomen, isFeaturedWomen)
                : undefined,
            isFeaturedMen !== undefined
                ? eq(products.isFeaturedMen, isFeaturedMen)
                : undefined,
            isStyleWithSubstanceWoMen !== undefined
                ? eq(
                      products.isStyleWithSubstanceWoMen,
                      isStyleWithSubstanceWoMen
                  )
                : undefined,
            isStyleWithSubstanceMen !== undefined
                ? eq(products.isStyleWithSubstanceMen, isStyleWithSubstanceMen)
                : undefined,
            iskidsFetchSection !== undefined
                ? eq(products.iskidsFetchSection, iskidsFetchSection)
                : undefined,
            isHomeAndLivingSectionNewArrival !== undefined
                ? eq(
                      products.isHomeAndLivingSectionNewArrival,
                      isHomeAndLivingSectionNewArrival
                  )
                : undefined,
            isHomeAndLivingSectionTopPicks !== undefined
                ? eq(
                      products.isHomeAndLivingSectionTopPicks,
                      isHomeAndLivingSectionTopPicks
                  )
                : undefined,
            isBeautyNewArrival !== undefined
                ? eq(products.isBeautyNewArrival, isBeautyNewArrival)
                : undefined,
            isBeautyTopPicks !== undefined
                ? eq(products.isBeautyTopPicks, isBeautyTopPicks)
                : undefined,
            isHomeNewArrival !== undefined
                ? eq(products.isHomeNewArrival, isHomeNewArrival)
                : undefined,
            isAddedInEventProductPage !== undefined
                ? eq(
                      products.isAddedInEventProductPage,
                      isAddedInEventProductPage
                  )
                : undefined,
        ].filter(Boolean);

        const orderBy = [];

        if (search?.length) {
            const searchEmbedding = await getEmbedding(search);
            const highRelevanceThreshold = 0.6;
            orderBy.push(
                sql`CASE 
                WHEN ${products.embeddings} <=> ${JSON.stringify(searchEmbedding)}::vector < ${highRelevanceThreshold} THEN 0 
                ELSE 1 
            END ASC`,
                sql`${products.embeddings} <=> ${JSON.stringify(searchEmbedding)}::vector ASC`
            );
        }

        if (sortBy && sortOrder) {
            orderBy.push(
                sortBy === "price"
                    ? sql`
                    (
                        SELECT COALESCE(
                            MIN(COALESCE(pv.price, ${products.price}, 0)),
                            COALESCE(${products.price}, 0)
                        )
                        FROM ${productVariants} pv
                        WHERE pv.product_id = ${products.id}
                        AND pv.is_deleted = false
                    ) ${sortOrder === "asc" ? sql`ASC` : sql`DESC`} NULLS LAST
                `
                    : sortOrder === "asc"
                      ? asc(products[sortBy])
                      : desc(products[sortBy])
            );
        }

        // Use the same query structure as getProducts, but without limit and offset
        const data = await db.query.products.findMany({
            with: {
                brand: true,
                variants: true,
                category: true,
                subcategory: true,
                productType: true,
                options: true,
                journey: true,
                values: true,
                returnExchangePolicy: true,
                specifications: {
                    columns: {
                        key: true,
                        value: true,
                    },
                },
            },
            where: and(...filters),
            // Remove limit and offset for getting all products
            orderBy,
        });

        // Media handling - same as getProducts
        const mediaKeys = new Set<string>();
        for (const product of data) {
            product.media.forEach((media) =>
                mediaKeys.add(`media:${media.id}:${product.brandId}`)
            );
            product.variants.forEach((variant) => {
                if (variant.image)
                    mediaKeys.add(`media:${variant.image}:${product.brandId}`);
            });
            if (product.sustainabilityCertificate)
                mediaKeys.add(
                    `media:${product.sustainabilityCertificate}:${product.brandId}`
                );
        }
        const mediaItems = await mediaCache.getByExactKeys(
            Array.from(mediaKeys)
        );
        const mediaMap = new Map(
            mediaItems.data.map((item) => [item.id, item])
        );

        const enhancedData = data.map((product) => ({
            ...product,
            media: product.media.map((media) => ({
                ...media,
                mediaItem: mediaMap.get(media.id),
            })),
            sustainabilityCertificate: product.sustainabilityCertificate
                ? mediaMap.get(product.sustainabilityCertificate)
                : null,
            variants: product.variants.map((variant) => ({
                ...variant,
                mediaItem: variant.image ? mediaMap.get(variant.image) : null,
            })),
            returnable: product.returnExchangePolicy?.returnable ?? false,
            returnDescription:
                product.returnExchangePolicy?.returnDescription ?? null,
            exchangeable: product.returnExchangePolicy?.exchangeable ?? false,
            exchangeDescription:
                product.returnExchangePolicy?.exchangeDescription ?? null,
            specifications: product.specifications.map((spec) => ({
                key: spec.key,
                value: spec.value,
            })),
        }));

        const parsed = withCatalogQcSnapshots(
            parseProductArraySafely(enhancedData)
        );
        return {
            data: parsed,
            total: parsed.length,
        };
    }
    async getProduct({
        productId,
        isDeleted,
        isAvailable,
        isPublished,
        isActive,
        verificationStatus,
    }: {
        productId: string;
        isDeleted?: boolean;
        isAvailable?: boolean;
        isPublished?: boolean;
        isActive?: boolean;
        verificationStatus?: Product["verificationStatus"];
    }) {
        const data = await db.query.products.findFirst({
            with: {
                brand: {
                    with: {
                        confidential: true,
                        packingRules: {
                            with: {
                                packingType: true,
                            },
                        },
                    },
                },
                variants: true,
                category: true,
                subcategory: true,
                productType: true,
                options: true,
                journey: true,
                values: true,
                returnExchangePolicy: true,
                specifications: {
                    columns: {
                        key: true,
                        value: true,
                    },
                },
            },
            where: and(
                eq(products.id, productId),
                isPublished === true && verificationStatus === "approved"
                    ? publicProductBrandIsActiveFilter
                    : undefined,
                isPublished === true && verificationStatus === "approved"
                    ? eq(products.isActive, true)
                    : undefined,
                isPublished === true && verificationStatus === "approved"
                    ? eq(products.isAvailable, true)
                    : undefined,
                isPublished === true && verificationStatus === "approved"
                    ? eq(products.isDeleted, false)
                    : undefined,
                isDeleted !== undefined
                    ? eq(products.isDeleted, isDeleted)
                    : undefined,
                isAvailable !== undefined
                    ? eq(products.isAvailable, isAvailable)
                    : undefined,
                isPublished !== undefined
                    ? eq(products.isPublished, isPublished)
                    : undefined,
                isActive !== undefined
                    ? eq(products.isActive, isActive)
                    : undefined,
                verificationStatus !== undefined
                    ? eq(products.verificationStatus, verificationStatus)
                    : undefined
            ),
        });
        if (!data) return null;
        const mediaKeys = new Set<string>();
        data.media.forEach((media) =>
            mediaKeys.add(`media:${media.id}:${data.brandId}`)
        );
        data.sizeChartMedia?.forEach((media) =>
            mediaKeys.add(`media:${media.id}:${data.brandId}`)
        );
        data.variants.forEach((variant) => {
            if (variant.image)
                mediaKeys.add(`media:${variant.image}:${data.brandId}`);
        });
        if (data.sustainabilityCertificate)
            mediaKeys.add(
                `media:${data.sustainabilityCertificate}:${data.brandId}`
            );

        const mediaItems = await mediaCache.getByExactKeys(
            Array.from(mediaKeys)
        );
        const mediaMap = new Map(
            mediaItems.data.map((item) => [item.id, item])
        );

        const enhancedData = {
            ...data,
            media: data.media.map((media) => ({
                ...media,
                mediaItem: mediaMap.get(media.id),
            })),
            sizeChartMedia: (data.sizeChartMedia ?? []).map((media) => ({
                ...media,
                mediaItem: mediaMap.get(media.id),
            })),
            sustainabilityCertificate: data.sustainabilityCertificate
                ? mediaMap.get(data.sustainabilityCertificate)
                : null,
            variants: data.variants.map((variant) => ({
                ...variant,
                mediaItem: variant.image ? mediaMap.get(variant.image) : null,
            })),
            returnable: data.returnExchangePolicy?.returnable ?? false,
            returnDescription:
                data.returnExchangePolicy?.returnDescription ?? null,
            exchangeable: data.returnExchangePolicy?.exchangeable ?? false,
            exchangeDescription:
                data.returnExchangePolicy?.exchangeDescription ?? null,
            specifications: data.specifications.map((spec) => ({
                key: spec.key,
                value: spec.value,
            })),
        };

        return withCatalogQcSnapshot(parseSingleProductSafely(enhancedData));
    }

    async getProductBySku({
        sku,
        brandId,
        isDeleted,
        isAvailable,
        isPublished,
        isActive,
        verificationStatus,
    }: {
        sku: string;
        brandId?: string;
        isDeleted?: boolean;
        isAvailable?: boolean;
        isPublished?: boolean;
        isActive?: boolean;
        verificationStatus?: Product["verificationStatus"];
    }) {
        const productData = await db.query.products.findFirst({
            with: {
                variants: true,
                brand: true,
            },
            where: and(
                eq(products.nativeSku, sku),
                brandId ? eq(products.brandId, brandId) : undefined,
                isDeleted !== undefined
                    ? eq(products.isDeleted, isDeleted)
                    : undefined,
                isAvailable !== undefined
                    ? eq(products.isAvailable, isAvailable)
                    : undefined,
                isPublished !== undefined
                    ? eq(products.isPublished, isPublished)
                    : undefined,
                isActive !== undefined
                    ? eq(products.isActive, isActive)
                    : undefined,
                verificationStatus !== undefined
                    ? eq(products.verificationStatus, verificationStatus)
                    : undefined
            ),
        });

        if (productData) {
            const image = productData.media[0]?.id
                ? await mediaCache.get(productData.media[0]?.id)
                : null;

            return {
                id: productData.id,
                title: productData.title,
                brand: productData.brand.name,
                variants: productData.variants.length,
                imageUrl: image?.url,
                price: productData.price || 0,
            };
        } else {
            const variantData = await db.query.productVariants.findFirst({
                with: {
                    product: {
                        with: {
                            brand: true,
                            variants: true,
                        },
                    },
                },
                where: and(
                    eq(productVariants.nativeSku, sku),
                    isDeleted !== undefined
                        ? eq(productVariants.isDeleted, isDeleted)
                        : undefined
                ),
            });

            if (!variantData) return null;
            if (
                brandId !== undefined &&
                variantData.product.brandId !== brandId
            )
                return null;
            if (
                isAvailable !== undefined &&
                variantData.product.isAvailable !== isAvailable
            )
                return null;
            if (
                isPublished !== undefined &&
                variantData.product.isPublished !== isPublished
            )
                return null;
            if (
                isActive !== undefined &&
                variantData.product.isActive !== isActive
            )
                return null;
            if (
                verificationStatus !== undefined &&
                variantData.product.verificationStatus !== verificationStatus
            )
                return null;

            const image = variantData.image
                ? await mediaCache.get(variantData.image)
                : null;

            return {
                id: variantData.productId,
                title: variantData.product.title,
                brand: variantData.product.brand.name,
                variants: variantData.product.variants.length,
                imageUrl: image?.url,
                price: variantData.price || 0,
            };
        }
    }

    async getProductBySlug({
        slug,
        isDeleted,
        isAvailable,
        isPublished,
        isActive,
        verificationStatus,
    }: {
        slug: string;
        isDeleted?: boolean;
        isAvailable?: boolean;
        isPublished?: boolean;
        isActive?: boolean;
        verificationStatus?: Product["verificationStatus"];
    }) {
        const data = await db.query.products.findFirst({
            with: {
                brand: true,
                variants: true,
                category: true,
                subcategory: true,
                productType: true,
                options: true,
                journey: true,
                values: true,
                returnExchangePolicy: true,
                specifications: {
                    columns: {
                        key: true,
                        value: true,
                    },
                },
            },
            where: and(
                eq(products.slug, slug),
                isPublished === true && verificationStatus === "approved"
                    ? publicProductBrandIsActiveFilter
                    : undefined,
                isPublished === true && verificationStatus === "approved"
                    ? eq(products.isActive, true)
                    : undefined,
                isPublished === true && verificationStatus === "approved"
                    ? eq(products.isAvailable, true)
                    : undefined,
                isPublished === true && verificationStatus === "approved"
                    ? eq(products.isDeleted, false)
                    : undefined,
                isDeleted !== undefined
                    ? eq(products.isDeleted, isDeleted)
                    : undefined,
                isAvailable !== undefined
                    ? eq(products.isAvailable, isAvailable)
                    : undefined,
                isPublished !== undefined
                    ? eq(products.isPublished, isPublished)
                    : undefined,
                isActive !== undefined
                    ? eq(products.isActive, isActive)
                    : undefined,
                verificationStatus !== undefined
                    ? eq(products.verificationStatus, verificationStatus)
                    : undefined
            ),
        });
        if (!data) return null;

        const mediaIds = new Set<string>();
        data.media.forEach((media) => mediaIds.add(media.id));
        data.sizeChartMedia?.forEach((media) => mediaIds.add(media.id));
        data.variants.forEach((variant) => {
            if (variant.image) mediaIds.add(variant.image);
        });
        if (data.sustainabilityCertificate)
            mediaIds.add(data.sustainabilityCertificate);

        const mediaItems = await mediaCache.getByIds(Array.from(mediaIds));
        const mediaMap = new Map(
            mediaItems.data.map((item) => [item.id, item])
        );

        const enhancedData = {
            ...data,
            media: data.media.map((media) => ({
                ...media,
                mediaItem: mediaMap.get(media.id),
            })),
            sizeChartMedia: (data.sizeChartMedia ?? []).map((media) => ({
                ...media,
                mediaItem: mediaMap.get(media.id),
            })),
            sustainabilityCertificate: data.sustainabilityCertificate
                ? mediaMap.get(data.sustainabilityCertificate)
                : null,
            variants: data.variants.map((variant) => ({
                ...variant,
                mediaItem: variant.image ? mediaMap.get(variant.image) : null,
            })),
            returnable: data.returnExchangePolicy?.returnable ?? false,
            returnDescription:
                data.returnExchangePolicy?.returnDescription ?? null,
            exchangeable: data.returnExchangePolicy?.exchangeable ?? false,
            exchangeDescription:
                data.returnExchangePolicy?.exchangeDescription ?? null,
            specifications: data.specifications.map((spec) => ({
                key: spec.key,
                value: spec.value,
            })),
        };

        return withCatalogQcSnapshot(parseSingleProductSafely(enhancedData));
    }

    async createProduct(
        values: CreateProduct & {
            slug: string;
        }
    ) {
        const data = await db.transaction(async (tx) => {
            let categoryName = "";
            let subcategoryName = "";
            let productTypeName = "";
            let brandName = "";

            if (values.categoryId) {
                const category = await categoryQueries.getCategory(
                    values.categoryId
                );
                categoryName = category?.name || "";
            }
            if (values.brandId) {
                const brand = await brandQueries.getBrand(values.brandId);
                brandName = brand?.name || "";
            }
            if (values.subcategoryId) {
                const subcategory = await subCategoryQueries.getSubCategory(
                    values.subcategoryId
                );
                subcategoryName = subcategory?.name || "";
            }
            if (values.productTypeId) {
                const productType = await productTypeQueries.getProductType(
                    values.productTypeId
                );
                productTypeName = productType?.name || "";
            }
            // Combine fields for embedding
            const specsText = (values.specifications ?? [])
                .map((spec) => `${spec.key}:${spec.value}`)
                .join(" ");

            const text = [
                values.title,
                values.description || "",
                values.sizeAndFit || "",
                values.metaTitle || "",
                values.metaDescription || "",
                values.materialAndCare || "",
                brandName,
                categoryName || "",
                subcategoryName,
                productTypeName,
                specsText,
            ]
                .filter(Boolean)
                .join(" ")
                .trim();

            let embeddings: number[] | null = null;
            let semanticSearchEmbeddings: number[] | null = null;
            let searchSuggestionEmbeddings: number[] | null = null;

            const suggestionText = [
                (values.metaKeywords || []).join(", "),
                categoryName || "",
                subcategoryName || "",
                productTypeName || "",
                brandName || "",
            ]
                .filter((p) => p.trim() !== "")
                .join(" ");

            if (suggestionText) {
                try {
                    const suggestionEmbeddingArray =
                        await getEmbedding(suggestionText);
                    if (
                        Array.isArray(suggestionEmbeddingArray) &&
                        suggestionEmbeddingArray.length === 384
                    ) {
                        searchSuggestionEmbeddings = suggestionEmbeddingArray;
                    }
                } catch (error) {
                    console.error(
                        "Error generating suggestion embedding:",
                        error
                    );
                }
            }

            if (text) {
                try {
                    const embeddingArray = await getEmbedding(text);
                    if (
                        !Array.isArray(embeddingArray) ||
                        embeddingArray.length !== 384
                    ) {
                        console.error(
                            `Invalid embedding for product with title ${values.title}. Response length: ${embeddingArray?.length}`
                        );
                    } else {
                        embeddings = embeddingArray;
                        console.log(
                            `Generated embedding for product ${values.title}: ${embeddings.length} dimensions`
                        );
                    }
                } catch (error) {
                    console.error(
                        `Error generating embedding for product with title ${values.title}:`,
                        error
                    );
                }

                try {
                    const embedding768Array = await getEmbedding768(text);
                    if (
                        Array.isArray(embedding768Array) &&
                        embedding768Array.length === 768
                    ) {
                        semanticSearchEmbeddings = embedding768Array;
                        console.log(
                            `Generated 768 embedding for product ${values.title}: ${semanticSearchEmbeddings.length} dimensions`
                        );
                    } else {
                        console.error(
                            `Invalid 768 embedding for product ${values.title}.`
                        );
                    }
                } catch (error) {
                    console.error(
                        `Error generating 768 embedding for product ${values.title}:`,
                        error
                    );
                }
            } else {
                console.warn(
                    `No text available for embedding generation for product with title ${values.title}`
                );
            }

            let newProduct: typeof products.$inferSelect | undefined;
            for (let suffix = 1; suffix <= PRODUCT_SLUG_MAX_SUFFIX; suffix++) {
                const inserted = await tx
                    .insert(products)
                    .values({
                        ...values,
                        slug: generateProductSlugCandidate(values.slug, suffix),
                        embeddings,
                        semanticSearchEmbeddings,
                        searchSuggestionEmbeddings,
                        inventoryLastSyncedAt: new Date(),
                        inventorySource: "manual",
                    })
                    .onConflictDoNothing({ target: products.slug })
                    .returning();

                if (inserted[0]) {
                    newProduct = inserted[0];
                    if (suffix > 1) {
                        console.info("Product slug collision resolved", {
                            suffix,
                        });
                    }
                    break;
                }
            }

            if (!newProduct) {
                console.error("Product slug allocation exhausted", {
                    maxSuffix: PRODUCT_SLUG_MAX_SUFFIX,
                });
                throw new Error(
                    `Unable to allocate a unique product slug for ${values.slug}`
                );
            }

            console.log("Inserted product:", newProduct);

            console.log("Return/Exchange Policy Fields:", {
                returnable: values.returnable,
                returnDescription: values.returnDescription,
                exchangeable: values.exchangeable,
                exchangeDescription: values.exchangeDescription,
            });

            const returnPolicyData = {
                productId: newProduct.id,
                returnable: values.returnable ?? false, // Default to false if undefined
                returnDescription: values.returnDescription ?? null, // Default to null if undefined
                exchangeable: values.exchangeable ?? false, // Default to false if undefined
                exchangeDescription: values.exchangeDescription ?? null, // Default to null if undefined
                createdAt: new Date(),
                updatedAt: new Date(),
            };

            await tx.insert(returnExchangePolicy).values(returnPolicyData);

            const specifications = values.specifications ?? [];
            if (specifications.length) {
                await tx.insert(productSpecifications).values(
                    specifications.map((spec) => ({
                        productId: newProduct.id,
                        key: spec.key,
                        value: spec.value,
                        createdAt: new Date(),
                        updatedAt: new Date(),
                    }))
                );
            }

            const [newOptions, newVariants] = await Promise.all([
                !!values.options.length
                    ? tx
                          .insert(productOptions)
                          .values(
                              values.options.map((option) => ({
                                  ...option,
                                  productId: newProduct.id,
                              }))
                          )
                          .returning()
                    : [],
                !!values.variants.length
                    ? tx
                          .insert(productVariants)
                          .values(
                              values.variants.map((variant) => ({
                                  ...variant,
                                  productId: newProduct.id,
                              }))
                          )
                          .returning()
                    : [],
            ]);

            return {
                ...newProduct,
                options: newOptions,
                variants: newVariants,
            };
        });

        await this.reconcileAvailabilityForProducts([data.id], "manual");
        const refreshedProduct = await this.refreshProductQc(data.id);

        return refreshedProduct ?? data;
    }

    async bulkCreateProducts(
        values: (CreateProduct & {
            slug: string;
            embeddings?: number[] | null;
            semanticSearchEmbeddings?: number[] | null;
            searchSuggestionEmbeddings?: number[] | null;
        })[]
    ) {
        const data = await db.transaction(async (tx) => {
            // const newProducts = await tx
            //     .insert(products)
            //     .values(values)
            //     .returning()
            //     .then((res) => res);
            const newProducts: (typeof products.$inferSelect)[] = [];
            const reservedSlugs = new Set<string>();

            for (const value of values) {
                let insertedProduct: typeof products.$inferSelect | undefined;
                for (
                    let suffix = 1;
                    suffix <= PRODUCT_SLUG_MAX_SUFFIX;
                    suffix++
                ) {
                    const candidate = generateProductSlugCandidate(
                        value.slug,
                        suffix
                    );
                    if (reservedSlugs.has(candidate)) continue;

                    const inserted = await tx
                        .insert(products)
                        .values({
                            ...value,
                            slug: candidate,
                            embeddings: value.embeddings,
                            semanticSearchEmbeddings:
                                value.semanticSearchEmbeddings,
                            searchSuggestionEmbeddings:
                                value.searchSuggestionEmbeddings,
                            inventoryLastSyncedAt: new Date(),
                            inventorySource: "manual",
                        })
                        .onConflictDoNothing({ target: products.slug })
                        .returning();

                    if (inserted[0]) {
                        insertedProduct = inserted[0];
                        reservedSlugs.add(candidate);
                        if (suffix > 1) {
                            console.info("Product slug collision resolved", {
                                suffix,
                            });
                        }
                        break;
                    }
                }

                if (!insertedProduct) {
                    console.error("Product slug allocation exhausted", {
                        maxSuffix: PRODUCT_SLUG_MAX_SUFFIX,
                    });
                    throw new Error(
                        `Unable to allocate a unique product slug for ${value.slug}`
                    );
                }
                newProducts.push(insertedProduct);
            }

            const productOptionsToInsert = values.flatMap((value, index) =>
                value.options.map((option) => ({
                    ...option,
                    productId: newProducts[index].id,
                }))
            );
            const productVariantsToInsert = values.flatMap((value, index) =>
                value.variants.map((variant) => ({
                    ...variant,
                    productId: newProducts[index].id,
                }))
            );

            const [newOptions, newVariants] = await Promise.all([
                !!productOptionsToInsert.length
                    ? tx
                          .insert(productOptions)
                          .values(productOptionsToInsert)
                          .returning()
                    : [],
                !!productVariantsToInsert.length
                    ? tx
                          .insert(productVariants)
                          .values(productVariantsToInsert)
                          .returning()
                    : [],
            ]);

            return newProducts.map((product) => ({
                ...product,
                options: newOptions.filter((o) => o.productId === product.id),
                variants: newVariants.filter((v) => v.productId === product.id),
            }));
        });

        return data;
    }

    // async updateProduct(productId: string, values: UpdateProduct) {
    //     const data = await db.transaction(async (tx) => {
    //         const updatedProduct = await tx
    //             .update(products)
    //             .set(values)
    //             .where(eq(products.id, productId))
    //             .returning()
    //             .then((res) => res[0]);
    //         // Step 2: Extract return/exchange policy fields
    //         const {
    //             returnable,
    //             returnDescription,
    //             exchangeable,
    //             exchangeDescription,
    //         } = values;

    //         // Step 3: Check for existing return/exchange policy by productId
    //         const existingPolicy = await tx
    //             .select({ id: returnExchangePolicy.id }) // Only fetch the id for efficiency
    //             .from(returnExchangePolicy)
    //             .where(eq(returnExchangePolicy.productId, productId))
    //             .limit(1)
    //             .then((res) => res[0]);

    //         if (existingPolicy) {
    //             // Update the existing policy using its id
    //             await tx
    //                 .update(returnExchangePolicy)
    //                 .set({
    //                     returnable: returnable ?? false,
    //                     returnDescription: returnDescription ?? null,
    //                     exchangeable: exchangeable ?? false,
    //                     exchangeDescription: exchangeDescription ?? null,
    //                     updatedAt: new Date(),
    //                 })
    //                 .where(eq(returnExchangePolicy.id, existingPolicy.id));
    //         } else {
    //             // Insert a new policy if none exists
    //             await tx.insert(returnExchangePolicy).values({
    //                 productId,
    //                 returnable: returnable ?? false,
    //                 returnDescription: returnDescription ?? null,
    //                 exchangeable: exchangeable ?? false,
    //                 exchangeDescription: exchangeDescription ?? null,
    //                 createdAt: new Date(),
    //                 updatedAt: new Date(),
    //             });
    //         }
    //         const [existingOptions, existingVariants] = await Promise.all([
    //             tx.query.productOptions.findMany({
    //                 where: eq(productOptions.productId, productId),
    //             }),
    //             tx.query.productVariants.findMany({
    //                 where: eq(productVariants.productId, productId),
    //             }),
    //         ]);
    //         // Step 3: Handle specifications (simplified: delete all, then insert new)
    //         await tx
    //             .delete(productSpecifications)
    //             .where(eq(productSpecifications.productId, productId));

    //         const specifications = values.specifications ?? [];
    //         if (specifications.length) {
    //             await tx.insert(productSpecifications).values(
    //                 specifications.map((spec) => ({
    //                     productId,
    //                     key: spec.key,
    //                     value: spec.value,
    //                     createdAt: new Date(),
    //                     updatedAt: new Date(),
    //                 }))
    //             );
    //         }
    //         const optionsToBeAdded = values.options.filter(
    //             (option) => !existingOptions.find((o) => o.id === option.id)
    //         );
    //         const optionsToBeUpdated = values.options.filter((option) => {
    //             const existing = existingOptions.find(
    //                 (o) => o.id === option.id
    //             );
    //             return (
    //                 existing &&
    //                 JSON.stringify(option) !== JSON.stringify(existing)
    //             );
    //         });
    //         const optionsToBeDeleted = existingOptions.filter(
    //             (option) => !values.options.find((o) => o.id === option.id)
    //         );

    //         const variantsToBeAdded = values.variants.filter(
    //             (variant) => !existingVariants.find((v) => v.id === variant.id)
    //         );
    //         const variantsToBeUpdated = values.variants.filter((variant) => {
    //             const existing = existingVariants.find(
    //                 (v) => v.id === variant.id
    //             );
    //             return (
    //                 existing &&
    //                 JSON.stringify(variant) !== JSON.stringify(existing)
    //             );
    //         });
    //         const variantsToBeDeleted = existingVariants.filter(
    //             (variant) => !values.variants.find((v) => v.id === variant.id)
    //         );

    //         await Promise.all([
    //             optionsToBeAdded.length &&
    //                 tx.insert(productOptions).values(optionsToBeAdded),
    //             variantsToBeAdded.length &&
    //                 tx
    //                     .insert(productVariants)
    //                     .values(variantsToBeAdded)
    //                     .returning(),
    //             ...optionsToBeUpdated.map((option) =>
    //                 tx
    //                     .update(productOptions)
    //                     .set(option)
    //                     .where(
    //                         and(
    //                             eq(productOptions.productId, productId),
    //                             eq(productOptions.id, option.id)
    //                         )
    //                     )
    //             ),
    //             ...variantsToBeUpdated.map((variant) =>
    //                 tx
    //                     .update(productVariants)
    //                     .set(variant)
    //                     .where(
    //                         and(
    //                             eq(productVariants.productId, productId),
    //                             eq(productVariants.id, variant.id)
    //                         )
    //                     )
    //             ),
    //         ]);

    //         await Promise.all([
    //             tx
    //                 .update(productOptions)
    //                 .set({
    //                     isDeleted: true,
    //                     deletedAt: new Date(),
    //                     updatedAt: new Date(),
    //                 })
    //                 .where(
    //                     and(
    //                         eq(productOptions.productId, productId),
    //                         inArray(
    //                             productOptions.id,
    //                             optionsToBeDeleted.map((o) => o.id)
    //                         )
    //                     )
    //                 ),
    //             tx
    //                 .update(productVariants)
    //                 .set({
    //                     isDeleted: true,
    //                     deletedAt: new Date(),
    //                     updatedAt: new Date(),
    //                 })
    //                 .where(
    //                     and(
    //                         eq(productVariants.productId, productId),
    //                         inArray(
    //                             productVariants.id,
    //                             variantsToBeDeleted.map((v) => v.id)
    //                         )
    //                     )
    //                 ),
    //         ]);

    //         const [updatedOptions, updatedVariants] = await Promise.all([
    //             tx.query.productOptions.findMany({
    //                 where: eq(productOptions.productId, productId),
    //             }),
    //             tx.query.productVariants.findMany({
    //                 where: eq(productVariants.productId, productId),
    //             }),
    //         ]);

    //         return {
    //             ...updatedProduct,
    //             options: updatedOptions,
    //             variants: updatedVariants,
    //         };
    //     });

    //     return data;
    // }

    async updateProduct(productId: string, values: UpdateProduct) {
        try {
            const data = await db.transaction(async (tx) => {
                try {
                    // Strict validation for media: ensure it's always an array
                    const validatedMedia =
                        Array.isArray(values.media) &&
                        values.media.every(
                            (item) =>
                                item &&
                                typeof item === "object" &&
                                "id" in item &&
                                "position" in item
                        )
                            ? values.media
                            : [];

                    // If media is empty or invalid, log a warning and use a default value
                    if (!values.media || values.media.length === 0) {
                        console.warn(
                            `Media field is empty or missing for product ${productId}. Using default empty array.`
                        );
                    }
                    let categoryName = "";
                    let subcategoryName = "";
                    let productTypeName = "";
                    let brandName = "";

                    if (values.categoryId) {
                        const category = await categoryQueries.getCategory(
                            values.categoryId
                        );
                        categoryName = category?.name || "";
                    }
                    if (values.subcategoryId) {
                        const subcategory =
                            await subCategoryQueries.getSubCategory(
                                values.subcategoryId
                            );
                        subcategoryName = subcategory?.name || "";
                    }
                    if (values.productTypeId) {
                        const productType =
                            await productTypeQueries.getProductType(
                                values.productTypeId
                            );
                        productTypeName = productType?.name || "";
                    }
                    if (values.brandId) {
                        const brand = await brandQueries.getBrand(
                            values.brandId
                        );
                        brandName = brand?.name || "";
                    }

                    // Combine fields for embedding
                    const specsText = (values.specifications ?? [])
                        .map((spec) => `${spec.key}:${spec.value}`)
                        .join(" ");

                    const text = [
                        values.title || "",
                        values.description || "",
                        values.sizeAndFit || "",
                        values.metaTitle || "",
                        values.metaDescription || "",
                        values.materialAndCare || "",
                        brandName,
                        categoryName,
                        subcategoryName,
                        productTypeName,
                        specsText,
                    ]
                        .filter(Boolean)
                        .join(" ")
                        .trim();

                    console.log("Text for embedding:", text);

                    let embeddings: number[] | null = null;
                    let semanticSearchEmbeddings: number[] | null = null;
                    let searchSuggestionEmbeddings: number[] | null = null;

                    const suggestionText = [
                        (values.metaKeywords || []).join(", "),
                        categoryName || "",
                        subcategoryName || "",
                        productTypeName || "",
                        brandName || "",
                    ]
                        .filter((p) => p.trim() !== "")
                        .join(" ");

                    if (suggestionText) {
                        try {
                            const suggestionEmbeddingArray =
                                await getEmbedding(suggestionText);
                            if (
                                Array.isArray(suggestionEmbeddingArray) &&
                                suggestionEmbeddingArray.length === 384
                            ) {
                                searchSuggestionEmbeddings =
                                    suggestionEmbeddingArray;
                            }
                        } catch (error) {
                            console.error(
                                "Error generating suggestion embedding:",
                                error
                            );
                        }
                    }

                    if (text) {
                        try {
                            const embeddingArray = await getEmbedding(text);
                            if (
                                !Array.isArray(embeddingArray) ||
                                embeddingArray.length !== 384
                            ) {
                                console.error(
                                    `Invalid embedding for product ${productId}. Response length: ${embeddingArray?.length}`
                                );
                            } else {
                                embeddings = embeddingArray;
                                console.log(
                                    `Generated embedding for product ${productId}: ${embeddings.length} dimensions`
                                );
                            }
                        } catch (error) {
                            console.error(
                                `Error generating embedding for product ${productId}:`,
                                error
                            );
                        }

                        try {
                            const embedding768Array =
                                await getEmbedding768(text);
                            if (
                                Array.isArray(embedding768Array) &&
                                embedding768Array.length === 768
                            ) {
                                semanticSearchEmbeddings = embedding768Array;
                                console.log(
                                    `Generated 768 embedding for product ${productId}: ${semanticSearchEmbeddings.length} dimensions`
                                );
                            } else {
                                console.error(
                                    `Invalid 768 embedding for product ${productId}.`
                                );
                            }
                        } catch (error) {
                            console.error(
                                `Error generating 768 embedding for product ${productId}:`,
                                error
                            );
                        }
                    } else {
                        console.warn(
                            `No text available for embedding generation for product ${productId}`
                        );
                    }

                    // Update product
                    let updatedProduct = await tx
                        .update(products)
                        .set({
                            ...values,
                            embeddings,
                            semanticSearchEmbeddings,
                            searchSuggestionEmbeddings,
                            media: validatedMedia, // Use validated media
                            inventoryLastSyncedAt: new Date(),
                            inventorySource: "manual",
                            updatedAt: new Date(),
                        })
                        .where(eq(products.id, productId))
                        .returning()
                        .then((res) => res[0]);

                    if (!updatedProduct) {
                        throw new Error(
                            `Product with ID ${productId} not found or failed to update`
                        );
                    }
                    // Post-update verification: Check if media was saved correctly
                    const maxRetries = 3;
                    let retryCount = 0;
                    while (retryCount < maxRetries) {
                        if (
                            JSON.stringify(updatedProduct.media) ===
                            JSON.stringify(validatedMedia)
                        ) {
                            break; // Media was saved correctly
                        }

                        console.warn(
                            `Media not saved correctly for product ${productId}. Retrying (${retryCount + 1}/${maxRetries})...`
                        );
                        updatedProduct = await tx
                            .update(products)
                            .set({
                                ...values,
                                media: validatedMedia,
                                inventoryLastSyncedAt: new Date(),
                                inventorySource: "manual",
                                updatedAt: new Date(),
                            })
                            .where(eq(products.id, productId))
                            .returning()
                            .then((res) => res[0]);

                        if (!updatedProduct) {
                            throw new Error(
                                `Product with ID ${productId} not found during retry`
                            );
                        }

                        retryCount++;
                    }

                    // Final check after retries
                    if (
                        JSON.stringify(updatedProduct.media) !==
                        JSON.stringify(validatedMedia)
                    ) {
                        throw new Error(
                            `Failed to save media for product ${productId} after ${maxRetries} retries`
                        );
                    }
                    // Handle return/exchange policy
                    const {
                        returnable,
                        returnDescription,
                        exchangeable,
                        exchangeDescription,
                    } = values;

                    const existingPolicy = await tx
                        .select({ id: returnExchangePolicy.id })
                        .from(returnExchangePolicy)
                        .where(eq(returnExchangePolicy.productId, productId))
                        .limit(1)
                        .then((res) => res[0]);

                    if (existingPolicy) {
                        await tx
                            .update(returnExchangePolicy)
                            .set({
                                returnable: returnable ?? false,
                                returnDescription: returnDescription ?? null,
                                exchangeable: exchangeable ?? false,
                                exchangeDescription:
                                    exchangeDescription ?? null,
                                updatedAt: new Date(),
                            })
                            .where(
                                eq(returnExchangePolicy.id, existingPolicy.id)
                            );
                    } else {
                        await tx.insert(returnExchangePolicy).values({
                            productId,
                            returnable: returnable ?? false,
                            returnDescription: returnDescription ?? null,
                            exchangeable: exchangeable ?? false,
                            exchangeDescription: exchangeDescription ?? null,
                            createdAt: new Date(),
                            updatedAt: new Date(),
                        });
                    }

                    // Fetch existing options and variants
                    const [existingOptions, existingVariants] =
                        await Promise.all([
                            tx.query.productOptions
                                .findMany({
                                    where: eq(
                                        productOptions.productId,
                                        productId
                                    ),
                                })
                                .catch((err) => {
                                    throw new Error(
                                        `Failed to fetch product options: ${err.message}`
                                    );
                                }),
                            tx.query.productVariants
                                .findMany({
                                    where: eq(
                                        productVariants.productId,
                                        productId
                                    ),
                                })
                                .catch((err) => {
                                    throw new Error(
                                        `Failed to fetch product variants: ${err.message}`
                                    );
                                }),
                        ]);

                    // Handle specifications
                    await tx
                        .delete(productSpecifications)
                        .where(eq(productSpecifications.productId, productId))
                        .catch((err) => {
                            throw new Error(
                                `Failed to delete product specifications: ${err.message}`
                            );
                        });

                    const specifications = values.specifications ?? [];
                    if (specifications.length) {
                        await tx
                            .insert(productSpecifications)
                            .values(
                                specifications.map((spec) => ({
                                    productId,
                                    key: spec.key,
                                    value: spec.value,
                                    createdAt: new Date(),
                                    updatedAt: new Date(),
                                }))
                            )
                            .catch((err) => {
                                throw new Error(
                                    `Failed to insert product specifications: ${err.message}`
                                );
                            });
                    }

                    // Handle options and variants
                    const optionsToBeAdded = values.options.filter(
                        (option) =>
                            !existingOptions.find((o) => o.id === option.id)
                    );
                    const optionsToBeUpdated = values.options.filter(
                        (option) => {
                            const existing = existingOptions.find(
                                (o) => o.id === option.id
                            );
                            return (
                                existing &&
                                JSON.stringify(option) !==
                                    JSON.stringify(existing)
                            );
                        }
                    );
                    const optionsToBeDeleted = existingOptions.filter(
                        (option) =>
                            !values.options.find((o) => o.id === option.id)
                    );

                    const variantsToBeAdded = values.variants.filter(
                        (variant) =>
                            !existingVariants.find((v) => v.id === variant.id)
                    );
                    const variantsToBeUpdated = values.variants.filter(
                        (variant) => {
                            const existing = existingVariants.find(
                                (v) => v.id === variant.id
                            );
                            return (
                                existing &&
                                JSON.stringify(variant) !==
                                    JSON.stringify(existing)
                            );
                        }
                    );
                    const variantsToBeDeleted = existingVariants.filter(
                        (variant) =>
                            !values.variants.find((v) => v.id === variant.id)
                    );

                    await Promise.all([
                        optionsToBeAdded.length &&
                            tx
                                .insert(productOptions)
                                .values(optionsToBeAdded)
                                .catch((err) => {
                                    throw new Error(
                                        `Failed to insert product options: ${err.message}`
                                    );
                                }),
                        variantsToBeAdded.length &&
                            tx
                                .insert(productVariants)
                                .values(variantsToBeAdded)
                                .returning()
                                .catch((err) => {
                                    throw new Error(
                                        `Failed to insert product variants: ${err.message}`
                                    );
                                }),
                        ...optionsToBeUpdated.map((option) =>
                            tx
                                .update(productOptions)
                                .set(option)
                                .where(
                                    and(
                                        eq(productOptions.productId, productId),
                                        eq(productOptions.id, option.id)
                                    )
                                )
                                .catch((err) => {
                                    throw new Error(
                                        `Failed to update product option ${option.id}: ${err.message}`
                                    );
                                })
                        ),
                        ...variantsToBeUpdated.map((variant) =>
                            tx
                                .update(productVariants)
                                .set(variant)
                                .where(
                                    and(
                                        eq(
                                            productVariants.productId,
                                            productId
                                        ),
                                        eq(productVariants.id, variant.id)
                                    )
                                )
                                .catch((err) => {
                                    throw new Error(
                                        `Failed to update product variant ${variant.id}: ${err.message}`
                                    );
                                })
                        ),
                    ]);
                    await Promise.all([
                        tx
                            .update(productOptions)
                            .set({
                                isDeleted: true,
                                deletedAt: new Date(),
                                updatedAt: new Date(),
                            })
                            .where(
                                and(
                                    eq(productOptions.productId, productId),
                                    inArray(
                                        productOptions.id,
                                        optionsToBeDeleted.map((o) => o.id)
                                    )
                                )
                            )
                            .catch((err) => {
                                throw new Error(
                                    `Failed to delete product options: ${err.message}`
                                );
                            }),
                        tx
                            .update(productVariants)
                            .set({
                                isDeleted: true,
                                deletedAt: new Date(),
                                updatedAt: new Date(),
                            })
                            .where(
                                and(
                                    eq(productVariants.productId, productId),
                                    inArray(
                                        productVariants.id,
                                        variantsToBeDeleted.map((v) => v.id)
                                    )
                                )
                            )
                            .catch((err) => {
                                throw new Error(
                                    `Failed to delete product variants: ${err.message}`
                                );
                            }),
                    ]);
                    const [updatedOptions, updatedVariants] = await Promise.all(
                        [
                            tx.query.productOptions
                                .findMany({
                                    where: eq(
                                        productOptions.productId,
                                        productId
                                    ),
                                })
                                .catch((err) => {
                                    throw new Error(
                                        `Failed to fetch updated product options: ${err.message}`
                                    );
                                }),
                            tx.query.productVariants
                                .findMany({
                                    where: eq(
                                        productVariants.productId,
                                        productId
                                    ),
                                })
                                .catch((err) => {
                                    throw new Error(
                                        `Failed to fetch updated product variants: ${err.message}`
                                    );
                                }),
                        ]
                    );

                    return {
                        ...updatedProduct,
                        options: updatedOptions,
                        variants: updatedVariants,
                    };
                } catch (error: any) {
                    // Log the error to the server console
                    console.error(
                        `Transaction error for product ${productId}:`,
                        error.message
                    );
                    throw new Error(`Transaction failed: ${error.message}`);
                }
            });

            await this.reconcileAvailabilityForProducts([productId], "manual");
            await this.refreshProductQc(productId);

            return data;
        } catch (error: any) {
            // Log the error to the server console
            console.error(
                `Failed to update product ${productId}:`,
                error.message
            );
            // Throw a clear error to be caught by the API handler
            throw new Error(`Unable to update product: ${error.message}`);
        }
    }

    async updateProductMedia(
        productId: string,
        media: UpdateProductMediaInput["media"]
    ) {
        const data = await db
            .update(products)
            .set({
                media,
                updatedAt: new Date(),
            })
            .where(eq(products.id, productId))
            .returning()
            .then((res) => res[0]);

        await this.refreshProductQc(productId);

        return data;
    }

    async updateProductAvailability(productId: string, isAvailable: boolean) {
        const data = await db
            .update(products)
            .set({
                isAvailable,
                inventoryLastSyncedAt: new Date(),
                inventorySource: "manual",
                updatedAt: new Date(),
            })
            .where(eq(products.id, productId))
            .returning()
            .then((res) => res[0]);

        await this.reconcileAvailabilityForProducts([productId], "manual");
        await this.refreshProductQc(productId);

        return data;
    }

    async updateProductPublishStatus(productId: string, isPublished: boolean) {
        const data = await db
            .update(products)
            .set({
                isPublished,
                publishedAt: isPublished ? new Date() : null,
                isDeleted: false,
                isActive: true,
                isAvailable: true,
                updatedAt: new Date(),
            })
            .where(eq(products.id, productId))
            .returning()
            .then((res) => res[0]);

        await this.reconcileAvailabilityForProducts([productId], "manual");
        await this.refreshProductQc(productId);

        return data;
    }

    async updateProductActivationStatus(productId: string, isActive: boolean) {
        const data = await db
            .update(products)
            .set({
                isActive,
                updatedAt: new Date(),
            })
            .where(eq(products.id, productId))
            .returning()
            .then((res) => res[0]);

        await this.refreshProductQc(productId);

        return data;
    }

    async updateBrandProductsActivationStatus(
        brandId: string,
        isActive: boolean
    ) {
        const data = await db
            .update(products)
            .set({
                isActive,
                updatedAt: new Date(),
            })
            .where(
                and(
                    eq(products.brandId, brandId),
                    eq(products.isDeleted, false),
                    eq(products.isActive, !isActive)
                )
            )
            .returning({ id: products.id });

        return data;
    }

    // async updateProductStock(
    //     data: {
    //         productId: string;
    //         variantId?: string;
    //         quantity: number;
    //     }[]
    // ) {
    //     const updatedData = await db.transaction(async (tx) => {
    //         const updated = await Promise.all(
    //             data.map(async (item) => {
    //                 if (item.variantId) {
    //                     const res = await tx
    //                         .update(productVariants)
    //                         .set({
    //                             quantity: item.quantity,
    //                             updatedAt: new Date(),
    //                         })
    //                         .where(
    //                             and(
    //                                 eq(
    //                                     productVariants.productId,
    //                                     item.productId
    //                                 ),
    //                                 eq(productVariants.id, item.variantId)
    //                             )
    //                         )
    //                         .returning();
    //                     return res[0];
    //                 }

    //                 const res = await tx
    //                     .update(products)
    //                     .set({
    //                         quantity: item.quantity,
    //                         updatedAt: new Date(),
    //                     })
    //                     .where(eq(products.id, item.productId))
    //                     .returning();
    //                 return res[0];
    //             })
    //         );

    //         return updated;
    //     });

    //     return updatedData;
    // }

    async updateProductStock(
        data: {
            productId: string;
            variantId?: string;
            quantity: number;
        }[]
    ) {
        try {
            const updatedData = await db.transaction(async (tx) => {
                const results = await Promise.all(
                    data.map(async (item) => {
                        try {
                            if (item.variantId) {
                                const [result] = await tx
                                    .update(productVariants)
                                    .set({
                                        quantity: sql`GREATEST(${productVariants.quantity} - ${item.quantity}, 0)`,
                                        updatedAt: new Date(),
                                    })
                                    .where(
                                        and(
                                            eq(
                                                productVariants.productId,
                                                item.productId
                                            ),
                                            eq(
                                                productVariants.id,
                                                item.variantId
                                            )
                                        )
                                    )
                                    .returning();
                                return { success: true, data: result };
                            } else {
                                const [result] = await tx
                                    .update(products)
                                    .set({
                                        quantity: sql`GREATEST(${products.quantity} - ${item.quantity}, 0)`,
                                        updatedAt: new Date(),
                                    })
                                    .where(eq(products.id, item.productId))
                                    .returning();
                                return { success: true, data: result };
                            }
                        } catch (error) {
                            return {
                                success: false,
                                productId: item.productId,
                                variantId: item.variantId,
                                error: "Update failed (silenced)",
                            };
                        }
                    })
                );
                return results;
            });

            const touchedProductIds = Array.from(
                new Set(data.map((item) => item.productId))
            );
            await this.reconcileAvailabilityForProducts(
                touchedProductIds,
                "order_adjustment"
            );
            await this.refreshManyProductQc(touchedProductIds);

            return {
                updated: updatedData.filter((x) => x.success),
                failed: updatedData.filter((x) => !x.success),
            };
        } catch (error) {
            return {
                updated: [],
                failed: data.map((item) => ({
                    productId: item.productId,
                    variantId: item.variantId,
                    error: "Transaction failed (silenced)",
                })),
            };
        }
    }

    async sendProductForReview(productId: string) {
        const data = await db
            .update(products)
            .set({
                verificationStatus: "pending",
                updatedAt: new Date(),
            })
            .where(eq(products.id, productId))
            .returning()
            .then((res) => res[0]);

        await this.refreshProductQc(productId);

        return data;
    }

    async approveProduct(productId: string) {
        const data = await db
            .update(products)
            .set({
                verificationStatus: "approved",
                lastReviewedAt: new Date(),
                updatedAt: new Date(),
            })
            .where(eq(products.id, productId))
            .returning()
            .then((res) => res[0]);

        await this.refreshProductQc(productId);

        return data;
    }

    async rejectProduct(productId: string, rejectionReason: string | null) {
        const data = await db
            .update(products)
            .set({
                verificationStatus: "rejected",
                rejectionReason,
                rejectedAt: new Date(),
                lastReviewedAt: new Date(),
                updatedAt: new Date(),
            })
            .where(eq(products.id, productId))
            .returning()
            .then((res) => res[0]);

        await this.refreshProductQc(productId);

        return data;
    }

    async softDeleteProduct(productId: string) {
        const data = await db
            .update(products)
            .set({
                isDeleted: true,
                isActive: false,
                isPublished: false,
                isAvailable: false,
                deletedAt: new Date(),
                updatedAt: new Date(),
            })
            .where(eq(products.id, productId))
            .returning()
            .then((res) => res[0]);

        return data;
    }

    async hardDeleteProduct(productId: string) {
        const [existingOrderItem, existingOrderIntent] = await Promise.all([
            db
                .select({ id: orderItems.id })
                .from(orderItems)
                .where(eq(orderItems.productId, productId))
                .limit(1)
                .then((res) => res[0]),
            db
                .select({ id: ordersIntent.id })
                .from(ordersIntent)
                .where(eq(ordersIntent.productId, productId))
                .limit(1)
                .then((res) => res[0]),
        ]);

        if (existingOrderItem || existingOrderIntent) {
            throw new Error(
                "Cannot hard delete a product with order history. Use soft delete instead."
            );
        }

        const data = await db
            .delete(products)
            .where(eq(products.id, productId))
            .returning()
            .then((res) => res[0]);

        return data;
    }

    async getProductJourney(id: string) {
        const data = await db.query.productsJourney.findFirst({
            where: eq(productsJourney.id, id),
        });

        return data;
    }

    async createProductJourney(values: CreateProductJourney) {
        const data = await db
            .insert(productsJourney)
            .values(values)
            .returning()
            .then((res) => res[0]);

        return data;
    }

    async updateProductJourney(id: string, values: UpdateProductJourney) {
        const data = await db
            .update(productsJourney)
            .set(values)
            .where(eq(productsJourney.id, id))
            .returning()
            .then((res) => res[0]);

        return data;
    }

    async createWomenPageFeaturedProduct(
        values: CreateWomenPageFeaturedProduct
    ) {
        const data = await db
            .insert(womenPageFeaturedProducts)
            .values({
                productId: values.productId,
                isDeleted: false,
                deletedAt: null,
            })
            .returning()
            .then((res) => res[0]);

        return data;
    }

    async removeWomenPageFeaturedProduct(productId: string) {
        const data = await db
            .update(womenPageFeaturedProducts)
            .set({ isDeleted: true, deletedAt: new Date() })
            .where(eq(womenPageFeaturedProducts.productId, productId))
            .returning()
            .then((res) => res[0]);

        return data;
    }

    async createMenPageFeaturedProduct(values: CreateMenPageFeaturedProduct) {
        const data = await db
            .insert(menPageFeaturedProducts)
            .values({
                productId: values.productId,
                isDeleted: false,
                deletedAt: null,
            })
            .returning()
            .then((res) => res[0]);

        return data;
    }

    async removeMenPageFeaturedProduct(productId: string) {
        const data = await db
            .update(menPageFeaturedProducts)
            .set({ isDeleted: true, deletedAt: new Date() })
            .where(eq(menPageFeaturedProducts.productId, productId))
            .returning()
            .then((res) => res[0]);

        return data;
    }

    async removeStyleWithSubstanceWomenProduct(productId: string) {
        const data = await db
            .update(menPageFeaturedProducts)
            .set({ isDeleted: true, deletedAt: new Date() })
            .where(eq(menPageFeaturedProducts.productId, productId))
            .returning()
            .then((res) => res[0]);

        return data;
    }
    async createKidsFeaturedProduct(values: CreateKidsFeaturedProduct) {
        const data = await db
            .insert(kidsFreshCollectionSection)
            .values({
                productId: values.productId,
                isDeleted: false,
                deletedAt: null,
            })
            .returning()
            .then((res) => res[0]);

        return data;
    }
    async removeKidsFeaturedProduct(productId: string) {
        const data = await db
            .update(kidsFreshCollectionSection)
            .set({ isDeleted: true, deletedAt: new Date() })
            .where(eq(kidsFreshCollectionSection.productId, productId))
            .returning()
            .then((res) => res[0]);

        return data;
    }

    async getProductValue(id: string) {
        const data = await db.query.productValues.findFirst({
            where: eq(productValues.id, id),
        });

        return data;
    }

    async createProductValue(values: CreateProductValue) {
        const data = await db
            .insert(productValues)
            .values(values)
            .returning()
            .then((res) => res[0]);

        return data;
    }

    async getWomenPageFeaturedProducts() {
        const data = await db.query.womenPageFeaturedProducts.findMany({
            where: eq(womenPageFeaturedProducts.isDeleted, false),
            orderBy: [asc(womenPageFeaturedProducts.position)],
            with: {
                product: {
                    with: {
                        brand: true,
                        variants: true,
                        returnExchangePolicy: true,
                        specifications: true,
                    },
                },
            },
        });

        const publicData = data.filter(isPublicSectionProductRow);
        const mediaIds = new Set<string>();
        for (const { product } of publicData) {
            product.media.forEach((media) => mediaIds.add(media.id));
            product.variants.forEach((variant) => {
                if (variant.image) mediaIds.add(variant.image);
            });
            if (product.sustainabilityCertificate)
                mediaIds.add(product.sustainabilityCertificate);
        }

        const mediaItems = await mediaCache.getByIds(Array.from(mediaIds));
        const mediaMap = new Map(
            mediaItems.data.map((item) => [item.id, item])
        );

        const enhancedData = publicData.map(({ product, ...rest }) => ({
            ...rest,
            product: {
                ...product,
                media: product.media.map((media) => ({
                    ...media,
                    mediaItem: mediaMap.get(media.id),
                    url: mediaMap.get(media.id)?.url ?? null,
                })),
                sustainabilityCertificate: product.sustainabilityCertificate
                    ? mediaMap.get(product.sustainabilityCertificate)
                    : null,
                variants: product.variants.map((variant) => ({
                    ...variant,
                    mediaItem: variant.image
                        ? mediaMap.get(variant.image)
                        : null,
                    url: variant.image
                        ? (mediaMap.get(variant.image)?.url ?? null)
                        : null,
                })),
                returnable: product.returnExchangePolicy?.returnable ?? false,
                returnDescription:
                    product.returnExchangePolicy?.returnDescription ?? null,
                exchangeable:
                    product.returnExchangePolicy?.exchangeable ?? false,
                exchangeDescription:
                    product.returnExchangePolicy?.exchangeDescription ?? null,
                specifications: product.specifications.map((spec) => ({
                    key: spec.key,
                    value: spec.value,
                })),
            },
        }));

        return enhancedData;
    }

    async getMenPageFeaturedProducts() {
        const data = await db.query.menPageFeaturedProducts.findMany({
            where: eq(menPageFeaturedProducts.isDeleted, false),
            orderBy: [asc(menPageFeaturedProducts.position)],
            with: {
                product: {
                    with: {
                        brand: true,
                        variants: true,
                        returnExchangePolicy: true,
                        specifications: true,
                    },
                },
            },
        });

        const publicData = data.filter(isPublicSectionProductRow);
        const mediaIds = new Set<string>();
        for (const { product } of publicData) {
            product.media.forEach((media) => mediaIds.add(media.id));
            product.variants.forEach((variant) => {
                if (variant.image) mediaIds.add(variant.image);
            });
            if (product.sustainabilityCertificate)
                mediaIds.add(product.sustainabilityCertificate);
        }

        const mediaItems = await mediaCache.getByIds(Array.from(mediaIds));
        const mediaMap = new Map(
            mediaItems.data.map((item) => [item.id, item])
        );

        const enhancedData = publicData.map(({ product, ...rest }) => ({
            ...rest,
            product: {
                ...product,
                media: product.media.map((media) => ({
                    ...media,
                    mediaItem: mediaMap.get(media.id),
                    url: mediaMap.get(media.id)?.url ?? null,
                })),
                sustainabilityCertificate: product.sustainabilityCertificate
                    ? mediaMap.get(product.sustainabilityCertificate)
                    : null,
                variants: product.variants.map((variant) => ({
                    ...variant,
                    mediaItem: variant.image
                        ? mediaMap.get(variant.image)
                        : null,
                    url: variant.image
                        ? (mediaMap.get(variant.image)?.url ?? null)
                        : null,
                })),
                returnable: product.returnExchangePolicy?.returnable ?? false,
                returnDescription:
                    product.returnExchangePolicy?.returnDescription ?? null,
                exchangeable:
                    product.returnExchangePolicy?.exchangeable ?? false,
                exchangeDescription:
                    product.returnExchangePolicy?.exchangeDescription ?? null,
                specifications: product.specifications.map((spec) => ({
                    key: spec.key,
                    value: spec.value,
                })),
            },
        }));

        return enhancedData;
    }

    async getKidsPageFeaturedProducts() {
        const data = await db.query.kidsFreshCollectionSection.findMany({
            where: eq(kidsFreshCollectionSection.isDeleted, false),
            orderBy: [asc(kidsFreshCollectionSection.position)],
            with: {
                product: {
                    with: {
                        brand: true,
                        variants: true,
                        returnExchangePolicy: true,
                        specifications: true,
                    },
                },
            },
        });

        const publicData = data.filter(isPublicSectionProductRow);
        const mediaIds = new Set<string>();
        for (const { product } of publicData) {
            product.media.forEach((media) => mediaIds.add(media.id));
            product.variants.forEach((variant) => {
                if (variant.image) mediaIds.add(variant.image);
            });
            if (product.sustainabilityCertificate)
                mediaIds.add(product.sustainabilityCertificate);
        }

        const mediaItems = await mediaCache.getByIds(Array.from(mediaIds));
        const mediaMap = new Map(
            mediaItems.data.map((item) => [item.id, item])
        );

        const enhancedData = publicData.map(({ product, ...rest }) => ({
            ...rest,
            product: {
                ...product,
                media: product.media.map((media) => ({
                    ...media,
                    mediaItem: mediaMap.get(media.id),
                    url: mediaMap.get(media.id)?.url ?? null,
                })),
                sustainabilityCertificate: product.sustainabilityCertificate
                    ? mediaMap.get(product.sustainabilityCertificate)
                    : null,
                variants: product.variants.map((variant) => ({
                    ...variant,
                    mediaItem: variant.image
                        ? mediaMap.get(variant.image)
                        : null,
                    url: variant.image
                        ? (mediaMap.get(variant.image)?.url ?? null)
                        : null,
                })),
                returnable: product.returnExchangePolicy?.returnable ?? false,
                returnDescription:
                    product.returnExchangePolicy?.returnDescription ?? null,
                exchangeable:
                    product.returnExchangePolicy?.exchangeable ?? false,
                exchangeDescription:
                    product.returnExchangePolicy?.exchangeDescription ?? null,
                specifications: product.specifications.map((spec) => ({
                    key: spec.key,
                    value: spec.value,
                })),
            },
        }));

        return enhancedData;
    }

    async getHomePageFeaturedProducts() {
        const data = await db.query.homeNewArrivals.findMany({
            where: eq(homeNewArrivals.isDeleted, false),
            orderBy: [asc(homeNewArrivals.position)],
            with: {
                product: {
                    with: {
                        brand: true,
                        variants: true,
                        options: true,
                        returnExchangePolicy: true,
                        specifications: true,
                    },
                },
            },
        });

        const publicData = data.filter(isPublicSectionProductRow);
        const mediaIds = new Set<string>();
        for (const { product } of publicData) {
            product.media.forEach((media) => mediaIds.add(media.id));
            product.variants.forEach((variant) => {
                if (variant.image) mediaIds.add(variant.image);
            });
            if (product.sustainabilityCertificate)
                mediaIds.add(product.sustainabilityCertificate);
        }

        const mediaItems = await mediaCache.getByIds(Array.from(mediaIds));
        const mediaMap = new Map(
            mediaItems.data.map((item) => [item.id, item])
        );

        const enhancedData = publicData.map(({ product, ...rest }) => ({
            ...rest,
            product: {
                ...product,
                media: product.media.map((media) => ({
                    ...media,
                    mediaItem: mediaMap.get(media.id),
                    url: mediaMap.get(media.id)?.url ?? null,
                })),
                sustainabilityCertificate: product.sustainabilityCertificate
                    ? mediaMap.get(product.sustainabilityCertificate)
                    : null,
                variants: product.variants.map((variant) => ({
                    ...variant,
                    mediaItem: variant.image
                        ? mediaMap.get(variant.image)
                        : null,
                    url: variant.image
                        ? (mediaMap.get(variant.image)?.url ?? null)
                        : null,
                })),
                returnable: product.returnExchangePolicy?.returnable ?? false,
                returnDescription:
                    product.returnExchangePolicy?.returnDescription ?? null,
                exchangeable:
                    product.returnExchangePolicy?.exchangeable ?? false,
                exchangeDescription:
                    product.returnExchangePolicy?.exchangeDescription ?? null,
                specifications: product.specifications.map((spec) => ({
                    key: spec.key,
                    value: spec.value,
                })),
            },
        }));

        return enhancedData;
    }

    async getHomeProductsUnder999(limit: number = 18) {
        const { data } = await this.getProducts({
            limit,
            page: 1,
            isActive: true,
            isAvailable: true,
            isPublished: true,
            isDeleted: false,
            verificationStatus: "approved",
            isUnder999: true,
            requireMedia: true,
            sortBy: "createdAt",
            sortOrder: "desc",
        });

        return data;
    }

    async getHomeHeroProducts() {
        const data = await db.query.homeProductSection.findMany({
            where: eq(homeProductSection.isDeleted, false),
            orderBy: [asc(homeProductSection.position)],
            with: {
                product: {
                    with: {
                        brand: true,
                        variants: true,
                        options: true,
                        productType: true,
                        returnExchangePolicy: true,
                        specifications: true,
                    },
                },
            },
        });

        const publicData = data.filter(isPublicSectionProductRow);
        const mediaIds = new Set<string>();
        for (const { product } of publicData) {
            product.media.forEach((media) => mediaIds.add(media.id));
            product.variants.forEach((variant) => {
                if (variant.image) mediaIds.add(variant.image);
            });
            if (product.sustainabilityCertificate)
                mediaIds.add(product.sustainabilityCertificate);
        }

        const mediaItems = await mediaCache.getByIds(Array.from(mediaIds));
        const mediaMap = new Map(
            mediaItems.data.map((item) => [item.id, item])
        );

        const enhancedData = publicData.map(({ product, ...rest }) => ({
            ...rest,
            product: {
                ...product,
                media: product.media.map((media) => ({
                    ...media,
                    mediaItem: mediaMap.get(media.id),
                    url: mediaMap.get(media.id)?.url ?? null,
                })),
                sustainabilityCertificate: product.sustainabilityCertificate
                    ? mediaMap.get(product.sustainabilityCertificate)
                    : null,
                variants: product.variants.map((variant) => ({
                    ...variant,
                    mediaItem: variant.image
                        ? mediaMap.get(variant.image)
                        : null,
                    url: variant.image
                        ? (mediaMap.get(variant.image)?.url ?? null)
                        : null,
                })),
                returnable: product.returnExchangePolicy?.returnable ?? false,
                returnDescription:
                    product.returnExchangePolicy?.returnDescription ?? null,
                exchangeable:
                    product.returnExchangePolicy?.exchangeable ?? false,
                exchangeDescription:
                    product.returnExchangePolicy?.exchangeDescription ?? null,
                specifications: product.specifications.map((spec) => ({
                    key: spec.key,
                    value: spec.value,
                })),
            },
        }));

        return enhancedData;
    }

    async getHomeLoveTheseProducts() {
        const data = await db.query.homeProductLoveTheseSection.findMany({
            where: eq(homeProductLoveTheseSection.isDeleted, false),
            orderBy: [asc(homeProductLoveTheseSection.position)],
            with: {
                product: {
                    with: {
                        brand: true,
                        variants: true,
                        returnExchangePolicy: true,
                        specifications: true,
                    },
                },
            },
        });

        const publicData = data.filter(isPublicSectionProductRow);
        const mediaIds = new Set<string>();
        for (const { product } of publicData) {
            product.media.forEach((media) => mediaIds.add(media.id));
            product.variants.forEach((variant) => {
                if (variant.image) mediaIds.add(variant.image);
            });
            if (product.sustainabilityCertificate)
                mediaIds.add(product.sustainabilityCertificate);
        }

        const mediaItems = await mediaCache.getByIds(Array.from(mediaIds));
        const mediaMap = new Map(
            mediaItems.data.map((item) => [item.id, item])
        );

        const enhancedData = publicData.map(({ product, ...rest }) => ({
            ...rest,
            product: {
                ...product,
                media: product.media.map((media) => ({
                    ...media,
                    mediaItem: mediaMap.get(media.id),
                    url: mediaMap.get(media.id)?.url ?? null,
                })),
                sustainabilityCertificate: product.sustainabilityCertificate
                    ? mediaMap.get(product.sustainabilityCertificate)
                    : null,
                variants: product.variants.map((variant) => ({
                    ...variant,
                    mediaItem: variant.image
                        ? mediaMap.get(variant.image)
                        : null,
                    url: variant.image
                        ? (mediaMap.get(variant.image)?.url ?? null)
                        : null,
                })),
                returnable: product.returnExchangePolicy?.returnable ?? false,
                returnDescription:
                    product.returnExchangePolicy?.returnDescription ?? null,
                exchangeable:
                    product.returnExchangePolicy?.exchangeable ?? false,
                exchangeDescription:
                    product.returnExchangePolicy?.exchangeDescription ?? null,
                specifications: product.specifications.map((spec) => ({
                    key: spec.key,
                    value: spec.value,
                })),
            },
        }));

        return enhancedData;
    }

    async getHomePageProducts() {
        const data = await db.query.homeProductPageList.findMany({
            where: eq(homeProductPageList.isDeleted, false),
            orderBy: [asc(homeProductPageList.position)],
            with: {
                product: {
                    with: {
                        brand: true,
                        variants: true,
                        returnExchangePolicy: true,
                        specifications: true,
                    },
                },
            },
        });

        const publicData = data.filter(isPublicSectionProductRow);
        const mediaIds = new Set<string>();
        for (const { product } of publicData) {
            product.media.forEach((media) => mediaIds.add(media.id));
            product.variants.forEach((variant) => {
                if (variant.image) mediaIds.add(variant.image);
            });
            if (product.sustainabilityCertificate)
                mediaIds.add(product.sustainabilityCertificate);
        }

        const mediaItems = await mediaCache.getByIds(Array.from(mediaIds));
        const mediaMap = new Map(
            mediaItems.data.map((item) => [item.id, item])
        );

        const enhancedData = publicData.map(({ product, ...rest }) => ({
            ...rest,
            product: {
                ...product,
                media: product.media.map((media) => ({
                    ...media,
                    mediaItem: mediaMap.get(media.id),
                    url: mediaMap.get(media.id)?.url ?? null,
                })),
                sustainabilityCertificate: product.sustainabilityCertificate
                    ? mediaMap.get(product.sustainabilityCertificate)
                    : null,
                variants: product.variants.map((variant) => ({
                    ...variant,
                    mediaItem: variant.image
                        ? mediaMap.get(variant.image)
                        : null,
                    url: variant.image
                        ? (mediaMap.get(variant.image)?.url ?? null)
                        : null,
                })),
                returnable: product.returnExchangePolicy?.returnable ?? false,
                returnDescription:
                    product.returnExchangePolicy?.returnDescription ?? null,
                exchangeable:
                    product.returnExchangePolicy?.exchangeable ?? false,
                exchangeDescription:
                    product.returnExchangePolicy?.exchangeDescription ?? null,
                specifications: product.specifications.map((spec) => ({
                    key: spec.key,
                    value: spec.value,
                })),
            },
        }));

        return enhancedData;
    }

    async getHomeYouMayAlsoLikeProducts() {
        const data = await db.query.homeProductMayAlsoLikeThese.findMany({
            where: eq(homeProductMayAlsoLikeThese.isDeleted, false),
            orderBy: [asc(homeProductMayAlsoLikeThese.position)],
            with: {
                product: {
                    with: {
                        brand: true,
                        variants: true,
                        returnExchangePolicy: true,
                        specifications: true,
                    },
                },
            },
        });

        const publicData = data.filter(isPublicSectionProductRow);
        const mediaIds = new Set<string>();
        for (const { product } of publicData) {
            product.media.forEach((media) => mediaIds.add(media.id));
            product.variants.forEach((variant) => {
                if (variant.image) mediaIds.add(variant.image);
            });
            if (product.sustainabilityCertificate)
                mediaIds.add(product.sustainabilityCertificate);
        }

        const mediaItems = await mediaCache.getByIds(Array.from(mediaIds));
        const mediaMap = new Map(
            mediaItems.data.map((item) => [item.id, item])
        );

        const enhancedData = publicData.map(({ product, ...rest }) => ({
            ...rest,
            product: {
                ...product,
                media: product.media.map((media) => ({
                    ...media,
                    mediaItem: mediaMap.get(media.id),
                    url: mediaMap.get(media.id)?.url ?? null,
                })),
                sustainabilityCertificate: product.sustainabilityCertificate
                    ? mediaMap.get(product.sustainabilityCertificate)
                    : null,
                variants: product.variants.map((variant) => ({
                    ...variant,
                    mediaItem: variant.image
                        ? mediaMap.get(variant.image)
                        : null,
                    url: variant.image
                        ? (mediaMap.get(variant.image)?.url ?? null)
                        : null,
                })),
                returnable: product.returnExchangePolicy?.returnable ?? false,
                returnDescription:
                    product.returnExchangePolicy?.returnDescription ?? null,
                exchangeable:
                    product.returnExchangePolicy?.exchangeable ?? false,
                exchangeDescription:
                    product.returnExchangePolicy?.exchangeDescription ?? null,
                specifications: product.specifications.map((spec) => ({
                    key: spec.key,
                    value: spec.value,
                })),
            },
        }));

        return enhancedData;
    }

    async getHomeAndLivingTopPicks() {
        const data = await db.query.homeandlivingTopPicks.findMany({
            where: eq(homeandlivingTopPicks.isDeleted, false),
            orderBy: [asc(homeandlivingTopPicks.position)],
            with: {
                product: {
                    with: {
                        brand: true,
                        variants: true,
                        returnExchangePolicy: true,
                        specifications: true,
                    },
                },
            },
        });

        const publicData = data.filter(isPublicSectionProductRow);
        const mediaIds = new Set<string>();
        for (const { product } of publicData) {
            product.media.forEach((media) => mediaIds.add(media.id));
            product.variants.forEach((variant) => {
                if (variant.image) mediaIds.add(variant.image);
            });
            if (product.sustainabilityCertificate)
                mediaIds.add(product.sustainabilityCertificate);
        }

        const mediaItems = await mediaCache.getByIds(Array.from(mediaIds));
        const mediaMap = new Map(
            mediaItems.data.map((item) => [item.id, item])
        );

        const enhancedData = publicData.map(({ product, ...rest }) => ({
            ...rest,
            product: {
                ...product,
                media: product.media.map((media) => ({
                    ...media,
                    mediaItem: mediaMap.get(media.id),
                    url: mediaMap.get(media.id)?.url ?? null,
                })),
                sustainabilityCertificate: product.sustainabilityCertificate
                    ? mediaMap.get(product.sustainabilityCertificate)
                    : null,
                variants: product.variants.map((variant) => ({
                    ...variant,
                    mediaItem: variant.image
                        ? mediaMap.get(variant.image)
                        : null,
                    url: variant.image
                        ? (mediaMap.get(variant.image)?.url ?? null)
                        : null,
                })),
                returnable: product.returnExchangePolicy?.returnable ?? false,
                returnDescription:
                    product.returnExchangePolicy?.returnDescription ?? null,
                exchangeable:
                    product.returnExchangePolicy?.exchangeable ?? false,
                exchangeDescription:
                    product.returnExchangePolicy?.exchangeDescription ?? null,
                specifications: product.specifications.map((spec) => ({
                    key: spec.key,
                    value: spec.value,
                })),
            },
        }));

        return enhancedData;
    }

    async getHomeAndLivingNewArrivals() {
        const data = await db.query.homeandlivingNewArrival.findMany({
            where: eq(homeandlivingNewArrival.isDeleted, false),
            orderBy: [asc(homeandlivingNewArrival.position)],
            with: {
                product: {
                    with: {
                        brand: true,
                        variants: true,
                        returnExchangePolicy: true,
                        specifications: true,
                    },
                },
            },
        });

        const publicData = data.filter(isPublicSectionProductRow);
        const mediaIds = new Set<string>();
        for (const { product } of publicData) {
            product.media.forEach((media) => mediaIds.add(media.id));
            product.variants.forEach((variant) => {
                if (variant.image) mediaIds.add(variant.image);
            });
            if (product.sustainabilityCertificate)
                mediaIds.add(product.sustainabilityCertificate);
        }

        const mediaItems = await mediaCache.getByIds(Array.from(mediaIds));
        const mediaMap = new Map(
            mediaItems.data.map((item) => [item.id, item])
        );

        const enhancedData = publicData.map(({ product, ...rest }) => ({
            ...rest,
            product: {
                ...product,
                media: product.media.map((media) => ({
                    ...media,
                    mediaItem: mediaMap.get(media.id),
                    url: mediaMap.get(media.id)?.url ?? null,
                })),
                sustainabilityCertificate: product.sustainabilityCertificate
                    ? mediaMap.get(product.sustainabilityCertificate)
                    : null,
                variants: product.variants.map((variant) => ({
                    ...variant,
                    mediaItem: variant.image
                        ? mediaMap.get(variant.image)
                        : null,
                    url: variant.image
                        ? (mediaMap.get(variant.image)?.url ?? null)
                        : null,
                })),
                returnable: product.returnExchangePolicy?.returnable ?? false,
                returnDescription:
                    product.returnExchangePolicy?.returnDescription ?? null,
                exchangeable:
                    product.returnExchangePolicy?.exchangeable ?? false,
                exchangeDescription:
                    product.returnExchangePolicy?.exchangeDescription ?? null,
                specifications: product.specifications.map((spec) => ({
                    key: spec.key,
                    value: spec.value,
                })),
            },
        }));

        return enhancedData;
    }

    async getBeautyNewArrivals() {
        const data = await db.query.beautyNewArrivals.findMany({
            where: eq(beautyNewArrivals.isDeleted, false),
            orderBy: [asc(beautyNewArrivals.position)],
            with: {
                product: {
                    with: {
                        brand: true,
                        variants: true,
                        returnExchangePolicy: true,
                        specifications: true,
                    },
                },
            },
        });

        const publicData = data.filter(isPublicSectionProductRow);
        const mediaIds = new Set<string>();
        for (const { product } of publicData) {
            product.media.forEach((media) => mediaIds.add(media.id));
            product.variants.forEach((variant) => {
                if (variant.image) mediaIds.add(variant.image);
            });
            if (product.sustainabilityCertificate)
                mediaIds.add(product.sustainabilityCertificate);
        }

        const mediaItems = await mediaCache.getByIds(Array.from(mediaIds));
        const mediaMap = new Map(
            mediaItems.data.map((item) => [item.id, item])
        );

        const enhancedData = publicData.map(({ product, ...rest }) => ({
            ...rest,
            product: {
                ...product,
                media: product.media.map((media) => ({
                    ...media,
                    mediaItem: mediaMap.get(media.id),
                    url: mediaMap.get(media.id)?.url ?? null,
                })),
                sustainabilityCertificate: product.sustainabilityCertificate
                    ? mediaMap.get(product.sustainabilityCertificate)
                    : null,
                variants: product.variants.map((variant) => ({
                    ...variant,
                    mediaItem: variant.image
                        ? mediaMap.get(variant.image)
                        : null,
                    url: variant.image
                        ? (mediaMap.get(variant.image)?.url ?? null)
                        : null,
                })),
                returnable: product.returnExchangePolicy?.returnable ?? false,
                returnDescription:
                    product.returnExchangePolicy?.returnDescription ?? null,
                exchangeable:
                    product.returnExchangePolicy?.exchangeable ?? false,
                exchangeDescription:
                    product.returnExchangePolicy?.exchangeDescription ?? null,
                specifications: product.specifications.map((spec) => ({
                    key: spec.key,
                    value: spec.value,
                })),
            },
        }));

        return enhancedData;
    }

    async getBeautyTopPicks() {
        const data = await db.query.beautyTopPicks.findMany({
            where: eq(beautyTopPicks.isDeleted, false),
            orderBy: [asc(beautyTopPicks.position)],
            with: {
                product: {
                    with: {
                        brand: true,
                        variants: true,
                        returnExchangePolicy: true,
                        specifications: true,
                    },
                },
            },
        });

        const publicData = data.filter(isPublicSectionProductRow);
        const mediaIds = new Set<string>();
        for (const { product } of publicData) {
            product.media.forEach((media) => mediaIds.add(media.id));
            product.variants.forEach((variant) => {
                if (variant.image) mediaIds.add(variant.image);
            });
            if (product.sustainabilityCertificate)
                mediaIds.add(product.sustainabilityCertificate);
        }

        const mediaItems = await mediaCache.getByIds(Array.from(mediaIds));
        const mediaMap = new Map(
            mediaItems.data.map((item) => [item.id, item])
        );

        const enhancedData = publicData.map(({ product, ...rest }) => ({
            ...rest,
            product: {
                ...product,
                media: product.media.map((media) => ({
                    ...media,
                    mediaItem: mediaMap.get(media.id),
                    url: mediaMap.get(media.id)?.url ?? null,
                })),
                sustainabilityCertificate: product.sustainabilityCertificate
                    ? mediaMap.get(product.sustainabilityCertificate)
                    : null,
                variants: product.variants.map((variant) => ({
                    ...variant,
                    mediaItem: variant.image
                        ? mediaMap.get(variant.image)
                        : null,
                    url: variant.image
                        ? (mediaMap.get(variant.image)?.url ?? null)
                        : null,
                })),
                returnable: product.returnExchangePolicy?.returnable ?? false,
                returnDescription:
                    product.returnExchangePolicy?.returnDescription ?? null,
                exchangeable:
                    product.returnExchangePolicy?.exchangeable ?? false,
                exchangeDescription:
                    product.returnExchangePolicy?.exchangeDescription ?? null,
                specifications: product.specifications.map((spec) => ({
                    key: spec.key,
                    value: spec.value,
                })),
            },
        }));

        return enhancedData;
    }

    // async getNewEventPage() {
    //   const data = await db.query.newProductEventPage.findMany({
    //     where: eq(newProductEventPage.isDeleted, false),
    //     with: {
    //       product: {
    //         with: {
    //           brand: true,
    //           variants: true,
    //           returnExchangePolicy: true,
    //           specifications: true
    //         }
    //       }
    //     },
    //   });

    //   const mediaIds = new Set<string>();
    //   for (const { product } of data) {
    //     product.media.forEach((media) => mediaIds.add(media.id));
    //     product.variants.forEach((variant) => {
    //       if (variant.image) mediaIds.add(variant.image);
    //     });
    //     if (product.sustainabilityCertificate)
    //       mediaIds.add(product.sustainabilityCertificate);
    //   }

    //   const mediaItems = await mediaCache.getByIds(Array.from(mediaIds));
    //   const mediaMap = new Map(mediaItems.data.map((item) => [item.id, item]));

    //   const enhancedData = data.map(({ product, ...rest }) => ({
    //     ...rest,
    //     product: {
    //       ...product,
    //       media: product.media.map((media) => ({
    //         ...media,
    //         mediaItem: mediaMap.get(media.id),
    //         url: mediaMap.get(media.id)?.url ?? null,
    //       })),
    //       sustainabilityCertificate: product.sustainabilityCertificate
    //         ? mediaMap.get(product.sustainabilityCertificate)
    //         : null,
    //       variants: product.variants.map((variant) => ({
    //         ...variant,
    //         mediaItem: variant.image ? mediaMap.get(variant.image) : null,
    //         url: variant.image ? mediaMap.get(variant.image)?.url ?? null : null,
    //       })),
    //       returnable: product.returnExchangePolicy?.returnable ?? false,
    //       returnDescription: product.returnExchangePolicy?.returnDescription ?? null,
    //       exchangeable: product.returnExchangePolicy?.exchangeable ?? false,
    //       exchangeDescription: product.returnExchangePolicy?.exchangeDescription ?? null,
    //       specifications: product.specifications.map((spec) => ({
    //         key: spec.key,
    //         value: spec.value,
    //       })),
    //     },
    //   }));

    //   return enhancedData;
    // }

    //  async getProductClicks() {
    //   return db
    //     .select({
    //       productId: productEvents.productId,
    //       clicks: count(productEvents.id).as("clicks"),
    //     })
    //     .from(productEvents)
    //     .where(eq(productEvents.event, "click"))
    //     .groupBy(productEvents.productId)
    //     .orderBy(desc(count(productEvents.id)));
    // }

    // @/lib/db/queries.ts (or the file you keep productQueries in)

    async getNewEventPage(filters: EventFilters = {}) {
        const data = await db.query.newProductEventPage.findMany({
            where: eq(newProductEventPage.isDeleted, false),
            orderBy: [asc(newProductEventPage.position)],
            with: {
                product: {
                    with: {
                        brand: true,
                        variants: true,
                        returnExchangePolicy: true,
                        specifications: true,
                    },
                },
            },
        });

        // 2) Collect media IDs
        const publicData = data.filter(isPublicSectionProductRow);
        const mediaIds = new Set<string>();
        for (const { product } of publicData) {
            product.media?.forEach((m) => mediaIds.add(m.id));
            product.variants?.forEach((variant) => {
                if (variant.image) mediaIds.add(variant.image);
            });
            if (product.sustainabilityCertificate) {
                mediaIds.add(product.sustainabilityCertificate);
            }
        }

        // 3) Resolve media from cache
        const mediaItems = await mediaCache.getByIds(Array.from(mediaIds));
        const mediaMap = new Map(
            mediaItems.data.map((item) => [item.id, item])
        );

        // 4) Enhance products with media + policies
        const enhancedData = publicData.map(({ product, ...rest }) => ({
            ...rest,
            product: {
                ...product,
                media: (product.media || []).map((media) => ({
                    ...media,
                    mediaItem: mediaMap.get(media.id),
                    url: mediaMap.get(media.id)?.url ?? null,
                })),
                sustainabilityCertificate: product.sustainabilityCertificate
                    ? mediaMap.get(product.sustainabilityCertificate)
                    : null,
                variants: (product.variants || []).map((variant) => ({
                    ...variant,
                    mediaItem: variant.image
                        ? mediaMap.get(variant.image)
                        : null,
                    url: variant.image
                        ? (mediaMap.get(variant.image)?.url ?? null)
                        : null,
                })),
                returnable: product.returnExchangePolicy?.returnable ?? false,
                returnDescription:
                    product.returnExchangePolicy?.returnDescription ?? null,
                exchangeable:
                    product.returnExchangePolicy?.exchangeable ?? false,
                exchangeDescription:
                    product.returnExchangePolicy?.exchangeDescription ?? null,
                specifications: (product.specifications || []).map((spec) => ({
                    key: spec.key,
                    value: spec.value,
                })),
            },
        }));

        // helper: compute min/max price for a product
        const getPriceRange = (product) => {
            const prices = (product.variants || [])
                .map((v) => Number(v.price ?? v.sellingPrice ?? v.mrp ?? 0))
                .filter((p: number) => !isNaN(p) && p > 0);
            if (!prices.length) return { min: 0, max: 0 };
            return { min: Math.min(...prices), max: Math.max(...prices) };
        };

        // 5) Apply in-memory filters
        const filtered = enhancedData.filter((row) => {
            const product = row.product;

            // search
            if (filters.search) {
                const q = filters.search.toLowerCase();
                const hay = [
                    product.name,
                    product.description,
                    product.shortDescription,
                ]
                    .filter(Boolean)
                    .join(" ")
                    .toLowerCase();
                if (!hay.includes(q)) return false;
            }

            // brand
            if (filters.brandIds?.length) {
                if (!filters.brandIds.includes(product.brandId)) return false;
            }

            // category / subcategory / product type
            if (filters.categoryId && product.categoryId !== filters.categoryId)
                return false;
            if (
                filters.subCategoryId &&
                product.subCategoryId !== filters.subCategoryId
            )
                return false;
            if (
                filters.productTypeId &&
                product.productTypeId !== filters.productTypeId
            )
                return false;

            // colors
            if (filters.colors?.length) {
                const hasColor =
                    (product.variants || []).some((v) =>
                        v.color
                            ? filters.colors!.includes(String(v.color))
                            : false
                    ) ||
                    (product.media || []).some((m) =>
                        m.color
                            ? filters.colors!.includes(String(m.color))
                            : false
                    );
                if (!hasColor) return false;
            }

            // price range
            if (
                filters.minPrice !== undefined ||
                filters.maxPrice !== undefined
            ) {
                const pr = getPriceRange(product);
                if (
                    filters.minPrice !== undefined &&
                    pr.max < (filters.minPrice ?? 0)
                ) {
                    return false;
                }
                if (
                    filters.maxPrice !== undefined &&
                    pr.min > (filters.maxPrice ?? Number.MAX_SAFE_INTEGER)
                ) {
                    return false;
                }
            }

            return true;
        });

        // 6) Sorting
        if (filters.sortBy === "price") {
            filtered.sort((a, b) => {
                const aMin = getPriceRange(a.product).min;
                const bMin = getPriceRange(b.product).min;
                return (filters.sortOrder === "asc" ? 1 : -1) * (aMin - bMin);
            });
        } else if (filters.sortBy) {
            // An explicit catalogue sort may override the manually curated
            // section position. With no sort requested (as on the homepage),
            // retain the position order defined in the admin product menu.
            filtered.sort((a, b) => {
                const aDate = new Date(
                    a.product.createdAt ?? a.createdAt ?? 0
                ).getTime();
                const bDate = new Date(
                    b.product.createdAt ?? b.createdAt ?? 0
                ).getTime();
                return (filters.sortOrder === "asc" ? 1 : -1) * (aDate - bDate);
            });
        }

        // 7) Pagination
        const page = filters.page && filters.page > 0 ? filters.page : 1;
        const limit = filters.limit && filters.limit > 0 ? filters.limit : 24;
        const start = (page - 1) * limit;
        const paginated = filtered.slice(start, start + limit);

        return paginated;
    }

    async getFestiveSeasonProducts() {
        const data = await db.query.festiveSeasonProducts.findMany({
            where: eq(festiveSeasonProducts.isDeleted, false),
            orderBy: [asc(festiveSeasonProducts.position)],
            with: {
                product: {
                    with: {
                        brand: true,
                        variants: true,
                        returnExchangePolicy: true,
                        specifications: true,
                    },
                },
            },
        });

        const publicData = data.filter(isPublicSectionProductRow);
        const mediaIds = new Set<string>();
        for (const { product } of publicData) {
            product.media?.forEach((media) => mediaIds.add(media.id));
            product.variants?.forEach((variant) => {
                if (variant.image) mediaIds.add(variant.image);
            });
        }

        const mediaItems = await mediaCache.getByIds(Array.from(mediaIds));
        const mediaMap = new Map(
            mediaItems.data.map((item) => [item.id, item])
        );

        return publicData.map(({ product, ...rest }) => ({
            ...rest,
            product: {
                ...product,
                media: (product.media || []).map((media) => ({
                    ...media,
                    mediaItem: mediaMap.get(media.id),
                    url: mediaMap.get(media.id)?.url ?? null,
                })),
                variants: (product.variants || []).map((variant) => ({
                    ...variant,
                    mediaItem: variant.image
                        ? mediaMap.get(variant.image)
                        : null,
                    url: variant.image
                        ? (mediaMap.get(variant.image)?.url ?? null)
                        : null,
                })),
                returnable: product.returnExchangePolicy?.returnable ?? false,
                returnDescription:
                    product.returnExchangePolicy?.returnDescription ?? null,
                exchangeable:
                    product.returnExchangePolicy?.exchangeable ?? false,
                exchangeDescription:
                    product.returnExchangePolicy?.exchangeDescription ?? null,
                specifications: (product.specifications || []).map((spec) => ({
                    key: spec.key,
                    value: spec.value,
                })),
            },
        }));
    }

    async trackProductClick(
        productId: string,
        brandId: string,
        userId?: string
    ) {
        return db
            .insert(productEvents)
            .values({
                productId,
                brandId,
                userId: userId ?? null,
                event: "click",
                createdAt: new Date(),
            })
            .returning()
            .then((res) => res[0]);
    }

    async trackProductView(
        productId: string,
        brandId: string,
        userId?: string
    ) {
        return db
            .insert(productEvents)
            .values({
                productId,
                brandId,
                userId: userId ?? null,
                event: "view",
                createdAt: new Date(),
            })
            .returning()
            .then((res) => res[0]);
    }

    async trackAddToCart(productId: string, brandId: string, userId?: string) {
        return db
            .insert(productEvents)
            .values({
                productId,
                brandId,
                userId: userId ?? null,
                event: "add_to_cart",
                createdAt: new Date(),
            })
            .returning()
            .then((res) => res[0]);
    }

    async getMostPopularProducts({
        limit = 30,
        days = 30,
    }: {
        limit?: number;
        days?: number;
    } = {}) {
        const lookbackDays = Math.max(1, Math.trunc(days));
        const cappedLimit = Math.max(1, Math.trunc(limit));
        const startDate = new Date();
        startDate.setDate(startDate.getDate() - lookbackDays);
        const weights = {
            views: 1,
            wishlists: 3,
            addToCarts: 5,
            purchases: 8,
        } as const;

        const viewsAgg = db
            .select({
                productId: productEvents.productId,
                count: count(productEvents.id).as("view_count"),
            })
            .from(productEvents)
            .where(
                and(
                    eq(productEvents.event, "view"),
                    gte(productEvents.createdAt, startDate)
                )
            )
            .groupBy(productEvents.productId)
            .as("most_popular_views");

        const addToCartAgg = db
            .select({
                productId: productEvents.productId,
                count: count(productEvents.id).as("add_to_cart_count"),
            })
            .from(productEvents)
            .where(
                and(
                    eq(productEvents.event, "add_to_cart"),
                    gte(productEvents.createdAt, startDate)
                )
            )
            .groupBy(productEvents.productId)
            .as("most_popular_add_to_cart");

        const purchaseAgg = db
            .select({
                productId: orderItems.productId,
                count: sql<number>`COALESCE(SUM(${orderItems.quantity}), 0)`.as(
                    "purchase_count"
                ),
            })
            .from(orderItems)
            .innerJoin(orders, eq(orderItems.orderId, orders.id))
            .where(
                and(
                    gte(orders.createdAt, startDate),
                    eq(orders.paymentStatus, "paid"),
                    sql`${orders.status} <> 'cancelled'`
                )
            )
            .groupBy(orderItems.productId)
            .as("most_popular_purchase");

        const wishlistAgg = db
            .select({
                productId: wishlists.productId,
                count: count(wishlists.id).as("wishlist_count"),
            })
            .from(wishlists)
            .where(gte(wishlists.createdAt, startDate))
            .groupBy(wishlists.productId)
            .as("most_popular_wishlist");

        const popularityScoreSql = sql<number>`
            (
                COALESCE(${viewsAgg.count}, 0) * ${weights.views} +
                COALESCE(${wishlistAgg.count}, 0) * ${weights.wishlists} +
                COALESCE(${addToCartAgg.count}, 0) * ${weights.addToCarts} +
                COALESCE(${purchaseAgg.count}, 0) * ${weights.purchases}
            )
        `;

        const rankedProducts = await db
            .select({
                productId: products.id,
                popularityScore: popularityScoreSql.as("popularity_score"),
                viewCount: sql<number>`COALESCE(${viewsAgg.count}, 0)`.as(
                    "view_count"
                ),
                wishlistCount:
                    sql<number>`COALESCE(${wishlistAgg.count}, 0)`.as(
                        "wishlist_count"
                    ),
                addToCartCount:
                    sql<number>`COALESCE(${addToCartAgg.count}, 0)`.as(
                        "add_to_cart_count"
                    ),
                purchaseCount:
                    sql<number>`COALESCE(${purchaseAgg.count}, 0)`.as(
                        "purchase_count"
                    ),
            })
            .from(products)
            .leftJoin(viewsAgg, eq(viewsAgg.productId, products.id))
            .leftJoin(addToCartAgg, eq(addToCartAgg.productId, products.id))
            .leftJoin(purchaseAgg, eq(purchaseAgg.productId, products.id))
            .leftJoin(wishlistAgg, eq(wishlistAgg.productId, products.id))
            .where(
                and(
                    eq(products.isDeleted, false),
                    eq(products.isActive, true),
                    eq(products.isPublished, true),
                    eq(products.verificationStatus, "approved")
                )
            )
            .orderBy(
                desc(popularityScoreSql),
                desc(sql`COALESCE(${purchaseAgg.count}, 0)`),
                desc(sql`COALESCE(${addToCartAgg.count}, 0)`),
                desc(sql`COALESCE(${wishlistAgg.count}, 0)`),
                desc(sql`COALESCE(${viewsAgg.count}, 0)`),
                desc(products.createdAt)
            )
            .limit(cappedLimit);

        const rankedProductIds = rankedProducts.map((item) => item.productId);
        if (rankedProductIds.length === 0) return [];

        const listingProducts = await this.getProducts({
            limit: rankedProductIds.length,
            page: 1,
            isDeleted: false,
            isAvailable: true,
            isPublished: true,
            isActive: true,
            verificationStatus: "approved",
            priorityProductIds: rankedProductIds,
        });

        const listingProductMap = new Map(
            listingProducts.data.map((product) => [product.id, product])
        );

        return rankedProducts
            .map((item) => {
                const product = listingProductMap.get(item.productId);
                if (!product) return null;

                return {
                    ...product,
                    popularityScore: Number(item.popularityScore ?? 0),
                    popularityMetrics: {
                        views: Number(item.viewCount ?? 0),
                        wishlists: Number(item.wishlistCount ?? 0),
                        addToCarts: Number(item.addToCartCount ?? 0),
                        purchases: Number(item.purchaseCount ?? 0),
                    },
                };
            })
            .filter(Boolean);
    }

    async trackPurchase(productId: string, brandId: string, userId?: string) {
        return db
            .insert(productEvents)
            .values({
                productId,
                brandId,
                userId: userId ?? null,
                event: "purchase",
                createdAt: new Date(),
            })
            .returning()
            .then((res) => res[0]);
    }

    // ✅ Get clicks per brand
    // async getBrandClicks() {
    //   return db
    //     .select({
    //       brandId: productEvents.brandId,
    //       clicks: count(productEvents.id).as("clicks"),
    //     })
    //     .from(productEvents)
    //     .where(eq(productEvents.event, "click"))
    //     .groupBy(productEvents.brandId);
    // }

    async updateProductValue(id: string, values: UpdateProductValue) {
        const data = await db
            .update(productValues)
            .set(values)
            .where(eq(productValues.id, id))
            .returning()
            .then((res) => res[0]);

        return data;
    }

    async getOverviewMetrics(dateRange: string = "30d") {
        const startDate = this.getStartDate(dateRange);
        const [totalRevenue, totalSales, totalCustomers, conversionData] =
            await Promise.all([
                // Total Revenue (convert from paise to rupees)
                db
                    .select({ total: sum(orders.totalAmount) })
                    .from(orders)
                    .where(gte(orders.createdAt, startDate))
                    .then((res) => Number(res[0]?.total || 0) / 100),

                // Total Sales (product sales value, convert from paise to rupees)
                db
                    .select({ total: sum(orders.totalAmount) })
                    .from(orders)
                    .where(gte(orders.createdAt, startDate))
                    .then((res) => Number(res[0]?.total || 0) / 100),

                // Total Customers
                db
                    .select({ count: count() })
                    .from(orders)
                    .where(gte(orders.createdAt, startDate))
                    .then((res) => res[0]?.count || 0),

                // Conversion Data (clicks/views and purchases)
                Promise.all([
                    // Total clicks/views
                    db
                        .select({ count: count() })
                        .from(productEvents)
                        .where(
                            and(
                                inArray(productEvents.event, ["click", "view"]),
                                gte(productEvents.createdAt, startDate)
                            )
                        )
                        .then((res) => res[0]?.count || 0),
                    // Total purchases (from product_events table)
                    db
                        .select({ count: count() })
                        .from(productEvents)
                        .where(
                            and(
                                eq(productEvents.event, "purchase"),
                                gte(productEvents.createdAt, startDate)
                            )
                        )
                        .then((res) => res[0]?.count || 0),
                ]),
            ]);

        const [totalClicks, totalPurchases] = conversionData;
        const conversionRate =
            totalClicks > 0 ? (totalPurchases / totalClicks) * 100 : 0;
        console.log("Conversion Metrics:", {
            totalClicks,
            totalPurchases,
            conversionRate,
        });

        return {
            totalRevenue,
            totalSales,
            totalCustomers,
            conversionRate: Number(conversionRate.toFixed(2)),
            // trends: {
            //     revenue: this.calculateGrowth(totalRevenue, previousData.revenue),
            //     sales: this.calculateGrowth(totalSales, previousData.sales),
            //     customers: this.calculateGrowth(totalCustomers, previousData.customers),
            //     conversion: this.calculateGrowth(conversionRate, previousData.conversion)
            // }
        };
    }

    // ✅ Get Revenue Trend Data
    async getRevenueTrend(dateRange: string = "7d") {
        const startDate = this.getStartDate(dateRange);

        const revenueData = await db
            .select({
                date: sql<string>`DATE(${orders.createdAt})`,
                brand: brands.name,
                revenue: sum(sql`${orders.totalAmount} / 100`),
            })
            .from(orders)
            .leftJoin(orderItems, eq(orders.id, orderItems.orderId))
            .leftJoin(products, eq(orderItems.productId, products.id))
            .leftJoin(brands, eq(products.brandId, brands.id))
            .where(gte(orders.createdAt, startDate))
            .groupBy(sql`DATE(${orders.createdAt})`, brands.name)
            .orderBy(sql`DATE(${orders.createdAt})`);

        console.log("Raw SQL data:", revenueData);
        const formattedData = this.formatRevenueData(revenueData, dateRange);
        console.log("Formatted data:", formattedData);
        return formattedData;
    }

    // ✅ Get Brand Performance
    async getBrandPerformance(dateRange: string = "30d") {
        const startDate = this.getStartDate(dateRange);

        return db
            .select({
                brand: brands.name,
                clicks: count(productEvents.id),
                sales: sum(sql`${orders.totalAmount} / 100`),
                products: count(products.id),
                totalOrders: count(orders.id), // Added total orders count
            })
            .from(brands)
            .leftJoin(products, eq(products.brandId, brands.id))
            .leftJoin(orderItems, eq(orderItems.productId, products.id)) // Join through order_items
            .leftJoin(orders, eq(orders.id, orderItems.orderId)) // Join orders via order_items
            .leftJoin(
                productEvents,
                and(
                    eq(productEvents.productId, products.id),
                    eq(productEvents.event, "click"),
                    gte(productEvents.createdAt, startDate)
                )
            )
            .where(gte(orders.createdAt, startDate))
            .groupBy(brands.id, brands.name)
            .orderBy(desc(sum(orders.totalAmount)));
    }

    // ✅ Get Top Products
    async getTopProducts(limit: number = 5, dateRange: string = "30d") {
        const startDate = this.getStartDate(dateRange);

        return db
            .select({
                id: products.id,
                name: products.title,
                brand: brands.name,
                sales: sum(sql`${orders.totalAmount} / 100`), // Use the order total amount
                inventory: products.quantity,
                price: products.price,
            })
            .from(products)
            .innerJoin(brands, eq(products.brandId, brands.id))
            .innerJoin(orderItems, eq(orderItems.productId, products.id))
            .innerJoin(orders, eq(orders.id, orderItems.orderId))
            .where(gte(orders.createdAt, startDate))
            .groupBy(
                products.id,
                products.title,
                brands.name,
                products.quantity,
                products.price
            )
            .orderBy(desc(sum(sql`${orders.totalAmount} / 100`)))
            .limit(limit);
    }

    async getTopProductsbySales(limit: number = 10, dateRange: string = "30d") {
        const startDate = this.getStartDate(dateRange);

        return db
            .select({
                id: products.id,
                name: products.title,
                brand: brands.name,
                sales: sum(sql`${orders.totalAmount} / 100`),
                inventory: products.quantity,
                price: products.price,
            })
            .from(products)
            .innerJoin(brands, eq(products.brandId, brands.id))
            .innerJoin(orderItems, eq(orderItems.productId, products.id))
            .innerJoin(orders, eq(orders.id, orderItems.orderId))
            .where(gte(orders.createdAt, startDate))
            .groupBy(
                products.id,
                products.title,
                brands.name,
                products.quantity,
                products.price
            )
            .orderBy(desc(sum(sql`${orders.totalAmount} / 100`)))
            .limit(limit);
    }

    async getProductsByCategory(dateRange: string = "30d") {
        const startDate = this.getStartDate(dateRange);

        return db
            .select({
                category: categories.name, // Get category name instead of ID
                sales: sum(sql`${orders.totalAmount} / 100`),
                productsCount: sql`COUNT(DISTINCT ${products.id})`.as(
                    "products_count"
                ),
            })
            .from(products)
            .innerJoin(categories, eq(products.categoryId, categories.id)) // Join with categories table
            .innerJoin(orderItems, eq(orderItems.productId, products.id))
            .innerJoin(orders, eq(orders.id, orderItems.orderId))
            .where(gte(orders.createdAt, startDate))
            .groupBy(categories.name) // Group by category name instead of ID
            .orderBy(desc(sum(sql`${orders.totalAmount} / 100`)));
    }

    // ✅ Get Total Clicks (your existing method)
    async getProductClicks() {
        return db
            .select({
                productId: productEvents.productId,
                clicks: count(productEvents.id).as("clicks"),
            })
            .from(productEvents)
            .where(eq(productEvents.event, "click"))
            .groupBy(productEvents.productId)
            .orderBy(desc(count(productEvents.id)));
    }

    // ✅ Get Brand Clicks (your existing method)
    async getBrandClicks() {
        return db
            .select({
                brandId: productEvents.brandId,
                clicks: count(productEvents.id).as("clicks"),
            })
            .from(productEvents)
            .where(eq(productEvents.event, "click"))
            .groupBy(productEvents.brandId);
    }

    async getProductsForConversion(
        limit: number = 10,
        dateRange: string = "30d"
    ) {
        const startDate = this.getStartDate(dateRange);

        const conversionData = await db
            .select({
                id: products.id,
                name: products.title,
                brand: brands.name,
                sales: sum(sql`${orders.totalAmount} / 100`),
                price: products.price,
                // Count of purchase events
                purchases: sql`
        COUNT(DISTINCT CASE 
          WHEN ${productEvents.event} = 'purchase' 
          THEN ${productEvents.id} 
        END)
      `.as("purchases"),
                // Count of click/view events
                clicks: sql`
        COUNT(DISTINCT CASE 
          WHEN ${productEvents.event} IN ('click', 'view') 
          THEN ${productEvents.id} 
        END)
      `.as("clicks"),
            })
            .from(products)
            .innerJoin(brands, eq(products.brandId, brands.id))
            .innerJoin(productEvents, eq(productEvents.productId, products.id))
            .leftJoin(orderItems, eq(orderItems.productId, products.id))
            .leftJoin(orders, eq(orders.id, orderItems.orderId))
            .where(gte(productEvents.createdAt, startDate))
            .groupBy(products.id, products.title, brands.name, products.price)
            .having(
                sql`COUNT(DISTINCT CASE WHEN ${productEvents.event} IN ('click', 'view') THEN ${productEvents.id} END) > 0`
            )
            .orderBy(desc(sum(sql`${orders.totalAmount} / 100`)))
            .limit(limit);

        return conversionData.map((product) => ({
            ...product,
            sales: Number(product.sales),
            price: Number(product.price),
            purchases: Number(product.purchases),
            clicks: Number(product.clicks),
            conversionRate:
                product.clicks > 0
                    ? (product.purchases / product.clicks) * 100
                    : 0,
        }));
    }

    async getTopProductsByClicks(
        limit: number = 10,
        dateRange: string = "30d"
    ) {
        const startDate = this.getStartDate(dateRange);

        const clickData = await db
            .select({
                id: products.id,
                name: products.title,
                brand: brands.name,
                sales: sum(sql`${orders.totalAmount} / 100`),
                price: products.price,
                purchases: sql`
        COUNT(DISTINCT CASE 
          WHEN ${productEvents.event} = 'purchase' 
          THEN ${productEvents.id} 
        END)
      `.as("purchases"),
                clicks: sql`
        COUNT(DISTINCT CASE 
          WHEN ${productEvents.event} IN ('click', 'view') 
          THEN ${productEvents.id} 
        END)
      `.as("clicks"),
            })
            .from(products)
            .innerJoin(brands, eq(products.brandId, brands.id))
            .innerJoin(productEvents, eq(productEvents.productId, products.id))
            .leftJoin(orderItems, eq(orderItems.productId, products.id))
            .leftJoin(orders, eq(orders.id, orderItems.orderId))
            .where(gte(productEvents.createdAt, startDate))
            .groupBy(products.id, products.title, brands.name, products.price)
            .having(
                sql`
      COUNT(DISTINCT CASE WHEN ${productEvents.event} IN ('click', 'view') THEN ${productEvents.id} END) > 0
    `
            )
            .orderBy(
                desc(sql`
      COUNT(DISTINCT CASE WHEN ${productEvents.event} IN ('click', 'view') THEN ${productEvents.id} END)
    `)
            ) // ✅ Order by clicks instead of sales
            .limit(limit);

        return clickData.map((product) => ({
            ...product,
            sales: Number(product.sales),
            price: Number(product.price),
            purchases: Number(product.purchases),
            clicks: Number(product.clicks),
            conversionRate:
                product.clicks > 0
                    ? (product.purchases / product.clicks) * 100
                    : 0,
        }));
    }

    async getProductsForFunnel(limit: number = 15, dateRange: string = "30d") {
        const startDate = this.getStartDate(dateRange);

        const funnelData = await db
            .select({
                id: products.id,
                name: products.title,
                brand: brands.name,
                sales: sum(sql`${orders.totalAmount} / 100`),
                price: products.price,
                // Count of each event type
                clicks: sql`
        COUNT(DISTINCT CASE 
          WHEN ${productEvents.event} IN ('click', 'view') 
          THEN ${productEvents.id} 
        END)
      `.as("clicks"),
                addToCart: sql`
        COUNT(DISTINCT CASE 
          WHEN ${productEvents.event} = 'add_to_cart' 
          THEN ${productEvents.id} 
        END)
      `.as("add_to_cart"),
                purchases: sql`
        COUNT(DISTINCT CASE 
          WHEN ${productEvents.event} = 'purchase' 
          THEN ${productEvents.id} 
        END)
      `.as("purchases"),
            })
            .from(products)
            .innerJoin(brands, eq(products.brandId, brands.id))
            .innerJoin(productEvents, eq(productEvents.productId, products.id))
            .leftJoin(orderItems, eq(orderItems.productId, products.id))
            .leftJoin(orders, eq(orders.id, orderItems.orderId))
            .where(gte(productEvents.createdAt, startDate))
            .groupBy(products.id, products.title, brands.name, products.price)
            .orderBy(desc(sum(sql`${orders.totalAmount} / 100`)))
            .limit(limit);

        return funnelData.map((product) => ({
            ...product,
            sales: Number(product.sales),
            price: Number(product.price),
            clicks: Number(product.clicks),
            addToCart: Number(product.addToCart),
            purchases: Number(product.purchases),
            ctcRate:
                product.clicks > 0
                    ? (product.addToCart / product.clicks) * 100
                    : 0,
            ctpRate:
                product.addToCart > 0
                    ? (product.purchases / product.addToCart) * 100
                    : 0,
        }));
    }

    async getUniqueColors(filters?: {
        categoryId?: string;
        subcategoryId?: string;
        productTypeId?: string;
        brandIds?: string[];
        curatedProductIds?: string[];
    }): Promise<{ name: string; count: number }[]> {
        try {
            const whereConditions = [
                or(
                    ilike(productOptions.name, "%color%"),
                    ilike(productOptions.name, "%colour%"),
                    sql`LOWER(${productOptions.name}) = 'color'`,
                    sql`LOWER(${productOptions.name}) = 'colour'`
                ),
                eq(products.isDeleted, false),
                eq(products.isActive, true),
                eq(products.isPublished, true),
                eq(products.verificationStatus, "approved"),
                filters?.curatedProductIds !== undefined
                    ? filters.curatedProductIds.length
                        ? inArray(products.id, filters.curatedProductIds)
                        : sql`false`
                    : undefined,
            ];

            if (filters?.categoryId) {
                whereConditions.push(
                    eq(products.categoryId, filters.categoryId)
                );
            }
            if (filters?.subcategoryId) {
                whereConditions.push(
                    eq(products.subcategoryId, filters.subcategoryId)
                );
            }
            if (filters?.productTypeId) {
                whereConditions.push(
                    eq(products.productTypeId, filters.productTypeId)
                );
            }
            if (filters?.brandIds?.length) {
                whereConditions.push(
                    inArray(products.brandId, filters.brandIds)
                );
            }

            const colorOptions = await db
                .select({
                    productId: products.id,
                    values: productOptions.values,
                })
                .from(productOptions)
                .innerJoin(products, eq(productOptions.productId, products.id))
                .where(and(...whereConditions));

            // Map: normalized color name -> { displayName, productIds Set }
            const colorDataMap = new Map<
                string,
                { displayName: string; productIds: Set<string> }
            >();

            colorOptions.forEach((option) => {
                if (option.values && Array.isArray(option.values)) {
                    (option.values as any[]).forEach((colorObj: any) => {
                        if (
                            colorObj?.name &&
                            typeof colorObj.name === "string"
                        ) {
                            const normalized = colorObj.name
                                .trim()
                                .toLowerCase();

                            if (!colorDataMap.has(normalized)) {
                                colorDataMap.set(normalized, {
                                    displayName: colorObj.name.trim(),
                                    productIds: new Set([option.productId]),
                                });
                            } else {
                                colorDataMap
                                    .get(normalized)!
                                    .productIds.add(option.productId);
                            }
                        }
                    });
                }
            });

            // Convert to array with counts and sort by count descending
            return Array.from(colorDataMap.values())
                .map(({ displayName, productIds }) => ({
                    name: displayName,
                    count: productIds.size,
                }))
                .sort((a, b) => b.count - a.count);
        } catch (error) {
            console.error("Error fetching unique colors:", error);
            return [];
        }
    }

    async getUniqueBrands(filters?: {
        categoryId?: string;
        subcategoryId?: string;
        productTypeId?: string;
        search?: string;
        minPrice?: number;
        maxPrice?: number;
        colors?: string[];
        sizes?: string[];
        minDiscount?: number;
        curatedProductIds?: string[];
    }): Promise<{ id: string; name: string; slug: string; count: number }[]> {
        try {
            const normalizedColors = filters?.colors?.map((c) =>
                c.toLowerCase()
            );
            const normalizedSizes = filters?.sizes?.map((s) => s.toLowerCase());
            const colorOptionNames = ["colour", "color"];
            const sizeOptionNames = ["sizes", "size"];

            const whereConditions = [
                eq(products.isDeleted, false),
                eq(products.isActive, true),
                eq(products.isAvailable, true),
                eq(products.isPublished, true),
                eq(products.verificationStatus, "approved"),
                eq(brands.isActive, true),
                hasMedia(products, "media"),
                filters?.curatedProductIds !== undefined
                    ? filters.curatedProductIds.length
                        ? inArray(products.id, filters.curatedProductIds)
                        : sql`false`
                    : undefined,
                filters?.search?.length
                    ? ilike(products.title, `%${filters.search}%`)
                    : undefined,
                filters?.minPrice !== undefined
                    ? sql`(
                        COALESCE(${products.price}, 0) >= ${convertPriceToPaise(filters.minPrice)}
                        OR EXISTS (
                            SELECT 1 FROM ${productVariants} pv
                            WHERE pv.product_id = ${products.id}
                              AND COALESCE(pv.price, 0) >= ${convertPriceToPaise(filters.minPrice)}
                              AND pv.is_deleted = false
                        )
                    )`
                    : undefined,
                filters?.maxPrice !== undefined
                    ? sql`(
                        (${products.price} IS NOT NULL AND ${products.price} <= ${convertPriceToPaise(filters.maxPrice)})
                        OR EXISTS (
                            SELECT 1 FROM ${productVariants} pv
                            WHERE pv.product_id = ${products.id}
                              AND pv.price IS NOT NULL
                              AND pv.price <= ${convertPriceToPaise(filters.maxPrice)}
                              AND pv.is_deleted = false
                        )
                    )`
                    : undefined,
                filters?.minDiscount !== undefined
                    ? sql`(
                        CASE
                            WHEN COALESCE(${products.compareAtPrice}, 0) > 0 AND COALESCE(${products.price}, 0) > 0
                                THEN ((${products.compareAtPrice} - ${products.price}) * 100.0 / ${products.compareAtPrice})
                            ELSE 0
                        END
                    ) >= ${filters.minDiscount}`
                    : undefined,
                normalizedColors?.length
                    ? sql`
                        EXISTS (
                            SELECT 1
                            FROM ${productOptions} po,
                                 jsonb_to_recordset(po.values) AS item(name text)
                            WHERE po.product_id = ${products.id}
                              AND LOWER(po.name) IN (${sql.join(colorOptionNames, sql`, `)})
                              AND LOWER(item.name) IN (${sql.join(normalizedColors, sql`, `)})
                        )
                    `
                    : undefined,
                normalizedSizes?.length
                    ? sql`
                        EXISTS (
                            SELECT 1
                            FROM ${productOptions} po,
                                 jsonb_to_recordset(po.values) AS item(name text)
                            WHERE po.product_id = ${products.id}
                              AND LOWER(po.name) IN (${sql.join(sizeOptionNames, sql`, `)})
                              AND LOWER(item.name) IN (${sql.join(normalizedSizes, sql`, `)})
                        )
                    `
                    : undefined,
            ];

            if (filters?.categoryId) {
                whereConditions.push(
                    eq(products.categoryId, filters.categoryId)
                );
            }
            if (filters?.subcategoryId) {
                whereConditions.push(
                    eq(products.subcategoryId, filters.subcategoryId)
                );
            }
            if (filters?.productTypeId) {
                whereConditions.push(
                    eq(products.productTypeId, filters.productTypeId)
                );
            }

            const brandsData = await db
                .select({
                    id: brands.id,
                    name: brands.name,
                    slug: brands.slug,
                    count: sql<number>`COUNT(${products.id})`.as(
                        "product_count"
                    ),
                })
                .from(products)
                .innerJoin(brands, eq(products.brandId, brands.id))
                .where(and(...whereConditions))
                .groupBy(brands.id, brands.name, brands.slug)
                .having(sql`COUNT(${products.id}) > 0`)
                .orderBy(sql`COUNT(${products.id}) DESC`);

            return brandsData
                .map((brand) => ({
                    id: brand.id,
                    name: brand.name,
                    slug: brand.slug,
                    count: Number(brand.count),
                }))
                .filter((brand) => brand.count > 0);
        } catch (error) {
            console.error("Error fetching unique brands:", error);
            return [];
        }
    }

    async getFilteredCategoryCounts(filters?: {
        brandIds?: string[];
        search?: string;
        minPrice?: number;
        maxPrice?: number;
        colors?: string[];
        sizes?: string[];
        minDiscount?: number;
        curatedProductIds?: string[];
    }): Promise<Map<string, number>> {
        try {
            const normalizedColors = filters?.colors?.map((c) =>
                c.toLowerCase()
            );
            const normalizedSizes = filters?.sizes?.map((s) => s.toLowerCase());
            const colorOptionNames = ["colour", "color"];
            const sizeOptionNames = ["sizes", "size"];

            const whereConditions = [
                eq(products.isDeleted, false),
                eq(products.isActive, true),
                eq(products.isAvailable, true),
                eq(products.isPublished, true),
                eq(products.verificationStatus, "approved"),
                hasMedia(products, "media"),
                filters?.curatedProductIds !== undefined
                    ? filters.curatedProductIds.length
                        ? inArray(products.id, filters.curatedProductIds)
                        : sql`false`
                    : undefined,
                filters?.brandIds?.length
                    ? inArray(products.brandId, filters.brandIds)
                    : undefined,
                filters?.search?.length
                    ? ilike(products.title, `%${filters.search}%`)
                    : undefined,
                filters?.minPrice !== undefined
                    ? sql`(
                        COALESCE(${products.price}, 0) >= ${convertPriceToPaise(filters.minPrice)}
                        OR EXISTS (
                            SELECT 1 FROM ${productVariants} pv
                            WHERE pv.product_id = ${products.id}
                              AND COALESCE(pv.price, 0) >= ${convertPriceToPaise(filters.minPrice)}
                              AND pv.is_deleted = false
                        )
                    )`
                    : undefined,
                filters?.maxPrice !== undefined
                    ? sql`(
                        (${products.price} IS NOT NULL AND ${products.price} <= ${convertPriceToPaise(filters.maxPrice)})
                        OR EXISTS (
                            SELECT 1 FROM ${productVariants} pv
                            WHERE pv.product_id = ${products.id}
                              AND pv.price IS NOT NULL
                              AND pv.price <= ${convertPriceToPaise(filters.maxPrice)}
                              AND pv.is_deleted = false
                        )
                    )`
                    : undefined,
                filters?.minDiscount !== undefined
                    ? sql`(
                        CASE
                            WHEN COALESCE(${products.compareAtPrice}, 0) > 0 AND COALESCE(${products.price}, 0) > 0
                                THEN ((${products.compareAtPrice} - ${products.price}) * 100.0 / ${products.compareAtPrice})
                            ELSE 0
                        END
                    ) >= ${filters.minDiscount}`
                    : undefined,
                normalizedColors?.length
                    ? sql`
                        EXISTS (
                            SELECT 1
                            FROM ${productOptions} po,
                                 jsonb_to_recordset(po.values) AS item(name text)
                            WHERE po.product_id = ${products.id}
                              AND LOWER(po.name) IN (${sql.join(colorOptionNames, sql`, `)})
                              AND LOWER(item.name) IN (${sql.join(normalizedColors, sql`, `)})
                        )
                    `
                    : undefined,
                normalizedSizes?.length
                    ? sql`
                        EXISTS (
                            SELECT 1
                            FROM ${productOptions} po,
                                 jsonb_to_recordset(po.values) AS item(name text)
                            WHERE po.product_id = ${products.id}
                              AND LOWER(po.name) IN (${sql.join(sizeOptionNames, sql`, `)})
                              AND LOWER(item.name) IN (${sql.join(normalizedSizes, sql`, `)})
                        )
                    `
                    : undefined,
            ];

            const rows = await db
                .select({
                    categoryId: products.categoryId,
                    count: sql<number>`COUNT(${products.id})`.as(
                        "product_count"
                    ),
                })
                .from(products)
                .where(and(...whereConditions))
                .groupBy(products.categoryId);

            return new Map(
                rows.map((row) => [String(row.categoryId), Number(row.count)])
            );
        } catch (error) {
            console.error("Error fetching filtered category counts:", error);
            return new Map();
        }
    }

    async getFilteredSubCategoryCounts(filters?: {
        categoryId?: string;
        brandIds?: string[];
        search?: string;
        minPrice?: number;
        maxPrice?: number;
        colors?: string[];
        sizes?: string[];
        minDiscount?: number;
        curatedProductIds?: string[];
    }): Promise<Map<string, number>> {
        try {
            const normalizedColors = filters?.colors?.map((c) =>
                c.toLowerCase()
            );
            const normalizedSizes = filters?.sizes?.map((s) => s.toLowerCase());
            const colorOptionNames = ["colour", "color"];
            const sizeOptionNames = ["sizes", "size"];

            const whereConditions = [
                eq(products.isDeleted, false),
                eq(products.isActive, true),
                eq(products.isAvailable, true),
                eq(products.isPublished, true),
                eq(products.verificationStatus, "approved"),
                hasMedia(products, "media"),
                filters?.curatedProductIds !== undefined
                    ? filters.curatedProductIds.length
                        ? inArray(products.id, filters.curatedProductIds)
                        : sql`false`
                    : undefined,
                filters?.brandIds?.length
                    ? inArray(products.brandId, filters.brandIds)
                    : undefined,
                filters?.categoryId
                    ? eq(products.categoryId, filters.categoryId)
                    : undefined,
                filters?.search?.length
                    ? ilike(products.title, `%${filters.search}%`)
                    : undefined,
                filters?.minPrice !== undefined
                    ? sql`(
                        COALESCE(${products.price}, 0) >= ${convertPriceToPaise(filters.minPrice)}
                        OR EXISTS (
                            SELECT 1 FROM ${productVariants} pv
                            WHERE pv.product_id = ${products.id}
                              AND COALESCE(pv.price, 0) >= ${convertPriceToPaise(filters.minPrice)}
                              AND pv.is_deleted = false
                        )
                    )`
                    : undefined,
                filters?.maxPrice !== undefined
                    ? sql`(
                        (${products.price} IS NOT NULL AND ${products.price} <= ${convertPriceToPaise(filters.maxPrice)})
                        OR EXISTS (
                            SELECT 1 FROM ${productVariants} pv
                            WHERE pv.product_id = ${products.id}
                              AND pv.price IS NOT NULL
                              AND pv.price <= ${convertPriceToPaise(filters.maxPrice)}
                              AND pv.is_deleted = false
                        )
                    )`
                    : undefined,
                filters?.minDiscount !== undefined
                    ? sql`(
                        CASE
                            WHEN COALESCE(${products.compareAtPrice}, 0) > 0 AND COALESCE(${products.price}, 0) > 0
                                THEN ((${products.compareAtPrice} - ${products.price}) * 100.0 / ${products.compareAtPrice})
                            ELSE 0
                        END
                    ) >= ${filters.minDiscount}`
                    : undefined,
                normalizedColors?.length
                    ? sql`
                        EXISTS (
                            SELECT 1
                            FROM ${productOptions} po,
                                 jsonb_to_recordset(po.values) AS item(name text)
                            WHERE po.product_id = ${products.id}
                              AND LOWER(po.name) IN (${sql.join(colorOptionNames, sql`, `)})
                              AND LOWER(item.name) IN (${sql.join(normalizedColors, sql`, `)})
                        )
                    `
                    : undefined,
                normalizedSizes?.length
                    ? sql`
                        EXISTS (
                            SELECT 1
                            FROM ${productOptions} po,
                                 jsonb_to_recordset(po.values) AS item(name text)
                            WHERE po.product_id = ${products.id}
                              AND LOWER(po.name) IN (${sql.join(sizeOptionNames, sql`, `)})
                              AND LOWER(item.name) IN (${sql.join(normalizedSizes, sql`, `)})
                        )
                    `
                    : undefined,
            ];

            const rows = await db
                .select({
                    subCategoryId: products.subcategoryId,
                    count: sql<number>`COUNT(${products.id})`.as(
                        "product_count"
                    ),
                })
                .from(products)
                .where(and(...whereConditions))
                .groupBy(products.subcategoryId);

            return new Map(
                rows.map((row) => [
                    String(row.subCategoryId),
                    Number(row.count),
                ])
            );
        } catch (error) {
            console.error("Error fetching filtered subcategory counts:", error);
            return new Map();
        }
    }

    private normalizeSizeName(val: string): string {
        let str = val.trim().toLowerCase();

        // Replace underscores with space
        str = str.replace(/_/g, " ");

        // Normalize months
        str = str.replace(/\b(m|months?)\b/gi, "Months");

        // Normalize years
        str = str.replace(/\b(y|years?)\b/gi, "Years");

        // Remove hyphen before "Years" or "Months" if exists
        str = str.replace(/-(Years|Months)/gi, " $1");

        // Collapse multiple spaces
        str = str.replace(/\s+/g, " ").trim();

        // Capitalize first letters
        str = str.replace(/\b\w/g, (c) => c.toUpperCase());

        return str;
    }

    async getNumericSizes(filters?: {
        categoryId?: string;
        subcategoryId?: string;
        productTypeId?: string;
        brandIds?: string[];
        curatedProductIds?: string[];
    }) {
        try {
            const whereConditions = [
                or(
                    ilike(productOptions.name, "%size%"),
                    sql`LOWER(${productOptions.name}) = 'size'`,
                    sql`LOWER(${productOptions.name}) = 'sizes'`
                ),
                eq(products.isDeleted, false),
                eq(products.isActive, true),
                eq(products.isPublished, true),
                eq(products.verificationStatus, "approved"),
                filters?.curatedProductIds !== undefined
                    ? filters.curatedProductIds.length
                        ? inArray(products.id, filters.curatedProductIds)
                        : sql`false`
                    : undefined,
            ];

            if (filters?.categoryId) {
                whereConditions.push(
                    eq(products.categoryId, filters.categoryId)
                );
            }
            if (filters?.subcategoryId) {
                whereConditions.push(
                    eq(products.subcategoryId, filters.subcategoryId)
                );
            }
            if (filters?.productTypeId) {
                whereConditions.push(
                    eq(products.productTypeId, filters.productTypeId)
                );
            }
            if (filters?.brandIds?.length) {
                whereConditions.push(
                    inArray(products.brandId, filters.brandIds)
                );
            }

            const sizeOptions = await db
                .select({ values: productOptions.values })
                .from(productOptions)
                .innerJoin(products, eq(productOptions.productId, products.id))
                .where(and(...whereConditions));

            const uniqueSizesMap = new Map<string, string>();

            sizeOptions.forEach((option) => {
                if (option.values && Array.isArray(option.values)) {
                    (option.values as any[]).forEach((sizeObj: any) => {
                        if (sizeObj?.name && typeof sizeObj.name === "string") {
                            const normalized = this.normalizeSizeName(
                                sizeObj.name
                            );
                            if (!uniqueSizesMap.has(normalized)) {
                                uniqueSizesMap.set(normalized, normalized);
                            }
                        }
                    });
                }
            });

            const numericSizes = Array.from(uniqueSizesMap.values()).filter(
                (val) =>
                    /(\d|\d+-\d+|\d+\s?(Months|Years)|\d{2}[A-D])/i.test(val)
            );

            return numericSizes.sort((a, b) =>
                a.localeCompare(b, undefined, { numeric: true })
            );
        } catch (error) {
            console.error("Error fetching numeric sizes:", error);
            return [];
        }
    }

    async getAlphaSizes(filters?: {
        categoryId?: string;
        subcategoryId?: string;
        productTypeId?: string;
        brandIds?: string[];
        curatedProductIds?: string[];
    }) {
        try {
            const whereConditions = [
                or(
                    ilike(productOptions.name, "%size%"),
                    sql`LOWER(${productOptions.name}) = 'size'`,
                    sql`LOWER(${productOptions.name}) = 'sizes'`
                ),
                eq(products.isDeleted, false),
                eq(products.isActive, true),
                eq(products.isPublished, true),
                eq(products.verificationStatus, "approved"),
                filters?.curatedProductIds !== undefined
                    ? filters.curatedProductIds.length
                        ? inArray(products.id, filters.curatedProductIds)
                        : sql`false`
                    : undefined,
            ];

            if (filters?.categoryId) {
                whereConditions.push(
                    eq(products.categoryId, filters.categoryId)
                );
            }
            if (filters?.subcategoryId) {
                whereConditions.push(
                    eq(products.subcategoryId, filters.subcategoryId)
                );
            }
            if (filters?.productTypeId) {
                whereConditions.push(
                    eq(products.productTypeId, filters.productTypeId)
                );
            }
            if (filters?.brandIds?.length) {
                whereConditions.push(
                    inArray(products.brandId, filters.brandIds)
                );
            }

            const sizeOptions = await db
                .select({
                    values: productOptions.values,
                })
                .from(productOptions)
                .innerJoin(products, eq(productOptions.productId, products.id))
                .where(and(...whereConditions));

            const uniqueSizesMap = new Map<string, string>();

            sizeOptions.forEach((option) => {
                if (option.values && Array.isArray(option.values)) {
                    (option.values as any[]).forEach((sizeObj: any) => {
                        if (sizeObj?.name && typeof sizeObj.name === "string") {
                            const normalized = sizeObj.name
                                .trim()
                                .toLowerCase();
                            if (!uniqueSizesMap.has(normalized)) {
                                uniqueSizesMap.set(
                                    normalized,
                                    sizeObj.name.trim()
                                );
                            }
                        }
                    });
                }
            });

            // Only keep alpha sizes (XS, S, M, L, XL, XXL, Free Size)
            const alphaSizes = Array.from(uniqueSizesMap.values()).filter(
                (val) => /^(xxxl|xxl|xl|l|m|s|xs|free size)$/i.test(val.trim())
            );

            // Custom order for XS → S → M → L → XL → XXL → XXXL → Free Size
            const order = [
                "XS",
                "S",
                "M",
                "L",
                "XL",
                "XXL",
                "XXXL",
                "Free Size",
            ];
            return alphaSizes.sort(
                (a, b) =>
                    order.indexOf(a.toUpperCase()) -
                    order.indexOf(b.toUpperCase())
            );
        } catch (error) {
            console.error("Error fetching alpha sizes:", error);
            return [];
        }
    }

    // ✅ Helper: Get Start Date based on range
    private getStartDate(dateRange: string): Date {
        const startDate = new Date();
        switch (dateRange) {
            case "7d":
                startDate.setDate(startDate.getDate() - 7);
                break;
            case "30d":
                startDate.setDate(startDate.getDate() - 30);
                break;
            case "90d":
                startDate.setDate(startDate.getDate() - 90);
                break;
            case "1y":
                startDate.setFullYear(startDate.getFullYear() - 1);
                break;
            default:
                startDate.setDate(startDate.getDate() - 30);
        }
        return startDate;
    }

    // ✅ Helper: Format Revenue Data
    private formatRevenueData(data: any[], dateRange: string) {
        const result: any[] = [];

        // ✅ Convert dateRange into days
        let days = 7; // default
        if (dateRange.endsWith("d")) {
            days = parseInt(dateRange.replace("d", ""), 10);
        } else if (dateRange.endsWith("m")) {
            const months = parseInt(dateRange.replace("m", ""), 10);
            days = months * 30; // Approximate for now
        } else if (dateRange.endsWith("y")) {
            const years = parseInt(dateRange.replace("y", ""), 10);
            days = years * 365; // Approximate for now
        }

        // ✅ Extract all unique brands
        const brands = new Set(data.map((item) => item.brand));

        // ✅ Generate list of dates for the range
        const dates = Array.from({ length: days }, (_, i) => {
            const date = new Date();
            date.setDate(date.getDate() - (days - i - 1));
            return date.toISOString().split("T")[0];
        });

        console.log("Available brands:", Array.from(brands)); // Debug brands
        console.log("Date range:", dates); // Debug generated dates

        dates.forEach((date) => {
            const entry: any = { date };
            brands.forEach((brand) => {
                const brandData = data.find(
                    (d) => d.date === date && d.brand === brand
                );
                entry[brand as string] = brandData
                    ? Number(brandData.revenue)
                    : 0;
            });
            result.push(entry);
        });

        return result;
    }

    // ✅ Helper: Calculate Growth Percentage
    private calculateGrowth(current: number, previous: number): number {
        if (previous === 0) return current > 0 ? 100 : 0;
        return Number((((current - previous) / previous) * 100).toFixed(1));
    }

    // ✅ Helper: Get Previous Period Data (simplified)
    private async getPreviousPeriodData(startDate: Date, dateRange: string) {
        // This is a simplified version - you might want to store historical data
        const previousStart = new Date(startDate);
        previousStart.setDate(
            previousStart.getDate() - (dateRange === "7d" ? 7 : 30)
        );
        const previousEnd = new Date(startDate);
        const [revenue, sales, customers, conversion] = await Promise.all([
            db
                .select({ total: sum(orders.totalAmount) })
                .from(orders)
                .where(
                    and(
                        gte(orders.createdAt, previousStart),
                        gte(previousEnd, orders.createdAt)
                    )
                )
                .then((res) => Number(res[0]?.total || 0)),
            db
                .select({ total: sum(orders.totalAmount) })
                .from(orders)
                .where(
                    and(
                        gte(orders.createdAt, previousStart),
                        gte(previousEnd, orders.createdAt)
                    )
                )
                .then((res) => Number(res[0]?.total || 0)),
            db
                .select({ count: count() })
                .from(orders)
                .where(
                    and(
                        gte(orders.createdAt, previousStart),
                        gte(previousEnd, orders.createdAt)
                    )
                )
                .then((res) => res[0]?.count || 0),
            Promise.resolve(0), // Simplified conversion rate
        ]);

        return { revenue, sales, customers, conversion };
    }

    async getProcuctReturnExchangePolicyByProductId() {}
}

export const productQueries = new ProductQuery();
