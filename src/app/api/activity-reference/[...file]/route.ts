import { allowedReference, fetchBoundedBody, safeHeaders } from "@/lib/activity-media";
import { createClient } from "@/lib/supabase/server";

export async function GET(_request: Request, { params }: { params: Promise<{ file: string[] }> }) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return new Response(null, { status: 401 });
  const url = allowedReference((await params).file);
  if (!url) return new Response(null, { status: 400 });
  try {
    const { body } = await fetchBoundedBody(url, new Set(["application/json", "text/plain"]), 12 * 1024 * 1024);
    const parsed: unknown = await new Response(body).json();
    const json = new Blob([JSON.stringify(parsed)]);
    return new Response(json.stream(), { headers: safeHeaders("application/json; charset=utf-8") });
  } catch { return new Response(null, { status: 502 }); }
}
