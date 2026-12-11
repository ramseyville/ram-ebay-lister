import { NextRequest, NextResponse } from "next/server";
import { EBAY_COOKIE, accessTokenFromCookie } from "@/lib/ebay/session";
import { guardApiRequest } from "@/lib/api-guard";
import { fetchOrCreateLocation, inventorySkuPage, moveListingLocation } from "@/lib/ebay/publish";

// POST {offset, limit}: walks one page of inventory and points each live
// listing at the Argyle 76226 ship-from location (created if missing).
export const maxDuration = 280;

export async function POST(req: NextRequest) {
  const denied = guardApiRequest(req, { skipRateLimit: true });
  if (denied) return denied;
  let token: string | null;
  try { token = await accessTokenFromCookie(req.cookies.get(EBAY_COOKIE)?.value); }
  catch (e) { return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 }); }
  if (!token) return NextResponse.json({ success: false, error: "eBay isn't connected." }, { status: 401 });
  try {
    const body = (await req.json().catch(() => ({}))) as { offset?: number; limit?: number };
    const offset = Math.max(0, Number(body.offset) || 0);
    const limit = Math.min(40, Math.max(1, Number(body.limit) || 20));
    const key = await fetchOrCreateLocation(token);
    const { total, skus } = await inventorySkuPage(token, offset, limit);
    const results: Awaited<ReturnType<typeof moveListingLocation>>[] = [];
    let i = 0;
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        while (i < skus.length) {
          const sku = skus[i++];
          results.push(await moveListingLocation(token!, sku, key));
        }
      })
    );
    const count = (st: string) => results.filter((r) => r.status === st).length;
    return NextResponse.json({
      success: true, locationKey: key, offset, limit, total,
      moved: count("moved"), already: count("already"), skipped: count("skipped"),
      failed: results.filter((r) => r.status === "failed").slice(0, 10),
    });
  } catch (e) {
    return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 });
  }
}
