import type { Metadata, Viewport } from "next";
import { Gochi_Hand, JetBrains_Mono, Patrick_Hand } from "next/font/google";
import "./globals.css";

const gochiHand = Gochi_Hand({
  subsets: ["latin"],
  weight: "400",
  variable: "--font-gochi-hand",
  display: "swap",
});

const patrickHand = Patrick_Hand({
  subsets: ["latin"],
  weight: "400",
  variable: "--font-patrick-hand",
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-jetbrains-mono",
  display: "swap",
});

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#fbeaf0",
};

export const metadata: Metadata = {
  title: "Duo Booth — Two-Person Web Photobooth",
  description:
    "Step into a private 2-person web photobooth with a friend. Share a 6-character code, shoot live in Together mode or play Take Turns, and download your photo strip.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${gochiHand.variable} ${patrickHand.variable} ${jetbrainsMono.variable}`}
    >
      <body className="font-sans antialiased selection:bg-[#e15b7c]/20 selection:text-[#23191e]">
        {children}
      </body>
    </html>
  );
}
