// A separate opt-in build for the Discord proxy. Normal web builds keep root URLs and cookies.
export const encounterBase = process.env.NEXT_PUBLIC_ENCOUNTER_BASE_PATH === "/encounter" ? "/encounter" : "";
export const encounterPath = (path: string) => encounterBase + path;
export const encounterWebsite = "https://malvidra-encounter.vercel.app";
export const activityCookieOptions = encounterBase ? {
  name: "sb-malvidra-encounter-activity",
  domain: "1575922929303294143.discordsays.com",
  path: "/encounter",
  sameSite: "none" as const,
  secure: true,
  partitioned: true,
} : undefined;
export function browserSupabaseUrl() {
  if (encounterBase && typeof window !== "undefined" && window.location.hostname === "1575922929303294143.discordsays.com") {
    return window.location.origin + "/encounter-supabase";
  }
  return process.env.NEXT_PUBLIC_SUPABASE_URL!;
}
export const referenceSourceBase = "https://raw.githubusercontent.com/5etools-mirror-3/5etools-src/main/data/";
export const roomImageBucket = "encounter-images";

const storageBase = process.env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/$/, "");
const roomImagePath = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(?:jpg|png|webp|gif)$/;

function isRoomImage(url: URL) {
  if (!storageBase) return false;
  const prefix = `${storageBase}/storage/v1/object/public/${roomImageBucket}/`;
  const objectUrl = url.origin + url.pathname;
  return objectUrl.startsWith(prefix) && roomImagePath.test(objectUrl.slice(prefix.length));
}

export const imageHosts = new Set(["i.imgur.com","5e.tools","raw.githubusercontent.com","i.pinimg.com","encrypted-tbn0.gstatic.com","www.dndbeyond.com","dndplaybook.lon1.cdn.digitaloceanspaces.com","cdn.phototourl.com","media.discordapp.net","upload.wikimedia.org","images-ext-1.discordapp.net","i.redd.it","github.com"]);
export function allowedImage(value: string | null): URL | null {
  if (!value || value.length > 4096) return null;
  try {
    const url = new URL(value);
    if (!url.username && !url.password && (
      (url.protocol === "https:" && !url.port && imageHosts.has(url.hostname)) || isRoomImage(url)
    )) {
      return url;
    }
  } catch { /* Local and invalid URLs don't need a proxy. */ }
  return null;
}

export function imageProxyPath(castToken?: string) {
  return encounterPath(castToken ? `/cast/${encodeURIComponent(castToken)}/image` : "/api/activity-image");
}

export function imageSources(url: string, proxyPath = imageProxyPath()) {
  if (!allowedImage(url)) return [url];
  const proxy = proxyPath + "?" + new URLSearchParams({ url });
  return encounterBase ? [proxy, url] : [url, proxy];
}
