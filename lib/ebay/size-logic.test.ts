// lib/ebay/size-logic.test.ts
//
// Every case in this file traces back to a real, confirmed failure from one
// long debugging session — a specific listing that got rejected by eBay,
// diagnosed, and fixed. These aren't hypothetical edge cases; they're the
// actual regression suite for bugs that already happened once. The goal is
// that none of them can happen again silently: a future change that breaks
// any of this fails a test immediately, instead of failing a real listing
// days or weeks later.

import { describe, it, expect } from "vitest";
import {
  normalizeWaistLength,
  strictSizeMatch,
  spelledOutSize,
  sizeOnList,
  sizeIssueReason,
  cleanSizeBase,
  sizeParts,
  isExtendedSize,
  sizeTypeCandidates,
  inferSizeType,
  normalizeExtendedSize,
  sizeCandidates,
  looksLikeSizeCode,
  sizeAspectValue,
  isFragranceItem,
  sizeTypeFallbacks,
  constrainedSizeTypes,
  compatibleSizeType,
} from "./size-logic";
import type { AspectMeta } from "./taxonomy";

describe("cleanSizeBase", () => {
  it("leaves O/S untouched (not bilingual notation)", () => {
    expect(cleanSizeBase("O/S")).toBe("O/S");
  });
  it("strips bilingual dual-notation second half", () => {
    expect(cleanSizeBase("3XLB/3TGG")).toBe("3XLB");
    expect(cleanSizeBase("XLT/TGL")).toBe("XLT");
  });
  it("strips trailing parenthetical explanations", () => {
    expect(cleanSizeBase("XLT (XL Tall)")).toBe("XLT");
  });
  it("leaves plain sizes unchanged", () => {
    expect(cleanSizeBase("L")).toBe("L");
    expect(cleanSizeBase("32")).toBe("32");
  });
});

describe("sizeParts", () => {
  it("splits on bilingual slash into separate checkable parts", () => {
    expect(sizeParts("3XLB/3TGG")).toEqual(["3XLB", "3TGG"]);
  });
  it("includes the parenthetical as its own part (it can be the only signal)", () => {
    expect(sizeParts("18 1/2 - 36/37 (Big Man)")).toContain("Big Man");
  });
  it("handles plain sizes with no slash or parenthetical", () => {
    expect(sizeParts("XLT")).toEqual(["XLT"]);
  });
});

describe("isExtendedSize", () => {
  it("detects standard extended-size patterns", () => {
    expect(isExtendedSize("XLT")).toBe(true);
    expect(isExtendedSize("2XLT")).toBe(true);
    expect(isExtendedSize("3XL")).toBe(true);
    expect(isExtendedSize("5X")).toBe(true);
  });
  it("detects Tall/Big as trailing words, not just compact codes", () => {
    expect(isExtendedSize("19 36/37 Tall")).toBe(true);
    expect(isExtendedSize("18 1/2 - 36/37 (Big Man)")).toBe(true);
  });
  it("detects signals on either side of a bilingual slash", () => {
    expect(isExtendedSize("XLT/TGL")).toBe(true);
    expect(isExtendedSize("3XLB/3TGG")).toBe(true);
  });
  it("does not flag standard sizes", () => {
    expect(isExtendedSize("L")).toBe(false);
    expect(isExtendedSize("M")).toBe(false);
    expect(isExtendedSize("XL")).toBe(false);
    expect(isExtendedSize("")).toBe(false);
  });
  it("does not misfire on O/S (One Size)", () => {
    expect(isExtendedSize("O/S")).toBe(false);
  });
});

describe("sizeTypeCandidates", () => {
  it("prioritizes Tall first for Tall-pattern codes, Big & Tall as fallback", () => {
    expect(sizeTypeCandidates("XLT", "mens_top")).toEqual(["Tall", "Big & Tall"]);
    expect(sizeTypeCandidates("2XLT", "mens_sweater")).toEqual(["Tall", "Big & Tall"]);
  });
  it("prioritizes Big & Tall first for Big-pattern codes, Tall as fallback", () => {
    expect(sizeTypeCandidates("3XLB", "mens_top")).toEqual(["Big & Tall", "Tall"]);
    expect(sizeTypeCandidates("5X", "mens_sweater")).toEqual(["Big & Tall", "Tall"]);
  });
  it("detects Big/Tall as trailing words in dress-shirt-style sizes", () => {
    expect(sizeTypeCandidates("19 36/37 Tall", "mens_top")).toEqual(["Tall", "Big & Tall"]);
    expect(sizeTypeCandidates("18 1/2 - 36/37 (Big Man)", "mens_top")).toEqual([
      "Big & Tall",
      "Tall",
    ]);
  });
  it("detects signals through bilingual notation", () => {
    expect(sizeTypeCandidates("XLT/TGL", "mens_top")).toEqual(["Tall", "Big & Tall"]);
  });
  it("detects the NXT/NXB abbreviation family", () => {
    expect(sizeTypeCandidates("3XT", "mens_top")).toEqual(["Tall", "Big & Tall"]);
    expect(sizeTypeCandidates("4XB", "mens_top")).toEqual(["Big & Tall", "Tall"]);
  });
  it("returns Regular for standard sizes", () => {
    expect(sizeTypeCandidates("L", "mens_top")).toEqual(["Regular"]);
    expect(sizeTypeCandidates("32", "mens_pants")).toEqual(["Regular"]);
  });
  it("handles women's Plus and Petite sizing separately from men's Big/Tall", () => {
    expect(sizeTypeCandidates("2X", "womens_top")).toEqual(["Plus"]);
    // Confirmed via real eBay category facets: the value is "Petites"
    // (plural) — "Petite" was submitted and rejected on a real listing.
    expect(sizeTypeCandidates("PS", "womens_top")).toEqual(["Petites"]);
    expect(sizeTypeCandidates("16W", "womens_top")).toEqual(["Plus"]);
  });
  it("does not classify a bare standard-range number as Plus without the W suffix", () => {
    // Confirmed real bug: bare "14" (a standard size, not plus) was
    // matching the same pattern as "14W" because the W was optional in
    // the regex. eBay rejected "Plus" as Size Type paired with Size "14".
    expect(sizeTypeCandidates("14", "womens_pants")).not.toEqual(["Plus"]);
    expect(sizeTypeCandidates("16", "womens_pants")).not.toEqual(["Plus"]);
    expect(sizeTypeCandidates("14W", "womens_pants")).toEqual(["Plus"]);
  });
  it("detects Big & Tall for men's pants by waist size 44+", () => {
    expect(sizeTypeCandidates("46", "mens_pants")).toEqual(["Big & Tall", "Tall"]);
  });
});

describe("inferSizeType (single best guess)", () => {
  it("returns the first candidate from sizeTypeCandidates", () => {
    expect(inferSizeType("XLT", "mens_top")).toBe("Tall");
    expect(inferSizeType("3XLB", "mens_top")).toBe("Big & Tall");
    expect(inferSizeType("L", "mens_top")).toBe("Regular");
  });
});

describe("normalizeExtendedSize", () => {
  it("adds the L suffix to bare NX sizes", () => {
    expect(normalizeExtendedSize("5X")).toBe("5XL");
    expect(normalizeExtendedSize("2X")).toBe("2XL");
  });
  it("leaves already-correct or unrelated sizes unchanged", () => {
    expect(normalizeExtendedSize("5XL")).toBe("5XL");
    expect(normalizeExtendedSize("L")).toBe("L");
  });
});

describe("sizeCandidates", () => {
  it("tries Big-specific values before plain NXL for the NXLB family", () => {
    expect(sizeCandidates("3XLB", "mens_top")).toEqual(["BIG 3X", "3XLB", "3XB", "3XL", "3X"]);
  });
  it("strips bilingual notation before generating candidates", () => {
    expect(sizeCandidates("3XLB/3TGG", "mens_top")).toEqual(["BIG 3X", "3XLB", "3XB", "3XL", "3X"]);
  });
  it("generates candidates for bare NX sizes", () => {
    expect(sizeCandidates("5X", "mens_top")).toEqual(["5XL", "Big 5X", "5X"]);
  });
  it("generates candidates for the NXT (Tall, no L) abbreviation", () => {
    expect(sizeCandidates("3XT", "mens_top")).toEqual(["3XLT", "3XT"]);
    expect(sizeCandidates("2XT", "mens_top")).toEqual(["2XLT", "2XT"]);
  });
  it("generates candidates for the NXB (Big, no L) abbreviation", () => {
    expect(sizeCandidates("4XB", "mens_top")).toEqual(["BIG 4X", "4XB", "4XLB", "4XL", "4X"]);
    expect(sizeCandidates("2XB", "mens_top")).toEqual(["BIG 2X", "2XB", "2XLB", "2XL", "2X"]);
  });
  it("leaves already-standard tall codes as a single unchanged candidate", () => {
    expect(sizeCandidates("2XLT", "mens_top")).toEqual(["2XLT"]);
    expect(sizeCandidates("XLT (XL Tall)", "mens_top")).toEqual(["XLT", "X-Large Tall", "XL Tall"]);
  });
  it("recognizes O/S as One Size, not bilingual notation", () => {
    expect(sizeCandidates("O/S", "mens_tie")).toEqual(["One Size", "OS", "O/S"]);
  });
  it("extracts the bare waist number from waist-by-inseam pants sizing, regardless of category", () => {
    expect(sizeCandidates("28x29", "mens_pants")).toEqual(["28"]);
    expect(sizeCandidates("29x31", "mens_pants")).toEqual(["29"]);
    // Confirmed bug: this must work even when the category classification
    // is wrong/generic — the pattern itself is what matters, not a gate
    // requiring an exact category match.
    expect(sizeCandidates("29x31", "other")).toEqual(["29"]);
    expect(sizeCandidates("29x31", "mens_clothing")).toEqual(["29"]);
  });
  it("leaves plain standard sizes as a single unchanged candidate", () => {
    expect(sizeCandidates("L", "mens_top")).toEqual(["L"]);
    expect(sizeCandidates("M", "mens_top")).toEqual(["M"]);
  });
});

describe("looksLikeSizeCode", () => {
  it("accepts anything with a digit", () => {
    expect(looksLikeSizeCode("18")).toBe(true);
    expect(looksLikeSizeCode("3XL")).toBe(true);
  });
  it("accepts standard letter-size codes", () => {
    expect(looksLikeSizeCode("L")).toBe(true);
    expect(looksLikeSizeCode("XL")).toBe(true);
    expect(looksLikeSizeCode("XXL")).toBe(true);
    expect(looksLikeSizeCode("M")).toBe(true);
    expect(looksLikeSizeCode("OS")).toBe(true);
  });
  it("rejects purely descriptive text with no digit or size-code shape", () => {
    // Confirmed real bug: the app once submitted "Big Man" as a literal
    // Size value, which eBay correctly rejected as unrecognized.
    expect(looksLikeSizeCode("BIGMAN")).toBe(false);
    expect(looksLikeSizeCode("")).toBe(false);
  });
});

describe("sizeAspectValue", () => {
  it("rejects fabricated/descriptive text, returning empty rather than submitting it", () => {
    expect(sizeAspectValue("Big Man", "mens_top")).toBe("");
  });
  it("returns the best real candidate for standard cases", () => {
    expect(sizeAspectValue("3XLB", "mens_top")).toBe("BIG 3X");
    expect(sizeAspectValue("L", "mens_top")).toBe("L");
  });
  it("extracts the waist number for pants regardless of category classification", () => {
    expect(sizeAspectValue("29x31", "mens_pants")).toBe("29");
    expect(sizeAspectValue("29x31", "other")).toBe("29");
  });
});

describe("isFragranceItem", () => {
  it("detects cologne/perfume/aftershave keywords in the title", () => {
    expect(
      isFragranceItem({
        title: "Bvlgari Eau Parfumee Au The Rouge Cologne Body Lotion After Shave 3pc Gift Set",
      } as any)
    ).toBe(true);
    expect(isFragranceItem({ title: "Some Brand Perfume 50ml EDP" } as any)).toBe(true);
  });
  it("does not flag ordinary clothing titles", () => {
    expect(
      isFragranceItem({
        title: "Nike Sportswear Womens Brown Cropped Oversized Fleece Quarter Zip Pullover S NWT",
      } as any)
    ).toBe(false);
  });
});

// Ariat R.E.A.L. Denim womens jeans, Size 34, category 11554: publish failed
// with 25129 "Regular is not a valid Size Type for the Size 34" — flagged
// under "Size", so the old Size Type rotation never ran, and a bare womens
// "34" only ever had ["Regular"] to try anyway.
describe("Size / Size Type pairing (eBay valueConstraints)", () => {
  const meta: AspectMeta[] = [
    {
      name: "Size",
      required: true,
      mode: "SELECTION_ONLY",
      values: ["28", "34"],
      valueConstraints: {
        "28": { "Size Type": ["Regular", "Petites"] },
        "34": { "Size Type": ["Plus"] },
      },
    },
    { name: "Size Type", required: true, mode: "SELECTION_ONLY", values: ["Regular", "Plus", "Petites"] },
  ];

  it("reads the Size Types eBay allows for a Size value", () => {
    expect(constrainedSizeTypes(meta, "34")).toEqual(["Plus"]);
    expect(constrainedSizeTypes(meta, "30")).toBeNull();
    expect(constrainedSizeTypes([], "34")).toBeNull();
  });

  it("swaps an incompatible Size Type for one eBay allows", () => {
    expect(compatibleSizeType(meta, "34", "Regular", sizeTypeFallbacks("34", "womens_jeans"))).toBe("Plus");
  });

  it("leaves a compatible or unconstrained pairing alone", () => {
    expect(compatibleSizeType(meta, "28", "Regular", ["Regular"])).toBeNull();
    expect(compatibleSizeType(meta, "30", "Regular", ["Regular"])).toBeNull();
  });

  it("prefers the inferred type when several are allowed", () => {
    expect(compatibleSizeType(meta, "28", "Plus", ["Petites", "Regular"])).toBe("Petites");
  });

  it("offers every standard type to rotate through after a rejection", () => {
    expect(sizeTypeFallbacks("34", "womens_jeans")).toEqual(["Regular", "Plus", "Petites"]);
    expect(sizeTypeFallbacks("XLT", "mens_top")).toEqual(["Tall", "Big & Tall", "Regular"]);
    expect(sizeTypeFallbacks("M", "mens_top")).toEqual(["Regular", "Big & Tall", "Tall"]);
  });
});

describe("Big codes enter as BIG nX", () => {
  it("2XB / 3XLB become BIG 2X / BIG 3X, not plain XL", () => {
    expect(sizeAspectValue("2XB", "mens_casual_shirt")).toBe("BIG 2X");
    expect(sizeAspectValue("3XLB", "mens_top")).toBe("BIG 3X");
    expect(sizeCandidates("2XB", "mens_top")[0]).toBe("BIG 2X");
    expect(sizeCandidates("2XB", "mens_top")).toContain("2XL");
  });
});

describe("dress shirt combined sizes", () => {
  it("builds neck+sleeve candidates, never the bare neck first", () => {
    expect(sizeCandidates("16.5 34/35", "mens_top")[0]).toBe("16.5 34/35");
    expect(sizeCandidates("16 1/2 34/35", "mens_top")[0]).toBe("16.5 34/35");
    expect(sizeCandidates("16/16.5 34/35", "mens_top").slice(0, 2)).toEqual(["16 34/35", "16 34"]);
    expect(sizeCandidates("16/16.5 34/35", "mens_top")).toContain("16.5 34/35");
    expect(sizeCandidates("15.5 32", "mens_top")[0]).toBe("15.5 32");
  });
  it("leaves letter sizes and pants alone", () => {
    expect(sizeCandidates("XL", "mens_top")[0]).toBe("XL");
  });
});

describe("Tall letter codes", () => {
  it("XLT is a real size code and yields usable candidates", () => {
    expect(sizeAspectValue("XLT", "mens_hoodie")).toBe("XLT");
    expect(sizeCandidates("XLT", "mens_hoodie")).toEqual(["XLT", "X-Large Tall", "XL Tall"]);
  });
});

describe("1X sizes", () => {
  it("1XLT becomes XLT with a Tall size type", () => {
    expect(sizeCandidates("1XLT", "mens_hoodie")[0]).toBe("XLT");
    expect(sizeAspectValue("1XLT", "mens_casual_shirt")).toBe("XLT");
    expect(sizeTypeCandidates("1XLT", "mens_hoodie")[0]).toBe("Tall");
    expect(sizeCandidates("1XL", "mens_top")[0]).toBe("XL");
    expect(sizeCandidates("2XLT", "mens_top")).toEqual(["2XLT"]);
  });
});

describe("strictSizeMatch", () => {
  const men = ["S", "M", "L", "XL", "2XL", "3XL", "4XL", "40", "42", "44", "50", "PS", "One Size"];
  it("maps XXL family to eBay's spelling", () => {
    expect(strictSizeMatch("XXL", men)).toBe("2XL");
    expect(strictSizeMatch("XX-Large", men)).toBe("2XL");
    expect(strictSizeMatch("3X", men)).toBe("3XL");
    expect(strictSizeMatch("3XB", men, "mens_top")).toBe("3XL");
  });
  it("drops jacket/shorts suffixes and takes dual-size first half", () => {
    expect(strictSizeMatch("40R", men)).toBe("40");
    expect(strictSizeMatch("40 Long", men)).toBe("40");
    expect(strictSizeMatch("50B", men)).toBe("50");
    expect(strictSizeMatch("PS/PP", men)).toBe("PS");
  });
  it("never guesses by prefix or nearness", () => {
    expect(strictSizeMatch("8", ["8XL", "10"])).toBeNull();
    expect(strictSizeMatch("46", ["4", "48"])).toBeNull();
    expect(strictSizeMatch("20", ["2XL", "3XL"])).toBeNull();
    expect(strictSizeMatch("4XLT/4TGL", men)).toBeNull();
  });
  it("keeps women's plus 1X when eBay lists it", () => {
    expect(strictSizeMatch("1XL", ["XL", "1X", "2X"])).toBe("1X");
    expect(strictSizeMatch("1XL", ["S", "M", "XL"])).toBe("XL");
    expect(strictSizeMatch("1X", ["1X", "2X"])).toBe("1X");
  });
});

describe("normalizeWaistLength", () => {
  it("standardizes waist/length", () => {
    expect(normalizeWaistLength("34 / 32")).toBe("34x32");
    expect(normalizeWaistLength("34/32")).toBe("34x32");
    expect(normalizeWaistLength("W34 L32")).toBe("34x32");
    expect(normalizeWaistLength("32X30")).toBe("32x30");
  });
  it("leaves other sizes alone", () => {
    expect(normalizeWaistLength("16.5 34/35")).toBe("16.5 34/35");
    expect(normalizeWaistLength("XL")).toBe("XL");
    expect(normalizeWaistLength("16 34/35")).toBe("16 34/35");
  });
});

describe("size audit helpers", () => {
  const men = ["S", "M", "L", "XL", "2XL", "Big 1X", "40"];
  it("accepts spelled-out sizes eBay stores as letters", () => {
    for (const v of ["Large", "Medium", "small", "X-Large", "XX-Large", "2X-Large", "Extra Large", "Big XL", "L"]) {
      expect(sizeOnList(v, men)).toBe(true);
    }
    expect(spelledOutSize("X-Small")).toBe("XS");
  });
  it("still reports real problems", () => {
    for (const v of ["Regular", "20", "46", "See photos", "3X-Large"]) expect(sizeOnList(v, men)).toBe(false);
    expect(sizeOnList("Large", ["30", "32"])).toBe(false);
  });
  it("explains the problem in plain English", () => {
    expect(sizeIssueReason("Regular", men)).toContain("isn't a size");
    expect(sizeIssueReason("20", men)).toContain("isn't on eBay's size list");
    expect(sizeIssueReason(null, men)).toContain("No size is set");
  });
});
