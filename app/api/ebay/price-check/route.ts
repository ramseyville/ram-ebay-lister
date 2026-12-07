import { NextRequest, NextResponse } from "next/server";
import { EBAY_COOKIE, accessTokenFromCookie } from "@/lib/ebay/session";
import { guardApiRequest } from "@/lib/api-guard";
import { priceCheck } from "@/lib/ebay/publish";
import { appToken } from "@/lib/ebay/taxonomy";

// Read-only. One page of inventory per call; live listings at/over minPrice
// are compared with other sellers' active fixed-price listings.
export const maxDuration = 280;

export async function GET(req: NextRequest) {
  const denied = guardApiRequest(req, { skipRateLimit: true });
  if (denied) return denied;
  let token: string | null;
  try { token = await accessTokenFromCookie(req.cookies.get(EBAY_COOKIE)?.value); }
  catch (e) { return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 }); }
  if (!token) return NextResponse.json({ success: false, error: "eBay isn't connected." }, { status: 401 });
  try {
    const sp = req.nextUrl.searchParams;
    const offset = Math.max(0, parseInt(sp.get("offset") || "0", 10) || 0);
    const limit = Math.min(100, Math.max(1, parseInt(sp.get("limit") || "40", 10) || 40));
    const min = Math.max(1, parseFloat(sp.get("min") || "160") || 160);
    const { total, entries } = await priceCheck(token, await appToken(), offset, limit, min);
    return NextResponse.json({ success: true, total, offset, limit, entries });
  } catch (e) {
    return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 });
  }
}
