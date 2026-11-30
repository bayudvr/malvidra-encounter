"use client";

import { useEffect } from "react";
import { encounterBase } from "@/lib/encounter-activity";

const HUB_ORIGIN = "https://1575922929303294143.discordsays.com";

export function ActivityFrameBridge() {
  useEffect(() => {
    if (!encounterBase || window.parent === window) return;
    try {
      const parentOrigin = new URL(document.referrer).origin;
      if (parentOrigin !== HUB_ORIGIN) return;
      window.parent.postMessage(
        { type: "malvidra-encounter-ready", path: window.location.pathname },
        parentOrigin,
      );
    } catch {
      // No trusted Activity parent: run normally as the standalone website.
    }
  }, []);

  return null;
}
