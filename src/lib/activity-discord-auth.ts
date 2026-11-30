import type { User } from "@supabase/supabase-js";

export const activityAppId = "1575922929303294143";
export const activityOrigin = "https://" + activityAppId + ".discordsays.com";
export function verifiedDiscordId(value: unknown, now = Date.now()): string | null {
  if (!value || typeof value !== "object") return null;
  const data = value as { application?: { id?: string }; scopes?: string[]; expires?: string; user?: { id?: string } };
  const id = data.user?.id;
  const expiry = Date.parse(data.expires ?? "");
  return data.application?.id === activityAppId && Array.isArray(data.scopes) && data.scopes.includes("identify") &&
    Number.isFinite(expiry) && expiry > now && typeof id === "string" && /^[0-9]{17,20}$/.test(id) ? id : null;
}
export function hasDiscordIdentity(user: User, id: string): boolean {
  return user.identities?.some(identity => identity.provider === "discord" && identity.id === id && identity.user_id === user.id) === true;
}
export function eligibleLinkedUser(user: User, id: string): boolean {
  const account = user as User & { banned_until?: string; new_email?: string };
  return hasDiscordIdentity(user, id) && user.is_anonymous !== true && !user.is_sso_user && user.role === "authenticated" &&
    !!user.email && !!user.email_confirmed_at && !user.deleted_at && !account.new_email &&
    (!account.banned_until || Date.parse(account.banned_until) <= Date.now()) &&
    !user.factors?.some(factor => factor.status === "verified");
}
