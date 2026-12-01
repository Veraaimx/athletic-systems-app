import type { Metadata } from "next";
import { Space_Grotesk, Inter } from "next/font/google";
import "./globals.css";
import { Sidebar, BottomNav } from "@/components/AppNav";

const display = Space_Grotesk({
  variable: "--font-display",
  subsets: ["latin"],
  weight: ["500", "600", "700"],
});

const sans = Inter({
  variable: "--font-sans",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "AST — Athletic Systems Training",
  description: "Tu sistema de entrenamiento personal",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="es" className={`${display.variable} ${sans.variable}`}>
      <body>
        <div className="app-shell">
          <Sidebar />
          <main>{children}</main>
        </div>
        <BottomNav />
      </body>
    </html>
  );
}
