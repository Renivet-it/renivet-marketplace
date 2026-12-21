import { BitFieldSitePermission } from "@/config/permissions";
import {
    createRewearPickupRequestSchema,
    processRewearPickupRequestSchema,
} from "@/lib/validations";
import { z } from "zod";
import {
    createTRPCRouter,
    isTRPCAuth,
    protectedProcedure,
    publicProcedure,
} from "../../trpc";
import { buildRewearPickupAdminNotification } from "@/lib/rewear/notifications";
import { notifyAdmins } from "@/lib/support/utils";
import { deliverRewearKarmaEmail } from "@/lib/rewear/karma-email";
import { TRPCError } from "@trpc/server";

export const rewearRouter = createTRPCRouter({
    createPickupRequest: publicProcedure
        .input(createRewearPickupRequestSchema)
        .mutation(async ({ ctx, input }) => {
            const request = await ctx.queries.rewearPickupRequests.create(input);

            const notification = buildRewearPickupAdminNotification(request);
            const [delivery] = await Promise.allSettled([
                notifyAdmins({
                    ...notification,
                }),
            ]);

            if (delivery.status === "rejected") {
                console.error(
                    "Failed to notify admins about a ReWear pickup request:",
                    delivery.reason
                );
            }

            return request;
        }),
    listPickupRequests: protectedProcedure
        .input(
            z.object({
                limit: z.number().int().positive().max(100).default(25),
                page: z.number().int().positive().default(1),
                search: z.string().trim().optional(),
            })
        )
        .use(isTRPCAuth(BitFieldSitePermission.MANAGE_REWEAR))
        .query(({ ctx, input }) =>
            ctx.queries.rewearPickupRequests.list(input)
        ),
    processPickupRequest: protectedProcedure
        .input(processRewearPickupRequestSchema)
        .use(isTRPCAuth(BitFieldSitePermission.MANAGE_REWEAR))
        .mutation(async ({ ctx, input }) => {
            if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED" });
            try {
                const result = await ctx.queries.rewearPickupRequests.process(
                    input,
                    ctx.user.id
                );
                let deliveryStatus = null;
                if (result.emailOutboxId) {
                    try {
                        const delivery = await deliverRewearKarmaEmail(result.emailOutboxId);
                        deliveryStatus = delivery.deliveryStatus;
                    } catch {
                        console.error("Could not record ReWear notification outcome", { outboxId: result.emailOutboxId });
                    }
                }
                return { ...result, deliveryStatus };
            } catch (error) {
                if (error instanceof TRPCError) throw error;
                throw new TRPCError({
                    code: "BAD_REQUEST",
                    message:
                        error instanceof Error
                            ? error.message
                            : "Could not process ReWear pickup request",
                    cause: error,
                });
            }
        }),
    retryImpactEmail: protectedProcedure
        .input(z.object({ outboxId: z.string().uuid() }))
        .use(isTRPCAuth(BitFieldSitePermission.MANAGE_REWEAR))
        .mutation(async ({ ctx, input }) => {
            const queued = await ctx.queries.rewearPickupRequests.queueEmailRetry(
                input.outboxId
            );
            if (!queued) {
                throw new TRPCError({
                    code: "NOT_FOUND",
                    message: "No retryable ReWear notification was found",
                });
            }
            return deliverRewearKarmaEmail(input.outboxId);
        }),
    myKarmaWallet: protectedProcedure.query(({ ctx }) => {
        if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED" });
        return ctx.queries.rewearPickupRequests.getWallet(ctx.user.id);
    }),
    reserveKarmaCheckout: protectedProcedure
        .input(
            z.object({
                checkoutId: z.string().min(1).max(128),
                items: z.array(z.object({
                    productId: z.string().uuid(),
                    variantId: z.string().uuid().nullable().optional(),
                    quantity: z.number().int().positive().max(100),
                    isSwapRewardItem: z.boolean().optional(),
                    rewardValue: z.number().int().nonnegative().optional(),
                })).min(1).max(100),
                couponCode: z.string().trim().max(64).optional(),
                couponCodes: z.array(z.string().trim().min(1)).optional(),
            })
        )
        .mutation(({ ctx, input }) => {
            if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED" });
            return ctx.queries.karma.reserveCheckout({
                ...input,
                userId: ctx.user.id,
            });
        }),
    bindKarmaProviderOrder: protectedProcedure
        .input(
            z.object({
                checkoutId: z.string().min(1).max(128),
                providerOrderId: z.string().min(1).max(128),
            })
        )
        .mutation(({ ctx, input }) => {
            if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED" });
            return ctx.queries.karma.bindProviderOrder(
                input.checkoutId,
                ctx.user.id,
                input.providerOrderId
            );
        }),
    listKarmaRefundReviews: protectedProcedure
        .use(isTRPCAuth(BitFieldSitePermission.MANAGE_REWEAR))
        .query(({ ctx }) => ctx.queries.karma.listRefundReviews()),
    listStuckKarmaReservations: protectedProcedure
        .use(isTRPCAuth(BitFieldSitePermission.MANAGE_REWEAR))
        .query(({ ctx }) => ctx.queries.karma.listStuckReservations(60, 100)),
    resolveKarmaRefundReview: protectedProcedure
        .input(z.object({
            redemptionId: z.string().uuid(),
            eligibleMerchandiseRefundedPaise: z.number().int().nonnegative(),
            reason: z.string().trim().min(3).max(500),
        }))
        .use(isTRPCAuth(BitFieldSitePermission.MANAGE_REWEAR))
        .mutation(({ ctx, input }) => {
            if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED" });
            return ctx.queries.karma.resolveRefundReview({ ...input, actorUserId: ctx.user.id });
        }),
});
