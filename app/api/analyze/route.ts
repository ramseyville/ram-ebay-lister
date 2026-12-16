import { normalizeWaistLength } from "@/lib/ebay/size-logic";
import { fixNeckSizedShirt } from "@/lib/ebay/shirt-category";
import { NextRequest, NextResponse } from "next/server";
import type Anthropic from "@anthropic-ai/sdk";
import { getClient, parseModelJson, AnthropicAuthError, anthropicAuthError, CHEAP_MODEL } from "@/lib/anthropic";
import { guardApiRequest, safeErrorResponse } from "@/lib/api-guard";
import {
  PROFILE_ROUTER_PROMPT,
  buildProfiledAnalysisPrompt,
  normalizeItemProfile,
} from "@/lib/prompts";
import { toImageBlock, type ImageBlock } from "@/lib/images";
import type { AnalyzeRequestBody, ListingResult } from "@/lib/types";
import { cleanSpecificValue, normalizeDescription } from "@/lib/description";
import { cleanTitle, dropLowRetailPrice, hasPlainColor, needsShirtWord, plainColorFrom, titleLengthOk } from "@/lib/title";

// Analysis can take 30-90s with the expanded prompt + web searches. Pro plan supports 300s.
export const maxDuration = 300;

// Model tiers:
// - ANALYSIS_MODEL: the actual listing generation from photos — brand ID,
//   condition grading, description writing. This is where quality shows up
//   in the listing, so it stays on the strongest model.
// - ROUTER_MODEL: coarse item-profile classification (apparel vs. hard
//   goods, etc.) before the real analysis runs. This was re-sending every
//   photo through Sonnet a second time for a decision that doesn't need
//   full Sonnet-level reasoning — Haiku is the right size for this.
// - REPAIR_MODEL: text-only follow-up (fixing a too-short/long title). No
//   photos involved, small output — Haiku handles this fine.
const ANALYSIS_MODEL = "claude-sonnet-5";
// Room for the model's reasoning and web-search notes plus the full listing
// JSON. At 8000 the reply was being cut off mid-JSON on detailed items once
// web search was turned on.
const ANALYSIS_MAX_TOKENS = 16000;
// Finish (or give up cleanly) before Vercel's 300s maxDuration.
const ANALYZE_DEADLINE_MS = 270_000;
// Don't start another listing call unless this much time is left.
const MIN_CALL_MS = 90_000;
const ROUTER_MODEL = CHEAP_MODEL;
const REPAIR_MODEL = CHEAP_MODEL;
const MAX_IMAGES = 5; // front, back, tag, detail, one more — sufficient for a complete listing

// Web search requires the capability to be enabled on this API key's
// Anthropic Console organization (Settings → Capabilities) — it is NOT
// guaranteed on by default. When it isn't enabled, every request that
// includes the tool fails immediately and completely with
// `400 "Web search is not enabled"` — not intermittent, every single call.
//
// Defaulting this OFF and requiring an explicit opt-in (rather than just
// reactively catching the failure) matters because Vercel serverless
// functions don't reliably reuse a warm instance between requests —
// right after a deploy especially, most requests hit a fresh instance, so
// a purely reactive catch-and-retry pays for one guaranteed-failing round
// trip per cold start, often forever, never actually getting faster. Set
// ENABLE_WEB_SEARCH=true in Vercel once the capability is actually turned
// on in Console settings; until then this never attempts it, so there's
// no extra latency and no failed call hiding behind the scenes.
const WEB_SEARCH_OPT_IN = process.env.ENABLE_WEB_SEARCH === "true";
let webSearchUnavailable = !WEB_SEARCH_OPT_IN;
function isWebSearchDisabledError(e: unknown): boolean {
  const msg = String((e as any)?.message ?? e ?? "").toLowerCase();
  return msg.includes("web search") && (msg.includes("not enabled") || msg.includes("disabled"));
}
// Capped at 2 (was 4) for the initial rollout — each search is a real,
// serial round trip, so this bounds the worst-case added latency while we
// confirm the speed trade-off is acceptable before raising it back up.
function searchTools(wanted = true): Anthropic.Messages.ToolUnion[] {
  return webSearchUnavailable || !wanted
    ? []
    : [{ type: "web_search_20250305", name: "web_search", max_uses: 1 }];
}

function toImageBlocks(images: AnalyzeRequestBody["images"], limit = MAX_IMAGES): ImageBlock[] {
  const blocks: ImageBlock[] = [];
  for (const img of images.slice(0, limit)) {
    const block = toImageBlock(img);
    if (block) blocks.push(block);
  }
  return blocks;
}

// Mirrors route_item_profile(): honor a forced profile, else ask the model.
type RouteResult = { profile: string; brand: string; tagPrice: number | null; styleOnTag: boolean };

// High-value brands always get a web search, whatever the tag price.
const HIGH_VALUE_BRANDS =
  /polo|ralph lauren|rlx|tommy bahama|faherty|hugo boss|\bboss\b|armani|neiman|lacoste|psycho bunny|peter millar|burberry|zegna|pendleton|eileen fisher|orvis|cashmere|rhone|johnnie[\s-]?o|southern tide|travis\s?mathew|cremieux|brooks brothers|bonobos|vineyard vines|patagonia|arc'?teryx|canada goose|barbour|ferragamo|gucci|prada|versace|ermenegildo|brunello|loro piana|kiton|canali|hickey|robert talbott|coach|filson|orvis/i;
const SEARCH_PRICE_FLOOR = 65;

// Skip the (slow, costly) web search only when we KNOW it adds little: a
// readable tag price at or under $65, a brand that isn't high-value, AND a
// tag that already shows a specific style/product name. A thin tag (brand and
// size only) still gets the search so the keywords stay specific. Unknown
// brand or unknown price keeps the search too.
function shouldSearch(r: RouteResult): boolean {
  if (HIGH_VALUE_BRANDS.test(r.brand)) return true;
  if (r.tagPrice == null) return true;
  if (r.tagPrice > SEARCH_PRICE_FLOOR) return true;
  return !r.styleOnTag;
}

async function routeProfile(
  client: Anthropic,
  imageBlocks: ImageBlock[],
  requested: string
): Promise<RouteResult> {
  const forced = normalizeItemProfile(requested);
  if (forced !== "auto") return { profile: forced, brand: "", tagPrice: null, styleOnTag: false };

  try {
    const resp = await client.messages.create({
      model: ROUTER_MODEL,
      max_tokens: 300,
      messages: [
        {
          role: "user",
          content: [
            // Two photos are plenty to tell apparel from hard goods.
            ...imageBlocks.slice(0, 2),
            { type: "text", text: PROFILE_ROUTER_PROMPT },
          ],
        },
      ],
    });
    const text = firstText(resp);
    const data = parseModelJson<{ profile?: string }>(text);
    const routed = normalizeItemProfile(data?.profile ?? "auto");
    const price = Number((data as any)?.tag_price);
    return {
      profile: routed !== "auto" ? routed : "hard_goods",
      brand: String((data as any)?.brand || ""),
      tagPrice: Number.isFinite(price) && price > 0 ? price : null,
      styleOnTag: (data as any)?.style_name_on_tag === true,
    };
  } catch (e) {
    // Auth/billing failures must surface, not silently fall back to a profile.
    const fatal = anthropicAuthError(e);
    if (fatal) throw fatal;
    return { profile: "hard_goods", brand: "", tagPrice: null, styleOnTag: false };
  }
}

// Backstop for a blank size on clothing. The main writer has left Size empty
// on compact Big & Tall tags ("2XT", "3XB") it wasn't sure how to split; the
// tag was perfectly legible. When that happens, ask a cheap model to read
// only the size off the tag photos. Never throws — a miss just leaves it blank.
// Anything that is not clearly a non-garment gets the size backstop.
const NO_SIZE_CATEGORY = /^(mens_tie|handbag|wallet|jewelry|scarf|belt|sunglasses|hat|health_beauty|home_decor|kitchenware|book|toy|collectible|hard_goods|other)$/;
const SIZE_PROMPT =
  'Read the clothing SIZE printed in the photo(s). Check every photo, including close-ups: the hang tag or its sticker, ' +
  'the sewn-in size label (often a small black or white tag under the brand label), the inside waistband label, the back neck label, a back patch, and any "W" / "L" numbers. ' +
  'For jeans and pants return waist x length, e.g. "34x32" — a bare "34 / 32" or "34/32" on a pants waistband label IS waist/length. ' +
  'Copy other sizes exactly as printed — e.g. "L", "XL", "2XT", "3XB", "XLT", "16.5 34/35", "1X", "14W". ' +
  'If no size is printed anywhere, use "". Reply with JSON only: {"size": "..."}';
async function readSize(client: Anthropic, model: string, blocks: ImageBlock[]): Promise<string> {
  const resp = await client.messages.create({
    model,
    max_tokens: 100,
    messages: [{ role: "user", content: [...blocks, { type: "text", text: SIZE_PROMPT }] }],
  });
  const data = parseModelJson<{ size?: string }>(firstText(resp));
  const size = String(data?.size || "").trim();
  return size && size.length <= 20 && /\d|^(X{0,4}[SL]|M|OS|O\/S)/i.test(size) ? normalizeWaistLength(size) : "";
}
async function recoverMissingSize(
  client: Anthropic,
  imageBlocks: ImageBlock[],
  listing: ListingResult
): Promise<void> {
  if (String(listing.size || "").trim()) return;
  if (NO_SIZE_CATEGORY.test(String(listing.category || ""))) return;
  // Cheap model first; if it can't read the tag (or errors), the main model
  // gets one try. A blank size on a clearly photographed tag is worse than
  // the few cents the second read costs.
  for (const model of [REPAIR_MODEL, ANALYSIS_MODEL]) {
  try {
    const resp = await client.messages.create({
      model,
      max_tokens: 100,
      messages: [
        {
          role: "user",
          content: [
            ...imageBlocks,
            {
              type: "text",
              text:
                'Read the clothing SIZE printed in these photos. Check EVERY photo, including close-ups: the hang tag or its sticker, ' +
                'the sewn-in size label, the inside waistband label, the back neck label, a leather or fabric back patch, and any "W" / "L" ' +
                '(waist / length) numbers. For jeans and pants return waist x length, e.g. "32x32" (from "W32 L32", "Waist 32 Length 32", "32/32"). ' +
                'Copy other sizes exactly as printed — e.g. "L", "XL", "2XT", "3XB", "XLT", "16.5 34/35", "1X", "14W". ' +
                'If no size is printed anywhere, use "". Reply with JSON only: {"size": "..."}',
            },
          ],
        },
      ],
    });
    const data = parseModelJson<{ size?: string }>(firstText(resp));
    const size = String(data?.size || "").trim();
    if (size && size.length <= 20 && /\d|^(X{0,4}[SL]|M|OS|O\/S)/i.test(size)) {
      listing.size = normalizeWaistLength(size);
      return;
    }
    console.error(`[analyze] size recovery by ${model} found nothing`);
  } catch (e) {
    const fatal = anthropicAuthError(e);
    if (fatal) throw fatal;
    console.error(`[analyze] size recovery by ${model} failed:`, (e as Error)?.message);
  }
  }
  // Last resort: one photo per call (a lone close-up of a tag is read far more
  // reliably than a pile of 12), all in parallel with the cheap model.
  try {
    const reads = await Promise.all(
      imageBlocks.slice(0, 12).map((b) => readSize(client, REPAIR_MODEL, [b]).catch(() => ""))
    );
    const found = reads.find((r) => r);
    console.error(`[analyze] per-photo size read: ${JSON.stringify(reads)}`);
    if (found) listing.size = found;
  } catch (e) {
    const fatal = anthropicAuthError(e);
    if (fatal) throw fatal;
  }
}

function firstText(resp: Anthropic.Message): string {
  const block = resp.content.find((b) => b.type === "text");
  return block && block.type === "text" ? block.text.trim() : "";
}

// The 77-80 char title rule is protocol, not a suggestion — the model's own
// "silently re-check" step in the prompt is not reliable enough to trust on
// its own (LLMs are bad at exact character counting). Enforce it in code:
// if the title comes back out of range, send one focused follow-up asking
// only for a corrected title, rather than trusting a full regeneration.
async function repairTitleLength(
  client: Anthropic,
  listing: ListingResult
): Promise<void> {
  const originalTitle = listing.title ?? "";
  const tidy = (t: string) => dropLowRetailPrice(cleanTitle(t));
  listing.title = tidy(originalTitle);
  // Mark's protocol: a title needs a plain color word buyers search for
  // ("Blue"), not only a brand color name ("Blue Nights" is fine, "Dark
  // Seas" alone is not). Only enforced when the listing's color field gives
  // us a plain color to ask for.
  const plainColor = plainColorFrom(listing.color);
  const titleOk = (t: string) =>
    titleLengthOk(t) && (!plainColor || hasPlainColor(t)) && !needsShirtWord(listing.item_type, t);
  if (titleOk(listing.title)) return;

  console.error(
    `[analyze] title needs repair from initial generation: ${originalTitle.length} chars — "${originalTitle}"`
  );

  const MAX_ATTEMPTS = 3;
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    const current = listing.title ?? "";
    if (titleOk(current)) return;

    const colorNote =
      plainColor && !hasPlainColor(current)
        ? ` It is also missing a plain color word buyers search for — include "${plainColor}" (a brand color name alone isn't a search term).`
        : "";
    const lengthNote =
      titleLengthOk(current)
        ? `Its length is fine, so swap out a weaker word to make room rather than lengthening it.`
        : current.length < 77
        ? `It is TOO SHORT by ${77 - current.length}-${80 - current.length} characters. Add more searchable keywords — do not pad with generic filler like "Casual." Good options to add, in priority order: a size format variant (e.g. "Size Large" instead of "L"), fabric/material name, fit descriptor (Slim, Relaxed, Regular), color detail, era/decade if vintage, or a genuinely specific occasion (Golf, Resort, Travel, Beach) only if it truly fits the item.`
        : `It is TOO LONG by ${current.length - 80} characters. Trim the least essential descriptor — keep brand, item type, color, and size intact.`;
    const shirtNote = needsShirtWord(listing.item_type, current)
      ? ` This item is a shirt, so the title must include the word "Shirt".`
      : "";
    const direction = lengthNote + colorNote + shirtNote;

    try {
      const resp = await client.messages.create({
        model: REPAIR_MODEL,
        max_tokens: 300,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `This eBay listing title is exactly ${current.length} characters, counted with a monospace ruler. It MUST be 77-80 characters — this is non-negotiable protocol, not a guideline.\n\nCurrent title: "${current}"\n\n${direction}\n\nDo not change the brand, item type, or condition claims. Keep the order Brand, Model/Product Line, Item Type, then descriptors. No punctuation or symbols (% & / - ' etc.) — write a retail price as a bare "$145" (only when it is over $85), never with "MSRP" or "retail". Count every character of your revised title (including spaces) before answering — write out the count mentally first. Respond with ONLY this JSON, nothing else, no explanation: {"title": "..."}`,
              },
            ],
          },
        ],
      });
      const text = firstText(resp);
      const fixed = parseModelJson<{ title?: string }>(text);
      if (fixed?.title) {
        listing.title = tidy(fixed.title);
        console.error(
          `[analyze] title repair attempt ${i + 1}: ${fixed.title.length} chars — "${fixed.title}"`
        );
      } else {
        console.error(`[analyze] title repair attempt ${i + 1} returned no title field, raw: "${text}"`);
      }
    } catch (e) {
      console.error("[analyze] title repair attempt failed:", e);
      return;
    }
  }

  const finalLen = (listing.title ?? "").length;
  if (!titleOk(listing.title ?? "")) {
    console.error(
      `[analyze] title still out of range after ${MAX_ATTEMPTS} repair attempts: ${finalLen} chars — "${listing.title}" (original was "${originalTitle}")`
    );
  }
}

// When web_search is enabled the model may emit a text block before the
// tool call (e.g. "Let me check the size chart...") and the real JSON
// payload in a later text block after the search result. Take the LAST
// text block, not the first, so we don't try to parse narration as JSON.
//
// But with web search, the final answer itself often arrives split across
// several text blocks (each cited fact becomes its own block), so the last
// block alone can be a fragment of the JSON — confirmed in the logs as
// "Model did not return valid JSON" on a Listing Doctor rewrite. Join every
// text block after the last search result instead.
function lastText(resp: Anthropic.Message): string {
  let start = 0;
  resp.content.forEach((b, i) => {
    if (b.type === "server_tool_use" || b.type === "web_search_tool_result") start = i + 1;
  });
  const joined = resp.content
    .slice(start)
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("")
    .trim();
  if (joined) return joined;
  const textBlocks = resp.content.filter((b) => b.type === "text");
  const block = textBlocks[textBlocks.length - 1];
  return block && block.type === "text" ? block.text.trim() : "";
}

export async function POST(req: NextRequest) {
  const denied = guardApiRequest(req);
  if (denied) return denied;

  let body: AnalyzeRequestBody;
  try {
    body = (await req.json()) as AnalyzeRequestBody;
  } catch {
    return NextResponse.json(
      { ok: false, error: "Invalid request body." },
      { status: 400 }
    );
  }

  const urlBlocks: ImageBlock[] = (Array.isArray(body.imageUrls) ? body.imageUrls : [])
    .filter((u) => typeof u === "string" && /^https?:\/\/i\.ebayimg\.com\//.test(u))
    .slice(0, MAX_IMAGES)
    .map((u): ImageBlock => ({ type: "image", source: { type: "url", url: u.replace(/^http:/, "https:") } }));
  if ((!Array.isArray(body.images) || body.images.length === 0) && !urlBlocks.length) {
    return NextResponse.json(
      { ok: false, error: "Please add at least one photo." },
      { status: 400 }
    );
  }

  const imageBlocks = [...toImageBlocks(Array.isArray(body.images) ? body.images : []), ...urlBlocks].slice(0, MAX_IMAGES);
  // The main write sees at most MAX_IMAGES photos, but the size tag is often a
  // later photo (waistband label, inside tag). The size backstop reads ALL of them.
  const allImageBlocks = [...toImageBlocks(Array.isArray(body.images) ? body.images : [], 12), ...urlBlocks].slice(0, 12);
  // Seller notes carry what photos can't show (never worn, tags in a drawer,
  // a flaw that didn't photograph). Capped so a paste can't blow up the prompt.
  const sellerNotes = typeof body.notes === "string" ? body.notes.trim().slice(0, 2000) : "";
  // Listing Doctor rewrite of a live listing: its current details are the
  // ground truth for anything the photos can't show.
  const existing = typeof body.existing === "string" ? body.existing.trim().slice(0, 8000) : "";
  const existingText = existing
    ? `This is a REWRITE of an existing live eBay listing. Its current details are below. Rules for the rewrite: keep the listing's current condition grade exactly (set "condition" to match it); keep every specific flaw, measurement, and fact the old listing states unless the photos clearly contradict it; never invent anything the old listing, photos, tags, or a search result don't support; the old wording itself is not a model to copy.\n\nCURRENT LISTING:\n${existing}\n\n`
    : "";
  const userText = sellerNotes
    ? `${existingText}Seller notes about this item (use them when grading condition and writing condition_notes; they override what the photos alone suggest):\n${sellerNotes}\n\nAnalyze these photos and return the listing JSON now.`
    : `${existingText}Analyze these photos and return the listing JSON now.`;
  if (imageBlocks.length === 0) {
    return NextResponse.json(
      { ok: false, error: "No readable photos found. Use JPG, PNG, or WebP." },
      { status: 400 }
    );
  }

  let client: Anthropic;
  try {
    client = getClient();
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: (e as Error).message },
      { status: 500 }
    );
  }

  try {
    const route = await routeProfile(client, imageBlocks, body.profile);
    const profile = route.profile;
    const wantSearch = shouldSearch(route);
    if (!wantSearch) console.error(`[analyze] skipping web search: brand="${route.brand}" tag_price=${route.tagPrice} style_on_tag=${route.styleOnTag}`);
    const systemPrompt = buildProfiledAnalysisPrompt(profile);

    // Vercel kills this function at maxDuration (300s). With web search on,
    // one listing call can take 60-90s, so a few retries used to run past the
    // limit and die with FUNCTION_INVOCATION_TIMEOUT. Budget the calls so we
    // stop retrying — and return a clear error — before Vercel cuts us off.
    const startedAt = Date.now();
    const remaining = () => ANALYZE_DEADLINE_MS - (Date.now() - startedAt);
    // Per-call timeout leaves room for title repair; no SDK-level retries,
    // since a retried timeout would blow straight through the deadline.
    // First attempt with search on is capped at 150s so a stalled search can't
    // eat the whole budget; the retry then runs search-free.
    const callOptions = () => ({
      timeout: Math.max(Math.min(remaining() - 20_000, wantSearch && !retrySansSearch ? 150_000 : 1e9), 30_000),
      maxRetries: 0,
    });

    // Retry up to 3 times, mirroring the Python analyze_photos() loop.
    let lastErr: unknown = null;
    let outOfTime = false;
    // A first attempt that fails or stalls with web search on is retried
    // without it: far faster, and the listing still gets written.
    let retrySansSearch = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0 && remaining() < MIN_CALL_MS) {
        outOfTime = true;
        break;
      }
      try {
        const resp = await client.messages.create({
          model: ANALYSIS_MODEL,
          max_tokens: ANALYSIS_MAX_TOKENS,
          // Real web search, finally wired up — the "when web_search is
          // enabled" comment on lastText() below was written anticipating
          // this, but the actual `tools` entry was never added, so every
          // listing this app has ever produced was generated from photos
          // alone: no real product-line match, no verified MSRP, no look at
          // what keywords other live eBay listings for the same item use.
          // Bounded to a handful of uses per item to keep cost and latency
          // in check — this isn't meant to research exhaustively, just to
          // verify the specific, nameable product the photos show.
          tools: searchTools(wantSearch && !retrySansSearch),
          // System prompt is large and identical across requests for the same
          // profile — cache it to cut cost and latency.
          system: [
            {
              type: "text",
              text: systemPrompt,
              cache_control: { type: "ephemeral" },
            },
          ],
          messages: [
            {
              role: "user",
              content: [
                ...imageBlocks,
                {
                  type: "text",
                  text: userText,
                  // Second cache breakpoint (system prompt is the first):
                  // with web search on, the server re-runs the model several
                  // times inside this one request and each run re-reads the
                  // photos. Cached, those re-reads bill at ~10%. With search
                  // skipped nothing re-reads them, so the 25% cache-write
                  // premium would be wasted — only cache when search is on.
                  ...(searchTools(wantSearch && !retrySansSearch).length ? { cache_control: { type: "ephemeral" as const } } : {}),
                },
              ],
            },
          ],
        }, callOptions());
        // If the model hit the token limit, retry with 3 photos instead of 5
        // to reduce input size and give the output more room to complete.
        let finalResp = resp;
        if (resp.stop_reason === "max_tokens" && imageBlocks.length > 3 && remaining() > MIN_CALL_MS) {
          console.error("[analyze] max_tokens hit — retrying with 3 photos");
          finalResp = await client.messages.create({
            model: ANALYSIS_MODEL,
            max_tokens: ANALYSIS_MAX_TOKENS,
            tools: searchTools(wantSearch && !retrySansSearch),
            system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }],
            messages: [{
              role: "user",
              content: [
                ...imageBlocks.slice(0, 3),
                { type: "text", text: userText, ...(searchTools(wantSearch && !retrySansSearch).length ? { cache_control: { type: "ephemeral" as const } } : {}) },
              ],
            }],
          }, callOptions());
        }
        // Cost visibility: one log line per listing (Vercel logs) with token use.
        const u = finalResp.usage as any;
        console.error(
          `[analyze] usage in=${u?.input_tokens} cache_read=${u?.cache_read_input_tokens ?? 0} cache_write=${u?.cache_creation_input_tokens ?? 0} out=${u?.output_tokens} searches=${u?.server_tool_use?.web_search_requests ?? 0} photos=${imageBlocks.length} attempt=${attempt + 1}`
        );
        const rawText = lastText(finalResp);
        const listing = parseModelJson<ListingResult>(rawText);
        listing.item_profile = profile;
        listing.description = normalizeDescription(listing.description || "");
        const specifics = listing.item_specifics;
        if (specifics) {
          for (const [k, v] of Object.entries(specifics)) {
            if (typeof v === "string") specifics[k] = cleanSpecificValue(v);
          }
        }
        if (listing.size) listing.size = normalizeWaistLength(String(listing.size));
        const hadSize = Boolean(String(listing.size || "").trim());
        await recoverMissingSize(client, allImageBlocks, listing);
        // Neck-sized tag = dress shirt; never let a "Polo" label stand.
        if (fixNeckSizedShirt(listing as any)) console.error("[analyze] corrected neck-sized shirt from polo to dress shirt");
        // A recovered size never made it into the title — add it when it fits.
        if (!hadSize && listing.size && listing.title) {
          const sizeRe = new RegExp(`\\b${listing.size.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
          const withSize = `${listing.title.trim()} ${listing.size}`;
          if (!sizeRe.test(listing.title)) {
            if (withSize.length <= 80) listing.title = withSize;
            else {
              // Title is full: put the size before a trailing NWT/NWOT/etc. and
              // drop low-value middle words until it fits (keep >= 6 words).
              const words = listing.title.trim().split(/\s+/);
              const tail = /^(NWT|NWOT|NWD|EUC|GUC|VGUC)$/i.test(words[words.length - 1] || "") ? [words.pop() as string] : [];
              while (words.length > 6 && [...words, listing.size, ...tail].join(" ").length > 80) words.splice(words.length - 1, 1);
              const fitted = [...words, listing.size, ...tail].join(" ");
              if (fitted.length <= 80) listing.title = fitted;
            }
          }
        }
        await repairTitleLength(client, listing);
        // Deterministic backstop: the prompt instructs "Navy Blue" over
        // bare "Navy" (Blue gets meaningfully more search volume alone),
        // but that instruction alone hasn't been reliably followed. Fix it
        // here regardless of what the model produced — but only if it
        // still fits the hard 77-80 char title protocol; the length rule
        // takes precedence over this SEO improvement in the rare case
        // both can't be satisfied at once.
        if (listing.title) {
          const withNavyBlue = listing.title.replace(/\bNavy\b(?!\s+Blue\b)/gi, (m) => `${m} Blue`);
          if (withNavyBlue !== listing.title && withNavyBlue.length <= 80) {
            listing.title = withNavyBlue;
          }
        }
        // Return token usage so the client can track cost per listing.
        const usage = {
          input_tokens: finalResp.usage?.input_tokens ?? 0,
          output_tokens: finalResp.usage?.output_tokens ?? 0,
          cache_read_input_tokens: (finalResp.usage as any)?.cache_read_input_tokens ?? 0,
          cache_creation_input_tokens: (finalResp.usage as any)?.cache_creation_input_tokens ?? 0,
        };
        return NextResponse.json({ ok: true, listing, usage });
      } catch (err) {
        const fatal = anthropicAuthError(err);
        if (fatal) throw fatal; // auth/billing won't fix itself on retry
        if (isWebSearchDisabledError(err) && !webSearchUnavailable) {
          webSearchUnavailable = true;
          console.error("[analyze] web search is not enabled for this account — disabling it and retrying without it");
          continue; // retry immediately without the tool, don't burn the backoff delay on a known cause
        }
        lastErr = err;
        if (wantSearch && !retrySansSearch) {
          retrySansSearch = true;
          console.error("[analyze] retrying without web search");
        }
        console.error(`[analyze] attempt ${attempt + 1} failed:`, err);
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
        }
      }
    }
    if (outOfTime) {
      console.error("[analyze] stopped retrying: not enough time left before the function limit");
      throw new Error(
        "Writing this listing took too long (the AI's reply kept coming back incomplete). " +
          "Please try again — if it keeps happening, try with fewer photos."
      );
    }
    throw lastErr;
  } catch (e) {
    if (e instanceof AnthropicAuthError) {
      console.error("[analyze] auth/billing failure:", e.message);
      return NextResponse.json({ ok: false, error: e.message }, { status: e.status });
    }
    const msg = e instanceof Error ? e.message : String(e);
    console.error("[analyze] error:", msg);
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}






