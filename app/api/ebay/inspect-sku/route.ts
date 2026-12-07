import { NextRequest, NextResponse } from "next/server";
import { EBAY_COOKIE, accessTokenFromCookie } from "@/lib/ebay/session";
import { guardApiRequest } from "@/lib/api-guard";
import { EBAY_INV_BASE, EBAY_MARKETPLACE_ID } from "@/lib/ebay/config";

// Read-only diagnostic: what eBay itself holds for a SKU — the inventory
// item's quantity and the offer's status/listing — to explain a live listing
// that shows "out of stock" or has no Buy It Now button. Open while the app
// is connected to eBay:  /api/ebay/inspect-sku?sku=<SKU>
export const maxDuration = 30;

export async function GET(req: NextRequest) {
  const denied = guardApiRequest(req);
  if (denied) return denied;
  const sku = (req.nextUrl.searchParams.get("sku") || "").trim();
  if (!sku) return NextResponse.json({ success: false, error: "Pass ?sku=<SKU>" }, { status: 400 });

  let token: string | null;
  try {
    token = await accessTokenFromCookie(req.cookies.get(EBAY_COOKIE)?.value);
  } catch (e) {
    return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 });
  }
  if (!token) return NextResponse.json({ success: false, error: "eBay isn't connected." }, { status: 401 });

  const get = async (path: string) => {
    const r = await fetch(`${EBAY_INV_BASE}${path}`, {
      headers: { Authorization: `Bearer ${token}`, "Content-Language": "en-US", "Accept-Language": "en-US", Accept: "application/json" },
    });
    let json: any = null;
    try { json = await r.json(); } catch { /* none */ }
    return { status: r.status, json };
  };

  const item = await get(`/inventory_item/${encodeURIComponent(sku)}`);
  const offers = await get(`/offer?sku=${encodeURIComponent(sku)}&marketplace_id=${EBAY_MARKETPLACE_ID}`);
  return NextResponse.json({
    success: true,
    sku,
    inventoryItem: {
      status: item.status,
      quantity: item.json?.availability?.shipToLocationAvailability?.quantity ?? null,
      title: item.json?.product?.title ?? null,
    },
    offers: (offers.json?.offers || []).map((o: any) => ({
      offerId: o.offerId,
      status: o.status,
      availableQuantity: o.availableQuantity ?? null,
      listingId: o.listing?.listingId ?? null,
      listingStatus: o.listing?.listingStatus ?? null,
      soldQuantity: o.listing?.soldQuantity ?? null,
      price: o.pricingSummary?.price?.value ?? null,
      quantityLimitPerBuyer: o.quantityLimitPerBuyer ?? null,
    })),
    offersStatus: offers.status,
  });
}
