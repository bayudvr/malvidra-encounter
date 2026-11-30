"use client";

import { encounterBase, encounterPath } from "@/lib/encounter-activity";

export function isDiscordActivity() {
  return Boolean(encounterBase && typeof window !== "undefined" && window.location.hostname === "1575922929303294143.discordsays.com");
}
export type DiscordSignInResult = { result: string; name?: string };
let pending: Promise<DiscordSignInResult> | undefined;

export function activityDiscordSignIn(): Promise<DiscordSignInResult> {
  if (!isDiscordActivity()) return Promise.resolve({ result: "unavailable" });
  if (pending) return pending;
  pending = (async () => {
    const modulePath = "/encounter-discord.js";
    const sdk = await import(/* webpackIgnore: true */ modulePath) as {
      authenticateEncounterDiscord: () => Promise<{ accessToken: string; name: string }>;
    };
    const identity = await sdk.authenticateEncounterDiscord();
    const response = await fetch(encounterPath("/auth/activity-discord"), {
      method: "POST", credentials: "same-origin", cache: "no-store",
      headers: { Authorization: "Bearer " + identity.accessToken, "Content-Type": "application/json" },
      body: "{}", signal: AbortSignal.timeout(20000),
    });
    const data = await response.json() as { result?: string };
    return { result: data.result ?? "unavailable", name: identity.name };
  })().catch(() => ({ result: "unavailable" })).finally(() => { pending = undefined; });
  return pending;
}

export function claimAutomaticDiscordAttempt(): boolean {
  if (!isDiscordActivity()) return false;
  try {
    const key = "malvidra-encounter-auto-attempt";
    if (sessionStorage.getItem(key)) return false;
    sessionStorage.setItem(key, "1");
  } catch { return false; }
  return true;
}
