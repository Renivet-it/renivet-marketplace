export function AppliedCoupons({
    coupons,
    onRemove,
    disabled,
}: {
    coupons: { code: string }[];
    onRemove: (code: string) => void;
    disabled?: boolean;
}) {
    return coupons.map(({ code }) => (
        <div key={code} className="mb-3 flex items-center justify-between rounded-lg border border-green-200 bg-green-50 px-3 py-2">
            <span className="text-xs font-semibold text-green-700">
                {code} applied
            </span>
            <button
                type="button"
                aria-label={`Remove coupon ${code}`}
                disabled={disabled}
                onClick={() => onRemove(code)}
                className="text-xs font-semibold uppercase text-red-500 hover:underline disabled:opacity-50"
            >
                Remove
            </button>
        </div>
    ));
}
