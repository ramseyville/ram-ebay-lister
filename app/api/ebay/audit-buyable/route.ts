import { NextRequest, NextResponse } from "next/server";
import { EBAY_COOKIE, accessTokenFromCookie } from "@/lib/ebay/session";
import { guardApiRequest } from "@/lib/api-guard";
import { auditBuyable } from "@/lib/ebay/publish";
import { appToken } from "@/lib/ebay/taxonomy";

// Read-only. Compares each live listing's seller-side stock with what a BUYER
// sees (eBay Browse API) and lists the ones that show out of stock / can't be
// bought. Open while connected to eBay:  /api/ebay/audit-buyable
export const maxDuration = 280;

export async function GET(req: NextRequest) {
  const denied = guardApiRequest(req, { skipRateLimit: true });
  if (denied) return denied;
  let token: string | null;
  try {
    token = await accessTokenFromCookie(req.cookies.get(EBAY_COOKIE)?.value);
  } catch (e) {
    return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 });
  }
  if (!token) return NextResponse.json({ success: false, error: "eBay isn't connected." }, { status: 401 });
  try {
    const offset = Math.max(0, parseInt(req.nextUrl.searchParams.get("offset") || "0", 10) || 0);
    const limit = Math.min(100, Math.max(1, parseInt(req.nextUrl.searchParams.get("limit") || "40", 10) || 40));
    const { total, entries } = await auditBuyable(token, await appToken(), offset, limit);
    return NextResponse.json({
      success: true,
      total,
      offset,
      limit,
      liveInPage: entries.length,
      problems: entries.filter((r) => r.problem),
      unknown: entries.filter((r) => r.buyerStatus === "UNKNOWN" && !r.problem).length,
    });
  } catch (e) {
    return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 });
  }
}
