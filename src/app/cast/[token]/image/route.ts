import { createClient } from "@supabase/supabase-js";

import { proxyImage } from "@/lib/activity-media";
import type { Database } from "@/lib/database.types";
import { allowedImage } from "@/lib/encounter-activity";

export async function GET(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const value = new URL(request.url).searchParams.get("url");
  const url = allowedImage(value);
  if (!url || !value) return new Response(null, { status: 400 });

  const { token } = await params;
  if (!/^[a-f0-9]{32}$/.test(token)) return new Response(null, { status: 404 });

  // Reuse Cast RLS to check that the URL belongs to a map or visible token in this room.
  const supabase = createClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { "x-cast-token": token } },
    },
  );
  const [scene, visibleToken] = await Promise.all([
    supabase.from("scenes").select("id").eq("map_url", value).limit(1).maybeSingle(),
    supabase.from("tokens").select("id").eq("image_url", value).eq("is_hidden", false).limit(1).maybeSingle(),
  ]);
  if (!scene.data && !visibleToken.data) return new Response(null, { status: 404 });
  return proxyImage(url);
}
