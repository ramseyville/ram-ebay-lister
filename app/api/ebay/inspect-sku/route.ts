import { NextRequest, NextResponse } from "next/server";
import { EBAY_COOKIE, accessTokenFromCookie } from "@/lib/ebay/session";
import { guardApiRequest } from "@/lib/api-guard";
import { EBAY_INV_BASE, EBAY_MARKETPLACE_ID, EBAY_TRADING, EBAY_BUY_BASE } from "@/lib/ebay/config";
import { appToken } from "@/lib/ebay/taxonomy";

// Read-only diagnostic: what eBay itself holds for a SKU — the inventory
// item's quantity and the offer's status/listing — to explain a live listing
// that shows "out of stock" or has no Buy It Now button. Open while the app
// is connected to eBay:  /api/ebay/inspect-sku?sku=<SKU>
function tag2(t: string, n: string) { return new RegExp(`<${n}>([^<]*)</${n}>`).exec(t)?.[1] ?? null; }

export const maxDuration = 60;

export async function GET(req: NextRequest) {
  const denied = guardApiRequest(req, { skipRateLimit: true });
  if (denied) return denied;
  let sku = (req.nextUrl.searchParams.get("sku") || "").trim();
  const itemId = (req.nextUrl.searchParams.get("item") || "").replace(/\D/g, "");
  if (!sku && !itemId) return NextResponse.json({ success: false, error: "Pass ?sku=<SKU> or ?item=<eBay item number>" }, { status: 400 });

  let token: string | null;
  try {
    token = await accessTokenFromCookie(req.cookies.get(EBAY_COOKIE)?.value);
  } catch (e) {
    return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 });
  }
  if (!token) return NextResponse.json({ success: false, error: "eBay isn't connected." }, { status: 401 });

  // By item number: ask eBay's Trading API what the live listing itself says
  // (quantity, sold, status, Best Offer, and which SKU it carries).
  let trading: Record<string, string | null> | null = null;
  if (itemId) {
    try {
      const r = await fetch(EBAY_TRADING, {
        method: "POST",
        headers: {
          "Content-Type": "text/xml",
          "X-EBAY-API-COMPATIBILITY-LEVEL": "1193",
          "X-EBAY-API-CALL-NAME": "GetItem",
          "X-EBAY-API-SITEID": "0",
          "X-EBAY-API-IAF-TOKEN": token,
        },
        body: `<?xml version="1.0" encoding="utf-8"?><GetItemRequest xmlns="urn:ebay:apis:eBLBaseComponents"><ItemID>${itemId}</ItemID><DetailLevel>ReturnAll</DetailLevel></GetItemRequest>`,
      });
      const t = await r.text();
      const tag = (n: string) => new RegExp(`<${n}>([^<]*)</${n}>`).exec(t)?.[1] ?? null;
      trading = {
        http: String(r.status),
        ack: tag("Ack"),
        error: tag("ShortMessage"),
        sku: tag("SKU"),
        quantity: tag("Quantity"),
        quantityAvailable: tag("QuantityAvailable"),
        quantitySold: tag("QuantitySold"),
        listingStatus: tag("ListingStatus"),
        listingType: tag("ListingType"),
        listingDuration: tag("ListingDuration"),
        startTime: tag("StartTime"),
        bestOfferEnabled: tag("BestOfferEnabled"),
        bestOfferCount: tag("BestOfferCount"),
        hideFromSearch: tag("ReasonHideFromSearch"),
        currentPrice: tag("CurrentPrice"),
        location: tag("Location"),
        postalCode: tag("PostalCode"),
      };
      if (!sku && trading.sku) sku = trading.sku;
    } catch (e) {
      trading = { error: (e as Error).message };
    }
  }
  // Open Best Offers on the listing: each accepted/countered/pending offer can
  // hold units back from other buyers' checkout.
  let bestOffers: Record<string, string | null>[] | null = null;
  if (itemId) {
    try {
      const r = await fetch(EBAY_TRADING, {
        method: "POST",
        headers: {
          "Content-Type": "text/xml",
          "X-EBAY-API-COMPATIBILITY-LEVEL": "1193",
          "X-EBAY-API-CALL-NAME": "GetBestOffers",
          "X-EBAY-API-SITEID": "0",
          "X-EBAY-API-IAF-TOKEN": token,
        },
        body: `<?xml version="1.0" encoding="utf-8"?><GetBestOffersRequest xmlns="urn:ebay:apis:eBLBaseComponents"><ItemID>${itemId}</ItemID><BestOfferStatus>All</BestOfferStatus><DetailLevel>ReturnAll</DetailLevel></GetBestOffersRequest>`,
      });
      const t = await r.text();
      const blocks = t.match(/<BestOffer>[\s\S]*?<\/BestOffer>/g) || [];
      bestOffers = blocks.map((b) => {
        const tag = (n: string) => new RegExp(`<${n}[^>]*>([^<]*)</${n}>`).exec(b)?.[1] ?? null;
        return {
          id: tag("BestOfferID"), status: tag("Status"), quantity: tag("Quantity"),
          price: tag("Price"), expires: tag("ExpirationTime"), buyer: tag("UserID"),
          type: tag("BestOfferCodeType"), role: tag("CallStatus"),
        };
      });
      if (!blocks.length) bestOffers = [{ note: tag2(t, "ShortMessage") || `HTTP ${r.status}, no offers returned` }];
    } catch (e) {
      bestOffers = [{ note: (e as Error).message }];
    }
  }
  // What a buyer sees right now (Browse API).
  let buyerView: Record<string, unknown> | null = null;
  if (itemId) {
    try {
      const r = await fetch(`${EBAY_BUY_BASE}/item/get_item_by_legacy_id?legacy_item_id=${itemId}`, {
        headers: { Authorization: `Bearer ${await appToken()}`, "X-EBAY-C-MARKETPLACE-ID": EBAY_MARKETPLACE_ID },
      });
      const j: any = await r.json().catch(() => null);
      const a = j?.estimatedAvailabilities?.[0];
      buyerView = { http: r.status, status: a?.estimatedAvailabilityStatus ?? null, remaining: a?.estimatedRemainingQuantity ?? null, sold: a?.estimatedSoldQuantity ?? null };
    } catch (e) { buyerView = { error: (e as Error).message }; }
  }
  if (!sku) return NextResponse.json({ success: true, itemId, trading, bestOffers, buyerView, note: "No SKU on that listing (not created through the Inventory API?)" });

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
    itemId: itemId || null,
    trading,
    buyerView,
    bestOffers,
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
      merchantLocationKey: o.merchantLocationKey ?? null,
      listingDuration: o.listingDuration ?? null,
      lotSize: o.lotSize ?? null,
      bestOfferTerms: o.listingPolicies?.bestOfferTerms ?? null,
      eBayPlusIfEligible: o.listingPolicies?.eBayPlusIfEligible ?? null,
    })),
    offersStatus: offers.status,
  });
}
