import { sendBrandOrderNotificationEmail } from "@/actions/send-brand-order-notification-email";
import { sendOrderConfirmationEmail } from "@/actions/send-order-confirmation-email";
import { BRAND_EVENTS } from "@/config/brand";
import { DEFAULT_MESSAGES } from "@/config/const";
import { BitFieldSitePermission } from "@/config/permissions";
import { capturePurchaseCompleted } from "@/lib/analytics/purchase-events";
import {
    getCouponCombinationError,
    KARMA_COUPON_CONFLICT,
} from "@/lib/checkout/shared";
import { canPlaceCustomerOrder } from "@/lib/customer-order-access";
import { db } from "@/lib/db";
import { productQueries, refundQueries } from "@/lib/db/queries";
import { orderShipments } from "@/lib/db/schema/order-shipment";
import {
    appendCancellationEvidence,
    extractDelhiveryShipmentStatus,
    isExplicitCancellationSuccess,
    isTerminalCancellationStatus,
} from "@/lib/delhivery/cancellation";
import {
    cancelOrder as cancelDelhiveryOrder,
    createOrder as createDelhiveryOrder,
    getCancellationTracking,
    getShippingCharge,
} from "@/lib/delhivery/orders";
import { resolveDelhiveryUrl } from "@/lib/delhivery/url";
import { shouldRunExternalSideEffects } from "@/lib/external-side-effects";
import { computeCheckoutTaxLines } from "@/lib/finance/calculations";
import {
    auditEntityChange,
    createOperationalAlert,
} from "@/lib/monitoring-sla/audit";
import { posthog } from "@/lib/posthog/server";
import { razorpay } from "@/lib/razorpay";
import {
    analytics,
    brandCache,
    categoryCache,
    userCartCache,
} from "@/lib/redis/methods";
import { swapRewardService } from "@/lib/services/swap-reward";
import { shiprocket } from "@/lib/shiprocket";
import {
    createTRPCRouter,
    isTRPCAuth,
    protectedProcedure,
} from "@/lib/trpc/trpc";
import {
    convertPaiseToRupees,
    formatPriceTag,
    generateOrderId,
    generatePickupLocationCode,
    generateReceiptId,
    getRawNumberFromPhone,
} from "@/lib/utils";
import {
    categorySchema,
    createOrderItemSchema,
    createOrderSchema,
    productSchema,
    updateOrderStatusSchema,
} from "@/lib/validations";
import { TRPCError } from "@trpc/server";
import axios from "axios";
import { format } from "date-fns";
import { and, eq, gte } from "drizzle-orm";
import { z } from "zod";

function resolveBrandPackingRule(product: any) {
    if (!product?.brand?.packingRules?.length) return null;

    return product.brand.packingRules.find(
        (rule: any) => rule.productTypeId === product.productTypeId
    );
}

async function createShiprocketOrderWithRetry(
    sr: any,
    srOrderRequest: any,
    retries = 3,
    delay = 1000
) {
    let lastError = null;

    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            const srOrder = await sr.requestCreateOrder(srOrderRequest);
            console.log(`✅ Shiprocket Attempt ${attempt}:`, srOrder);

            // ✅ Success case
            if (srOrder?.status === true && srOrder?.data) {
                return srOrder;
            }

            // ❌ Failure but no exception → throw full response so we can see full error
            console.warn(
                `⚠ Shiprocket responded with invalid data on attempt ${attempt}`,
                srOrder
            );
            lastError = srOrder;
            throw srOrder;
        } catch (error: any) {
            // ✅ Capture both thrown response objects and Axios errors
            const fullError = error?.response?.data || error;
            console.warn(
                `❌ Shiprocket error on attempt ${attempt}:`,
                fullError
            );
            lastError = fullError;
        }

        if (attempt < retries) {
            console.log(`🔄 Retrying in ${delay}ms...`);
            await new Promise((resolve) => setTimeout(resolve, delay));
        }
    }

    // 🚨 After all retries, throw the complete error object (not trimmed)
    throw lastError;
}

export const ordersRouter = createTRPCRouter({
    getOrders: protectedProcedure
        .input(
            z.object({
                limit: z.number().int().positive().optional(),
                page: z.number().int().positive().optional(),
                search: z.string().optional(),
                brandIds: z.array(productSchema.shape.brandId).optional(),
                startDate: z.string().optional(),
                endDate: z.string().optional(),
                statusTab: z
                    .enum([
                        "all",
                        "ready_to_pickup",
                        "pickup_scheduled",
                        "shipped",
                        "delivered",
                        "cancelled",
                        "rto",
                        "not_fulfilled",
                    ])
                    .optional(),
            })
        )

        .use(isTRPCAuth(BitFieldSitePermission.VIEW_ORDERS))
        .query(async ({ ctx, input }) => {
            const { queries } = ctx;

            const data = await queries.orders.getOrders({
                limit: input.limit ?? 10,
                page: input.page ?? 1,
                search: input.search,
                brandIds: input.brandIds,
                startDate: input.startDate,
                endDate: input.endDate,
                statusTab: input.statusTab,
            });
            return data;
        }),
    getOrderStatusCounts: protectedProcedure
        .input(
            z
                .object({
                    search: z.string().optional(),
                    brandIds: z.array(productSchema.shape.brandId).optional(),
                    startDate: z.string().optional(),
                    endDate: z.string().optional(),
                })
                .optional()
        )
        .use(isTRPCAuth(BitFieldSitePermission.VIEW_ORDERS))
        .query(async ({ ctx, input }) => {
            const { queries } = ctx;
            const counts = await queries.orders.getOrderStatusCounts(input);
            return counts;
        }),
    getOrdersByUserId: protectedProcedure

        .input(
            z.object({
                userId: z.string(),
                year: z.number().optional(),
            })
        )
        .use(({ input, ctx, next }) => {
            const { user } = ctx;
            if (user.id !== input.userId)
                throw new TRPCError({
                    code: "FORBIDDEN",
                    message: "You are not allowed to view this user's orders",
                });

            return next();
        })
        .query(async ({ input, ctx }) => {
            const { queries } = ctx;

            const data = await queries.orders.getOrdersByUserId(
                input.userId,
                input.year
            );
            return data;
        }),
    getOrder: protectedProcedure
        .input(
            z.object({
                id: z.string(),
            })
        )
        .query(async ({ input, ctx }) => {
            const { queries, user } = ctx;

            const data = await queries.orders.getOrderById(input.id);
            if (!data)
                throw new TRPCError({
                    code: "NOT_FOUND",
                    message: "Order not found",
                });

            if (data.userId !== user.id)
                throw new TRPCError({
                    code: "FORBIDDEN",
                    message: "You are not allowed to view this order",
                });

            return data;
        }),
    previewCheckoutTax: protectedProcedure
        .input(
            z.object({
                lines: z.array(
                    z.object({
                        lineId: z.string(),
                        hsnCode: z.string().optional().nullable(),
                        unitPricePaise: z.number().int().nonnegative(),
                        quantity: z.number().int().positive(),
                    })
                ),
                discountAmountPaise: z.number().int().nonnegative().default(0),
            })
        )
        .query(async ({ ctx, input }) => {
            const hsnRows = await ctx.queries.financeCompliance.listHsnMaster();
            const hsnRateByCode = new Map(
                hsnRows.map((row) => [row.hsnCode.trim(), row.gstRateBps])
            );
            const lines = computeCheckoutTaxLines(input.lines, {
                totalDiscountPaise: input.discountAmountPaise,
                hsnRateByCode,
            });

            return {
                totalTaxPaise: lines.reduce(
                    (sum: number, line: (typeof lines)[number]) =>
                        sum + line.taxPaise,
                    0
                ),
                lines,
            };
        }),
    createOrder: protectedProcedure
        .input(
            createOrderSchema.omit({ id: true, receiptId: true }).extend({
                items: z.array(
                    createOrderItemSchema
                        .omit({
                            orderId: true,
                        })
                        .extend({
                            brandId: z.string(),
                            price: productSchema.shape.price,
                            categoryId: categorySchema.shape.id,
                            isSwapRewardItem: z.boolean().optional(),
                            swapRewardRedemptionId: z
                                .string()
                                .uuid()
                                .optional(),
                        })
                ),
                coupon: z.string().trim().optional(),
                couponCodes: z.array(z.string().trim().min(1)).optional(),
                razorpayOrderId: z.string().optional(),
                razorpayPaymentId: z.string().optional(),
                intentId: z.string().optional(),
                isSwapRewardOrder: z.boolean().optional(),
                swapRewardRedemptionId: z.string().uuid().optional(),
                karmaCheckoutId: z.string().min(1).max(128).optional(),
            })
        )
        .use(({ ctx, input, next }) => {
            console.log("🧭 [STEP 0] Middleware: validating access for user", {
                inputUserId: input.userId,
                ctxUserId: ctx.user?.id,
                hasBrandOnUser: ctx.user?.brand !== null,
            });

            const { user } = ctx;
            const { userId } = input;

            if (user.id !== userId)
                throw new TRPCError({
                    code: "FORBIDDEN",
                    message:
                        "You are not allowed to create an order for another user",
                });
            if (!canPlaceCustomerOrder(user))
                throw new TRPCError({
                    code: "FORBIDDEN",
                    message:
                        "Only customer accounts can place orders. Please use a customer account.",
                });

            return next();
        })
        .mutation(async ({ input, ctx }) => {
            const { queries, user, db, schemas } = ctx;
            if (!user) throw new TRPCError({ code: "UNAUTHORIZED" });
            const {
                coupon,
                couponCodes: stackedCoupons,
                karmaCheckoutId,
                ...orderInput
            } = input;
            const couponCodes = [...(coupon ? [coupon] : []), ...(stackedCoupons ?? [])];
            const couponError = getCouponCombinationError(couponCodes, Boolean(karmaCheckoutId));
            if (couponError) {
                throw new TRPCError({ code: "BAD_REQUEST", message: couponError });
            }
            const hasCouponDiscount = couponCodes.length > 0 || input.couponDiscountAmount > 0;
            if (
                hasCouponDiscount &&
                (karmaCheckoutId ||
                    (input.razorpayOrderId &&
                        await queries.karma.getReservedByProviderOrder(input.razorpayOrderId)))
            ) {
                throw new TRPCError({ code: "BAD_REQUEST", message: KARMA_COUPON_CONFLICT });
            }
            const couponLabel = couponCodes.join(", ") || null;
            if (karmaCheckoutId) {
                await queries.karma.assertCheckoutBinding(
                    karmaCheckoutId,
                    user.id,
                    input.razorpayOrderId ?? ""
                );
            }
            console.log("🟢 Received intentId:", input.intentId);
            console.log("🟢 Received request :", input);
            const rewardItems = input.items.filter(
                (item) => item.isSwapRewardItem || input.isSwapRewardOrder
            );

            const rewardRedemptionIds = [
                ...new Set(
                    rewardItems
                        .map(
                            (item) =>
                                item.swapRewardRedemptionId ??
                                input.swapRewardRedemptionId
                        )
                        .filter((value): value is string => !!value)
                ),
            ];

            const rewardCheckoutMap = new Map<
                string,
                Awaited<
                    ReturnType<
                        typeof swapRewardService.getRewardCheckoutSelection
                    >
                >
            >();

            for (const redemptionId of rewardRedemptionIds) {
                const rewardCheckout =
                    await swapRewardService.getRewardCheckoutSelection(
                        user.id,
                        redemptionId
                    );
                rewardCheckoutMap.set(redemptionId, rewardCheckout);
            }

            if (input.isSwapRewardOrder) {
                const rewardCheckout = input.swapRewardRedemptionId
                    ? rewardCheckoutMap.get(input.swapRewardRedemptionId)
                    : null;

                if (!rewardCheckout) {
                    throw new TRPCError({
                        code: "BAD_REQUEST",
                        message: "Reward checkout session is missing",
                    });
                }

                if (input.items.length !== 1) {
                    throw new TRPCError({
                        code: "BAD_REQUEST",
                        message: "Reward checkout supports exactly one item",
                    });
                }

                if (input.totalAmount !== 0) {
                    throw new TRPCError({
                        code: "BAD_REQUEST",
                        message: "Reward checkout total must be zero",
                    });
                }

                if (couponCodes.length) {
                    throw new TRPCError({
                        code: "BAD_REQUEST",
                        message: "Coupons are not allowed on reward checkout",
                    });
                }
            }

            if (rewardItems.length > 1) {
                throw new TRPCError({
                    code: "BAD_REQUEST",
                    message:
                        "Only one reward item can be redeemed per checkout",
                });
            }

            if (
                rewardItems.some(
                    (item) =>
                        !(
                            item.swapRewardRedemptionId ??
                            input.swapRewardRedemptionId
                        )
                )
            ) {
                throw new TRPCError({
                    code: "BAD_REQUEST",
                    message: "Reward item is missing its redemption session",
                });
            }

            console.log(
                "🧩 [STEP 1] Mutation start: input received (redact sensitive as needed)"
            );
            console.log("🟢 Received intentId:", input.intentId);
            console.log("🟢 Input meta:", {
                itemsCount: input.items?.length,
                coupon: couponLabel,
                paymentMethod: input.paymentMethod ?? null,
                razorpayOrderId: input.razorpayOrderId,
                razorpayPaymentId: input.razorpayPaymentId,
                userId: input.userId,
                addressId: input.addressId,
            });
            console.log("🧩 [STEP 2] Validating shipping address for user", {
                userId: user.id,
                addressId: input.addressId,
            });

            const existingAddress = user.addresses.find(
                (add) => add.id === input.addressId
            );
            if (!existingAddress) {
                console.error("❌ [STEP 2] Address not found", {
                    userId: user.id,
                    addressId: input.addressId,
                });
                throw new TRPCError({
                    code: "NOT_FOUND",
                    message: "Address not found",
                });
            }
            console.log("✅ [STEP 2] Address found:", {
                addressId: existingAddress.id,
            });

            const existingCategories = await categoryCache.getAll();
            const cachedAllBrands = await brandCache.getAll();
            const brandIds = [
                ...new Set(input.items.map((item) => item.brandId)),
            ];
            console.log("🧩 [STEP 3] Brand IDs from items:", brandIds);

            const existingBrands = cachedAllBrands.filter((brand) =>
                brandIds.includes(brand.id)
            );
            console.log(
                "🧩 [STEP 3] Brands resolved:",
                existingBrands.map((b) => ({
                    id: b.id,
                    name: b.name,
                    rzpAccountId: b.rzpAccountId,
                }))
            );

            if (existingBrands.length !== brandIds.length)
                throw new TRPCError({
                    code: "NOT_FOUND",
                    message: "Order contains invalid brand(s)",
                });
            console.log(
                "🧩 [STEP 4] Checking brands for Razorpay linked accounts…"
            );

            // const brandsWithoutRzpAccount = existingBrands.filter(
            //     (brand) => brand.rzpAccountId === null
            // );

            // if (brandsWithoutRzpAccount.length > 0) {
            //     console.error(
            //         "❌ [STEP 4] Brands missing Razorpay accounts:",
            //         brandsWithoutRzpAccount.map((b) => ({
            //             id: b.id,
            //             name: b.name,
            //         }))
            //     );
            //     throw new TRPCError({
            //         code: "BAD_REQUEST",
            //         message: `Product(s) from brand(s) ${brandsWithoutRzpAccount.map((brand) => `'${brand.name}'`).join(", ")} do not meet the requirements to accept payments, please remove them from the order`,
            //     });
            // }
            console.log("✅ [STEP 4] All brands have Razorpay accounts");

            try {
                console.log(
                    "🧩 [STEP 5] Starting per-item order creation loop…",
                    { itemsCount: input.items.length }
                );

                const hsnRows =
                    await ctx.queries.financeCompliance.listHsnMaster();
                const hsnRateByCode = new Map(
                    hsnRows.map((row) => [row.hsnCode.trim(), row.gstRateBps])
                );
                const productDetailsByIndex = await Promise.all(
                    input.items.map(async (item) => {
                        const product = await queries.products.getProduct({
                            productId: item.productId,
                            isActive: true,
                            isDeleted: false,
                            isAvailable: true,
                            isPublished: true,
                            verificationStatus: "approved",
                        });

                        const variant =
                            item.variantId && product
                                ? product.variants.find(
                                      (v) => v.id === item.variantId
                                  )
                                : null;

                        return { product, variant };
                    })
                );
                const taxLines = computeCheckoutTaxLines(
                    input.items.map((item, index) => ({
                        lineId: String(index),
                        hsnCode:
                            productDetailsByIndex[index]?.variant?.hsCode ??
                            productDetailsByIndex[index]?.product?.hsCode ??
                            "",
                        unitPricePaise: Number(item.price ?? 0),
                        quantity: item.quantity,
                    })),
                    {
                        totalDiscountPaise: input.couponDiscountAmount,
                        hsnRateByCode,
                    }
                );
                const taxLinesById = new Map<string, (typeof taxLines)[number]>(
                    taxLines.map((line: (typeof taxLines)[number]) => [
                        line.lineId,
                        line,
                    ])
                );

                // NEW: Array to store all created orders
                const createdOrders = [];

                // NEW: Process each item individually to create a separate order
                for (const [index, item] of input.items.entries()) {
                    console.log(
                        "------------------------------------------------"
                    );
                    console.log(
                        "🛒 Creating new order for brand:",
                        item.brandId
                    );
                    console.log(
                        "📦 Intent ID attached to this order:",
                        input.intentId
                    );
                    const receiptId = generateReceiptId();
                    const brand = existingBrands.find(
                        (b) => b.id === item.brandId
                    );
                    if (!brand) {
                        console.warn(
                            `Brand not found for brandId: ${item.brandId}, skipping item`
                        );
                        continue;
                    }

                    // Generate a readable and concise order_id for this item
                    const orderId = generateOrderId(brand.name);
                    console.log("Creating order with new ID:", orderId);
                    const orderLineTotal = Number(
                        (item.price ?? 0) * item.quantity
                    );
                    const itemRewardRedemptionId =
                        item.swapRewardRedemptionId ??
                        (input.isSwapRewardOrder
                            ? input.swapRewardRedemptionId
                            : undefined);
                    const isRewardOrder =
                        !!item.isSwapRewardItem || !!input.isSwapRewardOrder;
                    const rewardCheckout = itemRewardRedemptionId
                        ? rewardCheckoutMap.get(itemRewardRedemptionId)
                        : null;
                    const taxLine = taxLinesById.get(String(index));
                    const lineDiscountAmount = isRewardOrder
                        ? orderLineTotal
                        : (taxLine?.discountPaise ?? 0);
                    const lineTaxAmount = isRewardOrder
                        ? 0
                        : (taxLine?.taxPaise ?? 0);
                    const lineTotalAmount = isRewardOrder
                        ? 0
                        : Math.max(
                              0,
                              (taxLine?.taxableValuePaise ?? orderLineTotal) +
                                  lineTaxAmount
                          );
                    const { product, variant } = productDetailsByIndex[
                        index
                    ] ?? {
                        product: null,
                        variant: null,
                    };

                    // NEW: Create order for this single item
                    const newOrder = await queries.orders.createOrder({
                        ...orderInput,
                        id: orderId,
                        receiptId,
                        providerOrderId: input.razorpayOrderId ?? null,
                        userId: user.id,
                        taxAmount: lineTaxAmount,
                        totalAmount: lineTotalAmount,
                        discountAmount: isRewardOrder ? lineDiscountAmount : 0,
                        couponCode: couponLabel,
                        couponDiscountAmount: isRewardOrder
                            ? 0
                            : lineDiscountAmount,
                        isSwapRewardOrder: isRewardOrder,
                        swapRewardCycle: isRewardOrder
                            ? rewardCheckout?.state.activeRewardCycle
                            : null,
                        rewardRedemptionId: itemRewardRedemptionId ?? null,
                    });
                    console.log(
                        "Database order created successfully:",
                        newOrder
                    );
                    // ✅ Log in ordersIntent table that order was created in your database
                    if (input.intentId) {
                        await db
                            .update(schemas.ordersIntent)
                            .set({
                                orderLog: {
                                    step: "order_created_in_database",
                                    status: "success",
                                    timestamp: new Date().toISOString(),
                                    details: {
                                        orderId: newOrder.id,
                                        brandId: item.brandId,
                                        totalAmount: newOrder.totalAmount,
                                    },
                                },
                            })
                            .where(eq(schemas.ordersIntent.id, input.intentId));
                    }

                    // NEW: Insert single order item
                    await db.insert(schemas.orderItems).values({
                        ...item,
                        orderId: orderId,
                    });
                    console.log("Order item inserted for order:", orderId);

                    // Clear user cart (do this once after all orders are created to avoid multiple calls)
                    // Moved outside the loop

                    if (await shouldRunExternalSideEffects()) {
                        try {
                            await sendBrandOrderNotificationEmail({
                                orderId: newOrder.id,
                                brand: {
                                    id: brand.id,
                                    email: brand.email,
                                    name: brand.name,
                                    street: existingAddress.street,
                                    city: existingAddress.city,
                                    state: existingAddress.state,
                                    zip: existingAddress.zip,
                                    country: "India",
                                    customerName:
                                        existingAddress.fullName.split(" ")[0],
                                },
                            });
                            console.log(
                                `Order confirmation email sent for order ${newOrder.id}`
                            );
                        } catch (emailError) {
                            console.error(
                                `Failed to send order confirmation email for order ${newOrder.id}:`,
                                emailError
                            );
                            // Log the error but don't fail the mutation
                        }
                    } else {
                        console.info(
                            `Skipping brand order email for ${newOrder.id}: external side effects are disabled.`
                        );
                    }
                    // const sr = await shiprocket();

                    //   // NEW: Process Shiprocket order for this single item
                    //   console.log(
                    //       `Processing Shiprocket order for brand: ${brand.name} (ID: ${item.brandId})`
                    //   );
                    const productDetails = { product, variant, item };
                    console.log(
                        `Product details for brand ${brand.name}:`,
                        productDetails
                    );

                    const dims = variant || product;
                    const orderDimensions = {
                        // @ts-ignore
                        weight: (dims.weight || 100) * item.quantity,
                        // @ts-ignore
                        length: dims.length || 100,
                        // @ts-ignore
                        width: dims.width || 100,
                        // @ts-ignore
                        height: (dims.height || 100) * item.quantity,
                    };
                    console.log(
                        `Order dimensions for brand ${brand.name}:`,
                        orderDimensions
                    );

                    // Ensure dimensions meet Shiprocket's minimum requirements
                    const validatedDimensions = {
                        weight: Math.max(orderDimensions.weight, 100), // Minimum 100 grams
                        length: Math.max(orderDimensions.length), // Minimum 100 cm
                        width: Math.max(orderDimensions.width), // Minimum 100 cm
                        height: Math.max(orderDimensions.height), // Minimum 100 cm
                    };
                    console.log(
                        `Validated dimensions for brand ${brand.name}:`,
                        validatedDimensions
                    );

                    const orderValue = (item.price || 0) * item.quantity;
                    console.log(
                        `Order value for brand ${brand.name}:`,
                        orderValue
                    );

                    const pickupLocation = generatePickupLocationCode({
                        brandId: item.brandId,
                        brandName: brand.name,
                    });
                    console.log(
                        `Generated pickup location for brand ${brand.name}:`,
                        pickupLocation
                    );

                    const orderItemsForShiprocket = [
                        {
                            name: product?.title || item.sku || "",
                            sku: item.sku || "",
                            units: item.quantity,
                            selling_price: Math.floor(
                                +convertPaiseToRupees(item.price || 0)
                            ),
                        },
                    ];
                    console.log(
                        `Order items for Shiprocket for brand ${brand.name}:`,
                        orderItemsForShiprocket
                    );

                    const packingRule = resolveBrandPackingRule(product);
                    const packingTypeName =
                        packingRule?.packingType?.name?.toLowerCase();

                    const isHardOrFragileBox =
                        packingTypeName === "hard box" ||
                        packingTypeName === "fragile box";
                    console.log("📦 Resolved packing rule:", packingRule);
                    const baseLength =
                        packingRule?.packingType?.baseLength ?? 0;

                    const baseWidth = packingRule?.packingType?.baseWidth ?? 0;

                    const baseHeight =
                        packingRule?.packingType?.baseHeight ?? 0;

                    const extraCm = packingRule?.packingType?.extraCm ?? 0;

                    const volumetricWeight =
                        (baseLength * baseWidth * baseHeight) / 5;
                    let finalVolumetricWeight = volumetricWeight;
                    if (isHardOrFragileBox) {
                        const boxLength =
                            packingRule?.packingType?.baseLength ?? 0;
                        const boxWidth =
                            packingRule?.packingType?.baseWidth ?? 0;
                        const boxHeight =
                            packingRule?.packingType?.baseHeight ?? 0;

                        const combinedLength =
                            validatedDimensions.length + boxLength;
                        const combinedWidth =
                            validatedDimensions.width + boxWidth;
                        const combinedHeight =
                            validatedDimensions.height + boxHeight;

                        // 🔥 ONLY HERE volumetric is recalculated
                        finalVolumetricWeight =
                            (combinedLength * combinedWidth * combinedHeight) /
                            5;
                    }

                    console.log("📐 Packing dimensions resolved:", {
                        baseLength,
                        baseWidth,
                        baseHeight,
                        extraCm,
                    });
                    try {
                        const reasons: string[] = [];
                        const violatedRules: string[] = [];

                        const actualWeight = validatedDimensions.weight; // grams
                        const volumetric = finalVolumetricWeight;

                        const { length, width, height } = validatedDimensions;

                        // Rule 1: Volumetric < Actual
                        if (volumetric < actualWeight) {
                            reasons.push(
                                "Volumetric weight is less than actual weight"
                            );
                            violatedRules.push("VOLUMETRIC_LESS_THAN_ACTUAL");
                        }

                        // Rule 2: Any dimension > 70 cm
                        if (length > 70 || width > 70 || height > 70) {
                            reasons.push("One or more dimensions exceed 70 cm");
                            violatedRules.push("OVERSIZE_DIMENSION");
                        }

                        // Rule 3: Any dimension < 4 cm
                        if (length < 4 || width < 4 || height < 4) {
                            reasons.push(
                                "One or more dimensions are less than 4 cm"
                            );
                            violatedRules.push("UNDERSIZE_DIMENSION");
                        }

                        // Rule 4: Small volume but heavy
                        const volume = length * width * height;
                        if (volume < 1000) {
                            reasons.push("Small volume but high weight");
                            violatedRules.push("HEAVY_SMALL_PACKAGE");
                        }

                        // ✅ INSERT ONLY IF VIOLATED
                        if (violatedRules.length > 0) {
                            await db
                                .insert(schemas.shipmentDiscrepancies)
                                .values({
                                    orderId: newOrder.id,
                                    productId: item.productId,
                                    brandId: item.brandId,
                                    brandPackingId: packingRule?.id ?? null,

                                    actualWeight,
                                    volumetricWeight: volumetric,

                                    length,
                                    width,
                                    height,

                                    reason: reasons.join(" | "),
                                    rulesViolated: violatedRules,
                                });

                            console.log("🚨 Shipment discrepancy logged", {
                                orderId: newOrder.id,
                                violatedRules,
                            });
                        }
                    } catch (discrepancyError) {
                        // 🔥 IMPORTANT: Never break order flow
                        console.error(
                            "Discrepancy logging failed:",
                            discrepancyError
                        );
                    }

                    const delhiveryPayload = {
                        pickup_location: {
                            name: pickupLocation, // must match registered Delhivery pickup name
                        },
                        shipments: [
                            {
                                name: existingAddress.fullName,
                                add: existingAddress.street,
                                city: existingAddress.city,
                                state: existingAddress.state,
                                country: "India",
                                pin: existingAddress.zip,
                                phone: String(
                                    getRawNumberFromPhone(existingAddress.phone)
                                ),
                                order: orderId,
                                payment_mode:
                                    input.paymentMethod === "COD"
                                        ? "COD"
                                        : "Prepaid",
                                total_amount: +convertPaiseToRupees(orderValue),
                                cod_amount:
                                    input.paymentMethod === "COD"
                                        ? +convertPaiseToRupees(orderValue)
                                        : 0,
                                products_desc:
                                    product?.title ||
                                    variant?.sku ||
                                    "General Product",
                                weight: finalVolumetricWeight, // grams → kg
                                shipment_length:
                                    validatedDimensions.length / 10, // cm → mm optional
                                shipment_width: validatedDimensions.width / 10,
                                shipment_height:
                                    validatedDimensions.height / 10,
                                quantity: String(item.quantity),
                                seller_name: brand.name,
                                seller_add:
                                    brand.address || "Warehouse Address",
                                return_name: brand.name,
                                return_add:
                                    brand.address || "Warehouse Address",
                                return_city: existingAddress.city,
                                return_phone: getRawNumberFromPhone(
                                    existingAddress.phone
                                ),
                                return_state: existingAddress.state,
                                return_country: "India",
                                return_pin: existingAddress.zip,
                                fragile_shipment: false,
                                plastic_packaging: false,
                            },
                        ],
                    };

                    console.log(
                        "🚀 Delhivery Order Payload:",
                        delhiveryPayload
                    );

                    const twoMinsAgo = new Date(Date.now() - 2 * 60 * 1000);

                    const intents = await db.query.ordersIntent.findMany({
                        where: gte(schemas.ordersIntent.createdAt, twoMinsAgo),
                    });

                    // ✅ Step 2: Find intent where productId matches current item.productId
                    let matchedIntent = null;

                    for (const intentRow of intents) {
                        if (intentRow.productId === item.productId) {
                            matchedIntent = intentRow;
                            break;
                        }
                    }

                    if (matchedIntent) {
                        console.log(
                            `✅ Matched intent ${matchedIntent.id} for product ${item.productId}`
                        );
                    } else {
                        console.log(
                            `⚠ No intent found for product ${item.productId} in last 2 mins`
                        );
                    }

                    try {
                        // const srOrder = await sr.requestCreateOrder(srOrderRequest);
                        // const srOrder = await createShiprocketOrderWithRetry(
                        //     sr,
                        //     srOrderRequest
                        // );
                        // console.log(
                        //     `Shiprocket order creation response for brand ${brand.name}:`,
                        //     srOrder
                        // );
                        const externalSideEffectsEnabled =
                            await shouldRunExternalSideEffects();
                        const srOrder = externalSideEffectsEnabled
                            ? await createDelhiveryOrder(delhiveryPayload)
                            : null;
                        if (!externalSideEffectsEnabled) {
                            console.info(
                                `Skipping Delhivery shipment creation for ${newOrder.id}: external side effects are disabled.`
                            );
                        }
                        console.log("✅ Delhivery Response:", srOrder);
                        let finalLength = baseLength;
                        let finalWidth = baseWidth;
                        let finalHeight = baseHeight;

                        if (isHardOrFragileBox) {
                            finalLength =
                                validatedDimensions.length + baseLength;
                            finalWidth = validatedDimensions.width + baseWidth;
                            finalHeight =
                                validatedDimensions.height + baseHeight;
                        }
                        if (matchedIntent) {
                            await db
                                .update(schemas.ordersIntent)
                                .set({
                                    shiprocketRequest: {
                                        ...(matchedIntent.shiprocketRequest ||
                                            {}),
                                        [newOrder.id]: delhiveryPayload, // Save full request
                                    },
                                    shiprocketResponse: {
                                        ...(matchedIntent.shiprocketResponse ||
                                            {}),
                                        [newOrder.id]: srOrder, // ✅ Save full Shiprocket response object here
                                    },
                                })
                                .where(
                                    eq(
                                        schemas.ordersIntent.id,
                                        matchedIntent.id
                                    )
                                );
                        }

                        console.log(
                            "📦 Checking Delhivery response success:",
                            srOrder?.data?.success
                        );

                        if (srOrder?.data?.success === true) {
                            const pkg = srOrder.data.packages?.[0];
                            console.log("📦 Extracted Delhivery Package:", pkg);

                            const shipment = await db
                                .insert(schemas.orderShipments)
                                .values({
                                    orderId: newOrder.id,
                                    brandId: item.brandId,

                                    // 🔄 Stored in old Shiprocket fields
                                    // shiprocketOrderId: pkg?.waybill || null, // using refnum as order reference
                                    // shiprocketShipmentId: pkg?.waybill || null, // using upload_wbn
                                    uploadWbn: srOrder.data.upload_wbn || null, // New field
                                    status: "pending",

                                    // courierCompanyId: pkg?.sort_code || null, // not exactly a company id but closest
                                    delhiveryClientId: pkg?.client || null,
                                    delhiverySortCode: pkg?.sort_code || null,
                                    courierName: "Delhivery", // fixed since courier is always Delhivery
                                    awbNumber: pkg?.waybill || null, // MAIN AWB FROM DELHIVERY
                                    isAwbGenerated: true,
                                    givenLength: finalLength,
                                    givenWidth: finalWidth,
                                    givenHeight: finalHeight,
                                })
                                .returning()
                                .then((res) => res[0]);

                            console.log(
                                "🚚 Delhivery shipment stored in DB:",
                                shipment
                            );

                            try {
                                const brandConfidential =
                                    await db.query.brandConfidentials.findFirst(
                                        {
                                            where: eq(
                                                schemas.brandConfidentials.id,
                                                item.brandId
                                            ),
                                        }
                                    );
                                const originPin = brandConfidential
                                    ? Number(
                                          brandConfidential.warehousePostalCode ||
                                              brandConfidential.postalCode
                                      )
                                    : null;
                                const destPin = Number(existingAddress.zip);

                                if (originPin && destPin) {
                                    const rateRes = await getShippingCharge({
                                        md: "E",
                                        cgm: Math.max(
                                            100,
                                            Math.round(finalVolumetricWeight)
                                        ),
                                        o_pin: originPin,
                                        d_pin: destPin,
                                        ss: "Delivered",
                                    });
                                    if (
                                        rateRes.success &&
                                        rateRes.totalAmount !== undefined
                                    ) {
                                        console.log(
                                            `🚚 Delhivery Shipping Charge estimate for order ${newOrder.id}: Rs. ${rateRes.totalAmount}`
                                        );
                                        const actualShippingChargeInPaise =
                                            Math.round(
                                                Number(rateRes.totalAmount) *
                                                    100
                                            );

                                        await db
                                            .update(schemas.orders)
                                            .set({
                                                deliveryAmount:
                                                    actualShippingChargeInPaise,
                                            })
                                            .where(
                                                eq(
                                                    schemas.orders.id,
                                                    newOrder.id
                                                )
                                            );
                                        console.log(
                                            `✅ Updated deliveryAmount for order ${newOrder.id} to ${actualShippingChargeInPaise} paise.`
                                        );
                                    } else {
                                        console.warn(
                                            `⚠ Failed to fetch Delhivery shipping charge for order ${newOrder.id}:`,
                                            rateRes.error
                                        );
                                    }
                                } else {
                                    console.warn(
                                        `⚠ Missing origin pin (${originPin}) or destination pin (${destPin}) for order ${newOrder.id}`
                                    );
                                }
                            } catch (chargeErr) {
                                console.error(
                                    `❌ Error fetching/saving Delhivery shipping charge for order ${newOrder.id}:`,
                                    chargeErr
                                );
                            }

                            // Fetch Order Items for this brand
                            const orderItemsForBrand = await db
                                .select({
                                    orderItem: schemas.orderItems,
                                    product: schemas.products,
                                })
                                .from(schemas.orderItems)
                                .where(
                                    and(
                                        eq(
                                            schemas.orderItems.orderId,
                                            newOrder.id
                                        ),
                                        eq(
                                            schemas.products.brandId,
                                            item.brandId
                                        )
                                    )
                                )
                                .innerJoin(
                                    schemas.products,
                                    eq(
                                        schemas.orderItems.productId,
                                        schemas.products.id
                                    )
                                );

                            console.log(
                                "🧾 Order items for shipment:",
                                orderItemsForBrand
                            );

                            if (orderItemsForBrand.length > 0) {
                                await db
                                    .insert(schemas.orderShipmentItems)
                                    .values(
                                        orderItemsForBrand.map((row) => ({
                                            shipmentId: shipment.id,
                                            orderItemId: row.orderItem.id,
                                        }))
                                    );
                                console.log(
                                    "🧾 Order Shipment Items inserted."
                                );
                            }
                        } else {
                            console.log(
                                "❌ Delhivery response failed:",
                                srOrder
                            );
                        }
                        // if (srOrder.status || srOrder.data) {
                        //     const shipment = await db
                        //         .insert(schemas.orderShipments)
                        //         .values({
                        //             orderId: newOrder.id,
                        //             brandId: item.brandId,
                        //             shiprocketOrderId: srOrder.data.order_id,
                        //             shiprocketShipmentId:
                        //                 srOrder.data.shipment_id,
                        //             status: "pending",
                        //             courierCompanyId:
                        //                 srOrder.data.courier_company_id || null,
                        //             courierName:
                        //                 srOrder.data.courier_name || null,
                        //             awbNumber: srOrder.data.awb_code || null,
                        //         })
                        //         .returning()
                        //         .then((res) => res[0]);

                        //     const orderItemsForBrand = await db
                        //         .select({
                        //             orderItem: schemas.orderItems,
                        //             product: schemas.products,
                        //         })
                        //         .from(schemas.orderItems)
                        //         .where(
                        //             and(
                        //                 eq(
                        //                     schemas.orderItems.orderId,
                        //                     newOrder.id
                        //                 ),
                        //                 eq(
                        //                     schemas.products.brandId,
                        //                     item.brandId
                        //                 )
                        //             )
                        //         )
                        //         .innerJoin(
                        //             schemas.products,
                        //             eq(
                        //                 schemas.orderItems.productId,
                        //                 schemas.products.id
                        //             )
                        //         );

                        //     if (orderItemsForBrand.length > 0) {
                        //         await db
                        //             .insert(schemas.orderShipmentItems)
                        //             .values(
                        //                 orderItemsForBrand.map((row) => ({
                        //                     shipmentId: shipment.id,
                        //                     orderItemId: row.orderItem.id,
                        //                 }))
                        //             );
                        //     }
                        // }
                    } catch (shiprocketError) {
                        console.log(
                            "Shiprocket actual error:",
                            shiprocketError
                        );

                        // ✅ Save to DB if needed
                        if (matchedIntent) {
                            await db
                                .update(schemas.ordersIntent)
                                .set({
                                    shiprocketRequest: delhiveryPayload,
                                    shiprocketResponse: {
                                        [newOrder.id]: shiprocketError,
                                    },
                                })
                                .where(
                                    eq(
                                        schemas.ordersIntent.id,
                                        matchedIntent.id
                                    )
                                );
                        }

                        console.error(
                            `Failed to create Shiprocket order for brand ${brand.name}:`,
                            shiprocketError
                        );
                    }
                    // NEW: Logic 1 - Validate and Deduct Stock
                    console.log(`Validating stock for order ${newOrder.id}`);
                    const isStockAvailable =
                        product &&
                        product.verificationStatus === "approved" &&
                        !product.isDeleted &&
                        product.isAvailable &&
                        (product.quantity
                            ? product.quantity >= item.quantity
                            : true) &&
                        (!variant ||
                            (variant &&
                                !variant.isDeleted &&
                                variant.quantity >= item.quantity));

                    if (!isStockAvailable) {
                        console.warn(
                            `Order ${newOrder.id} has insufficient stock`
                        );
                        throw new TRPCError({
                            code: "BAD_REQUEST",
                            message: "Insufficient stock for the item",
                        });
                    }

                    console.log(`Deducting stock for order ${newOrder.id}`);
                    const stockUpdate = [
                        {
                            productId: item.productId,
                            variantId: item.variantId ?? undefined, // Convert null to undefined
                            // @ts-ignore
                            quantity: item.quantity,
                        },
                    ];
                    console.log(stockUpdate, "stockUpdatestockUpdate");

                    try {
                        await queries.products.updateProductStock(stockUpdate);
                        console.log(
                            `Stock updated successfully for order ${newOrder.id}`
                        );
                    } catch (stockError) {
                        console.error(
                            `Failed to update stock for order ${newOrder.id}:`,
                            stockError
                        );
                        // throw new TRPCError({
                        //     code: "INTERNAL_SERVER_ERROR",
                        //     message: "Failed to update product stock",
                        // });
                    }

                    // NEW: Logic 2 - Set payment state based on payment method
                    const isCodPayment = input.paymentMethod === "COD";
                    const isRewardPayment = isRewardOrder;
                    console.log(
                        `Updating payment state for order ${newOrder.id} (COD: ${isCodPayment}, Reward: ${isRewardPayment})`
                    );
                    try {
                        await queries.orders.updateOrderStatus(newOrder.id, {
                            paymentId: isRewardPayment
                                ? (itemRewardRedemptionId ?? null)
                                : isCodPayment
                                  ? null
                                  : (input.razorpayPaymentId ?? null),
                            paymentMethod: isRewardPayment
                                ? "reward"
                                : isCodPayment
                                  ? "COD"
                                  : "online",
                            paymentStatus:
                                isRewardPayment || !isCodPayment
                                    ? "paid"
                                    : "pending",
                            status: "processing",
                        });
                        console.log(
                            `Order ${newOrder.id} payment status updated`
                        );
                    } catch (statusError) {
                        console.error(
                            `Failed to update order status for order ${newOrder.id}:`,
                            statusError
                        );
                        throw new TRPCError({
                            code: "INTERNAL_SERVER_ERROR",
                            message: "Failed to update order payment status",
                        });
                    }
                    // NEW: Track analytics for this order
                    const brandRevenue = (item.price ?? 0) * item.quantity;
                    await analytics.track({
                        namespace: BRAND_EVENTS.ORDER.CREATED,
                        brandId: item.brandId,
                        event: {
                            orderId: newOrder.id,
                            orderTotal: formatPriceTag(
                                +convertPaiseToRupees(newOrder.totalAmount),
                                true
                            ),
                            brandRevenue: formatPriceTag(
                                +convertPaiseToRupees(brandRevenue),
                                true
                            ),
                            orderItems: [
                                {
                                    productId: item.productId,
                                    variantId: item.variantId,
                                    quantity: item.quantity,
                                    sku: item.sku,
                                    price: formatPriceTag(
                                        +convertPaiseToRupees(item.price ?? 0),
                                        true
                                    ),
                                },
                            ],
                        },
                    });

                    // NEW: Send order confirmation email for this order
                    if (await shouldRunExternalSideEffects()) {
                        try {
                            await sendOrderConfirmationEmail({
                                orderId: newOrder.id,
                                user: {
                                    id: user.id,
                                    email: user.email,
                                    firstName: user.firstName,
                                    lastName: "",
                                },
                            });
                            console.log(
                                `Order confirmation email sent for order ${newOrder.id}`
                            );
                        } catch (emailError) {
                            console.error(
                                `Failed to send order confirmation email for order ${newOrder.id}:`,
                                emailError
                            );
                            // Log the error but don't fail the mutation
                        }
                    } else {
                        console.info(
                            `Skipping customer order email for ${newOrder.id}: external side effects are disabled.`
                        );
                    }

                    if (isRewardOrder && itemRewardRedemptionId) {
                        await swapRewardService.completeRewardRedemption({
                            userId: user.id,
                            redemptionId: itemRewardRedemptionId,
                            orderId: newOrder.id,
                        });
                    }

                    createdOrders.push(newOrder);
                }

                if (createdOrders.length > 0) {
                    const checkoutId =
                        input.intentId ??
                        createdOrders
                            .map((order: { id: string }) => order.id)
                            .join("|");

                    capturePurchaseCompleted(
                        (event) => posthog.capture(event),
                        {
                            checkoutId,
                            distinctId: user.id,
                            orderIds: createdOrders.map(
                                (order: { id: string }) => order.id
                            ),
                            productIds: input.items.map(
                                (item) => item.productId
                            ),
                            brandIds: input.items.map((item) => item.brandId),
                            totalAmountPaise: Number(input.totalAmount ?? 0),
                            totalItems: input.totalItems,
                            paymentMethod: input.paymentMethod ?? "unknown",
                        }
                    );
                }

                if (karmaCheckoutId) {
                    await queries.karma.attachCheckoutOrders(
                        karmaCheckoutId,
                        user.id,
                        createdOrders.map((order: { id: string }) => order.id)
                    );
                }

                // NEW: Clear user cart once after all orders are created
                if (!input.isSwapRewardOrder) {
                    await userCartCache.drop(user.id);
                    console.log("Cart cleared for user:", user.id);
                }

                if (couponCodes.length && !input.isSwapRewardOrder) {
                    await queries.coupons.incrementCouponUses(
                        couponCodes,
                        input.items.length
                    );
                }

                // NEW: Return all created orders
                return createdOrders;
            } catch (err) {
                console.error(err);
                throw new TRPCError({
                    code: "INTERNAL_SERVER_ERROR",
                    message: "Failed to create order(s)",
                });
            }
        }),
    updateOrderStatus: protectedProcedure
        .input(
            z.object({
                userId: z.string(),
                orderId: z.string(),
                values: updateOrderStatusSchema,
            })
        )
        .use(async ({ ctx, input, next }) => {
            const { user, queries } = ctx;

            const existingOrder = await queries.orders.getOrderById(
                input.orderId
            );
            if (!existingOrder)
                throw new TRPCError({
                    code: "NOT_FOUND",
                    message: "Order not found",
                });

            if (existingOrder.userId !== user.id)
                throw new TRPCError({
                    code: "FORBIDDEN",
                    message: "You are not allowed to update this order",
                });

            if (existingOrder.status === input.values.status)
                throw new TRPCError({
                    code: "BAD_REQUEST",
                    message: "Order is already in this status",
                });

            return next({
                ctx: {
                    ...ctx,
                    existingOrder,
                },
            });
        })
        .mutation(async ({ input, ctx }) => {
            const { queries, existingOrder } = ctx;
            if (
                input.values.status === "cancelled" &&
                !input.values.cancellationReasonCode
            ) {
                throw new TRPCError({
                    code: "BAD_REQUEST",
                    message: "Cancellation reason code is required",
                });
            }

            const updated = await queries.orders.updateOrderStatus(
                input.orderId,
                input.values
            );

            if (
                input.values.status === "cancelled" &&
                existingOrder.status === "delivered"
            ) {
                try {
                    await swapRewardService.revokeStampForOrder(
                        existingOrder.id,
                        input.values.cancellationReasonCode ??
                            input.values.manualOverrideReason ??
                            "order_cancelled"
                    );
                } catch (error) {
                    console.error("swap reward revoke failed", error);
                }
            }

            await auditEntityChange({
                actorId: ctx.user.id,
                actionType: "order_status_changed",
                entityType: "order",
                entityId: input.orderId,
                beforeValue: {
                    status: existingOrder.status,
                    paymentStatus: existingOrder.paymentStatus,
                },
                afterValue: {
                    status: updated.status,
                    paymentStatus: updated.paymentStatus,
                    cancellationReasonCode: updated.cancellationReasonCode,
                    manualOverrideReason: updated.manualOverrideReason,
                },
                reason:
                    input.values.cancellationReasonCode ??
                    input.values.manualOverrideReason ??
                    "order_status_update",
            });

            if (input.values.status === "cancelled") {
                const uniqueBrandIds = [
                    ...new Set(
                        existingOrder.items.map((item) => item.product.brandId)
                    ),
                ];

                await Promise.all(
                    uniqueBrandIds.map(async (brandId) => {
                        const brandItems = existingOrder.items.filter(
                            (item) => item.product.brandId === brandId
                        );

                        const brandRevenue = brandItems.reduce(
                            (acc, item) =>
                                acc +
                                (item.variant?.price ||
                                    item.product.price ||
                                    0) *
                                    item.quantity,
                            0
                        );

                        await analytics.track({
                            namespace: BRAND_EVENTS.ORDER.CANCELLED,
                            brandId,
                            event: {
                                orderId: existingOrder.id,
                                orderTotal: formatPriceTag(
                                    +convertPaiseToRupees(
                                        existingOrder.totalAmount
                                    ),
                                    true
                                ),
                                brandRevenue: formatPriceTag(
                                    +convertPaiseToRupees(brandRevenue),
                                    true
                                ),
                                orderItems: brandItems.map((item) => ({
                                    productId: item.product.id,
                                    variantId: item.variantId,
                                    quantity: item.quantity,
                                    price: formatPriceTag(
                                        +convertPaiseToRupees(
                                            item.variant?.price ||
                                                item.product.price ||
                                                0
                                        ),
                                        true
                                    ),
                                })),
                            },
                        });
                    })
                );
            }

            return true;
        }),
    bulkUpdateOrderStatus: protectedProcedure
        .input(
            z.object({
                userId: z.string(),
                orderIds: z.array(z.string()),
                values: updateOrderStatusSchema,
            })
        )
        .use(async ({ ctx, input, next }) => {
            const { user, queries } = ctx;
            if (user.id !== input.userId)
                throw new TRPCError({
                    code: "FORBIDDEN",
                    message: "You are not allowed to update this user's orders",
                });

            const existingOrders = await queries.orders.getOrdersByIds(
                input.orderIds
            );

            const nonExistingOrderIds = input.orderIds.filter(
                (id) => !existingOrders.map((order) => order.id).includes(id)
            );

            if (existingOrders.length !== input.orderIds.length)
                throw new TRPCError({
                    code: "NOT_FOUND",
                    message: `Order(s) not found: ${nonExistingOrderIds.join(", ")}`,
                });

            const isAllOrdersOfUser = existingOrders.every(
                (order) => order.userId === user.id
            );
            if (!isAllOrdersOfUser)
                throw new TRPCError({
                    code: "FORBIDDEN",
                    message: "You are not allowed to update this user's orders",
                });

            return next({
                ctx: {
                    ...ctx,
                    existingOrders,
                },
            });
        })
        .mutation(async ({ input, ctx }) => {
            const { existingOrders, queries } = ctx;
            if (
                input.values.status === "cancelled" &&
                !input.values.cancellationReasonCode
            ) {
                throw new TRPCError({
                    code: "BAD_REQUEST",
                    message: "Cancellation reason code is required",
                });
            }

            const updatedOrders = await queries.orders.bulkUpdateOrderStatus(
                existingOrders.map((order) => order.id),
                input.values
            );
            await Promise.all(
                updatedOrders.map((updated) => {
                    const before = existingOrders.find(
                        (order) => order.id === updated.id
                    );
                    return auditEntityChange({
                        actorId: ctx.user.id,
                        actionType: "order_status_changed",
                        entityType: "order",
                        entityId: updated.id,
                        beforeValue: before
                            ? {
                                  status: before.status,
                                  paymentStatus: before.paymentStatus,
                              }
                            : null,
                        afterValue: {
                            status: updated.status,
                            paymentStatus: updated.paymentStatus,
                            cancellationReasonCode:
                                updated.cancellationReasonCode,
                            manualOverrideReason: updated.manualOverrideReason,
                        },
                        reason:
                            input.values.cancellationReasonCode ??
                            input.values.manualOverrideReason ??
                            "bulk_order_status_update",
                    });
                })
            );

            return true;
        }),
    deleteOrder: protectedProcedure
        .input(
            z.object({
                orderId: z.string(),
            })
        )
        .mutation(async ({ input, ctx }) => {
            throw new TRPCError({
                code: "FORBIDDEN",
                message: "Order deletion is not available through this API.",
            });
        }),
    deleteItemFromCart: protectedProcedure
        .input(
            z.object({
                userId: z.string(),
            })
        )
        .mutation(async ({ input, ctx }) => {
            try {
                const { queries } = ctx;

                const deleteItemFromCart =
                    await queries.userCarts.dropActiveItemsFromCart(
                        ctx.user.id
                    );
                return deleteItemFromCart;
            } catch (error) {
                throw new Error(
                    error instanceof Error
                        ? error.message
                        : `Failed to delete cart ${input.userId}`
                );
            }
        }),
    updatePickupStatus: protectedProcedure
        .input(z.object({ orderId: z.string() }))
        .mutation(async ({ ctx, input }) => {
            await ctx.db
                .update(orderShipments)
                .set({
                    isPickupScheduled: true,
                    isAwbGenerated: true,
                })
                .where(eq(orderShipments.orderId, input.orderId));

            return { success: true };
        }),

    cancelOrder: protectedProcedure
        .input(
            z.object({
                userId: z.string(),
                orderId: z.string(),
            })
        )
        .use(async ({ ctx, input, next }) => {
            const { user, queries } = ctx;

            const existingOrder = await queries.orders.getOrderById(
                input.orderId
            );
            if (!existingOrder)
                throw new TRPCError({
                    code: "NOT_FOUND",
                    message: "Order not found",
                });

            if (existingOrder.userId !== user.id)
                throw new TRPCError({
                    code: "FORBIDDEN",
                    message: "You are not allowed to cancel this order",
                });

            return next({
                ctx: {
                    ...ctx,
                    existingOrder,
                },
            });
        })
        .mutation(async ({ ctx }) => {
            const { existingOrder, queries, db, schemas } = ctx;

            // Check if order can be cancelled
            if (!["pending", "processing"].includes(existingOrder.status)) {
                throw new TRPCError({
                    code: "BAD_REQUEST",
                    message: "This order cannot be cancelled",
                });
            }

            // Process refund if payment was made
            if (
                existingOrder.paymentStatus === "paid" &&
                existingOrder.paymentId
            ) {
                try {
                    const rzpRefund = await razorpay.payments.refund(
                        existingOrder.paymentId,
                        {
                            amount: existingOrder.totalAmount,
                            speed: "normal",
                            reverse_all: 1,
                            notes: {
                                reason: "Order cancelled by customer",
                                orderId: existingOrder.id,
                            },
                        }
                    );

                    await refundQueries.recordRefundEvent({
                        refundId: rzpRefund.id,
                        gatewayRefundId: rzpRefund.id,
                        userId: existingOrder.userId,
                        orderId: existingOrder.id,
                        paymentId: existingOrder.paymentId,
                        status: "pending",
                        amount: existingOrder.totalAmount,
                        paymentMethod: existingOrder.paymentMethod,
                    });

                    // Update payment status
                    existingOrder.paymentStatus = "refund_pending";
                } catch (error) {
                    console.error("Refund error details:", error);
                    throw new TRPCError({
                        code: "INTERNAL_SERVER_ERROR",
                        message: "Failed to process refund",
                    });
                }
            }

            const hasShiprocketShipment = existingOrder.shipments.some(
                (shipment) => !!shipment.shiprocketOrderId
            );
            const sr = hasShiprocketShipment ? await shiprocket() : null;

            // Cancel Delhivery / Shiprocket shipments and update status
            for (const shipment of existingOrder.shipments) {
                try {
                    // Delhivery cancellation (AWB / upload WBN)
                    const delhiveryTrackingIds = Array.from(
                        new Set(
                            [shipment.awbNumber, shipment.uploadWbn].filter(
                                (id): id is string => !!id
                            )
                        )
                    );
                    if (delhiveryTrackingIds.length > 0) {
                        let isCancelledInDelhivery = false;
                        let lastDelhiveryError: unknown = null;

                        for (const trackingId of delhiveryTrackingIds) {
                            try {
                                const cancelResponse =
                                    await cancelDelhiveryOrder(trackingId);
                                const attemptId = `${shipment.id}:${trackingId}`;
                                let evidence = appendCancellationEvidence(
                                    shipment.delhiveryTrackingJson,
                                    {
                                        attemptId,
                                        phase: "request",
                                        recordedAt: new Date().toISOString(),
                                        response: cancelResponse,
                                    }
                                );
                                await db
                                    .update(schemas.orderShipments)
                                    .set({
                                        delhiveryTrackingJson: evidence,
                                        updatedAt: new Date(),
                                    })
                                    .where(eq(schemas.orderShipments.id, shipment.id));
                                if (isExplicitCancellationSuccess(cancelResponse)) {
                                    const trackingResponse =
                                        await getCancellationTracking(trackingId);
                                    evidence = appendCancellationEvidence(evidence, {
                                        attemptId,
                                        phase: "verification",
                                        recordedAt: new Date().toISOString(),
                                        response: trackingResponse,
                                    });
                                    await db
                                        .update(schemas.orderShipments)
                                        .set({
                                            delhiveryTrackingJson: evidence,
                                            updatedAt: new Date(),
                                        })
                                        .where(eq(schemas.orderShipments.id, shipment.id));
                                    if (
                                        isTerminalCancellationStatus(
                                            extractDelhiveryShipmentStatus(
                                                trackingResponse
                                            )
                                        )
                                    ) {
                                        isCancelledInDelhivery = true;
                                        break;
                                    }
                                }

                                lastDelhiveryError = cancelResponse;
                            } catch (delhiveryError) {
                                lastDelhiveryError = delhiveryError;
                            }
                        }

                        if (!isCancelledInDelhivery) {
                            console.error(
                                `Delhivery cancellation failed for shipment ${shipment.id}`,
                                lastDelhiveryError
                            );
                            throw new Error(
                                "Failed to cancel shipment in Delhivery"
                            );
                        }
                    }

                    // Shiprocket cancellation (legacy shipments)
                    if (shipment.shiprocketOrderId && sr) {
                        await sr.deleteOrder({
                            ids: [shipment.shiprocketOrderId],
                        });
                    }

                    // Update shipment status
                    await db
                        .update(schemas.orderShipments)
                        .set({
                            status: "cancelled",
                            updatedAt: new Date(),
                        })
                        .where(eq(schemas.orderShipments.id, shipment.id));
                } catch {
                    await createOperationalAlert({
                        entityType: "order",
                        entityId: existingOrder.id,
                        type: "shipment_cancellation_divergence",
                        severity: "critical",
                        ownerRole: "order_manager",
                        title: "Delhivery cancellation requires reconciliation",
                        message: `Order ${existingOrder.id} has a shipment without a verified terminal carrier cancellation state.`,
                        dedupeKey: `delhivery:cancellation:${existingOrder.id}`,
                    });
                    throw new TRPCError({
                        code: "INTERNAL_SERVER_ERROR",
                        message: "Failed to cancel shipment",
                    });
                }
            }

            // Restore product stock
            const updateProductStockData = existingOrder.items.map((item) => {
                return {
                    productId: item.product.id,
                    variantId: item.variant?.id,
                    quantity: item.quantity,
                };
            });

            await productQueries.updateProductStock(updateProductStockData);

            const nextPaymentStatus =
                existingOrder.paymentStatus === "refund_pending"
                    ? "refund_pending"
                    : existingOrder.paymentStatus === "paid" &&
                        !!existingOrder.paymentId
                      ? "refund_pending"
                      : "failed";

            // Update order status
            await queries.orders.updateOrderStatus(existingOrder.id, {
                status: "cancelled",
                paymentStatus: nextPaymentStatus,
                paymentId: existingOrder.paymentId,
                paymentMethod: existingOrder.paymentMethod,
                cancellationReasonCode: "CAN_CUSTOMER_REQUEST",
                manualOverrideReason: "Order cancelled by customer",
            });
            await auditEntityChange({
                actorId: ctx.user.id,
                actionType: "order_cancelled",
                entityType: "order",
                entityId: existingOrder.id,
                beforeValue: {
                    status: existingOrder.status,
                    paymentStatus: existingOrder.paymentStatus,
                },
                afterValue: {
                    status: "cancelled",
                    paymentStatus: nextPaymentStatus,
                    cancellationReasonCode: "CAN_CUSTOMER_REQUEST",
                },
                reason: "CAN_CUSTOMER_REQUEST",
            });
            await createOperationalAlert({
                actorId: ctx.user.id,
                type: "order_cancelled",
                severity: "info",
                entityType: "order",
                entityId: existingOrder.id,
                title: "Order cancelled",
                message: `Order ${existingOrder.id} was cancelled by customer.`,
                ownerRole: "order_manager",
                dedupeKey: `order:cancelled:${existingOrder.id}`,
            });

            if (existingOrder.status === "delivered") {
                try {
                    await swapRewardService.revokeStampForOrder(
                        existingOrder.id,
                        "customer_cancelled_order"
                    );
                } catch (error) {
                    console.error("swap reward revoke failed", error);
                }
            }

            // Track analytics events
            const uniqueBrandIds = [
                ...new Set(
                    existingOrder.items.map((item) => item.product.brandId)
                ),
            ];

            await Promise.all(
                uniqueBrandIds.map(async (brandId) => {
                    const brandItems = existingOrder.items.filter(
                        (item) => item.product.brandId === brandId
                    );
                    const brandRevenue = brandItems.reduce(
                        (acc, item) =>
                            acc +
                            (item.variant?.price || item.product.price || 0) *
                                item.quantity,
                        0
                    );

                    await analytics.track({
                        namespace: BRAND_EVENTS.ORDER.CANCELLED,
                        brandId,
                        event: {
                            orderId: existingOrder.id,
                            orderTotal: formatPriceTag(
                                +convertPaiseToRupees(
                                    existingOrder.totalAmount
                                ),
                                true
                            ),
                            brandRevenue: formatPriceTag(
                                +convertPaiseToRupees(brandRevenue),
                                true
                            ),
                            orderItems: brandItems.map((item) => ({
                                productId: item.product.id,
                                variantId: item.variantId,
                                quantity: item.quantity,
                                price: formatPriceTag(
                                    +convertPaiseToRupees(
                                        item.variant?.price ||
                                            item.product.price ||
                                            0
                                    ),
                                    true
                                ),
                            })),
                        },
                    });
                })
            );

            return true;
        }),
    getOrderShipmentDetailsByShipmentId: protectedProcedure
        .input(
            z.object({
                shipmentId: z.number(),
            })
        )
        .query(async ({ input, ctx }) => {
            const { queries } = ctx;

            return queries.orders.getShipmentDetailsByShipmentId(
                input.shipmentId
            );
        }),

    /* --------------------------------------------------
   UPDATE DELHIVERY DIMENSIONS
-------------------------------------------------- */

    updateDelhiveryDimensions: protectedProcedure
        .input(
            z.object({
                orderId: z.string(),
                awbNumber: z.string(),
                length: z.number(),
                width: z.number(),
                height: z.number(),
                volumetricWeight: z.number(), // grams
            })
        )
        .mutation(async ({ input, ctx }) => {
            const {
                orderId,
                awbNumber,
                length,
                width,
                height,
                volumetricWeight,
            } = input;

            if (!awbNumber) {
                throw new Error("AWB number missing");
            }

            /* -----------------------------
       ✅ JSON BODY (NOT FORM DATA)
    ----------------------------- */
            const volbKg = volumetricWeight;

            // Force non-integer float
            const safeVolb = volbKg % 1 === 0 ? volbKg + 0.001 : volbKg;

            const payload = {
                waybill: awbNumber,
                shipment_length: length % 1 === 0 ? length + 0.1 : length,
                shipment_width: width % 1 === 0 ? width + 0.1 : width,
                shipment_height: height % 1 === 0 ? height + 0.1 : height,
                gm: safeVolb,
            };
            console.log(payload, "payloadpayloadpayload");
            const resp = await axios.post(
                resolveDelhiveryUrl(
                    process.env.DELHIVERY_BASE_URL,
                    "/api/p/edit"
                ),
                payload,
                {
                    headers: {
                        Authorization: `Token ${process.env.DELHIVERY_TOKEN}`,
                        "Content-Type": "application/json",
                    },
                }
            );

            console.log("📦 Delhivery UPDATE response →", resp.data);

            if (!resp.data || resp.data.status === "Failure") {
                throw new Error(
                    "Delhivery update failed: " + JSON.stringify(resp.data)
                );
            }

            // ✅ DB update
            await ctx.db
                .update(orderShipments)
                .set({
                    givenLength: length,
                    givenWidth: width,
                    givenHeight: height,
                    updatedAt: new Date(),
                })
                .where(eq(orderShipments.orderId, orderId));

            return { success: true };
        }),
});
