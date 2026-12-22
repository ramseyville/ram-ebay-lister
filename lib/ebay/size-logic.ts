// lib/ebay/size-logic.ts
//
// Every function here is a pure function of its inputs — no network calls,
// no side effects — which is exactly what makes this extractable and
// testable on its own. This module holds the size/category-detection logic
// that was responsible for nearly every real bug found during one long
// debugging session: a regex with no boundary that mangled "3XL" into "3",
// a Size Type default that got silently rejected, a waist-extraction
// pattern that only fired for an exact category match instead of
// recognizing "29x31" on sight. Splitting this out of the 2,400+ line
// publish.ts, and building a real test suite directly against it, is the
// concrete fix for how those bugs went undetected for as long as they did:
// a future change to any of this can now be checked against every known
// edge case automatically, rather than only against whatever one case is
// directly in front of it at the time.

import type { ListingResult } from "@/lib/types";
import type { AspectMeta } from "./taxonomy";

export const APPAREL_CATEGORIES = new Set([
  "womens_top", "womens_dress", "womens_skirt", "womens_pants", "womens_coat",
  "womens_sweater", "womens_jeans", "womens_clothing", "womens_shoes", "mens_top",
  "mens_pants", "mens_coat", "mens_sweater", "mens_jeans", "mens_clothing",
  "mens_shoes", "scarf", "belt", "womens_belt", "hat", "mens_polo", "womens_polo",
  "mens_casual_shirt", "mens_tshirt", "mens_activewear_top", "mens_hoodie", "womens_hoodie",
]);

export const PANTS_CATEGORIES = new Set([
  "womens_pants", "womens_jeans", "womens_skirt", "mens_pants", "mens_jeans",
]);

export const TOPS_CATEGORIES = new Set([
  "mens_top", "womens_top", "mens_sweater", "womens_sweater", "mens_clothing", "womens_clothing",
  "mens_polo", "womens_polo", "mens_casual_shirt", "mens_tshirt", "mens_activewear_top", "mens_hoodie", "womens_hoodie",
]);

export const SIZE_ENFORCED_CATEGORIES = new Set([
  "mens_top", "mens_pants", "mens_shorts", "mens_jacket", "mens_coat",
  "mens_sweater", "mens_jeans", "mens_shoes", "mens_clothing", "mens_polo",
  "womens_top", "womens_pants", "womens_jacket", "womens_coat",
  "womens_sweater", "womens_jeans", "womens_dress", "womens_skirt",
  "womens_shoes", "womens_clothing", "womens_polo",
  "mens_casual_shirt", "mens_tshirt", "mens_activewear_top", "mens_hoodie", "womens_hoodie",
]);

// "1X" is not an eBay size: 1XL is plain XL, 1XLT is XLT, 1XB is XLB.
// Brands like Johnnie-O print "1XLT"; leaving it makes eBay reject the value.
export function normalizeOneX(raw: string): string {
  return (raw || "").replace(/(^|[^0-9A-Za-z])1(X(?:LT|LB|L|T|B)?)(?![A-Za-z0-9])/gi, (_m, pre, rest) =>
    /^X$/i.test(rest) ? `${pre}XL` : `${pre}${rest}`
  );
}

export function cleanSizeBase(rawSize: string): string {
  let base = normalizeOneX(rawSize || "").trim();
  base = base.replace(/\s*\([^)]*\)\s*$/, ""); // strip parenthetical explanations
  if (/^O\/?S$/i.test(base)) return base; // "O/S" isn't bilingual — leave it alone here
  base = base.split("/")[0].trim(); // strip bilingual/dual-notation second half
  return base;
}

export function sizeParts(rawSize: string): string[] {
  const raw = normalizeOneX(rawSize || "").trim();
  // The parenthetical is usually just an explanation safe to drop when
  // picking a VALUE to submit ("XLT (XL Tall)" — the code alone is enough).
  // But for DETECTION it can be the only place a signal appears at all
  // ("18 1/2 - 36/37 (Big Man)" has no other hint of "Big" anywhere) — so
  // it gets checked as its own part rather than discarded.
  const parenMatch = /\(([^)]*)\)\s*$/.exec(raw);
  const withoutParen = raw.replace(/\s*\([^)]*\)\s*$/, "");
  const mainParts = withoutParen.split("/").map((p) => p.trim()).filter(Boolean);
  return parenMatch && parenMatch[1].trim() ? [...mainParts, parenMatch[1].trim()] : mainParts;
}

export function isExtendedSize(rawSize: string): boolean {
  return sizeParts(rawSize).some((part) => {
    const s = part.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!s) return false;
    if (/\d+X/.test(s)) return true; // "2X", "3XL", "4X"... any digit+X
    if (/X{2,}/.test(s)) return true; // "XXL", "XXXL"... repeated X
    if (/^(ST|MT|LT)$/.test(s)) return true; // bare tall codes
    if (/X+LT$/.test(s)) return true; // "XLT", "2XLT"... tall-with-X codes
    if (/BIG/.test(s)) return true; // "Big..." prefix OR "(Big Man)" mid-string
    if (/TALL/.test(s)) return true; // the word, anywhere
    if (/^P/.test(s) || /P$/.test(s)) return true; // petite markers
    if (/^\d{2,3}W/.test(s)) return true; // women's numeric plus ("16W")
    return false;
  });
}

export function sizeTypeCandidates(rawSize: string, catKey: string): string[] {
  const parts = sizeParts(rawSize).map((p) => p.toUpperCase().replace(/[^A-Z0-9]/g, ""));
  if (!parts.length) return ["Regular"];
  const isWomens = catKey.startsWith("womens_");

  if (isWomens) {
    // The W suffix is REQUIRED here, not optional — confirmed via a real
    // rejection: bare "14" (no W) is a standard size, not plus, and eBay
    // correctly rejected "Plus" paired with it. Only the explicit W variant
    // (14W, 16W...) is genuinely plus-size; a bare two-digit number in this
    // range is not.
    if (parts.some((p) => /^[1-6]X$/.test(p) || /^(1[4-9]|[2-9]\d)W$/.test(p))) return ["Plus"];
    // Confirmed via live eBay category facets ("Petites · Petites") that
    // the real Size Type value is plural — "Petite" (singular) was
    // rejected outright on a real listing.
    if (parts.some((p) => /^P/.test(p) || /P$/.test(p))) return ["Petites"];
    return ["Regular"];
  }

  const isBigPattern = parts.some((p) => /^X{2,}L?B?$/.test(p) || /^[2-6]XL?B?$/.test(p));
  const isTallPattern = parts.some((p) => /^(ST|MT|LT|X+LT|[2-6]XLT)$/.test(p));
  // "3XT" (3X-Tall) and "4XB" (4X-Big) — the "L"-less abbreviation style,
  // distinct from both "NXLT"/"NXLB" and bare "NX".
  const isTallAbbrev = parts.some((p) => /^\dXT$/.test(p));
  const isBigAbbrev = parts.some((p) => /^\dXB$/.test(p));
  const hasBig = parts.some((p) => /BIG/.test(p));
  const hasTall = parts.some((p) => /TALL/.test(p));

  // Tall-coded items (XLT, 2XLT...) genuinely pair with either "Tall" or
  // "Big & Tall" depending on category — try both.
  if (isTallPattern || isTallAbbrev || hasTall) return ["Tall", "Big & Tall"];
  if (isBigPattern || isBigAbbrev || hasBig) return ["Big & Tall", "Tall"];

  const isPantsCat =
    PANTS_CATEGORIES.has(catKey) || catKey === "mens_pants" || catKey === "mens_jeans" || catKey === "mens_shorts";
  if (isPantsCat) {
    const waistMatch = parts[0]?.match(/^(\d{2})/);
    if (waistMatch && parseInt(waistMatch[1], 10) >= 44) return ["Big & Tall", "Tall"];
  }
  return ["Regular"];
}

// Every Size Type worth trying for a size, best guess first: the inferred
// candidates, then the category's remaining standard types. Used when eBay
// rejects a Size/Size Type pairing and we have nothing better to go on.
export function sizeTypeFallbacks(rawSize: string, catKey: string): string[] {
  const rest = catKey.startsWith("womens_")
    ? ["Regular", "Plus", "Petites"]
    : ["Regular", "Big & Tall", "Tall"];
  const out: string[] = [];
  for (const t of [...sizeTypeCandidates(rawSize, catKey), ...rest]) {
    if (!out.some((o) => o.toLowerCase() === t.toLowerCase())) out.push(t);
  }
  return out;
}

const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

// The Size Types eBay says a specific Size value is valid with, from the
// category's aspect metadata (Size → valueConstraints → "Size Type"), or
// null when eBay doesn't constrain that value.
export function constrainedSizeTypes(meta: AspectMeta[], size: string): string[] | null {
  const byValue = meta.find((a) => a.name === "Size")?.valueConstraints;
  if (!byValue || !size) return null;
  const valueKey = Object.keys(byValue).find((k) => sameText(k, size));
  if (!valueKey) return null;
  const deps = byValue[valueKey];
  const typeKey = Object.keys(deps).find((k) => sameText(k, "Size Type"));
  return typeKey && deps[typeKey].length ? deps[typeKey] : null;
}

// If the current Size Type isn't one eBay allows for this Size, return the
// allowed one to use instead (first preferred match, else eBay's first);
// null when no change is needed or eBay publishes no constraint for it.
// eBay rejects an incompatible pairing with 25129 ("Regular is not a valid
// Size Type for the Size 34"), so this is checked before submitting.
export function compatibleSizeType(
  meta: AspectMeta[],
  size: string,
  currentType: string,
  preferred: string[]
): string | null {
  const allowed = constrainedSizeTypes(meta, size);
  if (!allowed) return null;
  if (currentType && allowed.some((a) => sameText(a, currentType))) return null;
  for (const p of preferred) {
    const hit = allowed.find((a) => sameText(a, p));
    if (hit) return hit;
  }
  return allowed[0];
}

export function inferSizeType(rawSize: string, catKey: string): string {
  return sizeTypeCandidates(rawSize, catKey)[0];
}

export function normalizeExtendedSize(size: string): string {
  const m = /^([2-9])X$/i.exec((size || "").trim());
  return m ? `${m[1]}XL` : size;
}

// Dress shirts are sized neck + sleeve ("16.5 34/35"). eBay's Size dropdown
// for them holds those COMBINED values, so we never send the neck alone. A tag
// that prints a neck range ("16/16.5 34/35") or a sleeve range yields every
// plausible combined value, most specific first; reconcile keeps the first one
// eBay actually lists.
export function parseDressShirtSize(raw: string): { necks: string[]; sleeves: string[] } | null {
  const t = String(raw || "").trim().replace(/[–—]/g, "-");
  const m = /^(\d{2}(?:\.5|\s+1\/2)?(?:\s*[\/-]\s*\d{2}(?:\.5|\s+1\/2)?)?)\s*[-,]?\s*(\d{2}(?:\s*\/\s*\d{2})?)$/.exec(t);
  if (!m) return null;
  const norm = (n: string) => n.replace(/\s+1\/2/, ".5").trim();
  const necks = m[1].replace(/\s+1\/2/g, ".5").split(/\s*[\/-]\s*/).map(norm).filter(Boolean);
  const sl = m[2].replace(/\s+/g, "");
  const sleeves = [sl];
  const two = /^(\d{2})\/(\d{2})$/.exec(sl);
  if (two) sleeves.push(two[1], two[2]);
  if (necks.some((n) => +n < 13 || +n > 22)) return null;
  return { necks, sleeves };
}

export function dressShirtCandidates(raw: string): string[] {
  const p = parseDressShirtSize(raw);
  if (!p) return [];
  const out: string[] = [];
  for (const n of p.necks) for (const sl of p.sleeves) out.push(`${n} ${sl}`);
  for (const n of p.necks) out.push(n);
  return Array.from(new Set(out));
}

export function sizeCandidates(rawSize: string, catKey: string): string[] {
  if (catKey === "mens_top" || catKey === "womens_top") {
    const dress = dressShirtCandidates(rawSize);
    if (dress.length) return dress;
  }
  const base0 = cleanSizeBase(rawSize);

  // "O/S" (One Size) has a slash too, but it's an abbreviation, not
  // bilingual dual-notation — cleanSizeBase already leaves it untouched;
  // recognize it here before treating it as a normal code.
  if (/^O\/?S$/i.test(base0)) {
    return ["One Size", "OS", "O/S"];
  }

  const base = base0;

  // Detect the pattern itself rather than gate on category classification.
  // A string like "29x31" is unambiguous — that format only ever means
  // waist-by-inseam, regardless of what category the AI happened to
  // assign. Gating this behind an exact catKey match was the actual bug:
  // if classification landed on anything other than the few expected
  // pants values (the same kind of miscategorization that sent a sweater
  // to "Casual Button-Down Shirts" earlier tonight), this extraction never
  // ran at all, and the raw combined string went to eBay unchanged.
  const waistInseamMatch = /^(\d{2,3})\s*[xX]\s*\d{2,3}/.exec(base);
  if (waistInseamMatch) return [waistInseamMatch[1]];

  const out: string[] = [];
  const push = (v: string) => {
    if (v && !out.includes(v)) out.push(v);
  };

  // Push transforms FIRST, raw base LAST — matching order doesn't affect
  // whether a real value gets found (every candidate gets tried either
  // way), but it does determine what sizeAspectValue() picks as its single
  // best guess when there's nothing real to check against. The raw brand
  // code ("3XLB") is the least likely of the options to be a real eBay
  // value, so it shouldn't be candidates[0].
  // Big-coded sizes ("3XLB", "3XB") try eBay's Big-specific values FIRST —
  // "3XLB", "3XB", "Big 3X" — and fall back to plain "3XL" only when the
  // category has no Big-specific value. Plain "3XL" first was the bug:
  // it always matched, so a Big shirt was listed as a regular 3XL.
  let m = /^(\d)XLB$/i.exec(base);
  if (m) {
    push(`BIG ${m[1]}X`);
    push(`${m[1]}XLB`);
    push(`${m[1]}XB`);
    push(`${m[1]}XL`);
    push(`${m[1]}X`);
  }
  m = /^(\d)XL$/i.exec(base);
  if (m) {
    push(`${m[1]}XL`);
    push(`Big ${m[1]}X`);
    push(`${m[1]}X`);
  }
  m = /^(\d)X$/i.exec(base);
  if (m) {
    push(`${m[1]}XL`);
    push(`Big ${m[1]}X`);
  }
  // "3XT" (3X-Tall, no "L") and "4XB" (4X-Big, no "L") — a third
  // abbreviation style, distinct from both "NXLT"/"NXLB" and bare "NX".
  m = /^(\d)XT$/i.exec(base);
  if (m) {
    push(`${m[1]}XLT`);
  }
  m = /^(\d)XB$/i.exec(base);
  if (m) {
    push(`BIG ${m[1]}X`);
    push(`${m[1]}XB`);
    push(`${m[1]}XLB`);
    push(`${m[1]}XL`);
    push(`${m[1]}X`);
  }
  // Letter Tall codes (XLT, LT, ST, MT): try eBay's spelled-out forms too,
  // exact-matched against the category's real values before any fuzzy match.
  const tall = (/\d/.test(base) ? null : /^(X{0,4})(L|S|M)T$/i.exec(base.replace(/[^A-Za-z]/g, "")));
  if (tall) {
    const name: Record<string, string> = { S: "Small", M: "Medium", L: "Large" };
    const xs = tall[1].length;
    const pre = xs === 0 ? "" : xs === 1 ? "X-" : `${xs}X-`;
    push(base.toUpperCase());
    push(`${pre}${name[tall[2].toUpperCase()]} Tall`);
    push(`${xs === 0 ? "" : xs === 1 ? "X" : xs + "X"}${tall[2].toUpperCase()} Tall`);
  }
  push(base);
  return out;
}

export function looksLikeSizeCode(cleaned: string): boolean {
  if (!cleaned) return false;
  if (/\d/.test(cleaned)) return true;
  if (/^X{0,4}(S|L)$/.test(cleaned) || cleaned === "M" || cleaned === "OS") return true;
  // Tall/Big letter codes with no digit: XLT, LT, ST, MT, XXLT, XLB...
  if (/^(X{0,4}L|S|M)T$/.test(cleaned) || /^X{1,4}LB$/.test(cleaned)) return true;
  return false;
}

export function sizeAspectValue(rawSize: string, catKey: string): string {
  const candidates = sizeCandidates(rawSize, catKey);
  // A Big code (2XB) is entered as "BIG 2X", never collapsed to plain 2XL.
  const best = candidates[0] || (rawSize || "").trim();
  const cleaned = best.toUpperCase().replace(/[^A-Z0-9]/g, "");
  // Not a real size code (e.g. "Big Man") — don't submit it. Better to
  // leave the field for eBay's own required-field fallback to pick SOME
  // valid option than guarantee a rejection with text that was never a
  // size code in the first place. The actual size can be corrected on the
  // live listing afterward once the real number is known.
  return looksLikeSizeCode(cleaned) ? best : "";
}

export function isFragranceItem(listing: ListingResult): boolean {
  const titleUpper = String(listing.title || "").toUpperCase();
  return /\b(COLOGNE|PERFUME|EAU DE (TOILETTE|PARFUM|COLOGNE)|EDT|EDP|FRAGRANCE|AFTERSHAVE|AFTER SHAVE|BODY SPRAY)\b/.test(
    titleUpper
  );
}


// ── Strict matching against a category's real Size list ─────────────────────
// Only returns a value when it is genuinely the same size written eBay's way:
// exact (case-insensitive), the nXL spelling family (XXL = 2XL = 2X-Large),
// a jacket/shorts suffix dropped (40R → 40, 50B → 50), or a dual size's first
// half (PS/PP → PS). Never guesses by prefix or numeric nearness — that is how
// a women's size 8 became "8XL" and a 46 became "4".
function xlFamily(v: string): string | null {
  const s = v.toUpperCase().replace(/[\s_-]/g, "").replace(/EXTRA/g, "X").replace(/LARGE$/, "L");
  let m = /^(X{2,6})L$/.exec(s);
  if (m) return `${m[1].length}XL`;
  m = /^(\d)X(?:L)?$/.exec(s);
  if (m) return `${m[1]}XL`;
  m = /^(\d)XLARGE$/.exec(s) || /^(\d)XL$/.exec(s);
  if (m) return `${m[1]}XL`;
  return null;
}

export function strictSizeMatch(rawSize: string, allowed: string[], catKey = ""): string | null {
  const raw = (rawSize || "").trim();
  if (!raw || !allowed.length) return null;
  const find = (c: string) => {
    const lc = c.trim().toLowerCase();
    return lc ? allowed.find((v) => v.trim().toLowerCase() === lc) || null : null;
  };
  const cands: string[] = [raw];
  if (/^\dXL?$/i.test(raw)) cands.push(raw.toUpperCase().replace(/L$/, ""), raw.toUpperCase().replace(/L?$/, "L"));
  for (const c of sizeCandidates(raw, catKey)) cands.push(c);
  // Dual sizes: "PS/PP", "4XLT/4TGL" → each half.
  if (raw.includes("/")) for (const part of raw.split("/")) cands.push(part.trim());
  // Jacket / shorts suffixes: 40R, 54L, 40 Long, 50B → bare number.
  const num = /^(\d{2,3})\s*(?:R|L|S|B|Reg|Regular|Long|Short|Big)?$/i.exec(raw);
  if (num) cands.push(num[1]);
  for (const c of cands) {
    const hit = find(c);
    if (hit) return hit;
  }
  // nXL spelling family against the allowed list.
  const fam = xlFamily(cands.find((c) => xlFamily(c)) || "");
  if (fam) {
    const hit = allowed.find((v) => xlFamily(v) === fam);
    if (hit) return hit;
  }
  return null;
}

// Waist/length written the way tags print it ("34 / 32", "34/32", "34X32",
// "W34 L32") → the app's standard "34x32". Only when both numbers look like a
// waist (26–60) and a length (24–40); neck/sleeve dress sizes ("16.5 34/35")
// are left alone.
export function normalizeWaistLength(raw: string): string {
  const s = (raw || "").trim();
  const m =
    /^(?:W\s*)?(\d{2})\s*[\/xX×]\s*(?:L\s*)?(\d{2})$/.exec(s) ||
    /^W\s*(\d{2})\s*L\s*(\d{2})$/i.exec(s);
  if (!m) return s;
  const w = Number(m[1]);
  const l = Number(m[2]);
  return w >= 26 && w <= 60 && l >= 24 && l <= 40 ? `${w}x${l}` : s;
}

// ── Size audit helpers (read-only scan; not used when publishing) ───────────

// "Large" → "L", "X-Large" → "XL", "XX-Large" → "2XL", "Big XL" → "BIG 1X".
// eBay stores these spelled-out sizes as the letter code on the live listing,
// so the audit must not report them. Null when it isn't that kind of size.
export function spelledOutSize(raw: string): string | null {
  const s = (raw || "").trim().toUpperCase().replace(/[\s_-]+/g, " ");
  if (/^BIG (?:1?X|1?XL)$/.test(s)) return "BIG 1X";
  const m = /^(?:(X{1,5}|\dX|EXTRA|EXTRA EXTRA) ?)?(SMALL|MEDIUM|LARGE)$/.exec(s);
  if (!m) return null;
  const letter = m[2][0];
  if (!m[1]) return letter;
  if (letter === "M") return null;
  const n = m[1] === "EXTRA" ? 1 : m[1] === "EXTRA EXTRA" ? 2 : /^\d/.test(m[1]) ? Number(m[1][0]) : m[1].length;
  return n === 1 ? `X${letter}` : `${n}X${letter}`;
}

// True when the stored size is on eBay's list, as written or spelled out.
export function sizeOnList(raw: string, allowed: string[]): boolean {
  const norm = (v: string) => v.trim().toUpperCase().replace(/\s+/g, " ");
  const want = [norm(raw)];
  const spelled = spelledOutSize(raw);
  if (spelled) want.push(spelled);
  return allowed.some((v) => want.includes(norm(v)));
}

// Plain-English reason shown next to an audited listing.
export function sizeIssueReason(size: string | null, allowed: string[]): string {
  if (!size) return "No size is set. Add the size from the tag.";
  const s = size.trim();
  if (/^(regular|reg|slim|classic|relaxed|tall|big|petite|plus|see (photos?|description|tag)|n\/?a|none|unknown|does not apply)$/i.test(s)) {
    return `"${s}" isn't a size. Enter the real size from the tag.`;
  }
  const shown = allowed.slice(0, 12).join(", ");
  return `"${s}" isn't on eBay's size list for this category. Check the tag, and that the item is in the right category. eBay's list: ${shown}${allowed.length > 12 ? ", …" : ""}`;
}
