"use client";

import { useState } from "react";

// Diagnostics page: runs the read-only eBay checks using this device's saved
// access code (browser address-bar visits can't send it). Open /diag.
const KEY = "listing-writer:access-code";

const KNOWN: { sku: string; listingId: string }[] = [
  { sku: "345-25", listingId: "900097669990" },
  { sku: "355-6", listingId: "900127949587" },
  { sku: "354-9", listingId: "900122542556" },
  { sku: "353-16", listingId: "307300031005" },
  { sku: "351-3", listingId: "307294741693" },
  { sku: "343-1", listingId: "307283301107" },
  { sku: "329-2", listingId: "307251085113" },
  { sku: "340-10", listingId: "900074434656" },
  { sku: "242-10-A", listingId: "307273124674" },
  { sku: "326-12", listingId: "900036258450" },
  { sku: "326-15", listingId: "307246582562" },
  { sku: "CLOSETB-2", listingId: "900036279684" },
  { sku: "CLOSET-44", listingId: "298637786956" },
  { sku: "CLOSET-22", listingId: "307151821219" },
  { sku: "302-12", listingId: "298684490204" },
  { sku: "U-4", listingId: "307179512721" },
  { sku: "297-16", listingId: "307168189746" },
  { sku: "296-21", listingId: "307166143654" },
  { sku: "TIE-64", listingId: "307153863078" },
  { sku: "CLOSET-23", listingId: "307151831925" },
  { sku: "275-23", listingId: "307130349655" },
  { sku: "268-5", listingId: "307121650347" },
];

export default function Diag() {
  const [out, setOut] = useState("");
  const [busy, setBusy] = useState(false);
  const [sku, setSku] = useState("");

  async function scanAll() {
    setBusy(true);
    let code = "";
    try { code = window.localStorage.getItem(KEY) || ""; } catch { /* none */ }
    if (!code) code = window.prompt("Access code for this app:") || "";
    const headers: Record<string, string> = code ? { "x-app-secret": code } : {};
    const problems: unknown[] = [];
    let live = 0, unknown = 0, offset = 0, total = 1;
    try {
      while (offset < total) {
        setOut(`Scanning… ${Math.min(offset, total)} of ${total || "?"} items checked, ${problems.length} problems so far`);
        const res = await fetch(`/api/ebay/audit-buyable?offset=${offset}&limit=100`, { headers });
        const j = await res.json();
        if (!j.success) { setOut(JSON.stringify(j, null, 2)); setBusy(false); return; }
        total = j.total;
        live += j.liveInPage;
        unknown += j.unknown;
        problems.push(...j.problems);
        try { window.localStorage.setItem("diag:problems", JSON.stringify(problems)); } catch { /* none */ }
        if (j.problems.length) setOut(`Scanning… ${offset + 100} of ${total} checked. Problems so far:\n` + JSON.stringify(problems, null, 2));
        offset += 100;
      }
      try { window.localStorage.setItem("diag:problems", JSON.stringify(problems)); } catch { /* none */ }
      setOut(JSON.stringify({ itemsInInventory: total, liveListings: live, problemCount: problems.length, unknownCount: unknown, problems }, null, 2));
    } catch (e) {
      setOut(String((e as Error).message || e));
    } finally {
      setBusy(false);
    }
  }

  async function repairAll() {
    let list: { sku: string; listingId?: string }[] = [];
    try { list = JSON.parse(out).problems || []; } catch { /* none */ }
    if (!list.length) {
      try { list = JSON.parse(window.localStorage.getItem("diag:problems") || "[]"); } catch { /* none */ }
    }
    // Nothing from a scan on this device: use the 22 found by the earlier full scan.
    if (!list.length) list = KNOWN;
    const n = parseInt(window.prompt(`Found ${list.length} problem listings. How many to repair now? (Try 1 first, then the rest.)`, "1") || "0", 10);
    if (!n || n < 1) return;
    list = list.slice(0, n);
    setBusy(true);
    let code = "";
    try { code = window.localStorage.getItem(KEY) || ""; } catch { /* none */ }
    const headers: Record<string, string> = { "Content-Type": "application/json", ...(code ? { "x-app-secret": code } : {}) };
    const results: unknown[] = [];
    for (const [i, it] of list.entries()) {
      setOut(`Repairing ${i + 1} of ${list.length}…\n` + JSON.stringify(results, null, 2));
      try {
        const res = await fetch("/api/ebay/repair-stock", { method: "POST", headers, body: JSON.stringify(it) });
        results.push(await res.json());
      } catch (e) {
        results.push({ sku: it.sku, success: false, error: String((e as Error).message) });
      }
    }
    setOut("Done. buyerStatus should now be IN_STOCK (eBay can take a few minutes to update).\n" + JSON.stringify(results, null, 2));
    setBusy(false);
  }

  async function run(path: string) {
    setBusy(true);
    setOut("Working… (the buyability scan can take a minute or two)");
    try {
      let code = "";
      try { code = window.localStorage.getItem(KEY) || ""; } catch { /* none */ }
      if (!code) code = window.prompt("Access code for this app:") || "";
      const res = await fetch(path, { headers: code ? { "x-app-secret": code } : {} });
      const text = await res.text();
      try { setOut(JSON.stringify(JSON.parse(text), null, 2)); } catch { setOut(text); }
    } catch (e) {
      setOut(String((e as Error).message || e));
    } finally {
      setBusy(false);
    }
  }

  async function checkKnown() {
    setBusy(true);
    let code = "";
    try { code = window.localStorage.getItem(KEY) || ""; } catch { /* none */ }
    if (!code) code = window.prompt("Access code for this app:") || "";
    const headers: Record<string, string> = code ? { "x-app-secret": code } : {};
    const lines: string[] = [];
    let idx = 0;
    const worker = async () => {
      while (idx < KNOWN.length) {
        const k = KNOWN[idx++];
        try {
          let item = k.listingId;
          if (!item) {
            const first = await (await fetch(`/api/ebay/inspect-sku?sku=${encodeURIComponent(k.sku)}`, { headers })).json();
            item = first.offers?.[0]?.listingId || "";
          }
          const j = await (await fetch(`/api/ebay/inspect-sku?${item ? `item=${item}` : `sku=${encodeURIComponent(k.sku)}`}`, { headers })).json();
          const o = (j.offers || [])[0] || {};
          const bo = (j.bestOffers || []).map((b: { status?: string; quantity?: string; buyer?: string }) => `${b.status}/${b.quantity}`).join(" ") || "none";
          lines.push(`${k.sku}: stock ${j.inventoryItem?.quantity ?? "?"}, SOLD ${o.soldQuantity ?? "?"}, listing ${o.listingStatus ?? "?"}, offers: ${bo}`);
        } catch (e) {
          lines.push(`${k.sku}: error ${(e as Error).message}`);
        }
        setOut(`Checking… ${lines.length} of ${KNOWN.length}\n` + lines.join("\n"));
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    lines.sort();
    const sold = lines.filter((l) => /SOLD [1-9]/.test(l)).length;
    const acc = lines.filter((l) => /Accepted/.test(l)).length;
    setOut(`${sold} of ${lines.length} have sold at least one unit; ${acc} have an earlier Accepted offer.\n\n` + lines.join("\n"));
    setBusy(false);
  }

  return (
    <main style={{ maxWidth: 800, margin: "0 auto", padding: 20, fontFamily: "system-ui" }}>
      <h1>Diagnostics</h1>
      <p>Read-only checks against your eBay account (must be connected on this device).</p>
      <button disabled={busy} onClick={scanAll} style={{ padding: "10px 16px", marginRight: 12 }}>
        Scan all live listings for “can’t be bought”
      </button>
      <button disabled={busy} onClick={() => run("/api/ebay/sku-summary")} style={{ padding: "10px 16px", marginTop: 12, marginRight: 12 }}>
        Show lowest / highest SKUs the app created
      </button>
      <button disabled={busy} onClick={repairAll} style={{ padding: "10px 16px", marginTop: 12 }}>
        Repair the problem listings found by the last scan
      </button>
      <div style={{ marginTop: 12 }}>
        <button disabled={busy} onClick={checkKnown} style={{ padding: "10px 16px" }}>
          Check the 22 known problem listings (stock, sold, offers)
        </button>
      </div>
      <div style={{ marginTop: 16 }}>
        <input
          value={sku}
          onChange={(e) => setSku(e.target.value)}
          placeholder="SKU or eBay item number"
          style={{ padding: 8, marginRight: 8 }}
        />
        <button disabled={busy || !sku.trim()} onClick={() => run(/^\d{9,}$/.test(sku.trim()) ? `/api/ebay/inspect-sku?item=${sku.trim()}` : `/api/ebay/inspect-sku?sku=${encodeURIComponent(sku.trim())}`)} style={{ padding: "8px 14px" }}>
          Inspect SKU
        </button>{" "}
        <button
          disabled={busy || !sku.trim() || /^\d{9,}$/.test(sku.trim())}
          onClick={async () => {
            setBusy(true);
            let code = "";
            try { code = window.localStorage.getItem(KEY) || ""; } catch { /* none */ }
            if (!code) code = window.prompt("Access code for this app:") || "";
            try {
              const res = await fetch("/api/ebay/repair-stock", { method: "POST", headers: { "Content-Type": "application/json", ...(code ? { "x-app-secret": code } : {}) }, body: JSON.stringify({ sku: sku.trim() }) });
              setOut(JSON.stringify(await res.json(), null, 2));
            } catch (e) { setOut(String((e as Error).message || e)); }
            setBusy(false);
          }}
          style={{ padding: "8px 14px" }}
        >
          Repair this SKU
        </button>
      </div>
      <pre style={{ marginTop: 20, whiteSpace: "pre-wrap", fontSize: 13 }}>{out}</pre>
    </main>
  );
}
