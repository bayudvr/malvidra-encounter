import { NextResponse } from "next/server";

import { encounterBase, encounterPath } from "@/lib/encounter-activity";
import { createClient } from "@/lib/supabase/server";

export async function POST(request: Request) {
  const supabase = await createClient();
  await supabase.auth.signOut(encounterBase ? { scope: "local" } : undefined);
  return NextResponse.redirect(new URL(encounterPath(encounterBase ? "/login?signed_out=1" : "/login"), request.url), { status: 303 });
}
