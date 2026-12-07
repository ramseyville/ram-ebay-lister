import { NextRequest, NextResponse } from "next/server";
import { EBAY_COOKIE, accessTokenFromCookie } from "@/lib/ebay/session";
import { guardApiRequest } from "@/lib/api-guard";
import { findSkusByTitle } from "@/lib/ebay/publish";

// Look up the SKU(s) of live app-created listings by title words.
export const maxDuration = 120;

export async function POST(req: NextRequest) {
  const denied = guardApiRequest(req, { skipRateLimit: true });
  if (denied) return denied;
  let body: { query?: string };
  try { body = await req.json(); } catch { return NextResponse.json({ success: false, error: "Bad request." }, { status: 400 }); }
  const query = String(body.query || "").trim().slice(0, 120);
  if (query.length < 3) return NextResponse.json({ success: false, error: "Type at least a few letters of the title." }, { status: 400 });
  let token: string | null;
  try { token = await accessTokenFromCookie(req.cookies.get(EBAY_COOKIE)?.value); }
  catch (e) { return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 }); }
  if (!token) return NextResponse.json({ success: false, error: "eBay isn't connected." }, { status: 401 });
  try {
    return NextResponse.json({ success: true, matches: await findSkusByTitle(token, query) });
  } catch (e) {
    return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 });
  }
}
