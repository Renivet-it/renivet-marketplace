export interface KarmaInvoicePayment {
    invoiceTotalPaise: number;
    discountPaise: number;
    paidOnlinePaise: number;
}

export function allocateKarmaInvoicePayments(
    orders: readonly { id: string; totalAmount: number }[],
    discountPaise: number,
    capturedPaise: number,
) {
    if (orders.length === 0 || new Set(orders.map(({ id }) => id)).size !== orders.length ||
        orders.some(({ totalAmount }) => !Number.isSafeInteger(totalAmount) || totalAmount < 0) ||
        !Number.isSafeInteger(discountPaise) || discountPaise <= 0 ||
        !Number.isSafeInteger(capturedPaise) || capturedPaise <= 0) {
        throw new Error("Invalid Karma invoice payment amounts.");
    }
    const total = orders.reduce((sum, order) => sum + BigInt(order.totalAmount), BigInt(0));
    const discount = BigInt(discountPaise);
    if (total !== discount + BigInt(capturedPaise)) {
        throw new Error("Karma credit and online payment do not reconcile to the checkout total.");
    }

    const result = new Map<string, KarmaInvoicePayment>();
    let cumulativeTotal = BigInt(0);
    let allocatedDiscount = BigInt(0);
    for (const order of [...orders].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
        cumulativeTotal += BigInt(order.totalAmount);
        const cumulativeDiscount = cumulativeTotal * discount / total;
        const orderDiscount = Number(cumulativeDiscount - allocatedDiscount);
        allocatedDiscount = cumulativeDiscount;
        result.set(order.id, {
            invoiceTotalPaise: order.totalAmount,
            discountPaise: orderDiscount,
            paidOnlinePaise: order.totalAmount - orderDiscount,
        });
    }
    return result;
}
