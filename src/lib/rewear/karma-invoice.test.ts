import { expect, test } from "bun:test";
import { InvoiceTemplate } from "@/components/pdf/invoice-template";
import { allocateKarmaInvoicePayments } from "./karma-invoice";

test("allocates the shared Karma credit once across invoices, down to the paise", () => {
    const payments = allocateKarmaInvoicePayments([
        { id: "c", totalAmount: 10_003 },
        { id: "a", totalAmount: 10_001 },
        { id: "zero", totalAmount: 0 },
        { id: "b", totalAmount: 10_002 },
    ], 10_000, 20_006);

    expect([...payments.values()].map((payment) => payment.discountPaise)).toEqual([3333, 3333, 3334, 0]);
    expect([...payments.values()].reduce((sum, payment) => sum + payment.paidOnlinePaise, 0)).toBe(20_006);
});

test("rejects a captured amount that does not reconcile to the invoice group", () => {
    expect(() => allocateKarmaInvoicePayments(
        [{ id: "a", totalAmount: 294_900 }], 34_000, 260_901,
    )).toThrow("do not reconcile");
});

test("shows Karma and online payment on the retail invoice without changing its total", () => {
    const order = {
        id: "test-order",
        date: "2026-12-10T00:00:00Z",
        customerName: "Test Customer",
        address: "Test Address",
        amount: 294_900,
        items: [{ quantity: 1, product: { title: "Test product", price: 294_900 } }],
        brand: { name: "Test Brand" },
    };
    const karmaPayment = allocateKarmaInvoicePayments([
        { id: order.id, totalAmount: order.amount },
    ], 34_000, 260_900).get(order.id);
    const withKarma = JSON.stringify(InvoiceTemplate({ order: { ...order, karmaPayment } }));
    expect(withKarma).toContain("Invoice total");
    expect(withKarma).toContain("Karma Points redeemed");
    expect(withKarma).toContain("Amount paid online");
    expect(withKarma).toContain("₹2949.00");
    expect(withKarma).toContain("-₹340.00");
    expect(withKarma).toContain("₹2609.00");

    const withoutKarma = JSON.stringify(InvoiceTemplate({ order }));
    expect(withoutKarma).toContain("₹2949.00");
    expect(withoutKarma).not.toContain("Karma Points redeemed");
    expect(withoutKarma).not.toContain("Amount paid online");
});
