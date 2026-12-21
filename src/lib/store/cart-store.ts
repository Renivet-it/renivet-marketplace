import { create } from "zustand";
import { getCouponCombinationError, normalizeCouponCode } from "@/lib/checkout/shared";
import type { CouponWithCategory } from "@/lib/validations";

interface ShippingAddress {
    id: string;
    alias: string;
    aliasSlug: string;
    fullName: string;
    street: string;
    city: string;
    state: string;
    zip: string;
    phone: string;
    type: string;
    isPrimary: boolean;
}

interface CartStore {
    selectedShippingAddress: ShippingAddress | null;
    appliedCoupons: CouponWithCategory[];
    autoCouponSkippedTotal: number | null;
    setSelectedShippingAddress: (address: ShippingAddress) => void;
    addCoupon: (coupon: CouponWithCategory) => string | undefined;
    removeCoupon: (code: string) => void;
    skipAutoCoupon: (subtotal: number) => void;
}

export const useCartStore = create<CartStore>((set, get) => ({
    selectedShippingAddress: null,
    appliedCoupons: [],
    autoCouponSkippedTotal: null,
    addCoupon: (coupon) => {
        const { appliedCoupons } = get();
        const error = getCouponCombinationError([
            ...appliedCoupons.map(({ code }) => code),
            coupon.code,
        ]);
        if (error) return error;
        set({ appliedCoupons: [...appliedCoupons, coupon] });
    },
    removeCoupon: (code) =>
        set(({ appliedCoupons }) => ({
            appliedCoupons: appliedCoupons.filter(
                (coupon) => normalizeCouponCode(coupon.code) !== normalizeCouponCode(code)
            ),
        })),
    skipAutoCoupon: (subtotal) => set({ autoCouponSkippedTotal: subtotal }),
    setSelectedShippingAddress: (address) => set({ selectedShippingAddress: address }),
}));
