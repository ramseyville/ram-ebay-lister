import { NextRequest, NextResponse } from "next/server";
import { EBAY_COOKIE, accessTokenFromCookie } from "@/lib/ebay/session";
import { guardApiRequest } from "@/lib/api-guard";
import { fixListingSize } from "@/lib/ebay/publish";

// Applies audited size corrections to live listings, a few per call.
export const maxDuration = 120;

export async function POST(req: NextRequest) {
  const denied = guardApiRequest(req, { skipRateLimit: true });
  if (denied) return denied;
  let body: { fixes?: { sku?: string; size?: string }[] };
  try { body = await req.json(); } catch { return NextResponse.json({ success: false, error: "Invalid request." }, { status: 400 }); }
  const fixes = (body.fixes || []).slice(0, 8);
  let token: string | null;
  try { token = await accessTokenFromCookie(req.cookies.get(EBAY_COOKIE)?.value); }
  catch (e) { return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 }); }
  if (!token) return NextResponse.json({ success: false, error: "eBay isn't connected." }, { status: 401 });
  const results = [];
  for (const f of fixes) results.push(await fixListingSize(token, String(f.sku || ""), String(f.size || "")));
  return NextResponse.json({ success: true, results });
}
