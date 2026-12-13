import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { AppSessionProvider } from "@/components/AppSessionProvider";
import { LocaleSynchronizer } from "@/components/LocaleSynchronizer";
import { ThemeSynchronizer } from "@/components/ThemeSynchronizer";
import { THEME_INIT_SCRIPT } from "@/lib/theme";
import "./globals.css";

export const metadata: Metadata = {
  title: "Rovon — Physical AI Dataset Inspector | PaisyaluAI",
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
    // Why: Prevent browser extensions and pre-paint theme script from triggering hydration mismatches.
    <html lang="ja" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body
        suppressHydrationWarning
        className="overflow-hidden bg-zinc-50 text-zinc-900 antialiased selection:bg-blue-100 selection:text-blue-900 dark:bg-neutral-950 dark:text-neutral-100 dark:selection:bg-blue-900/70 dark:selection:text-blue-100"
      >
        <ThemeSynchronizer />
        <LocaleSynchronizer />
        <AppSessionProvider>{children}</AppSessionProvider>
      </body>
    </html>
  );
}
