"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiPost } from "@/lib/api-client";
import { resizeImage } from "@/lib/resize";
import { buildSku, nextSuffix } from "@/lib/sku";
import { saveDraft, loadDraft, clearDraft, hasDraft, formatDraftAge } from "@/lib/storage";
import { addToLedger } from "@/lib/ledger";
import { estimateShipping } from "@/lib/shipping";
import { EbayConnect } from "./EbayConnect";
import { RenameSku } from "./RenameSku";
import { ReviewBoard } from "./ReviewBoard";
import { ListingsView } from "./ListingsView";
import type {
  AnalyzeResponse,
  ItemGroup,
  ListingResult,
  Photo,
  SortResponse,
} from "@/lib/types";

type Step = "upload" | "review" | "listings";
// Keep a whole batch's sort payload comfortably under Vercel's 4.5 MB request
// limit (sort sends small thumbnails for every photo at once).
const MAX_PHOTOS = 100;
const WRITE_CONCURRENCY = 3;

function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `id-${Math.floor(performance.now() * 1000)}-${Math.random()}`;
}

// Parse a fetch response as JSON, but turn non-JSON error bodies (e.g. a 413
// "Request Entity Too Large" plain-text page) into a friendly message instead
// of a cryptic "Unexpected token" error.
async function readJson(res: Response): Promise<any> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    if (res.status === 413) {
      throw new Error(
        "That was too much photo data to send at once. Try sorting fewer photos per batch."
      );
    }
    throw new Error(
      text.trim().slice(0, 140) || `Request failed (${res.status}).`
    );
  }
}

// Run async workers over items with a fixed concurrency limit.
async function runPool<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await worker(items[idx]);
    }
  });
  await Promise.all(runners);
}

export default function Home() {
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [binPrefix, setBinPrefix] = useState("");
  const [step, setStep] = useState<Step>("upload");
  const [groups, setGroups] = useState<ItemGroup[]>([]);
  const [orphanIds, setOrphanIds] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const [sorting, setSorting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ebayConnected, setEbayConnected] = useState(false);
  const [lastSaved, setLastSaved] = useState<number | null>(null);
  const [draftMeta, setDraftMeta] = useState<ReturnType<typeof hasDraft>>(null);
  // Session cost tracker — Sonnet 5: $2/M input, $10/M output, $0.20/M cache read
  const [sessionCost, setSessionCost] = useState({ inputTokens: 0, outputTokens: 0, cacheTokens: 0, listings: 0 });
  const [sizeAuditStatus, setSizeAuditStatus] = useState<"idle" | "running" | "done" | "error">("idle");
  const [sizeAuditResults, setSizeAuditResults] = useState<
    { sku: string; title: string; listingId?: string; currentSize: string | null; suggestedValue?: string | null; reason?: string; status: string }[]
  >([]);
  const [sizeAuditScanned, setSizeAuditScanned] = useState(0);
  const [sizeAuditUnchecked, setSizeAuditUnchecked] = useState(0);
  const [sizeFixMsg, setSizeFixMsg] = useState("");
  const [sizeFixing, setSizeFixing] = useState(false);
  const [sizeAuditError, setSizeAuditError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  const photoMap = useMemo(() => {
    const m = new Map<string, Photo>();
    photos.forEach((p) => m.set(p.id, p));
    return m;
  }, [photos]);
  const photoById = useCallback((id: string) => photoMap.get(id), [photoMap]);

  // Latest groups, readable inside async workers without stale closures.
  const groupsRef = useRef(groups);
  useEffect(() => {
    groupsRef.current = groups;
  }, [groups]);

  // Keep eBay connection status in sync (also after the connect bar updates).
  useEffect(() => {
    const check = () =>
      fetch("/api/ebay/status", { cache: "no-store" })
        .then((r) => r.json())
        .then((d) => setEbayConnected(Boolean(d.connected)))
        .catch(() => setEbayConnected(false));
    check();
    const onFocus = () => check();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  // Listen for eBay connection completion from the popup window
  useEffect(() => {
    const handler = (e: MessageEvent) => {
      if (e.data?.type === "ebay-connected") {
        setEbayConnected(true);
      }
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, []);

  // Check for a saved draft on mount
  useEffect(() => {
    const meta = hasDraft();
    if (meta) setDraftMeta(meta);
  }, []);

  // ── Upload ──────────────────────────────────────────────
  const addFiles = useCallback(async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setError(null);
    const files = Array.from(fileList).filter((f) => f.type.startsWith("image/"));
    if (files.length === 0) {
      setError("Those didn't look like photos. Use JPG, PNG, or WebP.");
      return;
    }
    try {
      const resized = await Promise.all(files.map(resizeImage));
      setPhotos((prev) =>
        [...prev, ...resized.map((r) => ({ id: newId(), ...r }))].slice(
          0,
          MAX_PHOTOS
        )
      );
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  const removePhoto = (id: string) =>
    setPhotos((prev) => prev.filter((p) => p.id !== id));

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    void addFiles(e.dataTransfer.files);
  };

  // ── Sort ────────────────────────────────────────────────
  const sort = async () => {
    if (photos.length === 0) return;
    setSorting(true);
    setError(null);
    try {
      const res = await apiPost("/api/sort", {
        // Use the small thumbnail for sorting to keep the payload small.
        images: photos.map((p) => ({
          mediaType: p.mediaType,
          data: p.previewUrl.split(",")[1],
        })),
      });
      const data = (await readJson(res)) as SortResponse;
      if (!data.ok || !data.groups) {
        throw new Error(data.error || "Could not sort the photos.");
      }
      const idxToId = (i: number) => photos[i]?.id;
      const assigned = new Set<string>();
      const nextGroups: ItemGroup[] = data.groups.map((g, i) => {
        const ids = g.photoIndices.map(idxToId).filter(Boolean) as string[];
        ids.forEach((id) => assigned.add(id));
        return {
          id: newId(),
          sku: buildSku(binPrefix, i),
          name: g.name,
          photoIds: ids,
          status: "idle",
        };
      });
      const orphans = (data.orphanIndices ?? [])
        .map(idxToId)
        .filter(Boolean) as string[];
      orphans.forEach((id) => assigned.add(id));
      // Any photo the sorter never placed shouldn't vanish — surface it.
      const leftover = photos.filter((p) => !assigned.has(p.id)).map((p) => p.id);
      setGroups(nextGroups);
      setOrphanIds([...orphans, ...leftover]);
      setStep("review");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSorting(false);
    }
  };

  // ── Review edits ────────────────────────────────────────
  const rename = (groupId: string, name: string) =>
    setGroups((prev) =>
      prev.map((g) => (g.id === groupId ? { ...g, name } : g))
    );

  const setNotes = (groupId: string, notes: string) =>
    setGroups((prev) =>
      prev.map((g) => (g.id === groupId ? { ...g, notes } : g))
    );

  // Move a photo to position 0 in the group so it becomes the eBay main image.
  const setMainPhoto = useCallback((groupId: string, photoId: string) => {
    setGroups((prev) =>
      prev.map((g) => {
        if (g.id !== groupId) return g;
        const rest = g.photoIds.filter((id) => id !== photoId);
        return { ...g, photoIds: [photoId, ...rest] };
      })
    );
  }, []);

  // If the typed SKU collides with another item already in the batch, treat
  // it as a shared label (like a bin prefix) and auto-suffix it — e.g. typing
  // "CLOSET" on three jackets becomes CLOSET-A, CLOSET-B, CLOSET-C instead of
  // three items silently merging into one eBay listing.
  const renameSku = (groupId: string, sku: string) =>
    setGroups((prev) => {
      const trimmed = sku.trim();
      const others = prev.filter((g) => g.id !== groupId);
      const collides = trimmed && others.some((g) => g.sku.trim() === trimmed);
      if (!collides) {
        return prev.map((g) => (g.id === groupId ? { ...g, sku } : g));
      }
      const taken = new Set(others.map((g) => g.sku.trim()));
      let n = 1;
      let candidate = `${trimmed}-${nextSuffix(n - 1)}`;
      // Also reserve the bare label for the very first item that claims it,
      // so a single jacket typed as "CLOSET" doesn't get an unnecessary
      // suffix unless a second one collides with it.
      if (!taken.has(trimmed)) {
        candidate = trimmed;
      } else {
        while (taken.has(candidate)) {
          n += 1;
          candidate = `${trimmed}-${nextSuffix(n - 1)}`;
        }
      }
      return prev.map((g) => (g.id === groupId ? { ...g, sku: candidate } : g));
    });

  const movePhoto = (photoId: string, toGroupId: string | "orphans") => {
    setGroups((prev) =>
      prev.map((g) => ({
        ...g,
        photoIds:
          g.id === toGroupId
            ? g.photoIds.includes(photoId)
              ? g.photoIds
              : [...g.photoIds, photoId]
            : g.photoIds.filter((id) => id !== photoId),
      }))
    );
    setOrphanIds((prev) => {
      const without = prev.filter((id) => id !== photoId);
      return toGroupId === "orphans" ? [...without, photoId] : without;
    });
  };

  const deleteGroup = (groupId: string) =>
    setGroups((prev) => {
      const target = prev.find((g) => g.id === groupId);
      if (target && target.photoIds.length > 0) {
        setOrphanIds((o) => [...o, ...target.photoIds]);
      }
      return prev.filter((g) => g.id !== groupId);
    });

  const addGroup = () =>
    setGroups((prev) => {
      const existingSkus = new Set(prev.map((g) => g.sku));
      let idx = prev.length;
      let sku = buildSku(binPrefix, idx);
      // Deleting items can free up an index buildSku would reuse — keep
      // advancing until we land on a SKU that isn't already taken.
      while (existingSkus.has(sku)) {
        idx += 1;
        sku = buildSku(binPrefix, idx);
      }
      return [
        ...prev,
        {
          id: newId(),
          sku,
          name: `new-item-${prev.length + 1}`,
          photoIds: [],
          status: "idle",
        },
      ];
    });

  // ── Write listings ──────────────────────────────────────
  const writeGroup = useCallback(
    async (groupId: string) => {
      // Snapshot this group's photos from the latest state (no stale closure).
      const group = groupsRef.current.find((g) => g.id === groupId);
      if (!group) return;
      const imgs = group.photoIds
        .slice(0, 5) // cap at 5 photos — sufficient for complete listing, major cost saving
        .map((id) => photoMap.get(id))
        .filter((p): p is Photo => Boolean(p))
        .map((p) => ({ mediaType: p.mediaType, data: p.data }));
      setGroups((prev) =>
        prev.map((g) =>
          g.id === groupId ? { ...g, status: "writing", error: undefined } : g
        )
      );
      try {
        const res = await apiPost("/api/analyze", {
          profile: "auto",
          images: imgs,
          notes: group.notes || undefined,
        });
        const data = (await readJson(res)) as AnalyzeResponse;
        if (!data.ok || !data.listing) {
          throw new Error(data.error || "Could not write this listing.");
        }

        // Enrich the listing with shipping estimate
        const shippingEst = estimateShipping(data.listing);
        const enrichedListing: ListingResult = {
          ...data.listing,
          shipping_weight_oz: shippingEst.weight_oz,
          shipping_dimensions: shippingEst.dimensions,
        };

        // No client-side category_id lookup here. An explicit category_id
        // outranks the AI's category classification at publish
        // (resolveCategory), and a title-keyword suggestion is exactly what
        // publish deliberately stopped trusting over that classification —
        // publish resolves the leaf category itself.
        const finalListing = enrichedListing;

        setGroups((prev) =>
          prev.map((g) =>
            g.id === groupId
              ? { ...g, status: "done", listing: finalListing }
              : g
          )
        );

        // Accumulate session cost from token usage
        if (data.usage) {
          setSessionCost((prev) => ({
            inputTokens: prev.inputTokens + (data.usage!.input_tokens ?? 0),
            outputTokens: prev.outputTokens + (data.usage!.output_tokens ?? 0),
            cacheTokens: prev.cacheTokens + (data.usage!.cache_read_input_tokens ?? 0),
            listings: prev.listings + 1,
          }));
        }
      } catch (e) {
        setGroups((prev) =>
          prev.map((g) =>
            g.id === groupId
              ? { ...g, status: "error", error: (e as Error).message }
              : g
          )
        );
      }
    },
    [photoMap]
  );

  const writeAll = async () => {
    const usable = groups.filter((g) => g.photoIds.length > 0).map((g) => g.id);
    if (usable.length === 0) return;
    setStep("listings");
    await runPool(usable, WRITE_CONCURRENCY, writeGroup);
  };

  const editListing = (groupId: string, patch: Partial<ListingResult>) =>
    setGroups((prev) =>
      prev.map((g) =>
        g.id === groupId && g.listing
          ? { ...g, listing: { ...g.listing, ...patch } }
          : g
      )
    );

  const postGroup = useCallback(
    async (groupId: string) => {
      const group = groupsRef.current.find((g) => g.id === groupId);
      if (!group || !group.listing) return;

      const sku = (group.sku || "").trim();
      if (!sku) {
        setGroups((prev) =>
          prev.map((g) =>
            g.id === groupId
              ? { ...g, postStatus: "error", postError: "This item has no SKU — add one before posting." }
              : g
          )
        );
        return;
      }
      // Never send a sized garment to eBay without a size. If it's blank, ask.
      let postListing = group.listing;
      const kidsOrSized =
        /^(mens|womens)_(?!tie$)/.test(String(postListing.category || "")) ||
        /^(boys|girls)/i.test(String(postListing.item_specifics?.Department || ""));
      if (kidsOrSized && !String(postListing.size || "").trim()) {
        const entered = typeof window !== "undefined"
          ? window.prompt(
              `No size was detected for "${postListing.title}".\n\nEnter the size from the tag (e.g. L, 34x32, 16.5 34/35), or Cancel to stop and check the photos:`
            )
          : null;
        const size = (entered || "").trim();
        if (!size) {
          setGroups((prev) =>
            prev.map((g) =>
              g.id === groupId
                ? { ...g, postStatus: "error", postError: "Not posted: no size. Enter the size from the tag, then post again." }
                : g
            )
          );
          return;
        }
        editListing(groupId, { size });
        postListing = { ...postListing, size };
      }
      const duplicate = groupsRef.current.find((g) => g.id !== groupId && (g.sku || "").trim() === sku);
      if (duplicate) {
        setGroups((prev) =>
          prev.map((g) =>
            g.id === groupId
              ? {
                  ...g,
                  postStatus: "error",
                  postError: `SKU "${sku}" is also used by "${duplicate.name}" — eBay will merge these into one listing. Give each item a unique SKU before posting.`,
                }
              : g
          )
        );
        return;
      }

      const groupPhotos = group.photoIds
        .map((id) => photoMap.get(id))
        .filter((p): p is Photo => Boolean(p));
      const images = groupPhotos.map((p) => ({ mediaType: p.mediaType, data: p.data }));

      // Upload the full-size (~1600px) copies to eBay one at a time, then publish
      // with the returned eBay URLs. If any upload fails we fall back to the
      // old path (publish uploads the smaller copies itself), so posting still works.
      let existingImageUrls: string[] | undefined;
      if (process.env.NEXT_PUBLIC_FULLSIZE_PHOTOS !== "0" && groupPhotos.length && groupPhotos.every((p) => p.big)) {
        try {
          const list = groupPhotos.slice(0, 12);
          const urls: string[] = new Array(list.length);
          let next = 0;
          // 4 uploads at a time (was one by one), each retried once.
          const worker = async () => {
            while (next < list.length) {
              const i = next++;
              let url = "";
              for (let t = 0; t < 2 && !url; t++) {
                try {
                  const up = await apiPost("/api/ebay/upload-photo", {
                    data: list[i].big,
                    mediaType: list[i].mediaType,
                    name: `${sku}-${i + 1}.jpg`,
                  });
                  const j = (await readJson(up)) as { ok?: boolean; url?: string };
                  if (j.ok && j.url) url = j.url;
                } catch {
                  /* retry once */
                }
              }
              if (!url) throw new Error("photo upload failed");
              urls[i] = url;
            }
          };
          await Promise.all(Array.from({ length: Math.min(4, list.length) }, worker));
          existingImageUrls = urls;
        } catch (e) {
          console.error("full-size photo upload failed, using standard photos:", e);
        }
      }
      setGroups((prev) =>
        prev.map((g) =>
          g.id === groupId ? { ...g, postStatus: "posting", postError: undefined } : g
        )
      );
      try {
        type PubResp = {
          success: boolean;
          listingId?: string;
          error?: string;
          conditionId?: number;
          conditionName?: string;
        };
        // "Failed to fetch" = the connection dropped (slow publish, flaky
        // network). Retry once before reporting failure; the server refuses to
        // overwrite a SKU that already went live, so a retry can't double-post.
        // If the connection drops, the server may still be mid-publish. Do NOT
        // fire a second publish for the same SKU (two overlapping publishes can
        // leave a broken listing: no Buy It Now / "out of stock"). Report it
        // and let the seller check Seller Hub first.
        let res: Response;
        try {
          res = await apiPost("/api/ebay/publish", {
            sku: group.sku,
            listing: postListing,
            // With eBay-hosted full-size URLs the server doesn't need the pixels;
            // one small photo satisfies its "has photos" check.
            images: existingImageUrls ? images.slice(0, 1) : images,
            ...(existingImageUrls ? { existingImageUrls } : {}),
          });
        } catch {
          throw new Error(
            `The connection dropped while posting ${group.sku}. eBay may still have created it — check Seller Hub for this SKU before posting again.`
          );
        }
        let data = (await readJson(res)) as PubResp;
        // eBay intermittently answers 25001 (generic 500) when full-size photo
        // URLs are involved. Retry once with the standard-size photos the
        // server uploads itself — the path that worked before.
        if (!data.success && existingImageUrls && /25001|Internal Server Error/i.test(data.error || "")) {
          const res2 = await apiPost("/api/ebay/publish", {
            sku: group.sku,
            listing: postListing,
            images,
          });
          data = (await readJson(res2)) as PubResp;
        }
        if (!data.success) throw new Error(data.error || "eBay rejected the listing.");
        // Add to monthly ledger
        const postedGroup = groupsRef.current.find((g) => g.id === groupId);
        if (postedGroup?.listing) {
          const binPrice = parseFloat(String(postedGroup.listing.suggested_price || "0").replace(/[^0-9.]/g, ""));
          if (!isNaN(binPrice) && binPrice > 0) {
            addToLedger({
              sku: postedGroup.sku,
              title: postedGroup.listing.title,
              brand: postedGroup.listing.brand,
              size: postedGroup.listing.size,
              condition: postedGroup.listing.condition,
              itemCost: postedGroup.itemCost ?? 10,
              binPrice,
              listingId: data.listingId,
            });
          }
        }
        setGroups((prev) =>
          prev.map((g) =>
            g.id === groupId
              ? {
                  ...g,
                  postStatus: "posted",
                  listingId: data.listingId,
                  postedCondition: data.conditionName
                    ? `${data.conditionName} (${data.conditionId})`
                    : undefined,
                }
              : g
          )
        );
      } catch (e) {
        setGroups((prev) =>
          prev.map((g) =>
            g.id === groupId
              ? { ...g, postStatus: "error", postError: (e as Error).message }
              : g
          )
        );
      }
    },
    [photoMap]
  );

  const undoPosted = useCallback((groupId: string) => {
    setGroups((prev) =>
      prev.map((g) =>
        g.id === groupId
          ? { ...g, postStatus: undefined, listingId: undefined, postError: undefined, postedCondition: undefined }
          : g
      )
    );
  }, []);

  const updateLivePrice = useCallback(
    async (groupId: string, sku: string, price: number): Promise<{ success: boolean; error?: string }> => {
      try {
        const res = await apiPost("/api/ebay/update-price", { sku, price });
        const data = (await res.json()) as { success: boolean; error?: string };
        if (data.success) {
          setGroups((prev) =>
            prev.map((g) =>
              g.id === groupId && g.listing
                ? { ...g, listing: { ...g.listing, suggested_price: price } }
                : g
            )
          );
        }
        return data;
      } catch (e) {
        return { success: false, error: (e as Error).message };
      }
    },
    []
  );

  const changeSku = useCallback(
    async (
      groupId: string,
      oldSku: string,
      newSku: string
    ): Promise<{ success: boolean; error?: string; warning?: string }> => {
      const group = groupsRef.current.find((g) => g.id === groupId);
      if (!group?.listing) return { success: false, error: "No listing data for this item." };
      const images = group.photoIds
        .map((id) => photoMap.get(id))
        .filter((p): p is Photo => Boolean(p))
        .map((p) => ({ mediaType: p.mediaType, data: p.data }));
      try {
        const res = await apiPost("/api/ebay/change-sku", {
          oldSku,
          sku: newSku,
          listing: group.listing,
          images,
        });
        const data = (await readJson(res)) as {
          success: boolean;
          listingId?: string;
          error?: string;
          warning?: string;
        };
        if (data.success) {
          setGroups((prev) =>
            prev.map((g) =>
              g.id === groupId ? { ...g, sku: newSku, listingId: data.listingId } : g
            )
          );
        }
        return data;
      } catch (e) {
        return { success: false, error: (e as Error).message };
      }
    },
    [photoMap]
  );

  const fixAuditedSizes = useCallback(async () => {
    const todo = sizeAuditResults.filter((r) => r.suggestedValue);
    if (!todo.length) return;
    if (!window.confirm(`Update Size on ${todo.length} live listing${todo.length !== 1 ? "s" : ""} to eBay's standard value? Each listing is republished.`)) return;
    setSizeFixing(true);
    let ok = 0;
    const failed: string[] = [];
    const done = new Set<string>();
    try {
      for (let i = 0; i < todo.length; i += 3) {
        setSizeFixMsg(`Fixing… ${i} of ${todo.length}`);
        const chunk = todo.slice(i, i + 3);
        const res = await apiPost("/api/ebay/fix-sizes", { fixes: chunk.map((r) => ({ sku: r.sku, size: r.suggestedValue })) });
        const data = await res.json();
        if (!data.success) { failed.push(data.error || "request failed"); break; }
        for (const r of data.results as { sku: string; success: boolean; error?: string }[]) {
          if (r.success) { ok++; done.add(r.sku); } else failed.push(`${r.sku}: ${r.error}`);
        }
      }
    } catch (e) {
      failed.push((e as Error).message);
    }
    setSizeAuditResults((prev) => prev.filter((r) => !done.has(r.sku)));
    setSizeFixMsg(`Fixed ${ok} of ${todo.length}.${failed.length ? ` Problems: ${failed.slice(0, 5).join(" | ")}` : ""}`);
    setSizeFixing(false);
  }, [sizeAuditResults]);

  const runSizeAudit = useCallback(async () => {
    setSizeAuditStatus("running");
    setSizeAuditError("");
    try {
      const res = await apiPost("/api/ebay/audit-sizes", {});
      const data = (await readJson(res)) as {
        success: boolean;
        scanned?: number;
        unchecked?: number;
        atRisk?: typeof sizeAuditResults;
        error?: string;
      };
      if (data.success) {
        setSizeAuditResults(data.atRisk || []);
        setSizeAuditScanned(data.scanned || 0);
        setSizeAuditUnchecked(data.unchecked || 0);
        setSizeFixMsg("");
        setSizeAuditStatus("done");
      } else {
        setSizeAuditStatus("error");
        setSizeAuditError(data.error || "Scan failed.");
      }
    } catch (e) {
      setSizeAuditStatus("error");
      setSizeAuditError((e as Error).message);
    }
  }, []);

  const updateLiveQuantity = useCallback(
    async (
      groupId: string,
      sku: string,
      quantity: number
    ): Promise<{ success: boolean; error?: string }> => {
      try {
        const res = await apiPost("/api/ebay/update-quantity", { sku, quantity });
        const data = (await res.json()) as { success: boolean; error?: string };
        return data;
      } catch (e) {
        return { success: false, error: (e as Error).message };
      }
    },
    []
  );

  const handleCostChange = useCallback((groupId: string, cost: number) => {
    setGroups((prev) =>
      prev.map((g) => g.id === groupId ? { ...g, itemCost: cost } : g)
    );
  }, []);

  const postAll = async () => {
    const ready = groups
      .filter((g) => g.status === "done" && g.postStatus !== "posted")
      .map((g) => g.id);
    // Sequential — keeps eBay calls gentle and errors easy to read.
    for (const id of ready) {
      await postGroup(id);
    }
  };

  const handleSaveDraft = useCallback(() => {
    const ok = saveDraft(groups, photos, binPrefix, step);
    if (ok) {
      const now = Date.now();
      setLastSaved(now);
      setDraftMeta(hasDraft());
    }
  }, [groups, photos, binPrefix, step]);

  const handleRestoreDraft = useCallback(() => {
    const draft = loadDraft();
    if (!draft) return;
    setGroups(draft.groups);
    setPhotos(draft.photos);
    setBinPrefix(draft.meta.binPrefix);
    setStep(draft.meta.step);
    setDraftMeta(null);
  }, []);

  const handleDiscardDraft = useCallback(() => {
    clearDraft();
    setDraftMeta(null);
  }, []);

  const usableGroups = useMemo(
    () => groups.filter((g) => g.photoIds.length > 0),
    [groups]
  );

  return (
    <main className="wrap">
      <header className="masthead">
        <span className="logo-mark" aria-hidden="true">
          🪄
        </span>
        <div>
          <h1>Listing Writer</h1>
          <p>Upload a pile of photos · auto-sort into items · write every listing.</p>
        </div>
      </header>

      <EbayConnect />

      {step === "upload" && (
        <nav className="ops" aria-label="Main actions">
          <a href="#upload-heading" className="op-tile op-primary">
            <span className="op-icon" aria-hidden="true">📸</span>
            <strong>Write new listings</strong>
            <span>Add photos · auto-sort · write every listing</span>
          </a>
          <a href="/manage" className="op-tile">
            <span className="op-icon" aria-hidden="true">📦</span>
            <strong>Bulk edit prices &amp; quantities</strong>
            <span>Change a whole SKU group at once</span>
          </a>
          <a href="/pricecheck" className="op-tile">
            <span className="op-icon" aria-hidden="true">🔎</span>
            <strong>Price check</strong>
            <span>Compare your prices with other sellers</span>
          </a>
        </nav>
      )}

      {step === "upload" && (
        <>
          {/* Draft restore banner */}
          {draftMeta && (
            <div className="draft-banner" role="alert">
              <span>
                📂 You have a saved draft from {formatDraftAge(draftMeta.savedAt)} —{" "}
                {draftMeta.itemCount} item{draftMeta.itemCount !== 1 ? "s" : ""},
                {" "}{draftMeta.photoCount} photo{draftMeta.photoCount !== 1 ? "s" : ""}
              </span>
              <div className="draft-banner-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleRestoreDraft}
                >
                  Restore draft
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={handleDiscardDraft}
                >
                  Discard
                </button>
              </div>
            </div>
          )}
          <section className="hero">
            <h2>
              Dump every photo. <em>We&rsquo;ll sort it out.</em>
            </h2>
            <p>
              Add all your photos for the whole batch at once. The app groups
              them into separate items, then writes a polished eBay listing for
              each one.
            </p>
          </section>

          <section className="panel" aria-labelledby="upload-heading">
            <h2 id="upload-heading" className="section-label">
              1 · Add all your photos
            </h2>

            <div className="field bin-field">
              <label htmlFor="bin">
                Bin / SKU code{" "}
                <span style={{ fontWeight: 400, textTransform: "none", letterSpacing: 0 }}>
                  (where these items are stored)
                </span>
              </label>
              <input
                id="bin"
                type="text"
                placeholder="e.g. K75"
                value={binPrefix}
                onChange={(e) => setBinPrefix(e.target.value)}
                autoCapitalize="characters"
              />
              <span className="field-hint">
                Each item gets {binPrefix ? `${binPrefix.trim()}-A, ${binPrefix.trim()}-B` : "A, B, C"}
                … in order, so you can find it in the bin later. You can edit any
                SKU after sorting.
              </span>
            </div>

            <div
              className={`dropzone${dragging ? " dragging" : ""}`}
              role="button"
              tabIndex={0}
              onClick={() => inputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") inputRef.current?.click();
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
            >
              <span className="icon" aria-hidden="true">
                📸
              </span>
              <strong>Tap to choose photos, or drag them all here</strong>
              <span>
                Every item in the batch · up to {MAX_PHOTOS} photos · JPG, PNG,
                WebP
              </span>
              <input
                ref={inputRef}
                type="file"
                accept="image/*"
                multiple
                hidden
                onChange={(e) => void addFiles(e.target.files)}
              />
            </div>

            {photos.length > 0 && (
              <div className="thumbs" aria-label="Selected photos">
                {photos.map((p) => (
                  <div className="thumb" key={p.id}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={p.previewUrl} alt="" />
                    <button
                      type="button"
                      aria-label="Remove photo"
                      onClick={() => removePhoto(p.id)}
                    >
                      ✕
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className="result-actions" style={{ borderTop: "none", paddingTop: 0 }}>
              <button
                type="button"
                className="btn btn-primary"
                onClick={sort}
                disabled={photos.length === 0 || sorting}
              >
                {sorting ? (
                  <>
                    <span className="spinner" aria-hidden="true" /> Sorting{" "}
                    {photos.length} photos…
                  </>
                ) : (
                  <>🔀 Sort {photos.length || ""} photos into items</>
                )}
              </button>
              {photos.length > 0 && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    setPhotos([]);
                    setGroups([]);
                    clearDraft();
                    if (inputRef.current) inputRef.current.value = "";
                  }}
                >
                  🗑 Clear all photos
                </button>
              )}
            </div>

            {error && (
              <p className="note note-error" role="alert">
                {error}
              </p>
            )}
          </section>

          {sorting && (
            <section className="panel">
              <div className="loading-card">
                <span className="spinner" aria-hidden="true" />
                <span>
                  Grouping photos by item, then double-checking for mixed-up or
                  split items. This takes a little while for big batches.
                </span>
              </div>
            </section>
          )}
        </>
      )}

      {step === "review" && (
        <ReviewBoard
          groups={groups}
          orphanIds={orphanIds}
          photoById={photoById}
          onRename={rename}
          onRenameSku={renameSku}
          onNotesChange={setNotes}
          onMovePhoto={movePhoto}
          onDeleteGroup={deleteGroup}
          onAddGroup={addGroup}
          onWriteAll={writeAll}
          onBack={() => setStep("upload")}
        />
      )}

      {step === "listings" && (
        <ListingsView
          groups={usableGroups}
          photoById={photoById}
          ebayConnected={ebayConnected}
          onEdit={editListing}
          onRetry={writeGroup}
          onPost={postGroup}
          onPostAll={postAll}
          onCostChange={handleCostChange}
          onRenameSku={renameSku}
          onUndoPosted={undoPosted}
          onUpdateLivePrice={updateLivePrice}
          onUpdateLiveQuantity={updateLiveQuantity}
          onChangeSku={changeSku}
          onSetMainPhoto={setMainPhoto}
          onBack={() => setStep("review")}
          onSaveDraft={handleSaveDraft}
          lastSaved={lastSaved}
        />
      )}

      <p className="footnote">
        Your photos are sent securely to sort and write listings, and are not
        stored. One-click posting to eBay is coming in the next phase.
      </p>

      {sessionCost.listings > 0 && (() => {
        // Sonnet 5 pricing: $2/M input, $10/M output, $0.20/M cache read.
        // This is an approximation, not an exact figure — the router and
        // title-repair calls now run on Haiku 4.5 (cheaper), but token
        // counts here aren't split by model, so using the Sonnet 5 rate
        // for everything slightly OVERstates real cost. Safer to
        // overstate than understate for a cost display.
        const inputCost  = (sessionCost.inputTokens  / 1_000_000) * 2;
        const outputCost = (sessionCost.outputTokens / 1_000_000) * 10;
        const cacheCost  = (sessionCost.cacheTokens  / 1_000_000) * 0.20;
        const total      = inputCost + outputCost + cacheCost;
        const perListing = total / sessionCost.listings;
        return (
          <p className="footnote session-cost">
            💡 Session: <strong>{sessionCost.listings} generation{sessionCost.listings !== 1 ? "s" : ""}</strong> run
            {" "}(counts every regeneration, not just distinct items)
            · AI cost <strong>${total.toFixed(3)}</strong> total
            · <strong>${perListing.toFixed(3)}</strong> per generation (approx. — actual is somewhat lower)
          </p>
        );
      })()}
      <details className="admin-tools">
        <summary>⚙️ Admin &amp; one-time tools</summary>
      {ebayConnected && (
        <div className="footnote size-audit">
          <button
            type="button"
            className="btn btn-secondary"
            disabled={sizeAuditStatus === "running"}
            title="Read-only scan — checks every live listing's Size against eBay's current taxonomy for its category. Nothing is changed."
            onClick={runSizeAudit}
          >
            {sizeAuditStatus === "running" ? (
              <>
                <span className="spinner" aria-hidden="true" /> Scanning your active listings…
              </>
            ) : (
              "🔍 Audit active listing sizes (eBay size enforcement)"
            )}
          </button>
          {sizeAuditStatus === "error" && (
            <p className="post-result err" style={{ marginTop: "0.5rem" }}>
              ⚠️ {sizeAuditError}
            </p>
          )}
          {sizeAuditStatus === "done" && (
            <div style={{ marginTop: "0.5rem" }}>
              {sizeAuditUnchecked > 0 && (
                <p>
                  {sizeAuditUnchecked} listing{sizeAuditUnchecked !== 1 ? "s" : ""} couldn&apos;t be read from eBay this time and {sizeAuditUnchecked !== 1 ? "weren't" : "wasn't"} checked. Run the audit again later.
                </p>
              )}
              {sizeAuditResults.length === 0 ? (
                <p className="post-result ok">
                  ✅ Scanned {sizeAuditScanned} listing{sizeAuditScanned !== 1 ? "s" : ""} — no size issues found.
                </p>
              ) : (
                <>
                  <p className="post-result err">
                    ⚠️ {sizeAuditResults.length} of {sizeAuditScanned} listings need attention:
                  </p>
                  {sizeAuditResults.some((r) => r.suggestedValue) && (
                    <p>
                      <button type="button" className="btn btn-primary" disabled={sizeFixing} onClick={fixAuditedSizes}>
                        {sizeFixing ? "Fixing…" : `Fix ${sizeAuditResults.filter((r) => r.suggestedValue).length} sizes to eBay's standard value`}
                      </button>
                    </p>
                  )}
                  {sizeFixMsg && <p className="post-result ok">{sizeFixMsg}</p>}
                  <ul style={{ fontSize: "0.85rem", paddingLeft: "1.2rem" }}>
                    {[...sizeAuditResults].sort((a, b) => Number(!!b.suggestedValue) - Number(!!a.suggestedValue)).map((r) => (
                      <li key={r.sku} style={{ marginBottom: "0.35rem" }}>
                        <strong>{r.sku}</strong> — {r.title}
                        <br />
                        Current size: {r.currentSize ?? "(none set)"}
                        {r.suggestedValue ? (
                          <> — eBay's likely match: <strong>{r.suggestedValue}</strong></>
                        ) : (
                          <> — {r.reason ?? "needs a manual look"}</>
                        )}
                        {r.listingId && (
                          <>
                            {" "}·{" "}
                            <a
                              href={`https://www.ebay.com/itm/${r.listingId}`}
                              target="_blank"
                              rel="noreferrer"
                            >
                              View listing
                            </a>
                          </>
                        )}
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </div>
          )}
        </div>
      )}

      <section className="more-tools" aria-label="More tools">
        <h2>More tools</h2>
        <RenameSku />
        <div className="more-tools-row">
          <a href="/diag" className="tool-btn">🩺 Diagnostics &amp; stock repair</a>
          <a href="/fixlocation" className="tool-btn">📍 Fix ship-from ZIP</a>
          <a href="/kidscat" className="tool-btn">👦 Fix boys&apos; items in adult categories</a>
          <a href="/privacy" className="tool-btn">🔒 Privacy</a>
        </div>
      </section>
      </details>
    </main>
  );
}
