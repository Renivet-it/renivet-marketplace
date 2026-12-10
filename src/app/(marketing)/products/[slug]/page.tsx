import { randomUUID } from "crypto";
import { captureAndScheduleViewContentCapiAfterResponse } from "@/actions/analytics";
import { GeneralShell } from "@/components/globals/layouts";
import {
    buildBreadcrumbJsonLd,
    StorefrontBreadcrumbs,
} from "@/components/globals/layouts/shop/StorefrontBreadcrumbs";
import { ProductPage } from "@/components/products/product";
import { TrackViewContent } from "@/components/shop/facebook-pixel-events"; // Import the new component
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { BRAND_EVENTS } from "@/config/brand";
import { siteConfig } from "@/config/site";
import { buildFbcFromFbclid } from "@/lib/analytics/meta-event-quality";
import { productQueries } from "@/lib/db/queries";
import { userQueries } from "@/lib/db/queries/user";
import {
    analytics,
    userCartCache,
    userWishlistCache,
} from "@/lib/redis/methods";
import { getHistoricalProductSlug } from "@/lib/services/product-slug-migration";
import { buildCategoryUrl } from "@/lib/shop/category-url";
import { cn, getAbsoluteURL } from "@/lib/utils";
import { currentUser } from "@clerk/nextjs/server";
import { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";
import { after } from "next/server";
import { Suspense } from "react";

interface PageProps {
    params: Promise<{
        slug: string;
    }>;
    searchParams: Promise<{
        fbclid?: string | string[];
    }>;
}

const FALLBACK_IMAGE_URL =
    "https://4o4vm2cu6g.ufs.sh/f/HtysHtJpctzNNQhfcW4g0rgXZuWwadPABUqnljV5RbJMFsx1";

function getProductAvailability(product: {
    productHasVariants?: boolean;
    quantity?: number | null;
    variants?: Array<{ quantity?: number | null; isDeleted?: boolean }>;
}) {
    const totalVariantStock =
        product.variants
            ?.filter((variant) => !variant.isDeleted)
            .reduce((sum, variant) => sum + (variant.quantity ?? 0), 0) ?? 0;
    const availableStock = product.productHasVariants
        ? totalVariantStock
        : (product.quantity ?? 0);

    return availableStock > 0 ? "in stock" : "out of stock";
}

// ------------------
// 🔹 generateMetadata with OG + product meta tags
// ------------------
export async function generateMetadata({
    params,
}: PageProps): Promise<Metadata> {
    const { slug } = await params;

    const existingProduct = await productQueries.getProductBySlug({
        slug,
        verificationStatus: "approved",
        isPublished: true,
    });
    if (!existingProduct) {
        const historical = await getHistoricalProductSlug(slug);
        if (historical) {
            const migratedProduct = await productQueries.getProductBySlug({
                slug: historical.newSlug,
                verificationStatus: "approved",
                isPublished: true,
            });
            if (migratedProduct) {
                return {
                    title: migratedProduct.metaTitle || migratedProduct.title,
                    description:
                        migratedProduct.metaDescription ||
                        migratedProduct.description ||
                        "",
                    alternates: {
                        canonical: getAbsoluteURL(
                            `/products/${historical.newSlug}`
                        ),
                    },
                };
            }
        }
        return {
            title: "Product not found",
            description: "The requested product was not found.",
        };
    }

    const retailerItemId = existingProduct.id;
    const priceInRupees = existingProduct.costPerItem
        ? (existingProduct.costPerItem / 100).toFixed(2)
        : existingProduct.variants?.[0]?.price
          ? (existingProduct.variants[0].price / 100).toFixed(2)
          : "0.00";
    const availability = getProductAvailability(existingProduct);
    const image =
        existingProduct.media?.[0]?.mediaItem?.url ?? FALLBACK_IMAGE_URL;
    const url = getAbsoluteURL(`/products/${slug}`);

    return {
        title: !!existingProduct.metaTitle?.length
            ? existingProduct.metaTitle
            : `${existingProduct.title} by ${existingProduct.brand.name}`,
        description: !!existingProduct.metaDescription?.length
            ? existingProduct.metaDescription
            : existingProduct.description,
        alternates: { canonical: url },
        authors: [
            {
                name: existingProduct.brand.name,
                url: getAbsoluteURL(`/brands/${existingProduct.brand.id}`),
            },
        ],
        openGraph: {
            type: "website", // changed from product to website
            locale: "en_US",
            url,
            title: !!existingProduct.metaTitle?.length
                ? existingProduct.metaTitle
                : `${existingProduct.title} by ${existingProduct.brand.name}`,
            description:
                (!!existingProduct.metaDescription?.length
                    ? existingProduct.metaDescription
                    : existingProduct.description) ?? "",
            siteName: siteConfig.name,
            images: [
                {
                    url: image,
                    alt:
                        existingProduct.media?.[0]?.mediaItem?.alt ??
                        existingProduct.title,
                    height: 1000,
                    width: 1000,
                },
            ],
        },
        twitter: {
            card: "summary_large_image",
            title: !!existingProduct.metaTitle?.length
                ? existingProduct.metaTitle
                : `${existingProduct.title} by ${existingProduct.brand.name}`,
            description:
                (!!existingProduct.metaDescription?.length
                    ? existingProduct.metaDescription
                    : existingProduct.description) ?? "",
            images: [
                {
                    url: image,
                    alt:
                        existingProduct.media?.[0]?.mediaItem?.alt ??
                        existingProduct.title,
                    height: 1000,
                    width: 1000,
                },
            ],
        },
        // 🔹 Meta requires these product tags
        other: {
            "product:retailer_item_id": retailerItemId,
            "product:availability": availability,
            "product:price:amount": priceInRupees,
            "product:price:currency": "INR",
            "product:brand": existingProduct.brand?.name ?? siteConfig.name,
            "product:condition": "new",
        },
    };
}

// ------------------
// 🔹 Main Page
// ------------------
export default function Page({ params, searchParams }: PageProps) {
    return (
        <GeneralShell>
            <Suspense fallback={<ProductSkeleton />}>
                <ProductFetch params={params} searchParams={searchParams} />
            </Suspense>
        </GeneralShell>
    );
}

// ------------------
// 🔹 ProductFetch (server)
// ------------------
async function ProductFetch({ params, searchParams }: PageProps) {
    const { slug } = await params;
    const { fbclid } = await searchParams;
    const user = await currentUser();
    const userId = user?.id;

    const [existingProduct, userWishlist, userCart] = await Promise.all([
        productQueries.getProductBySlug({
            slug,
            verificationStatus: "approved",
            isPublished: true,
        }),
        userId ? userWishlistCache.get(userId) : undefined,
        userId ? userCartCache.get(userId) : undefined,
    ]);
    if (!existingProduct) {
        const historical = await getHistoricalProductSlug(slug);
        if (historical) {
            const query = new URLSearchParams();
            if (typeof fbclid === "string") query.set("fbclid", fbclid);
            permanentRedirect(
                `/products/${historical.newSlug}${query.toString() ? `?${query.toString()}` : ""}`
            );
        }
        notFound();
    }

    const productViewEvent = {
        userId: userId ?? "Unknown",
        productId: existingProduct.id,
        productName: existingProduct.title,
        url: getAbsoluteURL(`/products/${slug}`),
    };
    after(async () => {
        try {
            await analytics.track({
                namespace: BRAND_EVENTS.PRODUCT.VIEWED,
                brandId: existingProduct.brand.id,
                event: productViewEvent,
            });
        } catch (error) {
            console.warn("Could not record product view in Redis", {
                type: error instanceof Error ? error.name : typeof error,
            });
        }
    });

    productQueries
        .trackProductView(existingProduct.id, existingProduct.brand.id, userId)
        .catch((error) =>
            console.error("Failed to record product view event:", error)
        );

    const retailerItemId = existingProduct.id;
    const priceInRupees = existingProduct.costPerItem
        ? (existingProduct.costPerItem / 100).toFixed(2)
        : existingProduct.variants?.[0]?.price
          ? (existingProduct.variants[0].price / 100).toFixed(2)
          : "0.00";

    // 🔹 Generate Event ID for Deduplication
    const availability = getProductAvailability(existingProduct);
    const eventId = randomUUID();

    // 🔹 Fetch User Details for Address if available
    let dbUser = null;
    if (userId) {
        try {
            dbUser = await userQueries.getUser(userId);
        } catch (error) {
            console.error("Error fetching db user:", error);
        }
    }

    const primaryAddress =
        dbUser?.addresses?.find((a) => a.isPrimary) || dbUser?.addresses?.[0];

    // 🔹 Trigger CAPI Event (Server-Side) - Fire and Forget
    const userData = {
        em: user?.emailAddresses?.[0]?.emailAddress,
        ph: user?.phoneNumbers?.[0]?.phoneNumber || primaryAddress?.phone,
        fn: user?.firstName ?? undefined,
        ln: user?.lastName ?? undefined,
        ct: primaryAddress?.city,
        st: primaryAddress?.state,
        zp: primaryAddress?.zip,
        external_id: user?.id,
        fb_login_id: user?.externalAccounts.find(
            (acc) => acc.provider === "oauth_facebook"
        )?.externalId,
    };
    const fbc = buildFbcFromFbclid({
        fbclid: typeof fbclid === "string" ? fbclid : undefined,
    });

    await captureAndScheduleViewContentCapiAfterResponse(
        after,
        eventId,
        userData,
        {
            content_ids: [existingProduct.id],
            content_name: existingProduct.title,
            content_type: existingProduct.productHasVariants
                ? "product_group"
                : "product",
            content_category: existingProduct.brand?.name || "Unknown Brand",
            value: parseFloat(priceInRupees),
            currency: "INR",
        },
        getAbsoluteURL(`/products/${slug}`),
        fbc ? { fbc } : undefined
    );

    const jsonLd = {
        "@context": "https://schema.org",
        "@type": "Product",
        sku: retailerItemId,
        name: existingProduct.title,
        image: [
            existingProduct.media?.[0]?.mediaItem?.url ?? FALLBACK_IMAGE_URL,
        ],
        description: existingProduct.description ?? "",
        brand: {
            "@type": "Brand",
            name: existingProduct.brand?.name ?? siteConfig.name,
        },
        condition: "new",
        offers: {
            "@type": "Offer",
            price: priceInRupees,
            priceCurrency: "INR",
            availability,
            url: getAbsoluteURL(`/products/${slug}`),
        },
    };
    const breadcrumbItems = [
        { label: "Home", href: "/" },
        { label: "Shop", href: "/shop" },
        {
            label: existingProduct.category.name,
            href: buildCategoryUrl(existingProduct.category.slug),
        },
        {
            label: existingProduct.subcategory.name,
            href: buildCategoryUrl(existingProduct.category.slug, {
                subCategoryId: existingProduct.subcategoryId,
            }),
        },
        {
            label: existingProduct.productType.name,
            href: buildCategoryUrl(existingProduct.category.slug, {
                subCategoryId: existingProduct.subcategoryId,
                productTypeId: existingProduct.productTypeId,
            }),
        },
        {
            label: existingProduct.title,
            href: `/products/${slug}`,
        },
    ];
    const breadcrumbJsonLd = buildBreadcrumbJsonLd(breadcrumbItems);

    return (
        <>
            <div className="mx-auto w-full max-w-[1440px] px-4 pb-3 pt-4 md:px-8">
                <StorefrontBreadcrumbs items={breadcrumbItems} />
            </div>
            <ProductPage
                product={existingProduct}
                initialWishlist={userWishlist}
                initialCart={userCart}
                userId={userId ?? undefined}
            />
            <Separator />
            {/* Inject JSON-LD schema */}
            <script
                type="application/ld+json"
                dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
            />
            <script
                type="application/ld+json"
                dangerouslySetInnerHTML={{
                    __html: JSON.stringify(breadcrumbJsonLd),
                }}
            />
            <TrackViewContent
                product={existingProduct}
                userData={userData}
                eventId={eventId}
            />
        </>
    );
}

// ------------------
// 🔹 Loading skeleton
// ------------------
function ProductSkeleton() {
    return (
        <div className="flex flex-col gap-5 md:flex-row">
            <div className="grid basis-3/5 grid-cols-1 gap-5 md:grid-cols-2">
                {[...Array(5)].map((_, i) => (
                    <Skeleton
                        key={i}
                        className="aspect-[3/4] overflow-hidden"
                    />
                ))}
            </div>

            <div className="w-px bg-border" />

            <div className="basis-2/5 space-y-3 md:space-y-5">
                <div className="space-y-3">
                    <div className="flex items-start justify-between gap-4">
                        <div className="flex w-full flex-col gap-1">
                            {[...Array(2)].map((_, i) => (
                                <Skeleton
                                    key={i}
                                    className={cn(
                                        "h-10 w-1/3",
                                        i === 0 && "w-full"
                                    )}
                                />
                            ))}
                        </div>
                        <div>
                            <Skeleton className="size-8" />
                        </div>
                    </div>
                    <Skeleton className="h-7 w-24" />
                </div>

                <Separator />

                <div className="w-full space-y-1">
                    <Skeleton className="h-10 w-28" />
                    <Skeleton className="h-5 w-32" />
                </div>

                <div className="space-y-4">
                    <Skeleton className="h-6 w-28" />
                    <div className="flex flex-wrap gap-2">
                        {[...Array(3)].map((_, i) => (
                            <div
                                key={i}
                                className="flex flex-col items-center gap-2"
                            >
                                <Skeleton className="size-12 rounded-full" />
                                <Skeleton className="h-4 w-10" />
                            </div>
                        ))}
                    </div>
                </div>

                <Separator />

                <div className="space-y-4">
                    <Skeleton className="h-6 w-32" />
                    <div className="flex flex-wrap gap-2">
                        {[...Array(5)].map((_, i) => (
                            <Skeleton
                                key={i}
                                className="size-12 rounded-full"
                            />
                        ))}
                    </div>
                </div>

                <div className="flex flex-col gap-2 md:flex-row md:gap-4">
                    <Skeleton className="h-11 w-full md:h-12 md:basis-2/3" />
                    <Skeleton className="h-11 w-full md:h-12 md:basis-1/3" />
                </div>

                <Separator />

                <div className="space-y-2">
                    <div className="space-y-1">
                        {[...Array(3)].map((_, i) => (
                            <Skeleton
                                key={i}
                                className={cn("h-5 w-full", i === 2 && "w-1/2")}
                            />
                        ))}
                    </div>
                    <div className="space-y-1">
                        {[...Array(4)].map((_, i) => (
                            <Skeleton
                                key={i}
                                className={cn("h-5 w-full", i === 3 && "w-1/3")}
                            />
                        ))}
                    </div>
                </div>
            </div>
        </div>
    );
}
