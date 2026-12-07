import { NextRequest, NextResponse } from "next/server";
import { EBAY_COOKIE, accessTokenFromCookie } from "@/lib/ebay/session";
import { guardApiRequest } from "@/lib/api-guard";
import { listPriceCandidates, comparePrices, type PriceCandidate } from "@/lib/ebay/publish";
import { appToken } from "@/lib/ebay/taxonomy";

// Read-only. GET = one page of inventory, live listings in the price range
// (with days listed). POST = compare the picked listings with other sellers.
export const maxDuration = 280;

async function auth(req: NextRequest) {
  const denied = guardApiRequest(req, { skipRateLimit: true });
  if (denied) return { res: denied };
  try {
    const token = await accessTokenFromCookie(req.cookies.get(EBAY_COOKIE)?.value);
    if (!token) return { res: NextResponse.json({ success: false, error: "eBay isn't connected." }, { status: 401 }) };
    return { token };
  } catch (e) {
    return { res: NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 }) };
  }
}

export async function GET(req: NextRequest) {
  const a = await auth(req);
  if (a.res) return a.res;
  try {
    const sp = req.nextUrl.searchParams;
    const offset = Math.max(0, parseInt(sp.get("offset") || "0", 10) || 0);
    const limit = Math.min(100, Math.max(1, parseInt(sp.get("limit") || "40", 10) || 40));
    const min = Math.max(0, parseFloat(sp.get("min") || "160") || 0);
    const maxRaw = parseFloat(sp.get("max") || "");
    const max = Number.isFinite(maxRaw) && maxRaw > 0 ? maxRaw : Infinity;
    const { total, entries, stats, dateNote, error } = await listPriceCandidates(a.token!, await appToken(), offset, limit, min, max);
    if (error) return NextResponse.json({ success: false, error });
    return NextResponse.json({ success: true, total, offset, limit, entries, stats, dateNote });
  } catch (e) {
    return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const a = await auth(req);
  if (a.res) return a.res;
  try {
    const body = (await req.json()) as { picks?: PriceCandidate[] };
    const picks = (body.picks || []).slice(0, 40);
    return NextResponse.json({ success: true, entries: await comparePrices(await appToken(), picks) });
  } catch (e) {
    return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 });
  }
}
