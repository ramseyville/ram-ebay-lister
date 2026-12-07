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
  const denied = guardApiRequest(req);
  if (denied) return denied;
  let token: string | null;
  try {
    token = await accessTokenFromCookie(req.cookies.get(EBAY_COOKIE)?.value);
  } catch (e) {
    return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 });
  }
  if (!token) return NextResponse.json({ success: false, error: "eBay isn't connected." }, { status: 401 });
  try {
    const results = await auditBuyable(token, await appToken());
    const problems = results.filter((r) => r.problem);
    return NextResponse.json({
      success: true,
      liveListings: results.length,
      problemCount: problems.length,
      problems,
      unknown: results.filter((r) => r.buyerStatus === "UNKNOWN" && !r.problem).length,
    });
  } catch (e) {
    return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 });
  }
}
