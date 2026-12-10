"use client";

import { trpc } from "@/lib/trpc/client";

const transactionLabels: Record<string, string> = {
    rewear_credit: "ReWear points earned",
    checkout_debit: "Used at checkout",
    refund_credit: "Points restored after refund",
    adjustment: "Account adjustment",
};

export function KarmaWallet() {
    const wallet = trpc.general.rewear.myKarmaWallet.useQuery();

    if (wallet.isPending) {
        return <div className="rounded-2xl border bg-white p-6">Loading your Karma wallet…</div>;
    }
    if (wallet.error) {
        return <div className="rounded-2xl border bg-white p-6">We could not load your Karma wallet. Please try again.</div>;
    }

    const balance = BigInt(wallet.data.balance);
    return (
        <div className="space-y-6">
            <header className="space-y-1">
                <h1 className="text-2xl font-semibold">Karma Points</h1>
                <p className="text-sm text-muted-foreground">
                    Earned through ReWear and available to redeem at checkout. One point is worth ₹1.
                </p>
            </header>
            <section className="rounded-2xl bg-emerald-800 p-6 text-white shadow-sm">
                <p className="text-sm text-emerald-100">Available balance</p>
                <p className="mt-2 text-4xl font-semibold">{balance.toString()}</p>
                <p className="mt-1 text-sm text-emerald-100">₹{balance.toString()} wallet value</p>
            </section>
            <section className="overflow-hidden rounded-xl border bg-white">
                <div className="border-b p-4">
                    <h2 className="font-semibold">Transaction history</h2>
                    <p className="mt-1 text-sm text-muted-foreground">
                        Recent credits, redemptions, refunds, and adjustments.
                    </p>
                </div>
                {wallet.data.transactions.length ? (
                    <ul className="divide-y">
                        {wallet.data.transactions.map((entry) => {
                            const delta = BigInt(entry.pointsDelta);
                            return (
                                <li key={entry.id} className="flex flex-wrap items-center justify-between gap-2 p-4">
                                    <div>
                                        <p className="font-medium">
                                            {transactionLabels[entry.type] ?? "Karma transaction"}
                                        </p>
                                        <p className="text-xs text-muted-foreground">
                                            {new Date(entry.createdAt).toLocaleString()}
                                            {entry.reason ? ` · ${entry.reason}` : ""}
                                        </p>
                                    </div>
                                    <span className={delta >= BigInt(0) ? "font-semibold text-emerald-700" : "font-semibold text-gray-900"}>
                                        {delta > BigInt(0) ? "+" : ""}{delta.toString()} points
                                    </span>
                                </li>
                            );
                        })}
                    </ul>
                ) : (
                    <p className="p-6 text-sm text-muted-foreground">Your Karma transactions will appear here.</p>
                )}
            </section>
        </div>
    );
}
