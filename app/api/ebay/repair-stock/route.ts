import { NextRequest, NextResponse } from "next/server";
import { EBAY_COOKIE, accessTokenFromCookie } from "@/lib/ebay/session";
import { guardApiRequest } from "@/lib/api-guard";
import { updateOfferQuantity } from "@/lib/ebay/publish";
import { appToken } from "@/lib/ebay/taxonomy";
import { EBAY_BUY_BASE, EBAY_INV_BASE, EBAY_MARKETPLACE_ID } from "@/lib/ebay/config";

// Re-syncs a live listing whose buyers see "out of stock" although the
// inventory has stock: re-saves the inventory item and republishes the offer
// (the same call the app's quantity editor uses), then re-checks what a buyer
// sees. POST { sku, listingId, quantity? }. Without a quantity it keeps the
// quantity eBay already holds (never forcing it down to 1), using 1 only when
// that is missing or 0.
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  const denied = guardApiRequest(req, { skipRateLimit: true });
  if (denied) return denied;
  let body: { sku?: string; listingId?: string; quantity?: number };
  try { body = await req.json(); } catch { return NextResponse.json({ success: false, error: "Bad request." }, { status: 400 }); }
  const sku = String(body.sku || "").trim();
  if (!sku) return NextResponse.json({ success: false, error: "Missing sku." }, { status: 400 });
  let token: string | null;
  try { token = await accessTokenFromCookie(req.cookies.get(EBAY_COOKIE)?.value); }
  catch (e) { return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 }); }
  if (!token) return NextResponse.json({ success: false, error: "eBay isn't connected." }, { status: 401 });

  let qty = Number(body.quantity);
  if (!Number.isInteger(qty) || qty < 1) {
    qty = 0;
    try {
      const h = { Authorization: `Bearer ${token}`, "Accept-Language": "en-US", Accept: "application/json" };
      const enc = encodeURIComponent(sku);
      const [it, of] = await Promise.all([
        fetch(`${EBAY_INV_BASE}/inventory_item/${enc}`, { headers: h }).then((x) => x.json()).catch(() => null),
        fetch(`${EBAY_INV_BASE}/offer?sku=${enc}&marketplace_id=${EBAY_MARKETPLACE_ID}`, { headers: h }).then((x) => x.json()).catch(() => null),
      ]);
      const held = Math.max(
        Number(it?.availability?.shipToLocationAvailability?.quantity) || 0,
        Number(of?.offers?.[0]?.availableQuantity) || 0
      );
      if (held >= 1) qty = held;
    } catch {
      return NextResponse.json({ success: false, sku, error: "Couldn't read the current stock from eBay; not touching it." });
    }
    // Never invent stock: a listing eBay holds at 0 is sold out, not broken.
    if (qty < 1) return NextResponse.json({ success: true, sku, skipped: true, note: "Sold out (0 in stock) — left alone." });
  }

  const r = await updateOfferQuantity(token, sku, qty);
  if (!r.success) return NextResponse.json({ success: false, sku, error: r.error });

  let buyerStatus = "UNKNOWN";
  if (!body.listingId) {
    try {
      const lk = await fetch(`${EBAY_INV_BASE}/offer?sku=${encodeURIComponent(sku)}&marketplace_id=${EBAY_MARKETPLACE_ID}`, {
        headers: { Authorization: `Bearer ${token}`, "Accept-Language": "en-US", Accept: "application/json" },
      }).then((x) => x.json());
      const id = (lk?.offers || []).find((o: any) => o.status === "PUBLISHED")?.listing?.listingId;
      if (id) body.listingId = String(id);
    } catch { /* leave unknown */ }
  }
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
  return NextResponse.json({ success: true, sku, quantity: qty, buyerStatus });
}
