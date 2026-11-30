import type { Metadata } from "next";

import "./globals.css";
import { ToastProvider } from "@/components/toast";
import { ActivityFrameBridge } from "@/components/ActivityFrameBridge";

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
        <ToastProvider><ActivityFrameBridge />{children}</ToastProvider>
      </body>
    </html>
  );
}
