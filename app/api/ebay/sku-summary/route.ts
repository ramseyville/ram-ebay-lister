import { NextRequest, NextResponse } from "next/server";
import { EBAY_COOKIE, accessTokenFromCookie } from "@/lib/ebay/session";
import { guardApiRequest } from "@/lib/api-guard";
import { skuSummary } from "@/lib/ebay/publish";

export const maxDuration = 120;

export async function GET(req: NextRequest) {
  const denied = guardApiRequest(req, { skipRateLimit: true });
  if (denied) return denied;
  let token: string | null;
  try { token = await accessTokenFromCookie(req.cookies.get(EBAY_COOKIE)?.value); }
  catch (e) { return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 }); }
  if (!token) return NextResponse.json({ success: false, error: "eBay isn't connected." }, { status: 401 });
  try { return NextResponse.json({ success: true, ...(await skuSummary(token)) }); }
  catch (e) { return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 }); }
}
