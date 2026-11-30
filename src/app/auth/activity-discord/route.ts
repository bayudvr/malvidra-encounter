import { createClient as createSupabase } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { encounterBase } from "@/lib/encounter-activity";
import { activityOrigin, verifiedDiscordId, hasDiscordIdentity, eligibleLinkedUser } from "@/lib/activity-discord-auth";
import type { User } from "@supabase/supabase-js";

const response = (status: number, result: string) => NextResponse.json({ result }, { status, headers: { "Cache-Control": "no-store" } });
const authOptions = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };

export async function POST(request: Request) {
  if (!encounterBase || request.headers.get("origin") !== activityOrigin) return response(403, "unavailable");
  const secret = process.env.ENCOUNTER_DISCORD_SSO_SECRET_KEY;
  if (!secret || process.env.ENCOUNTER_DISCORD_SSO_ENABLED !== "true") return response(503, "not_configured");
  const authorization = request.headers.get("authorization");
  if (!authorization || !/^Bearer [^\s]{1,1024}$/.test(authorization)) return response(401, "discord_invalid");
  try {
    // Never replace a currently signed-in Supabase account.
    const supabase = await createClient();
    const existing = await supabase.auth.getUser();
    if (existing.data.user) return response(409, "already_signed_in");
    const discord = await fetch("https://discord.com/api/v10/oauth2/@me", {
      headers: { Authorization: authorization }, cache: "no-store", signal: AbortSignal.timeout(8000),
    });
    if (!discord.ok) return response(401, "discord_invalid");
    const discordId = verifiedDiscordId(await discord.json());
    if (!discordId) return response(401, "discord_invalid");
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
    const admin = createSupabase(url, secret, authOptions);
    // Small-project, bounded lookup. List users only on the server; use the admin
    // provider list as a candidate filter, then retrieve the authoritative identities.
    let linked: User | undefined;
    let complete = false;
    for (let page = 1; page <= 5; page++) {
      const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 100 });
      if (error) return response(503, "unavailable");
      const candidates = data.users.filter(user => user.app_metadata?.provider === "discord" ||
        (Array.isArray(user.app_metadata?.providers) && user.app_metadata.providers.includes("discord")) ||
        hasDiscordIdentity(user, discordId));
      if (candidates.length > 50) return response(503, "unavailable");
      for (const candidate of candidates) {
        const result = await admin.auth.admin.getUserById(candidate.id);
        if (result.error || !result.data.user) return response(503, "unavailable");
        const user = result.data.user;
        if (!hasDiscordIdentity(user, discordId)) continue;
        if (linked && linked.id !== user.id) return response(403, "unavailable");
        linked = user;
      }
      if (data.users.length < 100) { complete = true; break; }
    }
    if (!complete) return response(503, "unavailable");
    if (!linked) return response(404, "not_linked");
    if (!eligibleLinkedUser(linked, discordId)) return response(403, "manual_signin_required");
    const factors = await admin.auth.admin.mfa.listFactors({ userId: linked.id });
    if (factors.error || factors.data.factors.some(factor => factor.status === "verified")) return response(403, "manual_signin_required");
    // Opt-in trusted identity broker: only an existing, confirmed linked account
    // may receive an ordinary Supabase session. Never accept an email or UUID from the browser.
    const grant = await admin.auth.admin.generateLink({ type: "magiclink", email: linked.email! });
    if (grant.error || !grant.data.user || grant.data.user.id !== linked.id ||
      !eligibleLinkedUser(grant.data.user, discordId) || !grant.data.properties?.hashed_token) return response(403, "manual_signin_required");
    const verifier = createSupabase(url, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, authOptions);
    const result = await verifier.auth.verifyOtp({ token_hash: grant.data.properties.hashed_token, type: "email" });
    const session = result.data.session;
    if (result.error || !session || result.data.user?.id !== linked.id ||
      !eligibleLinkedUser(result.data.user, discordId)) return response(403, "manual_signin_required");
    const stored = await supabase.auth.setSession({ access_token: session.access_token, refresh_token: session.refresh_token });
    if (stored.error || stored.data.user?.id !== linked.id) return response(503, "unavailable");
    return response(200, "signed_in");
  } catch {
    return response(503, "unavailable");
  }
}
