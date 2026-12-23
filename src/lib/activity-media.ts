import { referenceSourceBase } from "@/lib/encounter-activity";

export const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"]);

export function allowedReference(parts: string[]): URL | null {
  if (!parts.length || parts.length > 5 || !parts.every(p => /^[a-zA-Z0-9_-]+(?:\.json)?$/.test(p)) || !parts.at(-1)?.endsWith(".json")) return null;
  return new URL(parts.join("/"), referenceSourceBase);
}
export async function fetchBoundedBody(url: URL, allowedTypes: Set<string>, limit: number) {
  const res = await fetch(url, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10000), headers: { Accept: [...allowedTypes].join(", ") } });
  const type = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!res.ok || !allowedTypes.has(type) || !res.body || Number(res.headers.get("content-length")) > limit) {
    await res.body?.cancel();
    throw new Error("Unsupported response");
  }
  let size = 0;
  const body = res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > limit) throw new Error("Response too large");
      controller.enqueue(chunk);
    },
  }));
  return { body, type };
}
export function safeHeaders(type: string) {
  return { "Content-Type": type, "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", "Cache-Control": "private, no-store" };
}

export async function proxyImage(url: URL) {
  try {
    const { body, type } = await fetchBoundedBody(url, IMAGE_TYPES, 10 * 1024 * 1024);
    return new Response(body, { headers: safeHeaders(type) });
  } catch {
    return new Response(null, { status: 502 });
  }
}
