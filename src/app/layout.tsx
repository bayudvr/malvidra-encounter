import type { Metadata } from "next";

import "./globals.css";
import { ToastProvider } from "@/components/toast";
import { encounterBase } from "@/lib/encounter-activity";

export const metadata: Metadata = {
  title: "Malvidra Encounter",
  description: "Initiative tracker & battle map for tabletop RPG encounters",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className="h-full antialiased" suppressHydrationWarning>
      <body className="min-h-full">
        <ToastProvider>
          {encounterBase && (
            <div className="border-b border-amber-900/50 bg-neutral-950 px-4 py-2 text-sm">
              <a href="/" className="font-medium text-amber-300 hover:text-amber-200">
                ← Back to Malvidra Game Hub
              </a>
            </div>
          )}
          {children}
        </ToastProvider>
      </body>
    </html>
  );
}
