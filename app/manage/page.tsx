"use client";

import { useMemo, useState } from "react";

// Bulk manage live app-created listings: filter by SKU group, then change
// prices / quantities for many at once (what Seller Hub's grid won't allow).
const KEY = "listing-writer:access-code";

interface Row {
  sku: string;
  title: string;
  quantity: number | null;
  price: number | null;
  listingId?: string;
  newPrice?: string;
  newQty?: string;
  sel: boolean;
  result?: string;
}

function headers(): Record<string, string> {
  let code = "";
  try { code = window.localStorage.getItem(KEY) || ""; } catch { /* none */ }
  if (!code) code = window.prompt("Access code for this app:") || "";
  return { "Content-Type": "application/json", ...(code ? { "x-app-secret": code } : {}) };
}

export default function Manage() {
  const [startsWith, setStartsWith] = useState("");
  const [contains, setContains] = useState("");
  const [words, setWords] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [priceMode, setPriceMode] = useState<"pct" | "set">("pct");
  const [priceVal, setPriceVal] = useState("");
  const [qtyMode, setQtyMode] = useState<"set" | "add">("add");
  const [qtyVal, setQtyVal] = useState("");

  const selected = rows.filter((r) => r.sel);
  const pending = useMemo(() => rows.filter((r) => r.newPrice !== undefined || r.newQty !== undefined), [rows]);

  async function load() {
    if (!startsWith.trim() && !contains.trim() && !words.trim()) { setMsg("Enter a SKU prefix (like 345-) or some title words."); return; }
    setBusy(true); setMsg("Loading…");
    try {
      const res = await fetch("/api/ebay/manage", {
        method: "POST", headers: headers(),
        body: JSON.stringify({ action: "list", skuStartsWith: startsWith, skuContains: contains, words }),
      });
      const j = await res.json();
      if (!j.success) { setMsg(j.error || "Failed."); return; }
      setRows((j.rows as Row[]).map((r) => ({ ...r, sel: true })));
      setMsg(`${j.rows.length} listings${j.capped ? ` (showing the first ${j.rows.length} of ${j.matched} — narrow the filter)` : ""}.`);
    } catch (e) { setMsg(String((e as Error).message)); } finally { setBusy(false); }
  }

  function applyPrice() {
    const v = parseFloat(priceVal);
    if (!Number.isFinite(v)) return;
    setRows((rs) => rs.map((r) => {
      if (!r.sel || r.price === null) return r;
      const np = priceMode === "pct" ? r.price * (1 + v / 100) : v;
      return { ...r, newPrice: Math.max(0.99, Math.round(np * 100) / 100).toFixed(2) };
    }));
  }
  function applyQty() {
    const v = parseInt(qtyVal, 10);
    if (!Number.isInteger(v)) return;
    setRows((rs) => rs.map((r) => {
      if (!r.sel) return r;
      const nq = qtyMode === "set" ? v : (r.quantity ?? 0) + v;
      return { ...r, newQty: String(Math.max(0, nq)) };
    }));
  }

  async function save() {
    if (!pending.length) return;
    if (pending.some((r) => r.newQty === "0") && !window.confirm("Some quantities are 0 — those listings will go out of stock. Continue?")) return;
    if (!window.confirm(`Save changes to ${pending.length} live listings on eBay?`)) return;
    setBusy(true);
    const h = headers();
    let done = 0;
    for (let i = 0; i < pending.length; i += 15) {
      const chunk = pending.slice(i, i + 15);
      setMsg(`Saving… ${done} of ${pending.length}`);
      try {
        const res = await fetch("/api/ebay/manage", {
          method: "POST", headers: h,
          body: JSON.stringify({
            action: "update",
            updates: chunk.map((r) => ({
              sku: r.sku,
              ...(r.newPrice !== undefined ? { price: parseFloat(r.newPrice) } : {}),
              ...(r.newQty !== undefined ? { quantity: parseInt(r.newQty, 10) } : {}),
            })),
          }),
        });
        const j = await res.json();
        const results: { sku: string; success: boolean; error?: string }[] = j.results || [];
        setRows((rs) => rs.map((r) => {
          const hit = results.find((x) => x.sku === r.sku);
          if (!hit) return r;
          return hit.success
            ? { ...r, price: r.newPrice !== undefined ? parseFloat(r.newPrice) : r.price, quantity: r.newQty !== undefined ? parseInt(r.newQty, 10) : r.quantity, newPrice: undefined, newQty: undefined, result: "✅ saved" }
            : { ...r, result: `⚠️ ${hit.error}` };
        }));
      } catch (e) {
        setMsg(`Stopped: ${(e as Error).message}`);
        setBusy(false);
        return;
      }
      done += chunk.length;
    }
    setMsg(`Done — ${done} processed. Check any ⚠️ rows.`);
    setBusy(false);
  }

  const cell = { padding: "4px 8px", borderBottom: "1px solid #ddd", fontSize: 13 } as const;
  return (
    <main style={{ maxWidth: 1100, margin: "0 auto", padding: 20, fontFamily: "system-ui" }}>
      <h1>Manage live listings</h1>
      <p>Filter a group of listings, change price / quantity for the whole group (or row by row), then save to eBay.</p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <input placeholder="SKU starts with (e.g. 345-)" value={startsWith} onChange={(e) => setStartsWith(e.target.value)} style={{ padding: 8 }} />
        <input placeholder="SKU contains" value={contains} onChange={(e) => setContains(e.target.value)} style={{ padding: 8 }} />
        <input placeholder="Title words" value={words} onChange={(e) => setWords(e.target.value)} style={{ padding: 8 }} />
        <button disabled={busy} onClick={load} style={{ padding: "8px 16px" }}>Load</button>
      </div>
      {rows.length > 0 && (
        <div style={{ margin: "16px 0", padding: 12, background: "#f4f4f4", borderRadius: 8 }}>
          <div><b>{selected.length}</b> selected — apply to selected:</div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8, alignItems: "center" }}>
            Price
            <select value={priceMode} onChange={(e) => setPriceMode(e.target.value as "pct" | "set")}>
              <option value="pct">change by %</option>
              <option value="set">set to $</option>
            </select>
            <input value={priceVal} onChange={(e) => setPriceVal(e.target.value)} placeholder={priceMode === "pct" ? "-10 or 5" : "49.99"} style={{ width: 90, padding: 6 }} />
            <button onClick={applyPrice}>Apply price</button>
            <span style={{ marginLeft: 16 }}>Quantity</span>
            <select value={qtyMode} onChange={(e) => setQtyMode(e.target.value as "set" | "add")}>
              <option value="add">add</option>
              <option value="set">set to</option>
            </select>
            <input value={qtyVal} onChange={(e) => setQtyVal(e.target.value)} placeholder="3" style={{ width: 70, padding: 6 }} />
            <button onClick={applyQty}>Apply quantity</button>
          </div>
          <div style={{ marginTop: 10 }}>
            <button disabled={busy || !pending.length} onClick={save} style={{ padding: "8px 16px", fontWeight: 600 }}>
              Save {pending.length} change{pending.length === 1 ? "" : "s"} to eBay
            </button>
          </div>
        </div>
      )}
      <div style={{ margin: "8px 0" }}>{msg}</div>
      {rows.length > 0 && (
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead>
            <tr>
              <th style={cell}><input type="checkbox" checked={rows.every((r) => r.sel)} onChange={(e) => setRows((rs) => rs.map((r) => ({ ...r, sel: e.target.checked })))} /></th>
              <th style={cell}>SKU</th><th style={cell}>Title</th><th style={cell}>Price</th><th style={cell}>New price</th><th style={cell}>Qty</th><th style={cell}>New qty</th><th style={cell}></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.sku}>
                <td style={cell}><input type="checkbox" checked={r.sel} onChange={(e) => setRows((rs) => rs.map((x) => x.sku === r.sku ? { ...x, sel: e.target.checked } : x))} /></td>
                <td style={cell}>{r.sku}</td>
                <td style={{ ...cell, maxWidth: 380 }}>{r.title}</td>
                <td style={cell}>{r.price === null ? "—" : `$${r.price.toFixed(2)}`}</td>
                <td style={cell}><input value={r.newPrice ?? ""} onChange={(e) => setRows((rs) => rs.map((x) => x.sku === r.sku ? { ...x, newPrice: e.target.value === "" ? undefined : e.target.value } : x))} style={{ width: 80 }} /></td>
                <td style={cell}>{r.quantity ?? "—"}</td>
                <td style={cell}><input value={r.newQty ?? ""} onChange={(e) => setRows((rs) => rs.map((x) => x.sku === r.sku ? { ...x, newQty: e.target.value === "" ? undefined : e.target.value } : x))} style={{ width: 60 }} /></td>
                <td style={cell}>{r.result}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  );
}
