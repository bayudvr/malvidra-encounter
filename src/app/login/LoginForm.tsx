"use client";

import { encounterBase } from "@/lib/encounter-activity";
import { useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";

import { Button, Input, Label } from "@/components/ui";
import { useToast } from "@/components/toast";
import { createClient } from "@/lib/supabase/client";

export function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const toast = useToast();
  const requestedNext = params.get("next");
  const next = requestedNext && /^(?:\/rooms(?:\/|\?|$)|\/join\/[A-Z0-9]{8}$)/.test(requestedNext) && !requestedNext.includes("\\") ? requestedNext : "/rooms";

  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);

  async function signInDiscord() {
    if (busy) return;
    setBusy(true);
    try {
      const supabase = createClient();
      const callback = new URL("/auth/discord-login", window.location.origin);
      callback.searchParams.set("next", next);
      const { data, error } = await supabase.auth.signInWithOAuth({
        provider: "discord",
        options: { redirectTo: callback.toString(), skipBrowserRedirect: true },
      });
      if (error) throw error;
      if (!data.url) throw new Error("Discord authorization URL unavailable");
      window.location.assign(data.url);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Discord sign-in failed");
      setBusy(false);
    }
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    const supabase = createClient();

    try {
      if (mode === "signup") {
        const { data, error } = await supabase.auth.signUp({
          email,
          password,
          options: { data: { display_name: displayName || email.split("@")[0] } },
        });
        if (error) throw error;
        if (!data.session) {
          toast.info("Account created — confirm your email, then sign in.");
          setMode("signin");
          return;
        }
      } else {
        const { error } = await supabase.auth.signInWithPassword({
          email,
          password,
        });
        if (error) throw error;
      }
      router.push(next);
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Authentication failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      onSubmit={onSubmit}
      className="space-y-4 rounded-lg border border-neutral-800 bg-neutral-900/60 p-5"
    >
      {mode === "signup" && (
        <div>
          <Label htmlFor="displayName">Display name</Label>
          <Input
            id="displayName"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            placeholder="Rowan the DM"
          />
        </div>
      )}
      <div>
        <Label htmlFor="email">Email</Label>
        <Input
          id="email"
          type="email"
          required
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </div>
      <div>
        <Label htmlFor="password">Password</Label>
        <Input
          id="password"
          type="password"
          required
          minLength={6}
          autoComplete={mode === "signup" ? "new-password" : "current-password"}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </div>

      <Button type="submit" className="w-full" disabled={busy}>
        {busy
          ? "Please wait…"
          : mode === "signup"
            ? "Create account"
            : "Sign in"}
      </Button>

      {mode === "signin" && !encounterBase && <>
        <div className="border-t border-neutral-800 pt-4">
          <Button type="button" className="w-full" disabled={busy} onClick={signInDiscord}>Sign in with Discord</Button>
          <p className="mt-2 text-xs text-neutral-400">Already have rooms? Link Discord from your existing account before using Discord sign-in. Unlinked Discord accounts may create a new account.</p>
          {params.get("error") === "discord" && <p className="mt-2 text-sm text-red-400" role="alert">Discord sign-in could not be completed. Try again or use your existing email and password.</p>}
        </div>
      </>}
      {encounterBase && <p className="text-xs text-neutral-400">Activity beta: use your existing Encounter account. Discord-only sign-in is available on the regular website; automatic handoff is not enabled yet.</p>}
      <p className="text-center text-xs text-neutral-500">
        {mode === "signup" ? "Already have an account?" : "New here?"}{" "}
        <button
          type="button"
          className="text-amber-400 hover:underline"
          onClick={() => setMode(mode === "signup" ? "signin" : "signup")}
        >
          {mode === "signup" ? "Sign in" : "Create one"}
        </button>
      </p>
    </form>
  );
}
