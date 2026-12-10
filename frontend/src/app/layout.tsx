import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { AppSessionProvider } from "@/components/AppSessionProvider";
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
        className="overflow-hidden bg-zinc-50 text-zinc-900 antialiased selection:bg-blue-100 selection:text-blue-900"
      >
        <AppSessionProvider>{children}</AppSessionProvider>
      </body>
    </html>
  );
}
