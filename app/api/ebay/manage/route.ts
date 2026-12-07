import { NextRequest, NextResponse } from "next/server";
import { EBAY_COOKIE, accessTokenFromCookie } from "@/lib/ebay/session";
import { guardApiRequest } from "@/lib/api-guard";
import { listManageRows, updateOfferPrice, updateOfferQuantity } from "@/lib/ebay/publish";

// Bulk manage live app-created listings.
//   { action: "list", skuStartsWith?, skuContains?, words? }
//   { action: "update", updates: [{ sku, price?, quantity? }] }   (<= 60 per call)
export const maxDuration = 280;

export async function POST(req: NextRequest) {
  const denied = guardApiRequest(req, { skipRateLimit: true });
  if (denied) return denied;
  let body: any;
  try { body = await req.json(); } catch { return NextResponse.json({ success: false, error: "Bad request." }, { status: 400 }); }
  let token: string | null;
  try { token = await accessTokenFromCookie(req.cookies.get(EBAY_COOKIE)?.value); }
  catch (e) { return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 }); }
  if (!token) return NextResponse.json({ success: false, error: "eBay isn't connected." }, { status: 401 });

  try {
    if (body.action === "list") {
      const out = await listManageRows(token, {
        skuStartsWith: String(body.skuStartsWith || ""),
        skuContains: String(body.skuContains || ""),
        words: String(body.words || ""),
      });
      return NextResponse.json({ success: true, ...out });
    }
    if (body.action === "update") {
      const updates: { sku: string; price?: number; quantity?: number }[] = (body.updates || []).slice(0, 60);
      const results: { sku: string; success: boolean; error?: string }[] = [];
      // Sequential-ish: eBay throttles hard on bursts of writes.
      for (const u of updates) {
        const sku = String(u.sku || "").trim();
        if (!sku) continue;
        let error: string | undefined;
        if (u.price !== undefined) {
          const r = await updateOfferPrice(token, sku, Number(u.price));
          if (!r.success) error = `price: ${r.error}`;
        }
        if (!error && u.quantity !== undefined) {
          const r = await updateOfferQuantity(token, sku, Number(u.quantity));
          if (!r.success) error = `quantity: ${r.error}`;
        }
        results.push({ sku, success: !error, ...(error ? { error } : {}) });
      }
      return NextResponse.json({ success: true, results });
    }
    return NextResponse.json({ success: false, error: "Unknown action." }, { status: 400 });
  } catch (e) {
    return NextResponse.json({ success: false, error: (e as Error).message }, { status: 500 });
  }
}
