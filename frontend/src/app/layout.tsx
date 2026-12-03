import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "TickLab — Physical AI Dataset Inspector | PaisyaluAI",
  description: "Multi-camera LeRobot v3.0+ robotics dataset inspection platform by PaisyaluAI",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

interface RootLayoutProps {
  children: ReactNode;
}

export default function RootLayout({ children }: RootLayoutProps) {
  return (
    // Why: Prevent browser extensions from triggering root attribute hydration mismatches.
    <html lang="ja" suppressHydrationWarning>
      <body
        suppressHydrationWarning
        className="overflow-x-hidden bg-slate-50 text-slate-900 antialiased selection:bg-blue-100 selection:text-blue-900"
      >
        {children}
      </body>
    </html>
  );
}
