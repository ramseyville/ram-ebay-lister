import { NextRequest, NextResponse } from "next/server";
import { EBAY_COOKIE, accessTokenFromCookie } from "@/lib/ebay/session";
import { guardApiRequest } from "@/lib/api-guard";
import { updateOfferQuantity } from "@/lib/ebay/publish";
import { appToken } from "@/lib/ebay/taxonomy";
import { EBAY_BUY_BASE, EBAY_MARKETPLACE_ID } from "@/lib/ebay/config";

// Re-syncs a live listing whose buyers see "out of stock" although the
// inventory says 1: re-saves the inventory item at quantity 1 and republishes
// the offer (the same call the app's quantity editor uses), then re-checks
// what a buyer sees. POST { sku, listingId }.
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  const denied = guardApiRequest(req, { skipRateLimit: true });
  if (denied) return denied;
  let body: { sku?: string; listingId?: string };
  try { body = await req.json(); } catch { return NextResponse.json({ success: false, error: "Bad request." }, { status: 400 }); }
  const sku = String(body.sku || "").trim();
  if (!sku) return NextResponse.json({ success: false, error: "Missing sku." }, { status: 400 });
  let token: string | null;
  try { token = await accessTokenFromCookie(req.cookies.get(EBAY_COOKIE)?.value); }
  catch (e) { return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 }); }
  if (!token) return NextResponse.json({ success: false, error: "eBay isn't connected." }, { status: 401 });

  const r = await updateOfferQuantity(token, sku, 1);
  if (!r.success) return NextResponse.json({ success: false, sku, error: r.error });

  let buyerStatus = "UNKNOWN";
  if (body.listingId) {
    try {
      await new Promise((res) => setTimeout(res, 3000));
      const resp = await fetch(
        `${EBAY_BUY_BASE}/item/get_item_by_legacy_id?legacy_item_id=${encodeURIComponent(body.listingId)}`,
        { headers: { Authorization: `Bearer ${await appToken()}`, "X-EBAY-C-MARKETPLACE-ID": EBAY_MARKETPLACE_ID } }
      );
      const j: any = await resp.json().catch(() => null);
      buyerStatus = String(j?.estimatedAvailabilities?.[0]?.estimatedAvailabilityStatus || "UNKNOWN");
    } catch { /* leave UNKNOWN */ }
  }
  return NextResponse.json({ success: true, sku, buyerStatus });
}
