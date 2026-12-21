import localFont from "next/font/local";

export const inter = localFont({
    src: "./inter.woff2",
    weight: "400 700",
    display: "swap",
    variable: "--font-inter",
});

export const nunitoSans = localFont({
    src: "./nunitosans.woff2",
    weight: "300 800",
    display: "swap",
    variable: "--font-nunito-sans",
});
