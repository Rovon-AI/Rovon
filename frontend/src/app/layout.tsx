import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "TickLab — Physical AI Dataset Inspector | PaisyaluAI",
  description: "Multi-camera LeRobot v3.0+ robotics dataset inspection platform by PaisyaluAI",
};

interface RootLayoutProps {
  children: ReactNode;
}

export default function RootLayout({ children }: RootLayoutProps) {
  return (
    <html lang="ja" className="dark">
      <body className="bg-[#090c10] text-slate-100 antialiased selection:bg-cyan-500/30 selection:text-cyan-100">
        {children}
      </body>
    </html>
  );
}
