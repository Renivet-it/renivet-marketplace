import Layout from "./layout";

export interface RewearKarmaImpactEmailData {
    customerName: string;
    totalCollectedKg: string;
    recycledKg: string;
    upcycledKg: string;
    recycledPercentage: string;
    upcycledPercentage: string;
    points: string;
    rupeeValue: string;
}

export default function RewearKarmaImpactEmail({
    impact,
}: {
    impact: RewearKarmaImpactEmailData;
}) {
    return (
        <Layout preview={`You earned ${impact.points} Renivet Karma Points`} heading="Your ReWear impact">
            <p>Hi {impact.customerName},</p>
            <p>
                Thank you for giving your clothes another life. Your ReWear
                pickup earned you <strong>{impact.points} Karma Points</strong>,
                worth <strong>&#8377;{impact.rupeeValue}</strong> in wallet value.
            </p>
            <h3>Your clothing impact</h3>
            <ul>
                <li>Total clothes collected: {impact.totalCollectedKg} kg</li>
                <li>Recycled: {impact.recycledKg} kg ({impact.recycledPercentage}%)</li>
                <li>Upcycled: {impact.upcycledKg} kg ({impact.upcycledPercentage}%)</li>
            </ul>
            <p>You can view your Karma balance and transaction history in your Renivet account.</p>
        </Layout>
    );
}
