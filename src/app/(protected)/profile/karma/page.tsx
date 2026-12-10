import { KarmaWallet } from "@/components/profile/karma-wallet";
import type { Metadata } from "next";

export const metadata: Metadata = {
    title: "Karma Points",
    description: "View your Renivet ReWear Karma Points balance and history.",
};

export default function KarmaWalletPage() {
    return <KarmaWallet />;
}
