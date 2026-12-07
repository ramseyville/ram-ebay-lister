"use client";

import { useState } from "react";

const KEY = "listing-writer:access-code";
type Row = {
  sku: string; title: string; listingId?: string; myPrice: number; query: string;
  compCount: number; compMedian: number | null; compLow: number | null; ratio: number | null;
  lowUrl?: string; lowTitle?: string;
};

export default function PriceCheck() {
  const [rows, setRows] = useState<Row[]>([]);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [min, setMin] = useState("160");

  async function run() {
    setBusy(true);
    setRows([]);
    let code = "";
    try { code = window.localStorage.getItem(KEY) || ""; } catch { /* none */ }
    if (!code) code = window.prompt("Access code for this app:") || "";
    const headers: Record<string, string> = code ? { "x-app-secret": code } : {};
    const all: Row[] = [];
    let offset = 0, total = 1;
    try {
      while (offset < total) {
        setStatus(`Checking… ${Math.min(offset, total)} of ${total || "?"} inventory items, ${all.length} listings priced $${min}+ compared`);
        const res = await fetch(`/api/ebay/price-check?offset=${offset}&limit=40&min=${encodeURIComponent(min)}`, { headers });
        const j = await res.json();
        if (!j.success) { setStatus(JSON.stringify(j)); break; }
        total = j.total;
        all.push(...j.entries);
        setRows([...all]);
        offset += 40;
      }
      if (offset >= total) setStatus(`Done. ${all.length} listings at $${min}+ compared.`);
    } catch (e) {
      setStatus(String((e as Error).message || e));
    } finally { setBusy(false); }
  }

  const high = rows.filter((r) => r.ratio !== null && r.compCount >= 3 && r.ratio >= 1.25).sort((a, b) => (b.ratio! - a.ratio!));
  const low = rows.filter((r) => r.ratio !== null && r.compCount >= 3 && r.ratio <= 0.75).sort((a, b) => a.ratio! - b.ratio!);
  const nocomp = rows.filter((r) => r.compCount < 3);
  const csv = () => {
    const lines = ["SKU,Title,My price,Comps,Median,Lowest,Ratio"].concat(
      rows.map((r) => [r.sku, `"${r.title.replace(/"/g, "'")}"`, r.myPrice, r.compCount, r.compMedian ?? "", r.compLow ?? "", r.ratio ?? ""].join(","))
    );
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
    a.download = "price-check.csv"; a.click();
  };
  const table = (list: Row[]) => (
    <table style={{ borderCollapse: "collapse", width: "100%", fontSize: 13 }}>
      <thead><tr style={{ textAlign: "left" }}><th>SKU</th><th>Title</th><th>Mine</th><th>Median</th><th>Lowest</th><th>Comps</th><th>×</th></tr></thead>
      <tbody>{list.map((r) => (
        <tr key={r.sku} style={{ borderTop: "1px solid #ddd" }}>
          <td>{r.sku}</td><td>{r.title}</td><td>${r.myPrice}</td>
          <td>{r.compMedian !== null ? `$${r.compMedian}` : "–"}</td>
          <td>{r.compLow !== null ? (r.lowUrl ? <a href={r.lowUrl} target="_blank" rel="noreferrer">${r.compLow}</a> : `$${r.compLow}`) : "–"}</td>
          <td>{r.compCount}</td><td>{r.ratio ?? "–"}</td>
        </tr>))}</tbody>
    </table>
  );

  return (
    <main style={{ maxWidth: 1000, margin: "0 auto", padding: 16 }}>
      <h1>Price check</h1>
      <p>Compares your live listings at or above this price with other sellers&apos; active Buy It Now listings of the same product (any size, same condition type). Read-only; changes nothing.</p>
      <p>
        Minimum price $ <input value={min} onChange={(e) => setMin(e.target.value)} style={{ width: 70 }} />{" "}
        <button onClick={run} disabled={busy}>{busy ? "Running…" : "Run price check"}</button>{" "}
        {rows.length > 0 && <button onClick={csv}>Download CSV</button>}
      </p>
      <p>{status}</p>
      <h2>Priced well above others ({high.length})</h2>
      {table(high)}
      <h2>Priced well below others ({low.length})</h2>
      {table(low)}
      <h2>Not enough comparable listings ({nocomp.length})</h2>
      {table(nocomp)}
    </main>
  );
}
