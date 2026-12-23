import { proxyImage } from "@/lib/activity-media";
import { allowedImage } from "@/lib/encounter-activity";
import { createClient } from "@/lib/supabase/server";

export async function GET(request: Request) {
  const url = allowedImage(new URL(request.url).searchParams.get("url"));
  if (!url) return new Response(null, { status: 400 });
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return new Response(null, { status: 401 });
  return proxyImage(url);
}
