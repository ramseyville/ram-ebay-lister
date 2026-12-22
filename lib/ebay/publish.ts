// eBay publish pipeline, ported from ebay_lister_v2_robust.py.
// Sequence: upload photos → create inventory item → create offer → publish,
// with recovery for missing item specifics, rejected conditions, and non-leaf
// categories.

import { cleanNumericAspects } from "./aspect-number";
import {
  EBAY_ACC_BASE,
  EBAY_BUY_BASE,
  EBAY_INV_BASE,
  EBAY_MARKETPLACE_ID,
  EBAY_MEDIA_BASE,
  EBAY_TRADING,
} from "./config";
import {
  suggestLeafCategory,
  categoryAspects,
  conditionPolicy,
  type AspectMeta,
  type ConditionPolicy,
} from "./taxonomy";
import {
  CONDITION_ID_ENUM,
  applyConditionToDescription,
  priceWithEnding,
  buildConditionText,
  conditionIdCandidates,
  conditionIdForEnum,
  conditionName,
  conditionStandard,
  isApparelConditionSet,
  normalizeConditionGrade,
} from "@/lib/conditions";
import type { ListingResult } from "@/lib/types";
import { cleanSpecificValue, fitDescription, normalizeDescription } from "@/lib/description";
import { looksLikeCasualButtonShirt } from "@/lib/ebay/shirt-category";
import { fillMissingAspects } from "./aspect-fill";
import { cleanTitle, dropLowRetailPrice } from "@/lib/title";
import { estimateShipping } from "@/lib/shipping";
import {
  APPAREL_CATEGORIES,
  PANTS_CATEGORIES,
  TOPS_CATEGORIES,
  SIZE_ENFORCED_CATEGORIES,
  cleanSizeBase,
  sizeParts,
  isExtendedSize,
  sizeTypeCandidates,
  sizeTypeFallbacks,
  compatibleSizeType,
  inferSizeType,
  normalizeExtendedSize,
  sizeCandidates,
  parseDressShirtSize,
  dressShirtCandidates,
  looksLikeSizeCode,
  sizeAspectValue,
  strictSizeMatch,
  sizeOnList,
  sizeIssueReason,
  isFragranceItem,
} from "./size-logic";

// ── Constants (from the Python script) ───────────────────────────────────────

const CATEGORY_MAP: Record<string, string> = {
  // Confirmed via multiple live eBay Women's Skirts listing URLs (all
  // showing "/Womens-Skirts/63864/..."). This was previously "11554,"
  // which is actually Women's Jeans (confirmed separately, correct for
  // womens_jeans below) — meaning every women's skirt would have been
  // filed as jeans. Found during the post-session category audit.
  // Women's Tops (53159, "/b/Womens-Tops/53159/" on eBay) — the leaf that
  // women's shirts, blouses and polos are listed in. This was previously
  // "15724", which is the top-level Women's Clothing node, not a leaf: eBay
  // returns no item aspects for it, so the size check before publishing
  // failed every time and no women's top could be posted.
  womens_top: "53159", womens_dress: "63861", womens_skirt: "63864",
  womens_polo: "53159",
  // Confirmed via multiple live eBay Women's Pants listing URLs (all
  // showing "/Womens-Pants/63863/..." and "/Casual-Pants-for-Women/63863/
  // ..."). This was previously "57988" — which is actually Men's Coats,
  // Jackets & Vests (confirmed separately, correct for mens_coat below) —
  // a real, live mismatch found during the post-session category audit,
  // not something any specific listing tonight happened to trigger.
  // Confirmed via multiple live eBay Women's Coats, Jackets & Vests listing
  // URLs (all showing "/Womens-Coats-Jackets-Vests/63862/..."). This was
  // previously "57990" — which is actually Men's Casual Button-Down Shirts
  // (confirmed separately, now used for mens_casual_shirt below) — a real,
  // live mismatch found while investigating a different reported bug, not
  // something any specific listing tonight had directly triggered.
  womens_pants: "63863", womens_coat: "63862",
  // Confirmed via six independent live eBay listing URLs (all showing
  // "/Womens-Sweaters/63866/...") that 63866 is the real category — this
  // was previously "63864," off by two and pointing somewhere else
  // entirely, which is what routed a fleece pullover into a category
  // requiring "Skirt Length" even after correctly classifying it as a
  // sweater.
  womens_sweater: "63866",
  womens_jeans: "11554", womens_clothing: "15724", womens_shoes: "3034",
  mens_top: "57991", mens_pants: "57989", mens_coat: "57988",
  // Confirmed via a real eBay item listing breadcrumb (Clothing, Shoes &
  // Accessories > Men > Men's Clothing > Shirts > Casual Button-Down
  // Shirts) plus many consistent live browse URLs — a genuinely separate
  // category from Dress Shirts (mens_top), which is where flannels,
  // Western shirts, and other casual button-downs were defaulting to.
  mens_casual_shirt: "57990",
  // Confirmed via multiple consistent live eBay Men's T-Shirts browse URLs
  // — another category mens_top was silently swallowing into Dress Shirts.
  mens_tshirt: "15687",
  // Men's Activewear Tops — base layers / thermals (Smartwool, Under Armour
  // ColdGear…). Previously filed under Dress Shirts via mens_top.
  mens_activewear_top: "185099",
  // Confirmed via multiple live eBay listing URLs — polos are a
  // dedicated, separate category from Dress Shirts, with their own Size
  // Type taxonomy. This mismatch (mens_top defaulting to Dress Shirts)
  // was the real cause behind a run of Size Type rejections on Big & Tall
  // polo shirts that looked like eBay inconsistency but wasn't.
  mens_polo: "185101",
  mens_sweater: "11484", mens_jeans: "11483", mens_clothing: "1059",
  // Hoodies & Sweatshirts — separate eBay leaves from Sweaters, confirmed
  // via eBay's own pages ("/b/Mens-Hoodies-Sweatshirts/155183/",
  // "/b/Womens-Hoodies-Sweatshirts/155226/").
  mens_hoodie: "155183", womens_hoodie: "155226",
  mens_shoes: "93427", handbag: "169291", wallet: "2996", jewelry: "281",
  scarf: "45238",
  // Belts were mapped to 2996 (Men's Wallets), so every belt listed as a
  // wallet. 2993 = Men's Accessories > Belts; 3003 = Women's Accessories > Belts.
  belt: "2993", womens_belt: "3003",
  sunglasses: "79720", hat: "52382", mens_tie: "15662",
  accessory: "4250", doll: "22733", collectible: "1463", collector_plate: "1467",
  toy: "2550", home_decor: "10033", book: "267", knife: "7313",
  sporting_goods: "159044", electronics: "293", camera: "625", audio: "293",
  video_game: "139973", media: "11232", vinyl_record: "176985", cd: "176984",
  dvd_bluray: "617", musical_instrument: "619", kitchenware: "20625",
  glassware: "50693", pottery_ceramics: "24", art: "550", craft: "14339",
  tool: "631", automotive: "6028", office: "25298",
  // 26395 (previously used here) is the broad PARENT "Health & Beauty"
  // category, not a leaf — confirmed directly (that's exactly what caused
  // a 25005 "not a leaf category" rejection). "Health & beauty" covers
  // wildly different real leaves (body wash vs. skincare vs. vitamins),
  // so no single ID is ever fully correct here — see hasSpecificMapping
  // below, which routes this category through the live per-item
  // suggester instead of trusting this value directly. 31754 (Body
  // Washes & Shower Gels — confirmed via multiple live eBay listing
  // URLs) is kept only as a last-resort fallback if that live lookup
  // ever fails outright.
  health_beauty: "31754",
  small_appliance: "20667", lighting: "20697", linens: "20444", holiday: "16086",
  board_game: "233", puzzle: "2613", plush: "2624", action_figure: "246",
  trading_card: "183050", sports_memorabilia: "64482", coin: "11116",
  stamp: "260", ephemera: "165800", other: "99",
};

const LEAF_FALLBACKS = ["1463", "22733", "2550", "48108", "316", "171485", "2624", "2613"];

// Condition grade → eBay condition ID tables live in lib/conditions.ts.


const OUTERWEAR_CATEGORIES = new Set([
  "mens_coat", "mens_jacket", "womens_coat", "womens_jacket",
]);
const HOODIE_CATEGORIES = new Set(["mens_hoodie", "womens_hoodie"]);


// Categories where eBay's Aug/Sept 2026 standardized-size enforcement
// applies (Apparel and Footwear) — same set as the Size Type gate below,
// pulled out as its own constant since it's also used to decide whether a
// taxonomy-fetch failure should hard-block a publish (see publishListing).
// relevant category. Prevents "Hood: No Hood" on dress shirts, "Rise: Mid Rise"
// on jackets, "Leg Style: Straight" on tops, etc.
// Map of aspect name → set of category keys where the default is appropriate.
const ASPECT_CATEGORY_GATES: Record<string, Set<string>> = {
  "Hood":         new Set([...OUTERWEAR_CATEGORIES, ...HOODIE_CATEGORIES]),
  "Lining":       OUTERWEAR_CATEGORIES,
  "Rise":         PANTS_CATEGORIES,
  "Leg Style":    PANTS_CATEGORIES,
  "Inseam":       PANTS_CATEGORIES,
  "Waist Size":   PANTS_CATEGORIES,
  "Front Type":   PANTS_CATEGORIES,
  "Leg Opening":  PANTS_CATEGORIES,
  "Closure":      new Set([...PANTS_CATEGORIES, ...OUTERWEAR_CATEGORIES, ...HOODIE_CATEGORIES]),
  "Neckline":     TOPS_CATEGORIES,
  "Sleeve Length": TOPS_CATEGORIES,
  "Skirt Length": new Set(["womens_skirt"]),
  "Dress Length": new Set(["womens_dress"]),
  "Heel Height":  new Set(["mens_shoes", "womens_shoes"]),
  "Toe Shape":    new Set(["mens_shoes", "womens_shoes"]),
  "Shoe Width":   new Set(["mens_shoes", "womens_shoes"]),
  "Hat Style":    new Set(["hat"]),
  "Brim Style":   new Set(["hat"]),
  "Bag Closure":  new Set(["handbag", "wallet"]),
  "Strap Type":   new Set(["handbag"]),
  "Adjustable":   new Set(["handbag", "belt", "womens_belt", "hat"]),
  // Size Type ("Regular," "Big & Tall," "Petite," etc.) only makes sense for
  // genuinely graded clothing — ties, belts, scarves, hats, wallets, and
  // jewelry don't have a size type at all, and eBay's own taxonomy has been
  // tightening what it accepts here per-category (errorId 25129: "no longer
  // support custom values for Size Type"). Gate it to real clothing only.
  "Size Type": SIZE_ENFORCED_CATEGORIES,
};

// Men's 2XL+ (and women's plus/petite) sizing needs a different Size Type
// than standard — submitting "Regular" for a 3XL gets rejected as an
// invalid combination for that category, not because eBay's platform is
// broken (confirmed directly: a manually-created eBay listing for the same
// 3XL Psycho Bunny item used "Big & Tall" successfully). The flat "Regular"
// default was simply wrong for extended sizes.
// Deliberately WIDE net — broader than inferSizeType's precise
// classification — whose only job is answering "could this plausibly be
// an extended size, in any format we might not have specifically coded
// for yet?" Used as a hard invariant check: whatever path Size Type was
// computed through, if the size itself looks extended in any recognizable
// way, it can never be allowed to end up paired with "Regular." False
// positives here are cheap (they just trigger a recheck via
// inferSizeType, which settles back to "Regular" on its own if that's
// genuinely correct) — false negatives are the actual risk, so this
// errs toward catching too much rather than too little.
// Shared first step for EVERY size-related function (Size value matching,
// Size Type inference, extended-size detection). Strips parenthetical
// explanations and bilingual/dual-notation second halves BEFORE anything
// else runs. This used to live only inside sizeCandidates() — inferSizeType
// and isExtendedSize did their own separate, simpler cleaning that never
// split on "/", so a bilingual size like "XLT/TGL" became the mashed-
// together "XLTTGL" for Size Type purposes even though the Size value
// itself was already correctly reduced to "XLT". Matches none of the Tall
// patterns, Size Type silently defaults to "Regular" — an invalid pairing
// with XLT. One shared function means this can't drift out of sync again.

// For DETECTING signals (is this extended? what type?), a "/" could mean
// two different things depending on context — bilingual duplicate notation
// ("XLT/TGL") or a numeric measurement range ("36/37" in a dress shirt
// sleeve length) — and picking one side to discard is wrong for whichever
// case it isn't. So detection checks EVERY slash-separated part
// independently and combines what it finds, rather than committing to one
// side. (Choosing which single VALUE to actually submit is a different
// question, handled separately by sizeCandidates/cleanSizeBase, which
// correctly does commit to the first/English part.)


// Which Size Type actually pairs with an XLT-style code is NOT a fixed
// answer — confirmed directly: a live, already-successful listing pairs
// XLT with "Big & Tall," while inferSizeType's single deterministic answer
// was "Tall." Both are genuinely valid depending on the specific leaf
// category. Rather than commit to one guess, generate every plausible
// Size Type and let the actual matching step check each against eBay's
// real fetched values for THIS listing's category — same principle as
// sizeCandidates for the Size value itself.


const ASPECT_DEFAULTS: Record<string, string> = {
  "Skirt Length": "Knee-Length", "Dress Length": "Knee-Length", Rise: "Mid Rise",
  "Leg Style": "Straight", Closure: "Pull-On", "Shoe Width": "Medium",
  "Heel Height": "Flat", "Toe Shape": "Round", Adjustable: "Yes",
  "Exterior Pockets": "Yes", Lining: "Lined", Hood: "No Hood", "Bag Closure": "Zip",
  "Strap Type": "Adjustable", "Hat Style": "Baseball Cap", "Brim Style": "Curved Bill",
  "Size Type": "Regular", Size: "Regular", Style: "Casual", Department: "Unisex Adult",
  Type: "Item", Brand: "Unbranded", Color: "Multicolor", Material: "Mixed Materials",
  Handmade: "No", Personalize: "No", Personalized: "No",
  "Front Type": "Flat Front", "Fabric Type": "Woven",
};

// ── eBay REST client (token-authed) ──────────────────────────────────────────

interface EbayResp {
  ok: boolean;
  status: number;
  json: any;
  text: string;
}

async function ebayRequest(
  accessToken: string,
  method: string,
  url: string,
  opts: { body?: unknown; extraHeaders?: Record<string, string> } = {}
): Promise<EbayResp> {
  // eBay's Inventory API intermittently answers valid requests with a 500 /
  // errorId 25001 ("A system error has occurred"). Calls that are safe to
  // repeat (GET/PUT/DELETE — a PUT of the same body is idempotent) get up to
  // two retries with a short backoff. POST is deliberately NOT retried here:
  // creating an offer has its own duplicate-aware retry at its call site, and
  // publish/withdraw must not be blindly repeated.
  const idempotent = method === "GET" || method === "PUT" || method === "DELETE";
  const maxRetries = idempotent ? 2 : 0;
  let attempt = 0;
  for (;;) {
    const resp = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        // Node's fetch defaults Accept-Language to "*", which eBay rejects
        // (error 25709). Pin it to a valid locale.
        "Accept-Language": "en-US",
        ...(opts.extraHeaders || {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await resp.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* non-JSON (e.g. empty 204) */
    }
    if (resp.status >= 500 && attempt < maxRetries) {
      attempt++;
      console.error(`[ebay] ${method} ${url.split("?")[0]} -> ${resp.status}; retry ${attempt}/${maxRetries}`);
      await new Promise((res) => setTimeout(res, 1500 * attempt));
      continue;
    }
    return { ok: resp.ok, status: resp.status, json, text };
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

// Price is taken exactly as entered in the app's price field — no automatic
// markup. (Previously this added +18%/$5 on every publish, silently
// overriding whatever price Mark typed before posting.)
/** eBay leaf category for one of the app's category keys (null if none). */
export function categoryIdForKey(catKey: string | undefined): string | null {
  const key = String(catKey || "");
  if (!key || key === "other" || key === "health_beauty") return null;
  return CATEGORY_MAP[key] || null;
}

function resolvePrice(raw: number | string | undefined): number {
  let base = typeof raw === "string" ? parseFloat(raw) : raw ?? 0;
  if (!base || Number.isNaN(base) || base <= 0) base = 29.99;
  return Math.round(base * 100) / 100;
}

function resolveCategory(listing: ListingResult): {
  categoryId: string;
  fallbacks: string[];
} {
  const explicit = (listing.category_id || "").toString().trim();
  const catKey = (listing.category || "other").toString();
  const mapped = CATEGORY_MAP[catKey] || CATEGORY_MAP.other;
  const categoryId = explicit || mapped;
  const fallbacks = LEAF_FALLBACKS.filter((c) => c && c !== categoryId);
  return { categoryId, fallbacks };
}

// eBay rejects any item-specific (aspect) value longer than this (error 25002).
const MAX_ASPECT_VALUE_LEN = 65;

// Clip an aspect value to eBay's limit, breaking at a word boundary when the
// truncation point lands far enough in to leave a readable phrase.
function clipAspectValue(s: string): string {
  const t = (s || "").trim();
  if (t.length <= MAX_ASPECT_VALUE_LEN) return t;
  const cut = t.slice(0, MAX_ASPECT_VALUE_LEN);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > MAX_ASPECT_VALUE_LEN * 0.6 ? cut.slice(0, lastSpace) : cut).trim();
}

function singleValue(v: unknown): string {
  if (Array.isArray(v)) {
    for (const x of v) {
      const s = singleValue(x);
      if (s) return s;
    }
    return "";
  }
  let s = String(v ?? "").trim();
  if (!s) return "";
  for (const sep of ["/", ",", "|", "&", " and "]) {
    if (s.includes(sep)) {
      s = s.split(sep)[0].trim();
      break;
    }
  }
  return s.replace(/\s+/g, " ");
}

function departmentForCategory(catKey: string): string {
  if (catKey.startsWith("womens_")) return "Women";
  if (catKey.startsWith("mens_")) return "Men";
  return "Unisex Adult";
}

// Build the item-specifics (aspects) map from the listing.
function buildAspects(listing: ListingResult, catKey: string): Record<string, string[]> {
  const aspects: Record<string, string[]> = {};
  const put = (k: string, v: string) => {
    const val = clipAspectValue(v);
    if (val) aspects[k] = [val];
  };

  put("Brand", String(listing.brand || "").trim());
  put("Size", sizeAspectValue(String(listing.size || ""), catKey));
  put("Color", singleValue(listing.color));
  // Material must be the actual fabric content, not an instruction note.
  // Strip common placeholder phrases the model sometimes generates.
  const rawMaterial = singleValue(listing.material) || "";
  const cleanMaterial = rawMaterial
    .replace(/see tag[^,]*/gi, "")
    .replace(/not visible[^,]*/gi, "")
    .replace(/\(performance fabric[^)]*\)/gi, "")
    .replace(/exact percentages not[\w\s]*/gi, "")
    .replace(/—.*$/g, "")  // cut anything after an em-dash
    .split(",")[0]           // take first material only if multiple
    .trim();
  put("Material", cleanMaterial);
  put("Type", String(listing.item_type || "").trim());

  // Features is SELECTION_ONLY on eBay — only specific values are indexed.
  // A free-text paragraph stuffed in here gets stored unindexed (or rejected),
  // which is exactly what eBay's own AI filler does wrong. We pre-validate
  // against eBay's known accepted Features values before reconcileAspects runs,
  // dropping anything that doesn't match a real option.
  const EBAY_FEATURES_ALLOWED = new Set([
    "Moisture Wicking", "Quick Dry", "Stretch", "4-Way Stretch", "2-Way Stretch",
    "UPF Protection", "UPF 50+", "UV Protection", "Sun Protection",
    "Breathable", "Lightweight", "Insulated", "Waterproof", "Water Resistant",
    "Wind Resistant", "Stain Resistant", "Wrinkle Resistant", "Wrinkle-Free",
    "Machine Washable", "Anti-Odor", "Antimicrobial",
    "Adjustable Waist", "Elastic Waist", "Drawstring", "Belt Loops",
    "Pockets", "Zip Pockets", "Hidden Pockets", "Cargo Pockets",
    "Reversible", "Packable", "Vented", "Mesh Lining", "Lined",
    "Short Sleeve", "Long Sleeve", "Sleeveless",
    "Button-Down Collar", "Performance", "Athletic Fit",
    "Fair Trade Certified", "Organic", "Recycled Material", "Sustainable",
  ]);

  const feats = Array.isArray(listing.key_features) ? listing.key_features : [];
  const validFeats = feats
    .map((f) => String(f).trim())
    .filter((f) => {
      // Must match an allowed value (case-insensitive)
      const fl = f.toLowerCase();
      for (const allowed of EBAY_FEATURES_ALLOWED) {
        if (allowed.toLowerCase() === fl) return true;
      }
      // Also reject anything that looks like a sentence/paragraph
      // (contains em-dash, multiple commas, or is longer than 30 chars
      // with no match — it's descriptive prose, not a feature tag)
      if (f.includes("—") || f.includes(" — ") || f.split(",").length > 2 || f.length > 30) return false;
      return false; // unknown value — drop it; reconcileAspects will match from taxonomy
    })
    .slice(0, 5);
  if (validFeats.length) aspects.Features = validFeats;

  if (APPAREL_CATEGORIES.has(catKey) || catKey === "accessory") {
    aspects.Department = [departmentForCategory(catKey)];
  }

  // Note: Inseam/Waist Size are populated below from listing.item_specifics
  // (Claude's structured per-field measurement values), not from the
  // free-text `measurements` summary blob — that's a paragraph for buyers,
  // not a single field value, and dumping it into an aspect produces garbage
  // like "Per official Vans Women's Bott..." in dropdown fields.

  // Some aspect names the model might emit aren't real eBay aspects — map
  // them to the correct name instead of creating a stray field eBay ignores.
  const ASPECT_NAME_ALIASES: Record<string, string> = {
    "Front Style": "Front Type",
    // Safety net alongside the prompt fix — the prompt used to instruct
    // "Inseam Length" while eBay's real taxonomy field is plain "Inseam",
    // so the AI's correctly-extracted value was landing under a key eBay
    // never checks, silently falling through to eBay's own default (which
    // is how a real 32" inseam was showing up as 24" on the live listing).
    "Inseam Length": "Inseam",
  };

  // Merge in the model-provided item specifics (skip blanks + section labels).
  for (const [rawKey, v] of Object.entries(listing.item_specifics || {})) {
    if (!rawKey || rawKey.startsWith("---")) continue;
    const k = ASPECT_NAME_ALIASES[rawKey] || rawKey;
    const val = clipAspectValue(cleanSpecificValue(singleValue(v)));
    if (val && !aspects[k]) aspects[k] = [val];
  }

  // Waist Size and Inseam, for pants, are derived directly from
  // listing.size ("28x30") and OVERRIDE whatever the model separately put
  // in item_specifics for these two fields. The model has proven
  // inconsistent about re-populating these as their own structured
  // fields — one item published with them correct, a near-identical one
  // published with Inseam silently wrong and Waist Size missing entirely,
  // even though both had the correct "28x30" sitting right in the title.
  // Since the waist/inseam numbers are already reliably captured in
  // listing.size every time, deriving directly from that one proven
  // source removes the AI-reliability question for these two fields
  // entirely, rather than hoping a second, redundant field agrees with it.
  // Detect the waist×inseam pattern directly, same reasoning as the Size
  // extraction above — the category classification isn't a reliable gate
  // for this, the string format itself already tells us unambiguously
  // what this is.
  const wl = /^(\d{2,3})\s*[xX]\s*(\d{2,3})/.exec(String(listing.size || "").trim());
  if (wl) {
    aspects["Waist Size"] = [wl[1]];
    aspects["Inseam"] = [wl[2]];
  }

  // Dress shirts use neck×sleeve sizing ("19 36/37", "18 1/2 - 36/37") —
  // eBay's real taxonomy (confirmed via live category data) wants the neck
  // number alone for "Size" and the sleeve range alone for "Sleeve Length"
  // as two separate fields, never the combined string. Same principle as
  // the pants fix above: derive both directly from listing.size rather
  // than depend on the AI separately reporting them correctly. Scoped
  // specifically to top/shirt categories — a bare leading digit could
  // otherwise misfire on shoe sizes, ring sizes, etc. that happen to also
  // start with a number but mean something entirely different.
  const isShirtCat = catKey === "mens_top" || catKey === "womens_top" || catKey === "mens_clothing" || catKey === "womens_clothing";
  const rawSizeForShirt = String(listing.size || "").trim();
  // CRITICAL: (?![A-Za-z]) immediately after the leading digits — without
  // this, the regex (no end anchor) happily matched just the leading digit
  // of an extended size like "3XL" or "4XLT" and silently discarded the
  // rest, submitting a bare "3" or "4" as Size. Confirmed directly: every
  // Big & Tall polo shirt classified under mens_top was hitting this,
  // since 3XL/4XLT genuinely start with a digit too, and this shirt-
  // specific parsing was never meant to apply to them at all.
  const shirtMatch = isShirtCat
    ? /^(\d{1,2})(?![A-Za-z])(\.5)?\s*(?:(1\/2)\s*)?[-–]?\s*(\d{2}(?:\/\d{2})?)?/.exec(rawSizeForShirt)
    : null;
  // eBay's Size list for dress shirts holds the COMBINED neck+sleeve value
  // ("16 34/35"); the neck alone ("16") is rejected with 25129. Use the first
  // combined candidate here; reconcile later swaps in whichever candidate
  // eBay's live list actually contains (handles tags like "16/16.5 34/35").
  const dress = isShirtCat ? parseDressShirtSize(rawSizeForShirt) : null;
  if (dress) {
    aspects["Size"] = [dressShirtCandidates(rawSizeForShirt)[0]];
    aspects["Sleeve Length"] = [dress.sleeves[0]];
    aspects["Neck Size"] = [dress.necks[0]];
  } else if (shirtMatch) {
    const neck = shirtMatch[2] || shirtMatch[3] ? `${shirtMatch[1]}.5` : shirtMatch[1];
    aspects["Size"] = [neck];
    if (shirtMatch[4]) aspects["Sleeve Length"] = [shirtMatch[4]];
  }

  // Final safety net, regardless of which path above set it: if whatever
  // ended up in "Size" isn't actually a size code (e.g. the model wrote
  // "Big Man" — a real fit description, but not something eBay's taxonomy
  // has any concept of as a Size value), drop it. Submitting known-
  // descriptive text there is a guaranteed rejection; leaving it unset
  // lets eBay's own required-field fallback pick a real, valid option
  // instead, and the actual size can be corrected on the live listing
  // once it's legible from a clearer photo.
  const finalSize = aspects["Size"]?.[0];
  if (finalSize) {
    const cleanedFinal = finalSize.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!looksLikeSizeCode(cleanedFinal)) delete aspects["Size"];
  }

  return aspects;
}

// ── Required-aspect reconciliation (driven by eBay's Taxonomy data) ──────────
//
// The static defaults above can't know what each leaf category requires, nor
// which values its SELECTION_ONLY aspects accept. We ask eBay for both and make
// every required aspect valid before publishing — eliminating the 25002 errors.

// Match a value against eBay's allowed list, case-insensitively and tolerating
// singular/plural (so "Unisex Adult" resolves to the valid "Unisex Adults").
// Returns the canonical allowed value, or null if there's no match.
// Common size synonyms → canonical eBay value fragments.
// matchAllowed tries exact/plural first, then expands through these aliases.
const SIZE_ALIASES: Record<string, string[]> = {
  "xxs":  ["XXS", "XX-Small", "Extra Extra Small"],
  "xs":   ["XS", "X-Small", "Extra Small"],
  "s":    ["S", "Small"],
  "m":    ["M", "Medium"],
  "l":    ["L", "Large"],
  "xl":   ["XL", "X-Large", "Extra Large"],
  "xxl":  ["XXL", "XX-Large", "2XL", "2X-Large", "Extra Extra Large"],
  "xxxl": ["XXXL", "3XL", "3X-Large"],
  "xxxxl":["XXXXL", "4XL", "4X-Large"],
  "xxxxxl":["XXXXXL", "5XL", "5X-Large"],
  "xxxxxxl":["XXXXXXL", "6XL", "6X-Large"],
  "5x":   ["5XL", "XXXXXL", "5X-Large"],
  "6x":   ["6XL", "XXXXXXL", "6X-Large"],
  "7x":   ["7XL", "7X-Large"],
  "xxxxxxxl": ["7XL"],
  "8x":   ["8XL", "8X-Large"],
  "xxxxxxxxl": ["8XL"],
  "xlt":  ["XLT", "X-Large Tall"],
  "lt":   ["LT", "Large Tall"],
  "mt":   ["MT", "Medium Tall"],
  "st":   ["ST", "Small Tall"],
  "xxlt": ["XXLT", "2XLT"],
  "3xlt": ["3XLT"],
  "4xlt": ["4XLT"],
  // Spelled-out sizes Claude sometimes returns instead of abbreviations
  "small":         ["S", "Small"],
  "medium":        ["M", "Medium"],
  "large":         ["L", "Large"],
  "extra large":   ["XL", "X-Large", "Extra Large"],
  "extra small":   ["XS", "X-Small", "Extra Small"],
  "xx-large":      ["XXL", "2XL"],
  "x-large":       ["XL", "Extra Large"],
  "x-small":       ["XS", "Extra Small"],
};

// "5X" → "5XL" etc. — the shorthand Claude sometimes writes vs. the suffix
// eBay's own dropdowns actually use for extended sizes. SIZE_ALIASES/
// matchAllowed already handles this when eBay's metadata has real values to
// match against; this is the plain-text fallback for when it doesn't.
// Single source of truth for what value the "Size" aspect should actually
// hold, given the raw size string and category — used both when building
// the initial aspects object and in the guarantee-fallback for when eBay's
// metadata comes back empty. Two corrections, both confirmed against real
// eBay behavior: (1) pants use a bare waist number, never the combined
// "28x29" waist-by-inseam string; (2) extended sizes need the "L" suffix
// ("5X" → "5XL").
// Generates every plausible eBay-format variant of a brand's own size code,
// in priority order, so the actual matching step can check each one against
// eBay's REAL fetched values for this category and use whichever one
// genuinely exists there — rather than us guessing a single "correct"
// format. Confirmed necessary: eBay's own Big & Tall taxonomy contains BOTH
// "3XL" and a separately-coded "Big 3X" as distinct valid values (verified
// via eBay's own category browse facets), so a brand tag reading "3XLB"
// could map to either depending on the specific category — only checking
// against eBay's real list settles it, not assuming either one.

// Single best-guess fallback for when there's nothing real to check
// against (eBay's values list came back empty) — the first, most literal
// candidate rather than a hardcoded assumption either way.
// Distinguishes an actual size code from purely descriptive text that
// occasionally slips through when a tag's specific size isn't legible
// (e.g. "Big Man" — real information, but not a size code eBay's taxonomy
// has any concept of; submitting it as Size is a guaranteed rejection).
// A real code either has a digit somewhere (neck sizes, waist, 2XL, 5X...)
// or matches the known letter-size family (XS through XXXXL, one-size).



function matchAllowed(value: string, allowed: string[]): string | null {
  const ls = (value || "").trim().toLowerCase();
  if (!ls) return null;
  // 1. Exact match (case-insensitive) or simple plural
  for (const v of allowed) {
    const lv = v.toLowerCase();
    if (lv === ls || lv === `${ls}s` || `${lv}s` === ls) return v;
  }
  // 2. Size alias expansion — try each synonym against the allowed list
  const aliases = SIZE_ALIASES[ls] || [];
  for (const alias of aliases) {
    const al = alias.toLowerCase();
    for (const v of allowed) {
      if (v.toLowerCase() === al) return v;
    }
  }
  // 3. Substring match — e.g. "32W" matches "32W x 30L" if nothing else fits
  for (const v of allowed) {
    if (v.toLowerCase().startsWith(ls) || ls.startsWith(v.toLowerCase())) return v;
  }
  // 4. Numeric closest match — for numeric aspects (Inseam, Waist Size, Neck
  // Size, etc.) where the model's exact value doesn't match eBay's dropdown
  // format/wording. Without this, reconcileAspects falls back to
  // allowed[0] — an arbitrary "first in the list" value with no relation to
  // the actual item (this is exactly how a correct 32" inseam onscreen in
  // the title turned into "24 in" in the aspect — allowed[0] just happened
  // to be 24 for that category). A close numeric match is always more
  // correct than an arbitrary position in eBay's list.
  const valNum = parseFloat(ls.replace(/[^\d.]/g, ""));
  if (!isNaN(valNum)) {
    let best: string | null = null;
    let bestDiff = Infinity;
    for (const v of allowed) {
      const vNum = parseFloat(v.replace(/[^\d.]/g, ""));
      if (!isNaN(vNum)) {
        const diff = Math.abs(vNum - valNum);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = v;
        }
      }
    }
    if (best !== null) return best;
  }
  return null;
}

// Choose a valid Department from the category's own allowed values, biased by
// the item's gender cues. Kids categories only allow Boys/Girls/Unisex Kids, so
// a blind "Unisex Adults" default would still fail — we match against the list.
function pickDepartment(allowed: string[], listing: ListingResult, catKey: string): string {
  const text = `${catKey} ${listing.title || ""} ${listing.item_type || ""} ${
    listing.item_specifics?.Department || ""
  }`.toLowerCase();
  const women = catKey.startsWith("womens_") || /\b(women|woman|ladies|female|girl)\b/.test(text);
  const men = catKey.startsWith("mens_") || /\b(men|man|male|boy)\b/.test(text);
  const pref = women
    ? ["Women", "Women's", "Girls", "Unisex Adults", "Unisex Kids", "Unisex"]
    : men
      ? ["Men", "Men's", "Boys", "Unisex Adults", "Unisex Kids", "Unisex"]
      : ["Unisex Adults", "Unisex Kids", "Unisex", "Women", "Men"];
  for (const p of pref) {
    const m = matchAllowed(p, allowed);
    if (m) return m;
  }
  return allowed[0] || "";
}

// Best free-text fill for a required aspect we don't already have, drawn from
// the listing itself. eBay accepts any string for FREE_TEXT aspects.
function freeTextDefault(name: string, listing: ListingResult): string {
  const n = name.toLowerCase();
  if (n.includes("brand")) return String(listing.brand || "").trim() || "Unbranded";
  if (n.includes("color")) return singleValue(listing.color) || "Multicolor";
  if (n.includes("shoe size") || n === "size") return String(listing.size || "").trim();
  if (n.includes("material")) return singleValue(listing.material) || "Man Made";
  if (n.includes("style")) return String(listing.item_specifics?.Style || listing.item_type || "").trim();
  if (n.includes("type")) return String(listing.item_type || "").trim();
  return "";
}

// Fabric Type values that are actually item types, not fabrics.
// If the model puts these in Fabric Type, clear the field so eBay's
// taxonomy reconciler can assign the correct fabric value.
const INVALID_FABRIC_TYPES = new Set([
  "dress pants", "pants", "shorts", "shirt", "polo", "jacket", "coat",
  "jeans", "trousers", "vest", "sweater", "hoodie", "blazer", "suit",
]);

// Aspects that should always default to "No" unless the listing explicitly
// says otherwise — the model has no business inventing custom/handmade items.
const FORCE_NO_ASPECTS = new Set(["Handmade", "Personalize", "Personalized"]);

// Make every aspect present in eBay's metadata valid — not just required ones.
// SELECTION_ONLY aspects must always be coerced to an allowed value, whether
// or not eBay marks them required, otherwise the model's free-text guess
// (e.g. "Per official Vans Women's Bott...") gets dumped straight into a
// dropdown field and silently rejected or shown as raw garbage. Mutates
// `aspects` in place.
// Aspects Mark wants always populated for pants, regardless of whether eBay's
// own metadata marks them required for the leaf category.
const ALWAYS_FILL_FOR_PANTS = new Set(["Front Type", "Fabric Type"]);

function reconcileAspects(
  aspects: Record<string, string[]>,
  meta: AspectMeta[],
  listing: ListingResult,
  catKey: string
): void {
  const isPants = PANTS_CATEGORIES.has(catKey) || catKey === "mens_pants" || catKey === "womens_pants";
  for (const a of meta) {
    if (!a.name) continue;
    let current = aspects[a.name]?.[0];
    if (a.name === "Size" && current && !/^\s*\dXL?B\s*$/i.test(current)) current = sizeAspectValue(current, catKey);
    const mustFill = a.required || (isPants && ALWAYS_FILL_FOR_PANTS.has(a.name));

    // Category gate: if this aspect has a gate and the current category isn't
    // in the allowed set, drop any value the model may have placed there and
    // skip filling a default. Prevents "Hood: No Hood" on dress shirts, etc.
    const gate = ASPECT_CATEGORY_GATES[a.name];
    // A required aspect is never gated out: eBay will 25002 if it is missing
    // (e.g. Size Type on a leaf the suggester picked for boys' shirts).
    if (gate && !a.required && !gate.has(catKey)) {
      // Only drop if the value looks like a default guess, not something the
      // model read directly from the item (e.g. a hoodie correctly flagged
      // even though its leaf category is "mens_top"). Heuristic: drop if the
      // value exactly matches the known default, keep otherwise.
      const isDefaultValue = ASPECT_DEFAULTS[a.name] &&
        (current || "").toLowerCase() === ASPECT_DEFAULTS[a.name].toLowerCase();
      if (isDefaultValue || !current) {
        delete aspects[a.name];
        continue;
      }
      // Model set a non-default value — trust it (e.g. a hoodie top with Hood: Yes).
    }

    // Clear Fabric Type if it contains an item type name instead of an actual fabric.
    if (a.name === "Fabric Type") {
      const val = (aspects["Fabric Type"]?.[0] || "").toLowerCase().trim();
      if (INVALID_FABRIC_TYPES.has(val)) {
        delete aspects["Fabric Type"];
        continue;
      }
    }

    // Force Handmade/Personalize to "No" regardless of what the model put there.
    if (FORCE_NO_ASPECTS.has(a.name)) {
      const noValue = matchAllowed("No", a.values) || (a.mode === "SELECTION_ONLY" ? a.values[0] : "No");
      if (noValue) aspects[a.name] = [noValue];
      continue;
    }

    if (a.mode === "SELECTION_ONLY") {
      // Multi-value aspects (e.g. Features) — match each candidate value
      // independently against eBay's allowed list, keep only real matches.
      const currentAll = aspects[a.name] || [];
      if (currentAll.length > 1) {
        const matched = currentAll
          .map((v) => matchAllowed(v, a.values))
          .filter((v): v is string => Boolean(v));
        const unique = Array.from(new Set(matched));
        if (unique.length) {
          aspects[a.name] = unique;
          continue;
        }
      }

      // Must be one of eBay's allowed values, or the publish 25002-fails /
      // a nonsense free-text value gets forced into a dropdown.
      const useDefault = !gate || gate.has(catKey); // only apply default if not gated out
      // For Size specifically, don't assume which format is "correct" —
      // eBay's own Big & Tall taxonomy has been confirmed to contain
      // multiple valid formats for the same real size (e.g. both "3XL" and
      // a separately-coded "Big 3X"). Try every plausible variant against
      // what eBay's metadata actually returned for THIS category and use
      // whichever one is real.
      let sizeCandidateMatch: string | null = null;
      if (a.name === "Size") {
        // If current is empty, that can mean two different things: never
        // set at all, or deliberately deleted earlier because it wasn't a
        // real size code (e.g. "Big Man"). Falling back to raw
        // listing.size unconditionally was undoing that deletion — the
        // unusable text came right back in as a candidate here, silently
        // bypassing the check. Only fall back to it if it actually passes
        // the same test.
        const rawFallback = String(listing.size || "");
        const cleanedRaw = rawFallback.toUpperCase().replace(/[^A-Z0-9]/g, "");
        // Dress shirts: start from the full tag size so a neck range
        // ("16/16.5 34/35") tries every neck+sleeve combination.
        let dressRaw = dressShirtCandidates(rawFallback).length ? rawFallback : "";
        // Bare neck ("16.5") plus a sleeve the model put in Sleeve Length.
        if (!dressRaw && catKey === "mens_top" && /^1[3-9](?:\.5)?$/.test(rawFallback.trim())) {
          const sl = String(listing.item_specifics?.["Sleeve Length"] || aspects["Sleeve Length"]?.[0] || "").match(/\d{2}(?:\s*\/\s*\d{2})?/)?.[0];
          if (sl) dressRaw = `${rawFallback.trim()} ${sl.replace(/\s+/g, "")}`;
        }
        const fallbackInput = dressRaw || current || (looksLikeSizeCode(cleanedRaw) ? rawFallback : "");
        // Two passes: an EXACT match on any candidate wins before any fuzzy
        // one. matchAllowed's prefix rule would otherwise turn the first
        // candidate "3XLB" into plain "3XL" before "Big 3X" was ever tried.
        const sizeCands = sizeCandidates(fallbackInput, catKey);
        sizeCandidateMatch = strictSizeMatch(fallbackInput, a.values, catKey);
        if (!sizeCandidateMatch) for (const c of sizeCands) {
          const exact = a.values.find((v) => v.trim().toLowerCase() === c.trim().toLowerCase());
          if (exact) { sizeCandidateMatch = exact; break; }
        }
        if (!sizeCandidateMatch) {
          for (const c of sizeCands) {
            sizeCandidateMatch = matchAllowed(c, a.values);
            if (sizeCandidateMatch) break;
          }
        }
      }
      // Same idea for Size Type: which pairing is correct for an XLT-style
      // code (Tall vs Big & Tall) varies by specific leaf category — try
      // every plausible candidate against what eBay's real values for THIS
      // category actually are, rather than committing to one guess.
      let sizeTypeCandidateMatch: string | null = null;
      if (a.name === "Size Type") {
        for (const c of sizeTypeCandidates(String(listing.size || ""), catKey)) {
          sizeTypeCandidateMatch = matchAllowed(c, a.values);
          if (sizeTypeCandidateMatch) break;
        }
      }
      const defaultValue =
        a.name === "Size Type"
          ? inferSizeType(String(listing.size || ""), catKey)
          : a.name === "Size"
          // ASPECT_DEFAULTS["Size"] is "Regular" — a placeholder that means
          // something for Size Type but is nonsense as an actual clothing
          // size. Using it here submitted the literal string "Regular" as
          // this item's Size when eBay's values list came back empty,
          // which eBay correctly rejected as an unrecognized value. Use the
          // item's own real (normalized) size instead.
          ? sizeAspectValue(String(listing.size || ""), catKey)
          : ASPECT_DEFAULTS[a.name] || "";
      const canonical =
        sizeCandidateMatch ||
        sizeTypeCandidateMatch ||
        (a.name !== "Size" && a.name !== "Size Type" ? matchAllowed(current || "", a.values) : "") ||
        // Defaults are a last resort for fields eBay REQUIRES — never a guess
        // filled into an optional field the listing says nothing about.
        (useDefault && mustFill && a.name !== "Size" && a.name !== "Size Type" ? matchAllowed(defaultValue, a.values) : "") ||
        (a.name === "Department" ? pickDepartment(a.values, listing, catKey) : "") ||
        (mustFill ? a.values[0] : "") ||
        // If eBay's metadata lists zero valid values for a field it still
        // enforces at publish time, submit the inferred default directly
        // rather than leave it unset — a value eBay's real validator might
        // still accept beats a guaranteed "missing field" error.
        (!a.values.length ? defaultValue : "") ||
        "";
      if (canonical) {
        aspects[a.name] = [canonical];
      } else if (!mustFill && current) {
        delete aspects[a.name];
      }
    } else if (a.name === "Size" && current && a.values.length) {
      // Free-text Size with eBay's own list: write it eBay's way (XXL → 2XL,
      // 40R → 40) when it is clearly the same size; otherwise leave as is.
      const m = strictSizeMatch(current, a.values, catKey);
      if (m) aspects[a.name] = [m];
    } else if (current && a.values.length) {
      // Free-text field with eBay's own suggested values: use eBay's exact
      // spelling when the listing's value is one of them (case/plural only —
      // no fuzzy or numeric snapping, which could change a real measurement).
      const exactOf = (val: string) => {
        const ls = val.trim().toLowerCase();
        return (
          a.values.find((v) => {
            const lv = v.toLowerCase();
            return lv === ls || lv === `${ls}s` || `${lv}s` === ls;
          }) || val
        );
      };
      aspects[a.name] = Array.from(new Set((aspects[a.name] || []).map(exactOf)));
    } else if (mustFill && !current) {
      const useDefault = !gate || gate.has(catKey);
      const defaultValue =
        a.name === "Size Type"
          ? inferSizeType(String(listing.size || ""), catKey)
          : a.name === "Size"
          ? sizeAspectValue(String(listing.size || ""), catKey)
          : ASPECT_DEFAULTS[a.name];
      const v = freeTextDefault(a.name, listing) || (useDefault ? defaultValue : "") || a.values[0] || "";
      const clipped = clipAspectValue(v);
      if (clipped) aspects[a.name] = [clipped];
    }
  }

  // A single clothing item is always sold as one unit.
  if (APPAREL_CATEGORIES.has(catKey)) {
    for (const a of meta) {
      if (a.name === "Unit Type") aspects[a.name] = [matchAllowed("Unit", a.values) || "Unit"];
      if (a.name === "Unit Quantity") aspects[a.name] = [matchAllowed("1", a.values) || "1"];
    }
  }

  // Only eBay's own fields for this category. Anything else is a detail name
  // the model made up ("Fit Type", "Texture", "Chest Measurement"…) — eBay
  // shows those as odd custom rows instead of its dropdown fields, so drop
  // them rather than send values the buyer can't filter on.
  const known = new Set(meta.map((a) => a.name));
  const dropped = Object.keys(aspects).filter((k) => !known.has(k));
  for (const k of dropped) delete aspects[k];
  if (dropped.length) console.error(`[publish] dropped non-eBay item specifics: ${dropped.join(", ")}`);
}

// ── eBay error parsing (from the script) ─────────────────────────────────────

function errorIds(r: EbayResp): number[] {
  try {
    return (r.json?.errors || []).map((e: any) => Number(e.errorId || 0));
  } catch {
    return [];
  }
}

function extractExistingOfferId(r: EbayResp): string | null {
  for (const err of r.json?.errors || []) {
    if (err.errorId === 25002) {
      for (const p of err.parameters || []) {
        if (p.name === "offerId") return String(p.value);
      }
    }
  }
  return null;
}

// eBay's Aug/Sept 2026 standardization enforcement is actively rolling out —
// an aspect that was accepted last week can start getting rejected outright
// this week for a given category (errorId 25129: "no longer support custom
// values for X"). Rather than hardcode "Size Type" specifically, pull the
// actual aspect name from eBay's own error response — general enough to
// keep working if eBay tightens a different aspect next.
function extractUnsupportedAspects(r: EbayResp): string[] {
  const names: string[] = [];
  for (const err of r.json?.errors || []) {
    if (Number(err.errorId) !== 25129) continue;
    for (const p of err.parameters || []) {
      const v = String(p.value || "").trim();
      if (v) names.push(v);
    }
    // Fall back to parsing the message if parameters didn't carry it.
    if (!err.parameters?.length) {
      const m = /for ([A-Za-z][A-Za-z0-9 &/-]*?)\./.exec(err.message || "");
      if (m) names.push(m[1].trim());
    }
  }
  return Array.from(new Set(names));
}

// 25129 whose text says the Size/Size Type combination is invalid, e.g.
// "Regular is not a valid Size Type for the Size 34" — even when the
// aspect eBay names in the error is "Size".
function sizeTypePairingRejected(r: EbayResp): boolean {
  return (r.json?.errors || []).some((err: any) => {
    if (Number(err.errorId) !== 25129) return false;
    const hay = [err.message, err.longMessage, ...(err.parameters || []).map((p: any) => String(p.value || ""))].join(" | ");
    return /not a valid Size Type|Size Type you selected is not compatible/i.test(hay);
  });
}

function extractMissingAspects(r: EbayResp): string[] {
  const missing: string[] = [];
  for (const err of r.json?.errors || []) {
    const pieces = [err.message, err.longMessage].concat(
      (err.parameters || []).map((p: any) => String(p.value || ""))
    );
    const hay = pieces.join(" | ");
    const re = /item specific ([^|.,;]+?) is missing/gi;
    let m;
    while ((m = re.exec(hay))) {
      const name = m[1].trim();
      if (name) missing.push(name);
    }
  }
  return missing;
}

function addMissingAspects(
  aspects: Record<string, string[]>,
  missing: string[]
): string[] {
  const added: string[] = [];
  for (const field of missing) {
    const def = ASPECT_DEFAULTS[field] || "Unbranded";
    aspects[field] = [def];
    added.push(`${field}=${def}`);
  }
  return added;
}

function updateOfferBody(offer: Record<string, unknown>): Record<string, unknown> {
  const skip = new Set(["sku", "marketplaceId", "format"]);
  return Object.fromEntries(Object.entries(offer).filter(([k]) => !skip.has(k)));
}

// ── Update price on an already-published listing ──────────────────────────
//
// eBay's Seller Hub quick-edit refuses to touch listings created via the
// Inventory API ("Inventory-based listing management is not currently
// supported by this tool") and tells the seller to use the tool that
// created the listing instead. This is that path: look up the offer by
// SKU, patch just the price, then republish so the live listing reflects it.
export async function updateOfferPrice(
  accessToken: string,
  sku: string,
  newPrice: number
): Promise<{ success: boolean; error?: string }> {
  if (!sku) return { success: false, error: "No SKU provided." };
  if (!Number.isFinite(newPrice) || newPrice <= 0) {
    return { success: false, error: "Price must be a positive number." };
  }

  const lookup = await ebayRequest(
    accessToken,
    "GET",
    `${EBAY_INV_BASE}/offer?sku=${encodeURIComponent(sku)}&marketplace_id=${EBAY_MARKETPLACE_ID}`
  );
  if (!lookup.ok) {
    return { success: false, error: `Could not find eBay offer for SKU ${sku} (${lookup.status}).` };
  }
  const offers: any[] = lookup.json?.offers || [];
  const offer = offers[0];
  if (!offer?.offerId) {
    return { success: false, error: `No eBay offer found for SKU ${sku}.` };
  }

  const body = updateOfferBody({
    ...offer,
    pricingSummary: {
      ...(offer.pricingSummary || {}),
      price: { value: String(newPrice.toFixed(2)), currency: "USD" },
    },
  });

  const upd = await ebayRequest(accessToken, "PUT", `${EBAY_INV_BASE}/offer/${offer.offerId}`, {
    body,
    extraHeaders: CL,
  });
  if (![200, 201, 204].includes(upd.status)) {
    return { success: false, error: `eBay rejected the price update (${upd.status}): ${upd.text.slice(0, 1800)}` };
  }

  // If the offer is already published, the update above only changes the
  // draft offer — re-publish so the live listing's price actually changes.
  if (offer.status === "PUBLISHED" || offer.listing?.listingId) {
    const pub = await ebayRequest(
      accessToken,
      "POST",
      `${EBAY_INV_BASE}/offer/${offer.offerId}/publish`,
      { extraHeaders: CL }
    );
    if (!pub.ok) {
      return {
        success: false,
        error: `Price saved but republish failed (${pub.status}): ${pub.text.slice(0, 1800)}`,
      };
    }
  }

  return { success: true };
}

// ── Update quantity on an already-published listing ───────────────────────
//
// Same reasoning as updateOfferPrice above: eBay's Seller Hub refuses to
// quick-edit quantity on Inventory-API-created listings ("Inventory-based
// listing management is not currently supported by this tool"). Quantity
// lives on the INVENTORY ITEM (availability.shipToLocationAvailability),
// not on the offer, so this fetches the current inventory item, patches
// just the quantity, PUTs the full object back (Inventory API replaces the
// whole resource), then republishes the offer if it's already live.
export async function updateOfferQuantity(
  accessToken: string,
  sku: string,
  newQuantity: number
): Promise<{ success: boolean; error?: string }> {
  if (!sku) return { success: false, error: "No SKU provided." };
  if (!Number.isInteger(newQuantity) || newQuantity < 0) {
    return { success: false, error: "Quantity must be a whole number of 0 or more." };
  }

  const itemLookup = await ebayRequest(
    accessToken,
    "GET",
    `${EBAY_INV_BASE}/inventory_item/${encodeURIComponent(sku)}`
  );
  if (!itemLookup.ok) {
    return {
      success: false,
      error: `Could not find eBay inventory item for SKU ${sku} (${itemLookup.status}).`,
    };
  }
  const inventoryItem = itemLookup.json || {};

  const updatedItem = {
    ...inventoryItem,
    availability: {
      ...(inventoryItem.availability || {}),
      shipToLocationAvailability: {
        ...(inventoryItem.availability?.shipToLocationAvailability || {}),
        quantity: newQuantity,
      },
    },
  };

  const upd = await ebayRequest(
    accessToken,
    "PUT",
    `${EBAY_INV_BASE}/inventory_item/${encodeURIComponent(sku)}`,
    { body: updatedItem, extraHeaders: CL }
  );
  if (![200, 201, 204].includes(upd.status)) {
    return {
      success: false,
      error: `eBay rejected the quantity update (${upd.status}): ${upd.text.slice(0, 1800)}`,
    };
  }

  // Look up the offer to see if it's live — if so, republish so the
  // quantity change actually reflects on the active listing.
  const offerLookup = await ebayRequest(
    accessToken,
    "GET",
    `${EBAY_INV_BASE}/offer?sku=${encodeURIComponent(sku)}&marketplace_id=${EBAY_MARKETPLACE_ID}`
  );
  const offer = offerLookup.ok ? (offerLookup.json?.offers || [])[0] : null;

  // The offer can carry its own availableQuantity, which overrides the
  // inventory item's quantity on the live listing. Updating only the
  // inventory item left the listing at its old count, so keep the offer in
  // step whenever it has one set.
  if (offer?.offerId && offer.availableQuantity != null && Number(offer.availableQuantity) !== newQuantity) {
    const offUpd = await ebayRequest(accessToken, "PUT", `${EBAY_INV_BASE}/offer/${offer.offerId}`, {
      body: updateOfferBody({ ...offer, availableQuantity: newQuantity }),
      extraHeaders: CL,
    });
    if (![200, 201, 204].includes(offUpd.status)) {
      return {
        success: false,
        error: `Inventory saved but eBay rejected the offer quantity (${offUpd.status}): ${offUpd.text.slice(0, 1800)}`,
      };
    }
  }

  if (offer?.offerId && (offer.status === "PUBLISHED" || offer.listing?.listingId)) {
    const pub = await ebayRequest(
      accessToken,
      "POST",
      `${EBAY_INV_BASE}/offer/${offer.offerId}/publish`,
      { extraHeaders: CL }
    );
    if (!pub.ok) {
      return {
        success: false,
        error: `Quantity saved but republish failed (${pub.status}): ${pub.text.slice(0, 1800)}`,
      };
    }
  }

  return { success: true };
}

// ── Rebuild a listing's data directly from what's already live on eBay ────
//
// Reconstructs a ListingResult + image URLs from a SKU's existing inventory
// item and offer — no local app state needed. Built specifically so a SKU
// rename doesn't require the item to still be sitting in the app's current
// in-memory batch (the app is normally reset between batches, at which
// point that data is gone).
export async function fetchListingBySku(
  accessToken: string,
  sku: string
): Promise<
  | { success: true; listing: ListingResult; imageUrls: string[] }
  | { success: false; error: string }
> {
  if (!sku) return { success: false, error: "No SKU provided." };

  const [itemLookup, offerLookup] = await Promise.all([
    ebayRequest(accessToken, "GET", `${EBAY_INV_BASE}/inventory_item/${encodeURIComponent(sku)}`),
    ebayRequest(
      accessToken,
      "GET",
      `${EBAY_INV_BASE}/offer?sku=${encodeURIComponent(sku)}&marketplace_id=${EBAY_MARKETPLACE_ID}`
    ),
  ]);

  if (!itemLookup.ok) {
    return { success: false, error: `Could not find eBay inventory item for SKU ${sku} (${itemLookup.status}).` };
  }
  const item = itemLookup.json || {};
  const offer = offerLookup.ok ? (offerLookup.json?.offers || [])[0] : null;
  if (!offer) {
    return { success: false, error: `Found the inventory record for SKU ${sku}, but no offer/listing data for it.` };
  }

  const product = item.product || {};
  const aspects: Record<string, string[]> = product.aspects || {};
  const flatAspects: Record<string, string> = {};
  for (const [k, v] of Object.entries(aspects)) {
    if (Array.isArray(v) && v.length) flatAspects[k] = v[0];
  }

  const imageUrls: string[] = Array.isArray(product.imageUrls) ? product.imageUrls : [];
  if (!imageUrls.length) {
    return { success: false, error: `SKU ${sku} has no photos on file with eBay to reuse.` };
  }

  const listing: ListingResult = {
    title: product.title || "",
    description: product.description || "",
    // Pass the category straight through rather than re-deriving a catKey —
    // resolveCategory() already prioritizes an explicit category_id over
    // any static mapping, so this reuses exactly the category the item is
    // already correctly filed under.
    category_id: String(offer.categoryId || ""),
    brand: flatAspects["Brand"] || "",
    // eBay's condition enum string (e.g. "NEW_WITH_TAGS") is also a valid
    // input to conditionIdCandidates() on the way back out — no reverse
    // mapping table needed.
    condition: String(item.condition || ""),
    condition_notes: item.conditionDescription || "",
    size: flatAspects["Size"] || "",
    suggested_price: offer.pricingSummary?.price?.value || undefined,
    item_specifics: flatAspects,
  };

  return { success: true, listing, imageUrls };
}

// ── Retire a SKU after replacing it with a new one ─────────────────────────
//
// eBay's Inventory API has no "rename SKU" call — SKU is the resource
// identifier itself (part of the URL), not an editable field. Changing a
// live listing's SKU means: publish a new listing under the new SKU (done
// by the caller via publishListing), then retire the old one here —
// withdraw its offer (ends the live listing) and delete the inventory item
// so it doesn't linger as an orphaned, unpublished record.
// ── SKU-change primitives ───────────────────────────────────────────────────
//
// eBay's duplicate-listing detection compares a new offer against your
// currently ACTIVE listings — so publishing a new SKU with the same title/
// photos/description while the old SKU is still live gets flagged as a
// duplicate of itself (error 25002). The fix is ordering: withdraw the old
// listing FIRST (which just unpublishes it — the offer and inventory item
// still exist), THEN publish the new one. If the new publish fails, the old
// offer can be republished as-is to restore the original listing rather
// than leaving the seller with nothing live.

export async function withdrawOffer(
  accessToken: string,
  sku: string
): Promise<{ success: boolean; offerId?: string; wasLive: boolean; error?: string }> {
  const lookup = await ebayRequest(
    accessToken,
    "GET",
    `${EBAY_INV_BASE}/offer?sku=${encodeURIComponent(sku)}&marketplace_id=${EBAY_MARKETPLACE_ID}`
  );
  const offer = lookup.ok ? (lookup.json?.offers || [])[0] : null;
  if (!offer?.offerId) {
    // Nothing to withdraw — treat as success so the caller can proceed.
    return { success: true, wasLive: false };
  }

  const wasLive = offer.status === "PUBLISHED" || Boolean(offer.listing?.listingId);
  if (!wasLive) {
    return { success: true, offerId: offer.offerId, wasLive: false };
  }

  const withdraw = await ebayRequest(
    accessToken,
    "POST",
    `${EBAY_INV_BASE}/offer/${offer.offerId}/withdraw`,
    { extraHeaders: CL }
  );
  if (!withdraw.ok) {
    return {
      success: false,
      offerId: offer.offerId,
      wasLive: true,
      error: `Could not withdraw SKU "${sku}" (${withdraw.status}): ${withdraw.text.slice(0, 1800)}`,
    };
  }
  return { success: true, offerId: offer.offerId, wasLive: true };
}

export async function republishOffer(
  accessToken: string,
  offerId: string
): Promise<{ success: boolean; error?: string }> {
  const pub = await ebayRequest(accessToken, "POST", `${EBAY_INV_BASE}/offer/${offerId}/publish`, {
    extraHeaders: CL,
  });
  if (!pub.ok) {
    return {
      success: false,
      error: `Republish failed (${pub.status}): ${pub.text.slice(0, 1800)}`,
    };
  }
  return { success: true };
}

export async function deleteInventoryItem(
  accessToken: string,
  sku: string
): Promise<{ success: boolean; error?: string }> {
  const del = await ebayRequest(
    accessToken,
    "DELETE",
    `${EBAY_INV_BASE}/inventory_item/${encodeURIComponent(sku)}`
  );
  // 404 here just means it's already gone — fine either way.
  if (!del.ok && del.status !== 404) {
    return {
      success: false,
      error: `Listing was ended, but its inventory record (SKU "${sku}") could not be deleted (${del.status}). Not urgent — it's inactive, just no longer tidy.`,
    };
  }
  return { success: true };
}

// Convenience wrapper for the simple case (no rollback needed) — still used
// wherever a SKU just needs to be fully retired in one step.
export async function retireSku(
  accessToken: string,
  sku: string
): Promise<{ success: boolean; error?: string }> {
  if (!sku) return { success: false, error: "No SKU provided." };
  const withdrawn = await withdrawOffer(accessToken, sku);
  if (!withdrawn.success) return { success: false, error: withdrawn.error };
  return deleteInventoryItem(accessToken, sku);
}

// ── Size taxonomy audit ─────────────────────────────────────────────────────
//
// eBay's Aug/Sept 2026 size-standardization enforcement affects listings
// that ALREADY EXIST, not just new ones — a live listing with a size that
// isn't one of eBay's current allowed values for its category gets hidden
// from search once enforcement reaches the relevant site, silently, with no
// notification beyond this one. Since new listings are now protected at
// publish time (publishListing hard-blocks apparel/footwear if a size can't
// be verified), this fills the other half: a READ-ONLY scan of everything
// already live, using the exact same eBay-fetched taxonomy and matching
// logic as publish time — nothing here modifies a listing.

export interface SizeAuditEntry {
  sku: string;
  title: string;
  listingId?: string;
  categoryId: string;
  currentSize: string | null;
  status: "ok" | "at_risk" | "no_size_value" | "not_size_enforced" | "error";
  suggestedValue?: string | null;
  reason?: string;
  error?: string;
}

async function fetchAllInventoryItems(
  accessToken: string
): Promise<{ sku: string; title: string; size: string | null; quantity: number | null }[]> {
  const items: { sku: string; title: string; size: string | null; quantity: number | null }[] = [];
  let offset = 0;
  const limit = 100;
  for (;;) {
    const resp = await ebayRequest(
      accessToken,
      "GET",
      `${EBAY_INV_BASE}/inventory_item?limit=${limit}&offset=${offset}`
    );
    if (!resp.ok) break;
    const batch: any[] = resp.json?.inventoryItems || [];
    for (const item of batch) {
      const sku = String(item.sku || "");
      if (!sku) continue;
      const title = item.product?.title || "(no title)";
      const sizeArr = item.product?.aspects?.Size;
      const size = Array.isArray(sizeArr) && sizeArr.length ? String(sizeArr[0]) : null;
      const q = item.availability?.shipToLocationAvailability?.quantity;
      items.push({ sku, title, size, quantity: typeof q === "number" ? q : null });
    }
    const total = Number(resp.json?.total || 0);
    offset += limit;
    if (offset >= total || batch.length === 0) break;
  }
  return items;
}

// Runs a small number of async tasks concurrently rather than one at a time
// (faster for a large inventory) or all at once (would hammer eBay's rate
// limits). 5 is conservative on purpose.
async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i]);
    }
  }
  await Promise.all(new Array(Math.min(limit, items.length)).fill(0).map(() => worker()));
  return results;
}

export async function auditListingSizes(accessToken: string): Promise<SizeAuditEntry[]> {
  const inventoryItems = await fetchAllInventoryItems(accessToken);

  const results = await runWithConcurrency(inventoryItems, 5, async (item): Promise<SizeAuditEntry> => {
    const offerLookup = await ebayRequest(
      accessToken,
      "GET",
      `${EBAY_INV_BASE}/offer?sku=${encodeURIComponent(item.sku)}&marketplace_id=${EBAY_MARKETPLACE_ID}`
    );
    if (!offerLookup.ok) {
      return {
        sku: item.sku,
        title: item.title,
        categoryId: "",
        currentSize: item.size,
        status: "error",
        error: `Could not look up offer (${offerLookup.status}).`,
      };
    }
    const offer = (offerLookup.json?.offers || []).find((o: any) => o.status === "PUBLISHED");
    if (!offer) {
      // Not a live listing — not at risk of being hidden from search.
      return {
        sku: item.sku,
        title: item.title,
        categoryId: "",
        currentSize: item.size,
        status: "not_size_enforced",
      };
    }
    const categoryId = String(offer.categoryId || "");
    const listingId = offer.listing?.listingId ? String(offer.listing.listingId) : undefined;

    // eBay's bulk inventory call returns some items without their title and
    // specifics even though the record has them. Read those one at a time
    // before judging the size.
    if (item.title === "(no title)" || !item.size) {
      const one = await ebayRequest(
        accessToken,
        "GET",
        `${EBAY_INV_BASE}/inventory_item/${encodeURIComponent(item.sku)}`
      );
      if (!one.ok || !one.json?.product) {
        return {
          sku: item.sku,
          title: item.title,
          listingId,
          categoryId,
          currentSize: item.size,
          status: "error",
          error: `Could not read this item's record from eBay (${one.status}).`,
        };
      }
      const oneSize = one.json.product.aspects?.Size;
      item = {
        ...item,
        title: one.json.product.title || item.title,
        size: Array.isArray(oneSize) && oneSize.length ? String(oneSize[0]) : null,
      };
    }

    let meta: AspectMeta[] = [];
    try {
      meta = await categoryAspects(categoryId);
    } catch {
      return {
        sku: item.sku,
        title: item.title,
        listingId,
        categoryId,
        currentSize: item.size,
        status: "error",
        error: "Could not fetch this category's size taxonomy from eBay.",
      };
    }
    const sizeAspect = meta.find((a) => a.name === "Size");
    if (!sizeAspect || !sizeAspect.values?.length) {
      // This category doesn't have a controlled Size list — not affected.
      return {
        sku: item.sku,
        title: item.title,
        listingId,
        categoryId,
        currentSize: item.size,
        status: "not_size_enforced",
      };
    }
    // Ties, bags, beauty items: Size there is a length or volume, not a
    // garment size. Those categories don't require Size and have no Size Type.
    if (!sizeAspect.required && !meta.some((a) => a.name === "Size Type")) {
      return {
        sku: item.sku,
        title: item.title,
        listingId,
        categoryId,
        currentSize: item.size,
        status: "not_size_enforced",
      };
    }
    if (!item.size) {
      // Only a problem where eBay requires a size (ties etc. don't).
      return {
        sku: item.sku,
        title: item.title,
        listingId,
        categoryId,
        currentSize: null,
        status: sizeAspect.required ? "no_size_value" : "not_size_enforced",
        reason: sizeIssueReason(null, sizeAspect.values),
      };
    }
    if (sizeOnList(item.size, sizeAspect.values)) {
      return {
        sku: item.sku,
        title: item.title,
        listingId,
        categoryId,
        currentSize: item.size,
        status: "ok",
      };
    }
    // Not a match to eBay's current allowed values for this category —
    // this is the at-risk case. Include a fuzzy-matched suggestion (same
    // logic used at publish time) as a hint, but the current live value is
    // NOT confirmed safe regardless of whether a suggestion was found.
    const suggested = strictSizeMatch(item.size, sizeAspect.values, "");
    return {
      sku: item.sku,
      title: item.title,
      listingId,
      categoryId,
      currentSize: item.size,
      status: "at_risk",
      suggestedValue: suggested,
      reason: sizeIssueReason(item.size, sizeAspect.values),
    };
  });

  return results;
}

// eBay is decommissioning UploadSiteHostedPictures on Sept 30, 2026 — this
// now uses the Media API instead: createImageFromFile (multipart upload,
// returns an image_id via the Location header) followed by getImage (to
// retrieve the actual EPS imageUrl needed for listings). Two calls instead
// of one, but same OAuth scope (sell.inventory) already held — no reconnect
// needed.
export async function uploadPhoto(
  accessToken: string,
  base64: string,
  mediaType: string,
  name: string
): Promise<string | null> {
  const data = base64.includes(",") ? base64.split(",")[1] : base64;
  const bytes = Buffer.from(data, "base64");
  const form = new FormData();
  form.append("image", new Blob([new Uint8Array(bytes)], { type: mediaType }), name);

  const createResp = await fetch(`${EBAY_MEDIA_BASE}/image/create_image_from_file`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
    body: form,
  });

  if (createResp.status !== 201) {
    console.error(
      `[uploadPhoto] createImageFromFile failed (${createResp.status}): ${await createResp.text().catch(() => "")}`
    );
    return null;
  }

  // The Location header is the full getImage URI, e.g.
  // https://apim.ebay.com/commerce/media/v1_beta/image/{image_id}
  const location = createResp.headers.get("Location") || createResp.headers.get("location");
  if (!location) {
    console.error("[uploadPhoto] createImageFromFile succeeded but no Location header returned");
    return null;
  }

  const getResp = await fetch(location, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });
  if (!getResp.ok) {
    console.error(`[uploadPhoto] getImage failed (${getResp.status}) for ${location}`);
    return null;
  }
  const imageData = await getResp.json().catch(() => null);
  return imageData?.imageUrl || null;
}

// ── Policies & location ──────────────────────────────────────────────────────

export interface AccountSetup {
  fulfillmentPolicyId: string;
  fragrancePolicyId: string;
  paymentPolicyId: string;
  returnPolicyId: string;
  locationKey: string;
}

// The fulfillment policy to use — must match the name in eBay → Account →
// Business policies. Matching is normalized (case-insensitive, whitespace-
// collapsed, trailing "(N listings)" suffix ignored) because eBay's Seller
// Hub display name and the API's stored name don't reliably match
// character-for-character, and a rigid exact match silently falls back to
// whatever policy the API happens to list first — which is how this
// defaulted to the wrong shipping policy in the first place.
const FULFILLMENT_POLICY_NAME = "Calculated:USPS GAdv, USPS Priority";

// eBay treats fragrances (cologne, perfume, aftershave — anything with
// flammable alcohol) as hazmat-restricted: they can ONLY ship via USPS
// Ground Advantage, no other service. The standard policy above offers
// multiple services and gets the whole listing rejected outright for these
// items (confirmed directly: errorId 25019,
// PI_Haz_US_Shipping_Service_Fragrance_Block). This dedicated,
// Ground-Advantage-only policy is used instead whenever an item is
// detected as a fragrance.
const FRAGRANCE_FULFILLMENT_POLICY_NAME = "USPS Ground Advantage Only";

function normalizePolicyName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\s*\(\d+\s*listings?\)\s*$/i, "") // strip trailing "(2679 listings)"
    .replace(/[^a-z0-9\s]/g, "") // drop punctuation (colons, dashes, apostrophes...)
    .replace(/\s+/g, " "); // collapse whitespace
}

function pickFirstPolicy(r: EbayResp, listKey: string, idField: string): string {
  if (!r.ok) return "";
  const list = r.json?.[listKey] || [];
  return list.length ? String(list[0][idField] || "") : "";
}

function pickNamedFulfillmentPolicy(
  r: EbayResp,
  targetName: string,
  fallbackToFirst = true,
  keywordFallback?: string
): string {
  if (!r.ok) return "";
  const list: any[] = r.json?.fulfillmentPolicies || [];
  const target = normalizePolicyName(targetName);
  // Prefer the named policy (normalized match); fall back to first in list
  // ONLY for the primary policy — the fragrance policy has no sensible
  // fallback, since "just pick some other shipping policy" for a hazmat-
  // restricted item risks the exact rejection this exists to avoid.
  let match = list.find((p) => normalizePolicyName(p.name || "") === target);
  // The exact-name match went stale once already (the Bvlgari gift-set
  // rejection below happened AFTER this fix first shipped, meaning the
  // account's real policy name doesn't collapse to an identical string —
  // extra punctuation, a slightly different label, etc.). Rather than
  // guess at the exact wording again, fall back to a keyword match on the
  // one word that actually matters ("ground advantage"), which survives
  // small naming differences the exact match doesn't.
  if (!match && keywordFallback) {
    const kw = normalizePolicyName(keywordFallback);
    match = list.find((p) => normalizePolicyName(p.name || "").includes(kw));
  }
  const chosen = match || (fallbackToFirst ? list[0] : null);
  return chosen ? String(chosen.fulfillmentPolicyId || "") : "";
}

// Detects fragrance/cologne/perfume items that need the Ground-Advantage-
// only policy. Checks both the category (health_beauty) and title keywords,
// since not every health_beauty item is a fragrance (body wash, skincare,
// etc. ship normally) but fragrances specifically carry the hazmat
// restriction regardless of exactly which category they landed in.

export async function fetchAccountSetup(accessToken: string): Promise<AccountSetup> {
  const mp = `marketplace_id=${EBAY_MARKETPLACE_ID}`;
  // This used to be a single, unretried attempt — any brief hiccup on any
  // of the three policy fetches got reported as "your account is missing
  // a business policy," even for an account (like this one) that's
  // successfully published for hours. Retry the whole batch once before
  // concluding anything is actually missing.
  let ful: EbayResp, pay: EbayResp, ret: EbayResp;
  let fulfillmentPolicyId = "";
  let fragrancePolicyId = "";
  let paymentPolicyId = "";
  let returnPolicyId = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    [ful, pay, ret] = await Promise.all([
      ebayRequest(accessToken, "GET", `${EBAY_ACC_BASE}/fulfillment_policy?${mp}`),
      ebayRequest(accessToken, "GET", `${EBAY_ACC_BASE}/payment_policy?${mp}`),
      ebayRequest(accessToken, "GET", `${EBAY_ACC_BASE}/return_policy?${mp}`),
    ]);
    fulfillmentPolicyId = pickNamedFulfillmentPolicy(ful, FULFILLMENT_POLICY_NAME, true);
    // No fallback-to-first here — both come from the same response, so
    // this doesn't cost another retry round if it's missing.
    fragrancePolicyId = pickNamedFulfillmentPolicy(ful, FRAGRANCE_FULFILLMENT_POLICY_NAME, false, "ground advantage");
    paymentPolicyId = pickFirstPolicy(pay, "paymentPolicies", "paymentPolicyId");
    returnPolicyId = pickFirstPolicy(ret, "returnPolicies", "returnPolicyId");
    if (fulfillmentPolicyId && paymentPolicyId && returnPolicyId) break;
    if (attempt === 0) await new Promise((r) => setTimeout(r, 1200));
  }
  return {
    fulfillmentPolicyId,
    fragrancePolicyId,
    paymentPolicyId,
    returnPolicyId,
    locationKey: await fetchOrCreateLocation(accessToken),
  };
}

// Ship-from ZIP: Mark ships from Argyle, TX 76226. A location whose ZIP isn't
// this one (e.g. the old default 10001/11230 in New York) is never reused.
const SHIP_FROM_ZIP = (process.env.EBAY_LOCATION_POSTAL_CODE || "76226").trim();
const SHIP_FROM_KEY = `ARGYLE_${SHIP_FROM_ZIP.slice(0, 5)}`;

export async function fetchOrCreateLocation(accessToken: string): Promise<string> {
  const list = await ebayRequest(accessToken, "GET", `${EBAY_INV_BASE}/location`);
  if (list.ok) {
    for (const loc of list.json?.locations || []) {
      const zip = String(loc.location?.address?.postalCode || "");
      if (loc.merchantLocationStatus === "ENABLED" && loc.merchantLocationKey && zip.startsWith(SHIP_FROM_ZIP.slice(0, 5))) {
        return loc.merchantLocationKey;
      }
    }
  }
  const payload = {
    name: "Argyle TX",
    merchantLocationStatus: "ENABLED",
    locationTypes: ["WAREHOUSE"],
    location: {
      address: { city: "Argyle", stateOrProvince: "TX", postalCode: SHIP_FROM_ZIP, country: "US" },
    },
  };
  await ebayRequest(accessToken, "POST", `${EBAY_INV_BASE}/location/${SHIP_FROM_KEY}`, {
    body: payload,
    extraHeaders: { "Content-Language": "en-US" },
  });
  return SHIP_FROM_KEY;
}

// Re-point one live listing at the given ship-from location and republish.
export async function moveListingLocation(
  accessToken: string,
  sku: string,
  locationKey: string
): Promise<{ sku: string; status: "moved" | "already" | "skipped" | "failed"; error?: string }> {
  const lookup = await ebayRequest(accessToken, "GET", `${EBAY_INV_BASE}/offer?sku=${encodeURIComponent(sku)}&marketplace_id=${EBAY_MARKETPLACE_ID}`);
  if (!lookup.ok) return { sku, status: "failed", error: `offer lookup ${lookup.status}` };
  const offer = (lookup.json?.offers || []).find((o: any) => o.status === "PUBLISHED");
  if (!offer) return { sku, status: "skipped" };
  if (offer.merchantLocationKey === locationKey) return { sku, status: "already" };
  const put = await ebayRequest(accessToken, "PUT", `${EBAY_INV_BASE}/offer/${offer.offerId}`, {
    body: updateOfferBody({ ...offer, merchantLocationKey: locationKey }),
    extraHeaders: CL,
  });
  if (![200, 201, 204].includes(put.status)) return { sku, status: "failed", error: `update ${put.status}: ${put.text.slice(0, 200)}` };
  const pub = await ebayRequest(accessToken, "POST", `${EBAY_INV_BASE}/offer/${offer.offerId}/publish`, { extraHeaders: CL });
  if (!pub.ok) return { sku, status: "failed", error: `republish ${pub.status}: ${pub.text.slice(0, 200)}` };
  return { sku, status: "moved" };
}

// One inventory page of SKUs (for walking every listing).
export async function inventorySkuPage(accessToken: string, offset: number, limit: number): Promise<{ total: number; skus: string[] }> {
  const r = await ebayRequest(accessToken, "GET", `${EBAY_INV_BASE}/inventory_item?limit=${limit}&offset=${offset}`);
  return { total: Number(r.json?.total || 0), skus: ((r.json?.inventoryItems || []) as any[]).map((x) => String(x.sku)).filter(Boolean) };
}

// ── The full publish flow for one item ───────────────────────────────────────

export interface PublishInput {
  sku: string;
  listing: ListingResult;
  images: { mediaType: string; data: string }[];
  // When rebuilding a listing from data already on eBay (e.g. a SKU rename
  // with no photos in hand locally), these are reused directly instead of
  // re-uploading — they're already valid, eBay-hosted EPS URLs.
  existingImageUrls?: string[];
}

export interface PublishResult {
  success: boolean;
  sku: string;
  listingId?: string;
  offerId?: string;
  error?: string;
  // Condition eBay listed the item under (after category validation/fallback).
  conditionId?: number;
  conditionName?: string;
  // False when the category's condition policy couldn't be fetched and the
  // ID was chosen without validation (eBay's own check still applied).
  conditionVerified?: boolean;
}

const CL = { "Content-Language": "en-US" };

export async function publishListing(
  accessToken: string,
  setup: AccountSetup,
  input: PublishInput
): Promise<PublishResult> {
  const { sku, listing } = input;

  // Fail fast and clearly, instead of silently submitting the standard
  // multi-service shipping policy on a hazmat-restricted item and letting
  // eBay's own rejection be the only signal. This happened for real (the
  // Bvlgari Eau Parfumee gift set) even with the fragrance detection and
  // dedicated policy both in place — the account's shipping policy name
  // didn't collapse to an identical string, so the lookup silently came
  // back empty and fell through to the standard policy, guaranteeing the
  // same hazmat rejection all over again. Surface that mismatch here so
  // it's obvious in-app rather than as a raw eBay error.
  if (isFragranceItem(listing) && !setup.fragrancePolicyId) {
    return {
      success: false,
      sku,
      error:
        `This item was detected as a fragrance/cologne/aftershave, which eBay ` +
        `only allows to ship via USPS Ground Advantage — but no shipping policy ` +
        `matching "USPS Ground Advantage Only" was found in your eBay account. ` +
        `Check the exact name of that policy in Seller Hub > Business Policies ` +
        `and let me know if it differs, so the app can match it correctly.`,
    };
  }

  let catKey = String(listing.category || "other");
  // Safety net: prompt guidance alone has proven insufficient to stop
  // clothing items occasionally getting classified as the generic
  // catch-all ("other"/"hard_goods") — confirmed directly, twice in a
  // row, on a Nike fleece pullover. When that happens, the item falls
  // through to eBay's live title-based category suggester, which can
  // itself misfire on unrelated keywords ("Cropped" reading as skirt-
  // related) and land somewhere completely wrong. If the title contains
  // strong, unambiguous top/sweater keywords despite an "other"/
  // "hard_goods" classification, override to the correct clothing
  // category deterministically rather than trust either the model's
  // classification or eBay's fuzzy suggester in this specific gap.
  if (catKey === "other" || catKey === "hard_goods") {
    const titleUpper = String(listing.title || "").toUpperCase();
    const isTopKeyword =
      /\b(PULLOVER|HALF[\s-]?ZIP|QUARTER[\s-]?ZIP|1\/4\s?ZIP|1\/2\s?ZIP|FLEECE|HOODIE|SWEATSHIRT|CREWNECK|CREW\s?NECK)\b/.test(
        titleUpper
      );
    if (isTopKeyword) {
      const isWomens = /\bWOMEN'?S\b/.test(titleUpper) || /\bWOMEN'?S\b/.test(String(listing.item_specifics?.Department || "").toUpperCase());
      catKey = isWomens ? "womens_sweater" : "mens_sweater";
    }
  }
  // Hoodies and sweatshirts are their own eBay category (Hoodies &
  // Sweatshirts), not Sweaters — reported directly: the app was filing them
  // as sweaters. Whatever top-ish category the model picked, a title or item
  // type that says hoodie/sweatshirt moves it to the right leaf. Jackets and
  // coats are left alone (a "hooded jacket" is still a jacket).
  const HOODIE_RECLASSIFY_FROM = new Set([
    "mens_sweater", "womens_sweater", "mens_top", "womens_top", "mens_clothing",
    "womens_clothing", "mens_casual_shirt", "mens_tshirt", "hard_goods", "other",
  ]);
  if (HOODIE_RECLASSIFY_FROM.has(catKey)) {
    const hay = `${listing.title || ""} ${listing.item_type || ""}`.toUpperCase();
    if (/\b(HOODIES?|HOODY|HOODED|SWEATSHIRTS?)\b/.test(hay)) {
      const isWomens =
        catKey.startsWith("womens_") ||
        /\bWOMEN'?S\b/.test(hay) ||
        /\bWOMEN'?S?\b/.test(String(listing.item_specifics?.Department || "").toUpperCase());
      catKey = isWomens ? "womens_hoodie" : "mens_hoodie";
    }
  }
  // Same catch-all pattern, different item type — confirmed directly on an
  // Ariat "R.E.A.L. Denim" jeans listing (an unusual brand pairing —
  // Ariat is western/equestrian-first, not typically denim-associated —
  // likely threw off the classification the same way an unusual title
  // has for other item types tonight). "Jeans"/"Denim" in the title is
  // as unambiguous a signal as "Pullover" was above.
  if (catKey === "other" || catKey === "hard_goods") {
    const titleUpper = String(listing.title || "").toUpperCase();
    if (/\b(JEANS|DENIM)\b/.test(titleUpper)) {
      const isWomens = /\bWOMEN'?S\b/.test(titleUpper) || /\bWOMEN'?S\b/.test(String(listing.item_specifics?.Department || "").toUpperCase());
      catKey = isWomens ? "womens_jeans" : "mens_jeans";
    }
  }
  // Polos are a genuinely separate eBay category from generic Tops/Dress
  // Shirts, with their own Size Type taxonomy — confirmed directly (a
  // Big & Tall polo classified as mens_top, and routed to Dress Shirts by
  // default, had BOTH "Tall" and "Big & Tall" rejected as Size Type,
  // because the whole category was wrong, not either candidate value).
  // This applies regardless of what the item was otherwise classified as
  // — mens_top, a sweater, even the generic catch-all — since the photos,
  // title, and description all saying "polo" should be a hard guarantee,
  // not something contingent on the classification happening to land on
  // exactly mens_top/womens_top first. Matches the specific phrase "Polo
  // Shirt" rather than bare "Polo" to avoid misfiring on items that are
  // genuinely something else by the brand "Polo Ralph Lauren" (a
  // quarter-zip or jacket, say) — those wouldn't have "Shirt" right after
  // "Polo" the way an actual polo shirt's title always does.
  const POLO_MISCLASSIFY_TARGETS = new Set([
    "mens_top", "womens_top", "mens_sweater", "womens_sweater",
    "mens_clothing", "womens_clothing", "hard_goods", "other",
  ]);
  if (POLO_MISCLASSIFY_TARGETS.has(catKey)) {
    const titleUpper = String(listing.title || "").toUpperCase();
    if (/\bPOLO\s+SHIRT\b/.test(titleUpper)) {
      const isWomens = /\bWOMEN'?S\b/.test(titleUpper) || /\bWOMEN'?S\b/.test(String(listing.item_specifics?.Department || "").toUpperCase());
      catKey = isWomens ? "womens_polo" : "mens_polo";
    }
  }
  // Casual/flannel/western shirts are a genuinely separate eBay category
  // from Dress Shirts (mens_top) — confirmed via a real item listing
  // breadcrumb. Reported directly: the app was filing obviously-casual
  // shirts as dress shirts, which stopped being caught once an earlier fix
  // made the app trust its own mens_top mapping instead of consulting
  // eBay's dynamic per-item category suggester — that suggester used to
  // occasionally route these correctly by title keyword; the static
  // mapping alone is too coarse to do the same. Scoped to men's items only
  // — Mark's business is primarily menswear, and a women's equivalent
  // category hasn't been separately verified, so guessing one here would
  // risk repeating exactly the kind of unverified-mapping bug this fix is
  // meant to close.
  if (POLO_MISCLASSIFY_TARGETS.has(catKey) || catKey === "mens_top") {
    const titleUpper = String(listing.title || "").toUpperCase();
    const isWomens = /\bWOMEN'?S\b/.test(titleUpper) || /\bWOMEN'?S\b/.test(String(listing.item_specifics?.Department || "").toUpperCase());
    if (
      !isWomens &&
      (/\b(FLANNEL|CHAMOIS|WESTERN SHIRT|CAMP SHIRT|HAWAIIAN SHIRT|CASUAL SHIRT|PLAID SHIRT)\b/.test(titleUpper) ||
        // A letter-sized button-front shirt is a casual shirt: dress shirts are
        // sized by neck/sleeve. Without this, Oxfords, gingham and linen
        // button-downs all fell into Dress Shirts (and picked up its Neck Size).
        (catKey === "mens_top" &&
          looksLikeCasualButtonShirt({
            title: listing.title,
            item_type: listing.item_type,
            size: listing.size,
            closure: String(listing.item_specifics?.Closure || ""),
          })))
    ) {
      catKey = "mens_casual_shirt";
    }
  }
  // A neck-sized shirt ("16.5", "16 34/35", "16/16.5 34/35") is a woven dress
  // shirt whatever its title says (e.g. "Long Sleeve Polo Shirt" on a Psycho
  // Bunny Grover). Polo / casual / tee categories only take letter sizes, so a
  // neck size there is rejected with 25129 — file it under Dress Shirts.
  if (catKey === "mens_polo" || catKey === "mens_casual_shirt" || catKey === "mens_tshirt") {
    const sz = String(listing.size || "").trim();
    if (parseDressShirtSize(sz) || /^1[3-9](?:\.5)?$/.test(sz)) catKey = "mens_top";
  }
  // Kids' clothing: a title that says Boys/Girls/Youth/Toddler is not a men's or
  // women's garment, whatever category the model picked (boys' jeans were filed
  // as Men's Jeans and failed the size check every time). Hand it to the live
  // category suggester with a kids' hint and the right Department.
  if (/^(mens|womens)_/.test(catKey)) {
    const kt = `${listing.title || ""} ${listing.item_type || ""}`.toUpperCase();
    const kid = /\b(BOY'?S|GIRL'?S|YOUTH|TODDLERS?)\b/.exec(kt);
    if (kid) {
      const girls = /GIRL/.test(kid[1]);
      catKey = "other";
      listing.category_hint = `${girls ? "Girls'" : "Boys'"} ${listing.item_type || ""} ${listing.category_hint || ""}`.trim();
      listing.item_specifics = { ...(listing.item_specifics || {}), Department: girls ? "Girls" : "Boys" };
    }
  }
  // A bare small number (2–12) on a shirt is a KIDS size (e.g. Johnnie-O boys
  // "10"), never a men's size; men's shirt categories reject it with 25129.
  // Hand it to the live category suggester (as a boys' shirt) instead.
  if (["mens_polo", "mens_casual_shirt", "mens_tshirt", "mens_top"].includes(catKey)) {
    const szKid = String(listing.size || "").trim();
    if (/^(?:[2-9]|1[0-2])$/.test(szKid)) {
      catKey = "other";
      listing.category_hint = `Boys' shirt ${listing.category_hint || ""}`.trim();
      listing.item_specifics = { ...(listing.item_specifics || {}), Department: "Boys" };
    }
  }
  // Performance polos ("IslandZone Polo") are polos, not activewear tops.
  if (catKey === "mens_activewear_top") {
    const t = String(listing.title || "").toUpperCase();
    if (/\bPOLO\b/.test(t) && !/\b(BASE[\s-]?LAYER|THERMAL|COMPRESSION)\b/.test(t)) catKey = "mens_polo";
  }
  // Base layers / thermals and wool sweaters were landing in Dress Shirts
  // (mens_top) with its Neck Size field. Route by title keyword.
  if (POLO_MISCLASSIFY_TARGETS.has(catKey) || catKey === "mens_top" || catKey === "mens_casual_shirt") {
    const titleUpper = String(listing.title || "").toUpperCase();
    const hay = `${titleUpper} ${String(listing.item_type || "").toUpperCase()}`;
    const isWomens = /\bWOMEN'?S\b/.test(titleUpper) || /\bWOMEN'?S\b/.test(String(listing.item_specifics?.Department || "").toUpperCase());
    if (!isWomens) {
      if (/\b(BASE[\s-]?LAYER|THERMAL|LONG UNDERWEAR|COMPRESSION)\b/.test(hay)) catKey = "mens_activewear_top";
      else if (/\b(SWEATER|CARDIGAN|KNITWEAR|PULLOVER KNIT)\b/.test(hay)) catKey = "mens_sweater";
    }
  }
  // T-shirts are also their own eBay category, separate from Dress Shirts
  // — same root cause and same reasoning as casual shirts above. Checked
  // after the casual-shirt block so a title matching both (unlikely, but
  // e.g. "Flannel Tee") resolves to the more specific casual-shirt read.
  if (POLO_MISCLASSIFY_TARGETS.has(catKey) || catKey === "mens_top") {
    const titleUpper = String(listing.title || "").toUpperCase();
    const isWomens = /\bWOMEN'?S\b/.test(titleUpper) || /\bWOMEN'?S\b/.test(String(listing.item_specifics?.Department || "").toUpperCase());
    if (!isWomens && /\b(T-SHIRT|T SHIRT|TSHIRT|TEE)\b/.test(titleUpper)) {
      catKey = "mens_tshirt";
    }
  }
  // There's one "belt" category key; a women's belt goes to Women's Belts.
  if (catKey === "belt") {
    const hay = `${listing.title || ""} ${listing.item_specifics?.Department || ""}`.toUpperCase();
    if (/\bWOMEN'?S\b|\bLADIES\b/.test(hay)) catKey = "womens_belt";
  }
  const { categoryId: staticCat, fallbacks } = resolveCategory(
    catKey !== listing.category ? { ...listing, category: catKey } : listing
  );
  // Trust our own category classification (from the AI's deliberate,
  // considered read of the item) FIRST when we have a real mapping for it.
  // This used to be reversed — eBay's dynamic title-keyword suggestion ran
  // first, with our own mapping only as a fallback — on the theory that
  // our static map might occasionally point at a non-leaf category (fixes
  // 25005). But that traded a rare non-leaf problem for a much worse one:
  // a fuzzy, title-based suggester silently overriding a CORRECT
  // classification with a wrong one on any title with ambiguous keywords
  // — confirmed directly (a genuine half-zip pullover/sweatshirt landed in
  // "Casual Button-Down Shirts" instead of Sweaters, and every subsequent
  // size rejection was really this wrong-category problem in disguise,
  // not anything about the size values themselves). The existing 25005
  // recovery (ctx.fallbacks) still catches the rare case where our own
  // mapping genuinely isn't a leaf category.
  // "health_beauty" is deliberately excluded here alongside "other" — it's
  // a broad umbrella covering genuinely different real leaves per item
  // (body wash, skincare, vitamins...), so no single static ID can ever be
  // trusted the way a specific classification like "mens_sweater" can.
  // Always let the live per-item suggester find the right one.
  // Shoes are excluded too: 93427 / 3034 are the Men's / Women's SHOES PARENT
  // categories, not leaves, so eBay returns no item-specifics for them (which
  // made size verification fail on every pair of boots). The suggester finds
  // the real leaf (Boots, Sneakers, Loafers…) from the title.
  const hasSpecificMapping =
    catKey !== "other" &&
    catKey !== "health_beauty" &&
    catKey !== "mens_shoes" &&
    catKey !== "womens_shoes" &&
    catKey !== "mens_activewear_top" &&
    Boolean(CATEGORY_MAP[catKey]);
  const leaf = hasSpecificMapping
    ? null
    : await suggestLeafCategory(`${listing.category_hint || ""} ${listing.title || ""}`);
  // When we DO have a specific mapping, trust it — that's the whole point
  // of the fix above. But when we don't, staticCat is just resolveCategory's
  // own generic "other" catch-all ("99" — not a real leaf category), which
  // is exactly what triggers this 25005 error. In that case the dynamic
  // suggestion (leaf) is the one actually worth using; it was being
  // computed correctly but then never selected, since staticCat is never
  // empty and always won the "staticCat || leaf" check regardless.
  let catId: string = hasSpecificMapping ? staticCat : leaf || staticCat;

  if (!setup.fulfillmentPolicyId || !setup.paymentPolicyId || !setup.returnPolicyId) {
    const missing: string[] = [];
    if (!setup.fulfillmentPolicyId) missing.push("shipping (fulfillment)");
    if (!setup.paymentPolicyId) missing.push("payment");
    if (!setup.returnPolicyId) missing.push("returns");
    return {
      success: false,
      sku,
      error:
        `Your eBay account setup couldn't find a ${missing.join(" and ")} policy. ` +
        (missing.includes("shipping (fulfillment)")
          ? `For shipping specifically: this app looks for a policy by exact name — "Calculated:USPS GAdv, USPS Priority" — so if that policy was renamed, deleted, or its name format changed on eBay's side, it won't be found even though other policies exist. `
          : "") +
        "Check eBay → Account → Business policies to confirm it's still there under that name, then try again.",
    };
  }

  // 1. Upload photos → EPS URLs. If we already have eBay-hosted URLs (a SKU
  // rename rebuilt from data fetched off eBay itself, with no local photos),
  // reuse them directly instead of re-uploading — they're already valid.
  const photoUrls: string[] = [];
  if (input.existingImageUrls?.length) {
    photoUrls.push(...input.existingImageUrls.slice(0, 12));
  } else {
    const photoList = [...input.images.slice(0, 12)];
    for (const img of photoList) {
      const url = await uploadPhoto(accessToken, img.data, img.mediaType, `${sku}.jpg`);
      if (url) photoUrls.push(url);
    }
  }
  if (photoUrls.length === 0) {
    return { success: false, sku, error: "Could not upload any photos to eBay." };
  }

  // ── SAFETY: refuse to overwrite an existing live eBay listing ────────────
  // The client-side guard only catches duplicates within the current batch.
  // This server-side check catches cross-batch collisions (e.g. a SKU used in
  // a previous session that was already cleared from the app's UI). If the SKU
  // already has a PUBLISHED offer on eBay, overwriting the inventory item would
  // silently replace the original listing's photos/title/data and lose it.
  const existingOfferCheck = await ebayRequest(
    accessToken,
    "GET",
    `${EBAY_INV_BASE}/offer?sku=${encodeURIComponent(sku)}&marketplace_id=${EBAY_MARKETPLACE_ID}`
  );
  if (existingOfferCheck.ok) {
    const existingOffers: any[] = existingOfferCheck.json?.offers || [];
    const liveOffer = existingOffers.find((o) => o.status === "PUBLISHED");
    if (liveOffer) {
      const listingId = liveOffer.listing?.listingId;
      return {
        success: false,
        sku,
        error:
          `SKU "${sku}" is already live on eBay` +
          (listingId ? ` (listing #${listingId})` : "") +
          `. Choose a different SKU for this item — posting with a duplicate SKU would overwrite and destroy the existing listing.`,
      };
    }
  }

  // 2. Inventory item.
  const aspects = buildAspects(listing, catKey);
  // Ask eBay (in parallel) for the leaf category's REQUIRED specifics and its
  // accepted condition ids, then make both valid before creating the item.
  //
  // eBay began enforcing standardized Size values for Apparel/Footwear on
  // Aug 31 2026 (US: Sept 22 2026) — a listing with a size that isn't one of
  // eBay's real taxonomy values for that category gets blocked outright, or
  // (for existing listings) silently hidden from search. So this can no
  // longer be "best effort" for size-relevant categories: if the taxonomy
  // fetch fails, retry once (most failures are transient network blips), and
  // if it still fails, REFUSE to publish rather than risk an unchecked size
  // going out. Non-size categories (collectibles, hard goods, etc.) still
  // proceed on a metadata failure — there's no size-enforcement risk there.
  let condPolicy: ConditionPolicy | null = null;
  let aspectMeta: AspectMeta[] = [];
  let metaOk = false;
  let metaErr = "";
  for (let attempt = 0; attempt < 2 && !metaOk; attempt++) {
    try {
      const [meta, policy]: [AspectMeta[], ConditionPolicy | null] = await Promise.all([
        categoryAspects(catId), // required aspects + valid values  → fixes 25002
        // accepted condition ids → fixes 25021. A lookup failure must not
        // sink the aspects fetch, so it's caught separately.
        condPolicy ? Promise.resolve(condPolicy) : conditionPolicy(catId).catch(() => null),
      ]);
      if (meta.length) {
        // Fill the category's empty fields from the listing, then validate
        // everything (filled or not) against eBay's lists.
        if (!aspectMeta.length) await fillMissingAspects(aspects, meta, listing, photoUrls);
        reconcileAspects(aspects, meta, listing, catKey);
        aspectMeta = meta;
        metaOk = true;
      }
      condPolicy = policy;
      if (!meta.length) metaErr = `eBay returned no item specifics for category ${catId}`;
    } catch (e) {
      metaErr = e instanceof Error ? e.message : String(e);
      console.error(`[publish] aspects lookup failed (category ${catId}):`, e);
      if (attempt === 0) await new Promise((r) => setTimeout(r, 1000));
    }
  }
  // Number-only fields (Fabric Weight…) get a clean number or nothing — a
  // value like "12-gauge" there fails the whole publish with 25002.
  cleanNumericAspects(aspects, aspectMeta);
  // The aspects loop stops as soon as aspects succeed, so give a failed
  // condition lookup its own retry — validating the grade against the
  // category's real accepted IDs beats guessing and recovering from 25021.
  if (!condPolicy) condPolicy = await conditionPolicy(catId).catch(() => null);
  const acceptedConds = new Set((condPolicy?.conditions ?? []).map((c) => c.id));
  if (!metaOk && SIZE_ENFORCED_CATEGORIES.has(catKey)) {
    return {
      success: false,
      sku,
      error:
        "Could not verify this item's Size against eBay's current taxonomy after two attempts " +
        "(eBay's metadata service may be briefly unavailable). Publishing was stopped rather than " +
        "risk submitting an unverified size — eBay now blocks or hides apparel/footwear listings " +
        "with non-standard size values. Please try posting again in a moment." +
        (metaErr ? ` (Detail: ${metaErr.slice(0, 200)})` : ""),
    };
  }
  // Guarantee Size Type is set for size-enforced categories even if it's
  // absent from eBay's metadata response entirely (reconcileAspects only
  // handles it when eBay's metadata includes the field, even with an empty
  // values list). Uses the same size-aware inference as reconcileAspects —
  // NOT a flat "Regular," which is wrong for XXL+ / extended sizes. (A
  // brief detour tonight tried excluding "Regular" here entirely after one
  // rejected submission, but multiple live eBay listings confirm "Regular"
  // is the correct, standard, widely-used value for ordinary jeans/pants
  // sizes — that rejection had a different, category-specific cause, not
  // a general problem with "Regular" itself.)
  if (SIZE_ENFORCED_CATEGORIES.has(catKey) && !aspects["Size Type"]?.length) {
    aspects["Size Type"] = [inferSizeType(String(listing.size || ""), catKey)];
  }
  // Hard invariant, independent of every path above: an extended size can
  // NEVER end up paired with Size Type "Regular." This is a genuine
  // structural guarantee, not another format-specific pattern to maintain
  // — it runs last, regardless of which branch computed Size Type, and
  // even covers formats inferSizeType doesn't have a precise rule for yet:
  // if isExtendedSize's wide net catches something inferSizeType can't
  // specifically classify (so inferSizeType itself would default to
  // "Regular"), this falls back to "Big & Tall" rather than let a known-
  // extended size slip through paired with Regular anyway.
  if (SIZE_ENFORCED_CATEGORIES.has(catKey) && isExtendedSize(String(listing.size || ""))) {
    const inferred = inferSizeType(String(listing.size || ""), catKey);
    aspects["Size Type"] = [inferred.toLowerCase() === "regular" ? "Big & Tall" : inferred];
  }
  // Same gap, but for Size itself — seen live on a jacket category where
  // eBay's metadata evidently didn't include a matchable value for our
  // submitted "5X," and the field ended up entirely absent rather than just
  // mismatched. Guarantee something is always submitted, using the
  // corrected suffix format eBay's own listings actually use (5XL, not 5X).
  if (SIZE_ENFORCED_CATEGORIES.has(catKey) && !aspects["Size"]?.length && listing.size) {
    aspects["Size"] = [sizeAspectValue(String(listing.size), catKey)];
  }
  // Final word on the Size/Size Type PAIRING goes to eBay's own metadata:
  // each Size value can carry a constraint listing the Size Types it's
  // valid with. Our inference can't know eBay's taxonomy quirks (confirmed
  // live: womens jeans 11554 rejected "Regular" for Size 34 with 25129), so
  // when eBay publishes a constraint, obey it — runs after every inference
  // path above, including the extended-size invariant.
  if (SIZE_ENFORCED_CATEGORIES.has(catKey) && aspects["Size"]?.[0]) {
    const compatible = compatibleSizeType(
      aspectMeta,
      aspects["Size"][0],
      aspects["Size Type"]?.[0] || "",
      sizeTypeFallbacks(String(listing.size || ""), catKey)
    );
    if (compatible) aspects["Size Type"] = [compatible];
  }
  // Resolve the grade (AI- or seller-chosen) to condition IDs this leaf
  // category accepts, closest first. The first is what we submit; the rest
  // are the 25021/25059 recovery ladder.
  const condApparel = acceptedConds.size
    ? isApparelConditionSet(acceptedConds)
    : APPAREL_CATEGORIES.has(catKey);
  const condIds = conditionIdCandidates(listing.condition, acceptedConds, APPAREL_CATEGORIES.has(catKey));
  const condCandidates = condIds.map((id) => CONDITION_ID_ENUM[id]);
  const condGrade = normalizeConditionGrade(listing.condition);
  const primaryCondId = condIds[0] ?? (condApparel ? 3000 : 5000);
  // "NWT" in the title is only true when we're actually listing as New with tags.
  const listedAsNwt = condGrade === "NEW_WITH_TAGS" && primaryCondId === 1000;
  const condNotes = listing.condition_notes_override ?? listing.condition_notes ?? "";
  // Buyer-facing condition text (eBay's condition field AND the description's
  // condition paragraph) is always rebuilt from the ID actually submitted, so
  // it can't contradict the condition eBay displays — including after a
  // fallback or a recovery step to a different ID.
  const conditionTextFor = (id: number): string =>
    buildConditionText(
      condPolicy?.conditions.find((c) => c.id === id)?.name || conditionName(id, condApparel),
      conditionStandard(id, condApparel),
      condNotes
    );
  // Build packageWeightAndSize from a deterministic per-category lookup
  // (lib/shipping.ts), not the AI's own shipping_weight_oz guess. The prompt
  // gives the model no real basis to calculate weight, and it was
  // converging on the same low number for everything — including heavy
  // sweaters and coats. This table is tuned per category and is the actual
  // source of truth eBay's payload uses.
  const shipEstimate = estimateShipping(listing);
  const weightOz = shipEstimate.weight_oz;
  const lbs = Math.floor(weightOz / 16);
  const oz = weightOz % 16;
  const dims = shipEstimate.dimensions;
  const packageWeightAndSize: any = {
    weight: { value: lbs + oz / 16, unit: "POUND" },
    packageType: dims && dims.height <= 1 ? "LETTER" : "PACKAGE_THICK_ENVELOPE",
  };
  if (dims) {
    packageWeightAndSize.dimensions = {
      length: dims.length,
      width: dims.width,
      height: dims.height,
      unit: "INCH",
    };
  }

  // ── Title enforcement ─────────────────────────────────────────────────────
  // Protocol requires 77-80 characters. If Claude undershot, pad with the most
  // useful available keywords before the title hits eBay.
  // NEVER append generic fallbacks like "Shirt" or "Mens" — they produce
  // nonsense titles (e.g. "AG Wanderer Shorts ... Mens Shirt").
  // Only pad with data that is actually known about this specific item.

  // Normalize item_type pluralization — "Short" → "Shorts", "Pant" → "Pants" etc.
  // eBay buyers search plural forms; singular misses those queries entirely.
  // Normalize title tokens for maximum Cassini search coverage:
  // - Remove apostrophes from gendered possessives (Men's → Mens, Women's → Womens)
  //   Buyers rarely type apostrophes on mobile; "Mens" has higher search volume.
  // - Pluralize item types (Short → Shorts, Pant → Pants, etc.)
  const normalizeTitle = (t: string): string =>
    t
      // Gender normalization — apostrophe removal
      .replace(/Men's/gi, "Mens")
      .replace(/Women's/gi, "Womens")
      .replace(/Kid's/gi, "Kids")
      .replace(/Boy's/gi, "Boys")
      .replace(/Girl's/gi, "Girls")
      // Standalone "Men" → "Mens", "Women" → "Womens" (stronger gender signal)
      .replace(/Men(?!s)/g, "Mens")
      .replace(/Women(?!s)/g, "Womens")
      // Item type pluralization
      .replace(/Short(?!s)/g, "Shorts")
      .replace(/Pant(?!s)/g, "Pants")
      .replace(/Jean(?!s)/g, "Jeans")
      .replace(/Sock(?!s)/g, "Socks")
      .replace(/Shoe(?!s)/g, "Shoes")
      .replace(/Glove(?!s)/g, "Gloves");

  const normalizeItemType = (t: string): string => normalizeTitle(t);

  let ebayTitle = normalizeTitle(String(listing.title || "Untitled").trim()).slice(0, 80);

  // Strip instruction text / placeholder phrases that sometimes bleed into titles.
  // These are internal notes that have no place in a buyer-facing title.
  const TITLE_STRIP_PHRASES = [
    /\bsee tag\b/gi,
    /\bcheck tag\b/gi,
    /\bnot visible\b/gi,
    /\bneeds verification\b/gi,
    /\bsee photos\b/gi,
    /\bapprox\.?\b/gi,
    /\bverify\b/gi,
  ];
  for (const pattern of TITLE_STRIP_PHRASES) {
    ebayTitle = ebayTitle.replace(pattern, "").replace(/\s{2,}/g, " ").trim();
  }

  // No punctuation or symbols in titles; a retail price reads as a bare "$145".
  // Retail price only when it's over $85.
  ebayTitle = dropLowRetailPrice(cleanTitle(ebayTitle)).slice(0, 80).trim();
  // A title claiming NWT/New With Tags on an item listed under any other
  // condition misstates it — drop the claim (padding below refills length).
  if (!listedAsNwt) {
    ebayTitle = ebayTitle
      .replace(/\b(NWT|New With Tags)\b/gi, "")
      .replace(/\s{2,}/g, " ")
      .trim();
  }
  if (ebayTitle.length < 77) {
    // Candidate padding tokens — item-specific only, in priority order.
    // Each token is only added if it isn't already present in the title.
    const itemType = listing.item_type ? normalizeItemType(String(listing.item_type).trim()) : null;
    // Size sometimes comes back with a bilingual/secondary label attached
    // (e.g. "XXL/TTG" off a Canadian-market tag) — only the primary token is
    // ever useful as a title keyword, and using the whole string breaks the
    // duplicate check below (title already has "XXL," not "XXL/TTG," so the
    // full string looked like a new addition instead of a repeat).
    // Also exclude non-informative size placeholders (ties, belts, scarves,
    // etc. often get "One Size" / "No Size" from the AI) — nobody searches
    // eBay for "no size," it's pure filler with zero SEO value.
    const NON_INFORMATIVE_SIZES = new Set(["one size", "no size", "os", "n/a", "not applicable", "onesize"]);
    const rawSize = listing.size ? String(listing.size).trim() : null;
    const coreSize =
      rawSize && !NON_INFORMATIVE_SIZES.has(rawSize.toLowerCase())
        ? rawSize.split(/[/,]/)[0].trim()
        : null;
    const padCandidates = [
      listedAsNwt ? "NWT" : null,
      coreSize,
      listing.color ? singleValue(listing.color) : null,
      listing.material ? singleValue(listing.material) : null,
      itemType,
      listing.brand ? String(listing.brand).trim() : null,
    ].filter((t): t is string => t !== null && t !== undefined && !ebayTitle.toLowerCase().includes(t.toLowerCase()));

    for (const token of padCandidates) {
      const candidate = `${ebayTitle} ${token}`;
      if (candidate.length <= 80) {
        ebayTitle = candidate;
        if (ebayTitle.length >= 77) break;
      }
    }

    // Second pass — if still short, add descriptors pulled from this item's
    // OWN item_specifics (already AI-verified for this exact garment) rather
    // than guessing from a broad category bucket. The old version here
    // blindly appended "Dress Pants" to every pants-category item (including
    // joggers/sweatpants) and "Button Down" to every top (including
    // pullovers/quarter-zips) — those were flat-out wrong for a large share
    // of items and are gone. Never reintroduce a category → fixed-phrase map
    // here; only pull values the AI already confirmed for this specific item.
    if (ebayTitle.length < 77) {
      const specifics = listing.item_specifics || {};
      const cat = (catKey || "").toLowerCase();
      const isPants  = cat.includes("pant") || cat.includes("jean") || cat.includes("trouser");
      const isTop    = cat.includes("top") || cat.includes("shirt") || cat.includes("sweater") || cat.includes("hoodie");
      const isJacket = cat.includes("jacket") || cat.includes("coat");

      const closureVal = specifics["Closure"] || "";
      const fromSpecifics: (string | null)[] = [
        isPants ? specifics["Leg Style"] || null : null,          // e.g. "Jogger", "Slim", "Straight" — accurate per item
        // "Pullover", "Half Zip", "Full Zip", "Quarter Zip" are genuinely
        // useful, unambiguous keywords. Bare "Button" alone at the tail of a
        // title reads as vague filler (and can misread as a decorative
        // button, not a closure type) — skip it specifically.
        (isTop || isJacket) && closureVal.toLowerCase() !== "button" ? closureVal || null : null,
        specifics["Fit"] || null,                                  // e.g. "Slim Fit", "Relaxed Fit"
        specifics["Fabric Type"] || null,                          // e.g. "Fleece", "Knit", "Twill"
        specifics["Pattern"] && specifics["Pattern"] !== "Solid" ? specifics["Pattern"] : null,
        // Condition descriptors — factual, tied to the actual listing.condition, not a guess.
        listedAsNwt ? "NWT New" : null,
        primaryCondId === 2990 || primaryCondId === 2750 ? "Excellent Condition" : null,
        primaryCondId === 4000 ? "Very Good Condition" : null,
      ];

      const phrases = fromSpecifics.filter((t): t is string =>
        t !== null &&
        t !== undefined &&
        t.trim().length > 0 &&
        !ebayTitle.toLowerCase().includes(t.toLowerCase())
      );

      for (const phrase of phrases) {
        const candidate = `${ebayTitle} ${phrase}`;
        if (candidate.length <= 80) {
          ebayTitle = candidate;
          if (ebayTitle.length >= 77) break;
        }
      }
    }
  } // end outer if (ebayTitle.length < 77)

  // eBay's own filter (SPx_ItemConditionField_IrrelventTerms) rejects any
  // pricing/promotional language in the condition field outright —
  // confirmed directly on a listing mentioning "$28.00 price sticker."
  // buildConditionText() strips dollar amounts as a backstop.
  const firstCondId = conditionIdForEnum(condCandidates[0] || "") ?? primaryCondId;
  const firstCondText = conditionTextFor(firstCondId);

  const inventoryItem: any = {
    product: {
      title: ebayTitle,
      description: fitDescription(
        applyConditionToDescription(normalizeDescription(listing.description || ""), firstCondText)
      ),
      aspects,
      imageUrls: photoUrls.slice(0, 12),
    },
    condition: condCandidates[0] || CONDITION_ID_ENUM[primaryCondId],
    conditionDescription: firstCondText,
    availability: { shipToLocationAvailability: { quantity: 1 } },
    packageWeightAndSize,
  };

  // Switch the submitted condition and keep both condition texts in step.
  const applyCondition = (item: any, en: string) => {
    const id = conditionIdForEnum(en) ?? primaryCondId;
    const text = conditionTextFor(id);
    item.condition = en;
    item.conditionDescription = text;
    item.product.description = fitDescription(applyConditionToDescription(item.product.description, text));
  };

  const putInventory = () =>
    ebayRequest(accessToken, "PUT", `${EBAY_INV_BASE}/inventory_item/${sku}`, {
      body: inventoryItem,
      extraHeaders: CL,
    });

  let r = await putInventory();
  if (![200, 201, 204].includes(r.status)) {
    const missing = extractMissingAspects(r);
    if (missing.length && addMissingAspects(aspects, missing).length) {
      inventoryItem.product.aspects = aspects;
      r = await putInventory();
    }
    // Recovery: condition invalid for this category (25021/25059) → step down
    // to a grade the category accepts.
    if (
      ![200, 201, 204].includes(r.status) &&
      (errorIds(r).includes(25021) || errorIds(r).includes(25059))
    ) {
      for (const alt of condCandidates) {
        if (alt === inventoryItem.condition) continue;
        applyCondition(inventoryItem, alt);
        r = await putInventory();
        if ([200, 201, 204].includes(r.status)) break;
        if (!errorIds(r).includes(25021) && !errorIds(r).includes(25059)) break;
      }
    }
    if (![200, 201, 204].includes(r.status)) {
      return { success: false, sku, error: `Inventory item failed (${r.status}): ${r.text.slice(0, 1800)}` };
    }
  }

  // 3. Offer.
  // .95 for new items, .99 for pre-owned (Mark's price-ending rule).
  const price = priceWithEnding(resolvePrice(listing.suggested_price), listing.condition);

  // No Promoted Listings from the app: Mark sets ad rates himself in Seller
  // Hub (bulk edit / Advertising) per item, since a blanket rate isn't
  // profitable on low-competition items. (The old 3% "promotedListingPolicy"
  // here was never a real Offer field, so eBay silently ignored it anyway.)

  const offerBody: any = {
    sku,
    marketplaceId: EBAY_MARKETPLACE_ID,
    format: "FIXED_PRICE",
    // Same text as the inventory item: eBay shows the offer's copy to buyers,
    // so it must carry the rebuilt condition paragraph and sign-off too.
    listingDescription: inventoryItem.product.description,
    pricingSummary: { price: { value: String(price), currency: "USD" } },
    quantityLimitPerBuyer: 1,
    categoryId: catId,
    merchantLocationKey: setup.locationKey,
    listingPolicies: {
      // Fragrances are hazmat-restricted to USPS Ground Advantage only —
      // the standard multi-service policy gets the listing rejected
      // outright. Fall back to the standard policy if the dedicated one
      // isn't found, rather than fail the listing entirely over a missing
      // secondary policy — better to risk the original hazmat rejection
      // (which at least surfaces a clear, actionable error) than block
      // publishing altogether.
      fulfillmentPolicyId:
        isFragranceItem(listing) && setup.fragrancePolicyId
          ? setup.fragrancePolicyId
          : setup.fulfillmentPolicyId,
      paymentPolicyId: setup.paymentPolicyId,
      returnPolicyId: setup.returnPolicyId,
      // Accept offers on every listing, deliberately with NO auto-accept or
      // auto-decline price: Mark lowers prices later, and a fixed threshold
      // would go stale (or auto-accept below a lowered price's intent).
      bestOfferTerms: { bestOfferEnabled: true },
    },
    includeCatalogProductDetails: false,
    // Custom label = SKU so it appears and is editable in Seller Hub
    storeFront: { customLabel: sku },
  };

  const rawPostOffer = () =>
    ebayRequest(accessToken, "POST", `${EBAY_INV_BASE}/offer`, { body: offerBody, extraHeaders: CL });

  // eBay intermittently answers offer creation with a 500 / errorId 25001
  // ("A system error has occurred. Error occurred while reading or persisting
  // data") even for a valid request. Nothing here retried it, so one blip
  // failed the whole listing after the inventory item had already saved.
  // Retry server-side failures a couple of times. If an earlier attempt
  // actually persisted the offer, the retry comes back as a 400 "offer
  // already exists", which the existing-offer branch below turns into an
  // update of that offer — so a retry can't create a duplicate.
  const postOffer = async () => {
    let resp = await rawPostOffer();
    for (let i = 0; i < 2 && (resp.status >= 500 || errorIds(resp).includes(25001)); i++) {
      console.error(`[publish] ${sku}: offer create hit eBay server error (${resp.status}) — retry ${i + 1}/2`);
      await new Promise((res) => setTimeout(res, 1500 * (i + 1)));
      resp = await rawPostOffer();
    }
    return resp;
  };

  r = await postOffer();

  // Recovery: missing aspects during offer create.
  if (![200, 201].includes(r.status) && extractMissingAspects(r).length) {
    if (addMissingAspects(aspects, extractMissingAspects(r)).length) {
      inventoryItem.product.aspects = aspects;
      await putInventory();
      r = await postOffer();
    }
  }
  // Recovery: non-leaf category (25005).
  if (![200, 201].includes(r.status) && errorIds(r).includes(25005)) {
    for (const fb of fallbacks) {
      offerBody.categoryId = fb;
      const fbResp = await postOffer();
      if ([200, 201].includes(fbResp.status) || extractExistingOfferId(fbResp)) {
        r = fbResp;
        catId = fb;
        break;
      }
    }
  }

  let offerId: string;
  if (r.status === 400) {
    const existing = extractExistingOfferId(r);
    if (!existing) {
      return { success: false, sku, error: `Offer creation failed (${r.status}): ${r.text.slice(0, 1800)}` };
    }
    // Update the pre-existing offer instead.
    const upd = await ebayRequest(accessToken, "PUT", `${EBAY_INV_BASE}/offer/${existing}`, {
      body: updateOfferBody(offerBody),
      extraHeaders: CL,
    });
    if (![200, 201, 204].includes(upd.status)) {
      return { success: false, sku, error: `Offer update failed (${upd.status}): ${upd.text.slice(0, 1800)}` };
    }
    offerId = existing;
  } else if (![200, 201].includes(r.status)) {
    return { success: false, sku, error: `Offer creation failed (${r.status}): ${r.text.slice(0, 1800)}` };
  } else {
    offerId = r.json?.offerId || "";
  }

  // 4. Publish, with recovery.
  const result = await publishOfferWithRecovery(accessToken, {
    sku,
    offerId,
    catId,
    catKey,
    aspects,
    inventoryItem,
    offerBody,
    fallbacks,
    condCandidates,
    applyCondition,
    rawSize: String(listing.size || ""),
  });
  if (!result.success) return result;
  // Report the condition that actually went live (after any fallback or
  // recovery step) so the UI can show it.
  const finalId = conditionIdForEnum(inventoryItem.condition) ?? primaryCondId;
  return {
    ...result,
    conditionId: finalId,
    conditionName:
      condPolicy?.conditions.find((c) => c.id === finalId)?.name || conditionName(finalId, condApparel),
    conditionVerified: acceptedConds.size > 0,
  };
}

async function publishOfferWithRecovery(
  accessToken: string,
  ctx: {
    sku: string;
    offerId: string;
    catId: string;
    catKey: string;
    aspects: Record<string, string[]>;
    inventoryItem: any;
    offerBody: any;
    fallbacks: string[];
    condCandidates: string[];
    applyCondition: (item: any, en: string) => void;
    rawSize: string;
  }
): Promise<PublishResult> {
  const { sku, offerId } = ctx;
  const doPublish = () =>
    ebayRequest(accessToken, "POST", `${EBAY_INV_BASE}/offer/${offerId}/publish`, {
      extraHeaders: CL,
    });
  const putInventory = () =>
    ebayRequest(accessToken, "PUT", `${EBAY_INV_BASE}/inventory_item/${sku}`, {
      body: ctx.inventoryItem,
      extraHeaders: CL,
    });

  let r = await doPublish();
  if (r.ok) return { success: true, sku, offerId, listingId: r.json?.listingId || "" };

  // Recovery: 25604 "Product not found" (usually HTTP 500) — eBay's publish
  // step can't see the inventory item saved a moment ago, or a server blip
  // (25001) hit the publish itself. Re-save the item and retry with a short
  // wait. Safe to repeat: one offer can only ever become one listing.
  for (let i = 0; i < 3 && (errorIds(r).includes(25604) || errorIds(r).includes(25001)); i++) {
    console.error(`[publish] ${sku}: publish hit ${errorIds(r).join(",")} (${r.status}) — re-saving item, retry ${i + 1}/3`);
    await new Promise((res) => setTimeout(res, 2000 * (i + 1)));
    await putInventory();
    r = await doPublish();
    if (r.ok) return { success: true, sku, offerId, listingId: r.json?.listingId || "" };
  }

  // Recovery: a few categories don't allow Best Offer. Post without it
  // rather than fail the whole listing.
  if (/best\s*offer/i.test(r.text) && ctx.offerBody.listingPolicies?.bestOfferTerms) {
    const policies = { ...ctx.offerBody.listingPolicies };
    delete policies.bestOfferTerms;
    ctx.offerBody.listingPolicies = policies;
    console.error(`[publish] ${sku}: eBay refused Best Offer for this category — posting without it`);
    await ebayRequest(accessToken, "PUT", `${EBAY_INV_BASE}/offer/${offerId}`, {
      body: updateOfferBody(ctx.offerBody),
      extraHeaders: CL,
    });
    r = await doPublish();
    if (r.ok) return { success: true, sku, offerId, listingId: r.json?.listingId || "" };
  }

  let eids = errorIds(r);

  // Recovery: missing item specifics.
  const missing = extractMissingAspects(r);
  if (missing.length && addMissingAspects(ctx.aspects, missing).length) {
    ctx.inventoryItem.product.aspects = ctx.aspects;
    await putInventory();
    r = await doPublish();
    if (r.ok) return { success: true, sku, offerId, listingId: r.json?.listingId || "" };
    eids = errorIds(r);
  }

  // Recovery: invalid condition (25059/25021) → step through the remaining
  // candidate grades until one publishes.
  if (eids.includes(25059) || eids.includes(25021)) {
    for (const alt of ctx.condCandidates) {
      if (alt === ctx.inventoryItem.condition) continue;
      ctx.applyCondition(ctx.inventoryItem, alt);
      await putInventory();
      r = await doPublish();
      if (r.ok) return { success: true, sku, offerId, listingId: r.json?.listingId || "" };
      eids = errorIds(r);
      if (!eids.includes(25021) && !eids.includes(25059)) break;
    }
  }

  // Recovery: eBay rejects an aspect's value as "no longer supporting custom
  // values" (25129) — this can happen even after our own metadata fetch
  // said the value was fine, since eBay's per-category standardization
  // rollout can tighten rules between our fetch and their publish-time
  // check. Rather than guess at another value, just drop the flagged
  // aspect(s) entirely and retry — up to 3 rounds, since eBay may flag a
  // different aspect on each retry.
  //
  // EXCEPTION: never drop "Size" or "Size Type" this way. Dropping a truly
  // optional/defaultable aspect (Fit, Pattern, etc.) is a safe recovery —
  // the listing still publishes without it. But both Size and Size Type
  // have proven essentially mandatory for size-enforced categories, so
  // dropping either doesn't recover anything; it just trades a
  // (potentially informative) "value not supported" error for a strictly
  // worse, less specific "field is missing" error — exactly what happened
  // when Size Type wasn't protected here: eBay rejected our chosen value,
  // this loop deleted the field entirely, and the retry failed with a
  // "missing" error that hid what actually went wrong. Better to surface
  // the real rejection than mask it with a misleading one.
  const NEVER_STRIP = new Set(["Size", "Size Type"]);
  const triedSizeTypes = new Set<string>();
  const triedSizes = new Set<string>();
  for (let round = 0; round < 6 && eids.includes(25129); round++) {
    // Size Type gets special handling: instead of stripping it (protected,
    // like Size), rotate to the OTHER plausible candidate. eBay's live
    // publish validator can reject a value that matched their own
    // metadata — confirmed directly (a real listing pairs XLT with "Big &
    // Tall" while our first-choice candidate was "Tall") — so if the
    // candidate we chose gets rejected, the fix is trying the alternate,
    // not giving up on the field entirely.
    // eBay sometimes flags the pairing under "Size" with the real reason
    // only in the parameters ("Regular is not a valid Size Type for the
    // Size 34") — treat that as a Size Type rejection too.
    if (extractUnsupportedAspects(r).includes("Size Type") || sizeTypePairingRejected(r)) {
      const current = ctx.aspects["Size Type"]?.[0] || "";
      if (current) triedSizeTypes.add(current.toLowerCase());
      // Use the ORIGINAL raw size string here, not ctx.aspects["Size"] —
      // for dress shirts that's already been reduced to just the neck
      // number ("19"), which has lost the "Tall" signal that only existed
      // in the full original string ("19 36/37 Tall"). Regenerating
      // candidates from the stripped value was picking the wrong fallback
      // ("Regular") because the signal was already gone by this point.
      // Rotate through every standard type for the category, never
      // re-trying one eBay already rejected this publish.
      const candidates = sizeTypeFallbacks(ctx.rawSize, ctx.catKey);
      const next = candidates.find((c) => !triedSizeTypes.has(c.toLowerCase()));
      if (next) {
        ctx.aspects["Size Type"] = [next];
        ctx.inventoryItem.product.aspects = ctx.aspects;
        await putInventory();
        r = await doPublish();
        if (r.ok) return { success: true, sku, offerId, listingId: r.json?.listingId || "" };
        eids = errorIds(r);
        continue;
      }
    }
    // Size itself, unlike Size Type, usually has no alternate format to
    // rotate to once it's already in the correct standard form (e.g.
    // "2XLT" is not ambiguous the way Tall/Big & Tall is). If eBay rejects
    // it anyway, that can still be the same metadata/live-validator
    // disagreement we've seen elsewhere tonight, just with no better value
    // to substitute — so retry the SAME value once after a brief pause, in
    // case it's momentary propagation lag on eBay's side rather than
    // something a different value would ever fix.
    if (extractUnsupportedAspects(r).includes("Size") && !sizeTypePairingRejected(r)) {
      // Rotate through the other candidate spellings of this size (e.g. BIG 2X
      // → 2XB → 2XLB → 2XL → 2X) — eBay's live validator can reject the value
      // its own metadata listed or one we guessed when the list was empty.
      const rejected = (ctx.aspects["Size"]?.[0] || "").toLowerCase();
      triedSizes.add(rejected);
      const nextSize = sizeCandidates(ctx.rawSize, ctx.catKey).find((c) => !triedSizes.has(c.toLowerCase()));
      if (nextSize) {
        ctx.aspects["Size"] = [nextSize];
        ctx.inventoryItem.product.aspects = ctx.aspects;
        await putInventory();
        r = await doPublish();
        if (r.ok) return { success: true, sku, offerId, listingId: r.json?.listingId || "" };
        eids = errorIds(r);
        continue;
      }
    }
    if (extractUnsupportedAspects(r).includes("Size") && round === 0) {
      await new Promise((res) => setTimeout(res, 1500));
      r = await doPublish();
      if (r.ok) return { success: true, sku, offerId, listingId: r.json?.listingId || "" };
      eids = errorIds(r);
      if (!eids.includes(25129)) continue;
    }
    const unsupported = extractUnsupportedAspects(r).filter((n) => !NEVER_STRIP.has(n));
    if (!unsupported.length) break;
    let changed = false;
    for (const name of unsupported) {
      if (ctx.aspects[name]) {
        delete ctx.aspects[name];
        changed = true;
      }
    }
    if (!changed) break;
    ctx.inventoryItem.product.aspects = ctx.aspects;
    await putInventory();
    r = await doPublish();
    if (r.ok) return { success: true, sku, offerId, listingId: r.json?.listingId || "" };
    eids = errorIds(r);
  }

  // Recovery: non-leaf category (25005) → try fallbacks via offer update.
  if (eids.includes(25005)) {
    for (const fb of ctx.fallbacks) {
      const upd = await ebayRequest(accessToken, "PUT", `${EBAY_INV_BASE}/offer/${offerId}`, {
        body: { ...updateOfferBody(ctx.offerBody), categoryId: fb },
        extraHeaders: CL,
      });
      if ([200, 201, 204].includes(upd.status)) {
        r = await doPublish();
        if (r.ok) return { success: true, sku, offerId, listingId: r.json?.listingId || "" };
      }
    }
  }

  return {
    success: false,
    sku,
    offerId,
    error: `Publish failed (${r.status}): ${r.text.slice(0, 1800)}`,
  };
}










// Shared with the Listing Doctor (lib/ebay/doctor-apply.ts), which edits
// app-created listings the same way the price/quantity updates above do.
export { ebayRequest, updateOfferBody, CL as CONTENT_LANGUAGE };


// ── Buyability audit ──────────────────────────────────────────────────────
// For every live (PUBLISHED) offer, compares what the seller side holds
// (inventory quantity) with what a BUYER sees (Browse API availability for the
// listing). Flags listings that show out of stock / can't be bought.
export interface BuyableAuditEntry {
  sku: string;
  title: string;
  listingId?: string;
  inventoryQuantity: number | null;
  buyerStatus: string; // IN_STOCK | OUT_OF_STOCK | LIMITED_STOCK | UNKNOWN
  buyerQuantity: number | null;
  problem: boolean;
  note?: string;
}

export async function auditBuyable(
  accessToken: string,
  appToken: string,
  offset = 0,
  limit = 40
): Promise<{ total: number; entries: BuyableAuditEntry[] }> {
  // Fetch only this page of inventory (not all of it): with thousands of
  // items, re-reading everything on every page would be far too slow.
  const pageResp = await ebayRequest(
    accessToken,
    "GET",
    `${EBAY_INV_BASE}/inventory_item?limit=${limit}&offset=${offset}`
  );
  const total = Number(pageResp.json?.total || 0);
  const items = ((pageResp.json?.inventoryItems || []) as any[])
    .filter((it) => it.sku)
    .map((it) => {
      const q = it.availability?.shipToLocationAvailability?.quantity;
      return {
        sku: String(it.sku),
        title: it.product?.title || "(no title)",
        size: null as string | null,
        quantity: typeof q === "number" ? q : null,
      };
    });
  const all = await runWithConcurrency(items, 12, async (item): Promise<BuyableAuditEntry | null> => {
    const offerLookup = await ebayRequest(
      accessToken,
      "GET",
      `${EBAY_INV_BASE}/offer?sku=${encodeURIComponent(item.sku)}&marketplace_id=${EBAY_MARKETPLACE_ID}`
    );
    if (!offerLookup.ok) return null;
    const offers: any[] = offerLookup.json?.offers || [];
    const live = offers.find((o) => o.status === "PUBLISHED");
    if (!live) return null;
    const listingId = live.listing?.listingId ? String(live.listing.listingId) : undefined;
    const base = { sku: item.sku, title: item.title, listingId, inventoryQuantity: item.quantity };
    if (!listingId) return { ...base, buyerStatus: "UNKNOWN", buyerQuantity: null, problem: true, note: "Published offer has no listing id." };
    try {
      const r = await fetch(
        `${EBAY_BUY_BASE}/item/get_item_by_legacy_id?legacy_item_id=${encodeURIComponent(listingId)}`,
        { headers: { Authorization: `Bearer ${appToken}`, "X-EBAY-C-MARKETPLACE-ID": EBAY_MARKETPLACE_ID } }
      );
      const j: any = await r.json().catch(() => null);
      if (!r.ok) {
        return { ...base, buyerStatus: "UNKNOWN", buyerQuantity: null, problem: false, note: `Browse lookup ${r.status}` };
      }
      const av = j?.estimatedAvailabilities?.[0];
      const status = String(av?.estimatedAvailabilityStatus || "UNKNOWN");
      const qty = typeof av?.estimatedAvailableQuantity === "number" ? av.estimatedAvailableQuantity : null;
      const dupes = offers.filter((o) => o.status === "PUBLISHED").length > 1;
      return {
        ...base,
        buyerStatus: status,
        buyerQuantity: qty,
        problem: status === "OUT_OF_STOCK" || dupes || (item.quantity !== null && item.quantity < 1),
        ...(dupes ? { note: "More than one published offer for this SKU." } : {}),
      };
    } catch (e) {
      return { ...base, buyerStatus: "UNKNOWN", buyerQuantity: null, problem: false, note: (e as Error).message };
    }
  });
  return { total, entries: all.filter((x): x is BuyableAuditEntry => x !== null) };
}


// Find SKUs by words in the listing title (the app can't change a SKU on eBay
// without a full republish, so being able to look the SKU up matters).
export async function findSkusByTitle(
  accessToken: string,
  query: string
): Promise<{ sku: string; title: string }[]> {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const items = await fetchAllInventoryItems(accessToken);
  return items
    .filter((it) => words.every((w) => it.title.toLowerCase().includes(w) || it.sku.toLowerCase() === w))
    .slice(0, 25)
    .map((it) => ({ sku: it.sku, title: it.title }));
}

// ── Bulk manage ───────────────────────────────────────────────────────────
export interface ManageRow {
  sku: string;
  title: string;
  quantity: number | null;
  price: number | null;
  listingId?: string;
  status?: string;
}

// Lists app-created inventory matching a SKU filter and/or title words, with
// each one's live price (price lives on the offer, so only the filtered group
// is looked up — never all thousands).
export async function listManageRows(
  accessToken: string,
  opts: { skuStartsWith?: string; skuContains?: string; words?: string; max?: number }
): Promise<{ rows: ManageRow[]; matched: number; capped: boolean }> {
  const max = Math.min(opts.max ?? 300, 400);
  const sw = (opts.skuStartsWith || "").trim().toLowerCase();
  const sc = (opts.skuContains || "").trim().toLowerCase();
  const words = (opts.words || "").toLowerCase().split(/\s+/).filter(Boolean);
  const items = await fetchAllInventoryItems(accessToken);
  const hit = items.filter(
    (it) =>
      (!sw || it.sku.toLowerCase().startsWith(sw)) &&
      (!sc || it.sku.toLowerCase().includes(sc)) &&
      words.every((w) => it.title.toLowerCase().includes(w))
  );
  const slice = hit.slice(0, max);
  const rows = await runWithConcurrency(slice, 12, async (it): Promise<ManageRow> => {
    const r = await ebayRequest(
      accessToken,
      "GET",
      `${EBAY_INV_BASE}/offer?sku=${encodeURIComponent(it.sku)}&marketplace_id=${EBAY_MARKETPLACE_ID}`
    );
    const offer = r.ok ? (r.json?.offers || [])[0] : null;
    const p = parseFloat(offer?.pricingSummary?.price?.value);
    return {
      sku: it.sku,
      title: it.title,
      quantity: it.quantity,
      price: Number.isFinite(p) ? p : null,
      listingId: offer?.listing?.listingId ? String(offer.listing.listingId) : undefined,
      status: offer?.status,
    };
  });
  rows.sort((a, b) => a.sku.localeCompare(b.sku, undefined, { numeric: true }));
  return { rows, matched: hit.length, capped: hit.length > slice.length };
}

// SKU overview of app-created inventory: how many SKUs per leading prefix
// (the part before the first "-"), numeric prefixes sorted low to high.
export async function skuSummary(accessToken: string) {
  const items = await fetchAllInventoryItems(accessToken);
  const groups = new Map<string, number>();
  for (const it of items) {
    const prefix = it.sku.split("-")[0] || it.sku;
    groups.set(prefix, (groups.get(prefix) || 0) + 1);
  }
  const all = [...groups.entries()].map(([prefix, count]) => ({ prefix, count }));
  const numeric = all.filter((g) => /^\d+$/.test(g.prefix)).sort((a, b) => Number(a.prefix) - Number(b.prefix));
  const other = all.filter((g) => !/^\d+$/.test(g.prefix)).sort((a, b) => b.count - a.count);
  const lowest = items
    .filter((it) => /^\d+/.test(it.sku))
    .sort((a, b) => a.sku.localeCompare(b.sku, undefined, { numeric: true }))
    .slice(0, 15)
    .map((it) => ({ sku: it.sku, title: it.title }));
  return { totalInventoryItems: items.length, lowestSkus: lowest, numericPrefixes: numeric, otherPrefixes: other };
}


// ── Price check ───────────────────────────────────────────────────────────
// Step 1 (listPriceCandidates): live listings in a price range, with how many
// days each has been listed. Step 2 (comparePrices): for the ones the seller
// picks, search eBay's ACTIVE fixed-price listings for the same product (any
// size). Browse API only sees asking prices, not sold prices.
export interface PriceCandidate {
  sku: string;
  title: string;
  listingId?: string;
  myPrice: number;
  isNew: boolean;
  daysListed: number | null;
}

export interface PriceCheckEntry extends PriceCandidate {
  query: string;
  compCount: number;
  compMedian: number | null;
  compLow: number | null;
  ratio: number | null; // myPrice / compMedian
  lowUrl?: string;
  lowTitle?: string;
  debug?: string;
}

const SIZE_TOKEN =
  /^(?:\(?\d{1,2}(?:\.\d)?(?:x\d{1,2})?\)?|[2-6]?x{0,4}[sml]t?|xx?l|xs|big|tall|regular|short|long|nwt|nwot|new|with|tags|size|sz|mens?|men's|womens?|women's|for|and|the|in|of|euc|vgc|rare|vtg|vintage)$/i;

function compQuery(title: string, n = 5): string {
  const toks = title
    .replace(/[(),/|&]/g, " ")
    .split(/\s+/)
    .filter((t) => t && !SIZE_TOKEN.test(t) && !/^\$?\d+(\.\d+)?\$?$/.test(t));
  return toks.slice(0, n).join(" ");
}

// Listing start date via the Trading API (the Inventory API doesn't expose it
// and Browse often omits it). Returns { start, err }.
async function listingStartTime(
  accessToken: string,
  listingId: string
): Promise<{ start: number | null; err?: string }> {
  try {
    const r = await fetch(EBAY_TRADING, {
      method: "POST",
      headers: {
        "Content-Type": "text/xml",
        "X-EBAY-API-COMPATIBILITY-LEVEL": "1193",
        "X-EBAY-API-CALL-NAME": "GetItem",
        "X-EBAY-API-SITEID": "0",
        "X-EBAY-API-IAF-TOKEN": accessToken,
      },
      body: `<?xml version="1.0" encoding="utf-8"?><GetItemRequest xmlns="urn:ebay:apis:eBLBaseComponents"><ItemID>${listingId}</ItemID><OutputSelector>ListingDetails</OutputSelector></GetItemRequest>`,
    });
    const t = await r.text();
    const m = /<StartTime>([^<]+)<\/StartTime>/.exec(t);
    if (m) {
      const ms = Date.parse(m[1]);
      if (Number.isFinite(ms)) return { start: ms };
    }
    const err = /<ShortMessage>([^<]+)<\/ShortMessage>/.exec(t)?.[1] || `HTTP ${r.status}`;
    return { start: null, err };
  } catch (e) {
    return { start: null, err: (e as Error).message };
  }
}

export async function listPriceCandidates(
  accessToken: string,
  appToken: string,
  offset = 0,
  limit = 40,
  minPrice = 160,
  maxPrice = Infinity
): Promise<{ total: number; entries: PriceCandidate[]; stats: Record<string, number>; dateNote?: string; error?: string }> {
  const pageResp = await ebayRequest(
    accessToken,
    "GET",
    `${EBAY_INV_BASE}/inventory_item?limit=${limit}&offset=${offset}`
  );
  if (!pageResp.ok) return { total: 0, entries: [], stats: {}, error: `Inventory read failed (${pageResp.status}): ${pageResp.text.slice(0, 200)}` };
  const total = Number(pageResp.json?.total || 0);
  const stats: Record<string, number> = { scanned: 0, offerError: 0, notLive: 0, belowMin: 0, aboveMax: 0, noStartDate: 0, kept: 0 };
  const bump = (k: string) => { stats[k] = (stats[k] || 0) + 1; };
  let dateNote = "";
  const items = ((pageResp.json?.inventoryItems || []) as any[]).filter((it) => it.sku);
  const out = await runWithConcurrency(items, 10, async (it): Promise<PriceCandidate | null> => {
    const offerLookup = await ebayRequest(
      accessToken,
      "GET",
      `${EBAY_INV_BASE}/offer?sku=${encodeURIComponent(String(it.sku))}&marketplace_id=${EBAY_MARKETPLACE_ID}`
    );
    bump("scanned");
    if (!offerLookup.ok) { bump("offerError"); return null; }
    const live = (offerLookup.json?.offers || []).find((o: any) => o.status === "PUBLISHED");
    if (!live) { bump("notLive"); return null; }
    const myPrice = parseFloat(live.pricingSummary?.price?.value);
    if (!Number.isFinite(myPrice) || myPrice < minPrice) { bump("belowMin"); return null; }
    if (myPrice > maxPrice) { bump("aboveMax"); return null; }
    const listingId = live.listing?.listingId ? String(live.listing.listingId) : undefined;
    let daysListed: number | null = null;
    if (listingId) {
      const st = await listingStartTime(accessToken, listingId);
      if (st.start !== null) daysListed = Math.max(0, Math.floor((Date.now() - st.start) / 86400000));
      else if (st.err && !dateNote) dateNote = st.err;
    }
    if (daysListed === null) bump("noStartDate");
    bump("kept");
    return {
      sku: String(it.sku),
      title: it.product?.title || "",
      listingId,
      myPrice,
      isNew: /^NEW/i.test(String(it.condition || "")),
      daysListed,
    };
  });
  return { total, entries: out.filter((x): x is PriceCandidate => x !== null), stats, dateNote };
}

export async function comparePrices(appToken: string, picks: PriceCandidate[]): Promise<PriceCheckEntry[]> {
  const search = async (q: string) => {
    const url = new URL(`${EBAY_BUY_BASE}/item_summary/search`);
    url.searchParams.set("q", q);
    url.searchParams.set("limit", "100");
    url.searchParams.set("filter", "buyingOptions:{FIXED_PRICE}");
    const r = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${appToken}`, "X-EBAY-C-MARKETPLACE-ID": EBAY_MARKETPLACE_ID, Accept: "application/json" },
    });
    const j: any = await r.json().catch(() => null);
    return { status: r.status, items: ((j?.itemSummaries || []) as any[]), err: r.ok ? "" : JSON.stringify(j?.errors?.[0]?.message || j).slice(0, 160) };
  };
  return runWithConcurrency(picks, 6, async (c): Promise<PriceCheckEntry> => {
    let query = compQuery(c.title, 5);
    const base: PriceCheckEntry = { ...c, query, compCount: 0, compMedian: null, compLow: null, ratio: null };
    if (!query) return { ...base, debug: "no usable words in title" };
    try {
      const dbg: string[] = [];
      let comps: { p: number; url: string; t: string }[] = [];
      for (const n of [5, 3]) {
        query = compQuery(c.title, n);
        const res = await search(query);
        dbg.push(`"${query}" → HTTP ${res.status}, ${res.items.length} returned${res.err ? ` (${res.err})` : ""}`);
        const brand = query.toLowerCase().split(/\s+/)[0];
        const rows = res.items
          .filter((x) => String(x?.seller?.username || "").toLowerCase() !== "courthousesquaredeals")
          .filter((x) => String(x.title || "").toLowerCase().includes(brand))
          .map((x) => ({
            p: parseFloat(x.price?.value),
            url: String(x.itemWebUrl || ""),
            t: String(x.title || ""),
            isNew: /^(1000|1500|1750)$/.test(String(x.conditionId || "")),
          }))
          .filter((x) => Number.isFinite(x.p));
        // Same condition type as mine when enough exist, else all conditions.
        const same = rows.filter((x) => x.isNew === c.isNew);
        comps = (same.length >= 3 ? same : rows).sort((a, b) => a.p - b.p);
        dbg.push(`${comps.length} comps${same.length >= 3 ? " (same condition)" : " (any condition)"}`);
        if (comps.length >= 3) break;
      }
      if (!comps.length) return { ...base, query, debug: dbg.join("; ") };
      const mid = comps[Math.floor(comps.length / 2)].p;
      return {
        ...base,
        query,
        compCount: comps.length,
        compMedian: mid,
        compLow: comps[0].p,
        ratio: Math.round((c.myPrice / mid) * 100) / 100,
        lowUrl: comps[0].url,
        lowTitle: comps[0].t,
        debug: dbg.join("; "),
      };
    } catch (e) {
      return { ...base, debug: `error: ${(e as Error).message}` };
    }
  });
}


// ── Apply size fixes to live listings ─────────────────────────────────────
// Sets Size on the inventory item to a value that is in eBay's real list for
// the listing's category (re-checked here, not trusted from the client), then
// republishes the offer so the live listing shows it.
export async function fixListingSize(
  accessToken: string,
  sku: string,
  size: string
): Promise<{ sku: string; success: boolean; error?: string }> {
  const fail = (error: string) => ({ sku, success: false, error });
  if (!sku || !size) return fail("Missing SKU or size.");
  const [itemResp, offerResp] = await Promise.all([
    ebayRequest(accessToken, "GET", `${EBAY_INV_BASE}/inventory_item/${encodeURIComponent(sku)}`),
    ebayRequest(accessToken, "GET", `${EBAY_INV_BASE}/offer?sku=${encodeURIComponent(sku)}&marketplace_id=${EBAY_MARKETPLACE_ID}`),
  ]);
  if (!itemResp.ok) return fail(`Inventory item not found (${itemResp.status}).`);
  const offer = (offerResp.json?.offers || []).find((o: any) => o.status === "PUBLISHED");
  if (!offer) return fail("No live listing for this SKU.");
  let meta: AspectMeta[];
  try { meta = await categoryAspects(String(offer.categoryId || "")); }
  catch { return fail("Could not read eBay's size list for this category."); }
  const allowed = meta.find((a) => a.name === "Size")?.values || [];
  const exact = allowed.find((v) => v.trim().toLowerCase() === size.trim().toLowerCase());
  if (!exact) return fail(`"${size}" is not in eBay's size list for this category.`);
  const item = itemResp.json || {};
  const aspects: Record<string, string[]> = { ...(item.product?.aspects || {}), Size: [exact] };
  // eBay ties some Size values to a Size Type (1X → Plus, 3XL → Big & Tall,
  // PS → Petite); a mismatch is the 25129 "no longer support custom values".
  const curType = String(aspects["Size Type"]?.[0] || "");
  const needType = compatibleSizeType(meta, exact, curType, ["Big & Tall", "Plus", "Regular"]);
  if (needType) aspects["Size Type"] = [needType];
  const updated = { ...item, product: { ...(item.product || {}), aspects } };
  const put = await ebayRequest(accessToken, "PUT", `${EBAY_INV_BASE}/inventory_item/${encodeURIComponent(sku)}`, {
    body: updated,
    extraHeaders: CL,
  });
  if (![200, 201, 204].includes(put.status)) return fail(`eBay rejected the update (${put.status}): ${put.text.slice(0, 300)}`);
  const pub = await ebayRequest(accessToken, "POST", `${EBAY_INV_BASE}/offer/${offer.offerId}/publish`, { extraHeaders: CL });
  if (!pub.ok) return fail(`Saved, but republish failed (${pub.status}): ${pub.text.slice(0, 300)}`);
  return { sku, success: true };
}


// ── Kids items filed under a men's/women's category ───────────────────────
export interface KidsMisfile {
  sku: string;
  title: string;
  listingId?: string;
  categoryId: string;
  size: string | null;
  kind: "Boys" | "Girls";
  type: string | null; // what to search the kids category for
}

const KID_RE = /\b(BOY'?S|GIRL'?S|YOUTH|TODDLERS?|KIDS?|CHILDREN'?S)\b/i;
const KID_TYPES: [RegExp, string][] = [
  [/\bJEANS?\b|\bDENIM\b/i, "jeans"],
  [/\bSHORTS?\b/i, "shorts"],
  [/\bPANTS?\b|\bCHINOS?\b|\bTROUSERS?\b|\bJOGGERS?\b|\bSLACKS\b/i, "pants"],
  [/\bPOLO\b/i, "polo shirt"],
  [/\bBUTTON[- ]?(?:DOWN|UP)\b|\bDRESS SHIRT\b|\bOXFORD\b/i, "button down shirt"],
  [/\bHOODIE\b|\bSWEATSHIRT\b/i, "hoodie sweatshirt"],
  [/\bSWEATER\b|\bCARDIGAN\b|\bPULLOVER\b/i, "sweater"],
  [/\bSUIT\b|\bBLAZER\b|\bSPORT COAT\b/i, "blazer suit jacket"],
  [/\bJACKET\b|\bCOAT\b|\bVEST\b|\bPARKA\b/i, "jacket coat"],
  [/\bT[- ]?SHIRT\b|\bTEE\b|\bGRAPHIC\b/i, "t-shirt"],
  [/\bSHIRT\b/i, "shirt"],
];

// One page of inventory: live listings whose title says boys/girls/youth but
// whose category's Department list has no Boys/Girls (i.e. an adult category).
export async function findKidsMisfiled(
  accessToken: string,
  appToken: string,
  offset = 0,
  limit = 60
): Promise<{ total: number; entries: KidsMisfile[] }> {
  const pageResp = await ebayRequest(accessToken, "GET", `${EBAY_INV_BASE}/inventory_item?limit=${limit}&offset=${offset}`);
  const total = Number(pageResp.json?.total || 0);
  const items = ((pageResp.json?.inventoryItems || []) as any[]).filter((it) => it.sku);
  const out = await runWithConcurrency(items, 8, async (it): Promise<KidsMisfile | null> => {
    let title: string = it.product?.title || "";
    const dept = String(it.product?.aspects?.Department?.[0] || "");
    const noTitle = !title;
    if (!noTitle && !KID_RE.test(title) && !/^(Boys|Girls)$/i.test(dept)) return null;
    const offerResp = await ebayRequest(accessToken, "GET", `${EBAY_INV_BASE}/offer?sku=${encodeURIComponent(String(it.sku))}&marketplace_id=${EBAY_MARKETPLACE_ID}`);
    const live = (offerResp.json?.offers || []).find((o: any) => o.status === "PUBLISHED");
    if (!live) return null;
    // Inventory record has no title (shows as "(no title)"): read the live
    // listing's own title from eBay instead.
    if (noTitle && live.listing?.listingId) {
      try {
        const r = await fetch(
          `${EBAY_BUY_BASE}/item/get_item_by_legacy_id?legacy_item_id=${encodeURIComponent(String(live.listing.listingId))}`,
          { headers: { Authorization: `Bearer ${appToken}`, "X-EBAY-C-MARKETPLACE-ID": EBAY_MARKETPLACE_ID } }
        );
        const j: any = await r.json().catch(() => null);
        title = String(j?.title || "");
      } catch { /* leave empty */ }
      if (!KID_RE.test(title) && !/^(Boys|Girls)$/i.test(dept)) return null;
    }
    const girls = /GIRL/i.test(title) || /^Girls$/i.test(dept);
    const categoryId = String(live.categoryId || "");
    let depts: string[] = [];
    try { depts = (await categoryAspects(categoryId)).find((a) => a.name === "Department")?.values || []; } catch { return null; }
    if (depts.some((d) => /^(boys|girls|unisex kids)/i.test(d.trim()))) return null; // already a kids category
    const size = Array.isArray(it.product?.aspects?.Size) ? String(it.product.aspects.Size[0]) : null;
    return {
      sku: String(it.sku),
      title,
      listingId: live.listing?.listingId ? String(live.listing.listingId) : undefined,
      categoryId,
      size,
      kind: girls ? "Girls" : "Boys",
      type: KID_TYPES.find(([re]) => re.test(title))?.[1] || null,
    };
  });
  return { total, entries: out.filter((x): x is KidsMisfile => x !== null) };
}

// Moves one live listing into the matching kids category. Order: validate the
// new category first (nothing changes if it can't hold this item), update the
// inventory item, move the offer, republish; roll the item back if the offer
// move is refused.
export async function moveToKidsCategory(
  accessToken: string,
  sku: string,
  kind: "Boys" | "Girls",
  type: string
): Promise<{ sku: string; success: boolean; error?: string; newCategoryId?: string }> {
  const fail = (error: string) => ({ sku, success: false, error });
  const [itemResp, offerResp] = await Promise.all([
    ebayRequest(accessToken, "GET", `${EBAY_INV_BASE}/inventory_item/${encodeURIComponent(sku)}`),
    ebayRequest(accessToken, "GET", `${EBAY_INV_BASE}/offer?sku=${encodeURIComponent(sku)}&marketplace_id=${EBAY_MARKETPLACE_ID}`),
  ]);
  if (!itemResp.ok) return fail(`Inventory item not found (${itemResp.status}).`);
  const offer = (offerResp.json?.offers || []).find((o: any) => o.status === "PUBLISHED");
  if (!offer) return fail("No live listing for this SKU.");
  const item = itemResp.json || {};
  const newCat = await suggestLeafCategory(`${kind}' ${type}`);
  if (!newCat) return fail("eBay suggested no category.");
  if (newCat === String(offer.categoryId)) return fail("Already in that category.");
  let meta: AspectMeta[];
  try { meta = await categoryAspects(newCat); } catch { return fail("Could not read the new category."); }
  const deptAllowed = meta.find((a) => a.name === "Department")?.values || [];
  const deptValue = deptAllowed.find((d) => d.toLowerCase().startsWith(kind.toLowerCase()));
  if (!deptValue) return fail(`Category ${newCat} has no ${kind} department — not a kids category.`);

  const known = new Set(meta.map((a) => a.name));
  const aspects: Record<string, string[]> = {};
  for (const [k, v] of Object.entries((item.product?.aspects || {}) as Record<string, string[]>)) if (known.has(k)) aspects[k] = v;
  aspects.Department = [deptValue];
  delete aspects["Size Type"];
  const listing = {
    title: item.product?.title || "",
    size: Array.isArray(item.product?.aspects?.Size) ? String(item.product.aspects.Size[0]) : "",
    item_specifics: { Department: kind },
  } as unknown as ListingResult;
  reconcileAspects(aspects, meta, listing, "other");
  const sizeAllowed = meta.find((a) => a.name === "Size")?.values || [];
  const sz = aspects.Size?.[0];
  if (sizeAllowed.length && (!sz || !sizeAllowed.some((v) => v.toLowerCase() === sz.toLowerCase()))) {
    return fail(`Size "${listing.size}" has no match in the kids category's size list (${newCat}). Needs a manual look.`);
  }

  const putItem = (body: unknown) =>
    ebayRequest(accessToken, "PUT", `${EBAY_INV_BASE}/inventory_item/${encodeURIComponent(sku)}`, { body, extraHeaders: CL });
  const up = await putItem({ ...item, product: { ...(item.product || {}), aspects } });
  if (![200, 201, 204].includes(up.status)) return fail(`eBay rejected the item update (${up.status}): ${up.text.slice(0, 300)}`);
  const offUp = await ebayRequest(accessToken, "PUT", `${EBAY_INV_BASE}/offer/${offer.offerId}`, {
    body: updateOfferBody({ ...offer, categoryId: newCat }),
    extraHeaders: CL,
  });
  if (![200, 201, 204].includes(offUp.status)) {
    await putItem(item); // roll back
    return fail(`eBay refused the category change (${offUp.status}): ${offUp.text.slice(0, 300)}`);
  }
  const pub = await ebayRequest(accessToken, "POST", `${EBAY_INV_BASE}/offer/${offer.offerId}/publish`, { extraHeaders: CL });
  if (!pub.ok) return fail(`Moved, but republish failed (${pub.status}): ${pub.text.slice(0, 300)}`);
  return { sku, success: true, newCategoryId: newCat };
}
