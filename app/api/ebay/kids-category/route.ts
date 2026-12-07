import { NextRequest, NextResponse } from "next/server";
import { EBAY_COOKIE, accessTokenFromCookie } from "@/lib/ebay/session";
import { guardApiRequest } from "@/lib/api-guard";
import { findKidsMisfiled, moveToKidsCategory } from "@/lib/ebay/publish";
import { appToken } from "@/lib/ebay/taxonomy";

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

// GET: one page of inventory → kids items sitting in adult categories (read-only).
export async function GET(req: NextRequest) {
  const a = await auth(req);
  if (a.res) return a.res;
  try {
    const offset = Math.max(0, parseInt(req.nextUrl.searchParams.get("offset") || "0", 10) || 0);
    const r = await findKidsMisfiled(a.token!, await appToken(), offset, 60);
    return NextResponse.json({ success: true, offset, ...r });
  } catch (e) {
    return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 });
  }
}

// POST: move the given listings into kids categories (a few per call).
export async function POST(req: NextRequest) {
  const a = await auth(req);
  if (a.res) return a.res;
  try {
    const body = (await req.json()) as { moves?: { sku: string; kind: "Boys" | "Girls"; type: string }[] };
    const results = [];
    for (const m of (body.moves || []).slice(0, 4)) results.push(await moveToKidsCategory(a.token!, m.sku, m.kind, m.type));
    return NextResponse.json({ success: true, results });
  } catch (e) {
    return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 });
  }
}
