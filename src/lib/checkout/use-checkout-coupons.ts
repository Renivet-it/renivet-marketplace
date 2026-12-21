"use client";

import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { useCartStore } from "@/lib/store/cart-store";
import { trpc } from "@/lib/trpc/client";
import { handleClientError } from "@/lib/utils";
import {
    AUTO_COUPON_CODE,
    createRequestGuard,
    getAutoCouponAction,
    getCouponCombinationError,
    normalizeCouponCode,
    shouldAttemptAutoCoupon,
} from "./shared";

export function useCheckoutCoupons(
    subtotal: number,
    onApplied: () => void,
    enabled = true
) {
    const { appliedCoupons, autoCouponSkippedTotal, removeCoupon, skipAutoCoupon } =
        useCartStore();
    const autoCouponGuard = useRef(createRequestGuard());
    const failedAutoCouponTotal = useRef<number | null>(null);
    const { mutateAsync: validateCouponSilently } =
        trpc.general.coupons.validateCoupon.useMutation();
    const { mutate, isPending } = trpc.general.coupons.validateCoupon.useMutation({
        onMutate: () => ({ toastId: toast.loading("Validating coupon...") }),
        onSuccess: (coupon, _, { toastId }) => {
            const error = useCartStore.getState().addCoupon(coupon);
            if (error) {
                toast.error(error, { id: toastId });
                return;
            }
            toast.success("Coupon applied", { id: toastId });
            onApplied();
        },
        onError: (error, _, context) => handleClientError(error, context?.toastId),
    });

    useEffect(() => {
        if (!enabled) return;
        const codes = appliedCoupons.map(({ code }) => normalizeCouponCode(code));
        const appliedCode = codes.includes(AUTO_COUPON_CODE) ? AUTO_COUPON_CODE : codes[0];
        const action = getAutoCouponAction(subtotal, appliedCode);
        if (action.type === "clear") {
            removeCoupon(AUTO_COUPON_CODE);
            return;
        }
        if (
            action.type !== "apply" ||
            isPending ||
            autoCouponSkippedTotal === subtotal ||
            !shouldAttemptAutoCoupon(subtotal, failedAutoCouponTotal.current)
        ) return;

        const guard = autoCouponGuard.current;
        const requestId = guard.next();
        validateCouponSilently({ code: action.code, totalAmount: subtotal })
            .then((coupon) => {
                if (!guard.isCurrent(requestId)) return;
                const store = useCartStore.getState();
                if (!store.appliedCoupons.length && store.autoCouponSkippedTotal !== subtotal)
                    store.addCoupon(coupon);
            })
            .catch(() => {
                if (guard.isCurrent(requestId)) failedAutoCouponTotal.current = subtotal;
            });
        return () => guard.invalidate();
    }, [appliedCoupons, autoCouponSkippedTotal, enabled, isPending, removeCoupon, subtotal, validateCouponSilently]);

    return {
        isValidating: isPending,
        applyCoupon(code: string) {
            if (!enabled || isPending) return;
            const error = getCouponCombinationError([
                ...useCartStore.getState().appliedCoupons.map((coupon) => coupon.code),
                code,
            ]);
            if (error) {
                toast.error(error);
                return;
            }
            autoCouponGuard.current.invalidate();
            mutate({ code: code.trim(), totalAmount: subtotal });
        },
        removeAppliedCoupon(code: string) {
            skipAutoCoupon(subtotal);
            removeCoupon(code);
        },
    };
}
