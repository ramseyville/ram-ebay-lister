"use client";

import { useState } from "react";

const KEY = "listing-writer:access-code";
type Cand = { sku: string; title: string; listingId?: string; myPrice: number; isNew: boolean; daysListed: number | null };
type Row = Cand & {
  query: string; compCount: number; compMedian: number | null; compLow: number | null; ratio: number | null;
  lowUrl?: string; lowTitle?: string; debug?: string;
};

function hdrs(): Record<string, string> {
  let code = "";
  try { code = window.localStorage.getItem(KEY) || ""; } catch { /* none */ }
  if (!code) code = window.prompt("Access code for this app:") || "";
  return code ? { "x-app-secret": code } : {};
}

export default function PriceCheck() {
  const [min, setMin] = useState("160");
  const [max, setMax] = useState("");
  const [days, setDays] = useState("0");
  const [skuStarts, setSkuStarts] = useState("");
  const [words, setWords] = useState("");
  const [cands, setCands] = useState<Cand[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [rows, setRows] = useState<Row[]>([]);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);

  async function find() {
    setBusy(true); setCands([]); setPicked(new Set()); setRows([]);
    const headers = hdrs();
    const all: Cand[] = [];
    const minDays = parseInt(days, 10) || 0;
    const tot: Record<string, number> = {};
    let dateNote = "";
    let offset = 0, total = 1;
    try {
      while (offset < total) {
        setStatus(`Finding listings… ${Math.min(offset, total)} of ${total || "?"} inventory items scanned, ${all.length} match`);
        const res = await fetch(`/api/ebay/price-check?offset=${offset}&limit=40&min=${encodeURIComponent(min || "0")}&max=${encodeURIComponent(max)}`, { headers });
        const j = await res.json();
        if (!j.success) { setStatus(JSON.stringify(j)); setBusy(false); return; }
        total = j.total;
        if (j.dateNote && !dateNote) dateNote = j.dateNote;
        for (const [k, v] of Object.entries(j.stats || {})) tot[k] = (tot[k] || 0) + (v as number);
        const sw = skuStarts.trim().toLowerCase();
        const kw = words.toLowerCase().split(/\s+/).filter(Boolean);
        for (const c of j.entries as Cand[]) {
          if (sw && !c.sku.toLowerCase().startsWith(sw)) continue;
          if (kw.length && !kw.every((w) => c.title.toLowerCase().includes(w))) continue;
          if (minDays && c.daysListed !== null && c.daysListed < minDays) continue;
          all.push(c);
        }
        setCands([...all]);
        offset += 40;
      }
      setStatus(
        `Found ${all.length} live listings. Tick the ones to check, then press "Check selected". ` +
        `[Scanned ${tot.scanned || 0}: not live ${tot.notLive || 0}, under min price ${tot.belowMin || 0}, over max ${tot.aboveMax || 0}, ` +
        `price match ${tot.kept || 0}, start date unknown ${tot.noStartDate || 0}, eBay lookup errors ${tot.offerError || 0}]` + (dateNote ? ` Start-date lookup problem: ${dateNote}` : "")
      );
    } catch (e) { setStatus(String((e as Error).message || e)); }
    finally { setBusy(false); }
  }

  async function check() {
    const picks = cands.filter((c) => picked.has(c.sku));
    if (!picks.length) return;
    setBusy(true);
    const headers = { ...hdrs(), "Content-Type": "application/json" };
    const out: Row[] = [];
    try {
      for (let i = 0; i < picks.length; i += 20) {
        setStatus(`Comparing… ${i} of ${picks.length}`);
        const res = await fetch("/api/ebay/price-check", { method: "POST", headers, body: JSON.stringify({ picks: picks.slice(i, i + 20) }) });
        const j = await res.json();
        if (!j.success) { setStatus(JSON.stringify(j)); break; }
        out.push(...j.entries);
        setRows([...out]);
      }
      setStatus(`Done. ${out.length} compared.`);
    } catch (e) { setStatus(String((e as Error).message || e)); }
    finally { setBusy(false); }
  }

  const toggle = (sku: string) => setPicked((p) => { const n = new Set(p); n.has(sku) ? n.delete(sku) : n.add(sku); return n; });
  const high = rows.filter((r) => r.ratio !== null && r.compCount >= 3 && r.ratio >= 1.25).sort((a, b) => b.ratio! - a.ratio!);
  const low = rows.filter((r) => r.ratio !== null && r.compCount >= 3 && r.ratio <= 0.75).sort((a, b) => a.ratio! - b.ratio!);
  const inline = rows.filter((r) => r.ratio !== null && r.compCount >= 3 && r.ratio > 0.75 && r.ratio < 1.25);
  const nocomp = rows.filter((r) => r.compCount < 3);
  const csv = () => {
    const lines = ["SKU,Title,My price,Days listed,Comps,Median,Lowest,Ratio"].concat(
      rows.map((r) => [r.sku, `"${r.title.replace(/"/g, "'")}"`, r.myPrice, r.daysListed ?? "", r.compCount, r.compMedian ?? "", r.compLow ?? "", r.ratio ?? ""].join(","))
    );
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
    a.download = "price-check.csv"; a.click();
  };
  const table = (list: Row[]) => (
    <table style={{ borderCollapse: "collapse", width: "100%", fontSize: 13 }}>
      <thead><tr style={{ textAlign: "left" }}><th>SKU</th><th>Title</th><th>Mine</th><th>Days</th><th>Median</th><th>Lowest</th><th>Comps</th><th>×</th><th>Search</th></tr></thead>
      <tbody>{list.map((r) => (
        <tr key={r.sku} style={{ borderTop: "1px solid #ddd" }}>
          <td>{r.sku}</td><td>{r.title}</td><td>${r.myPrice}</td><td>{r.daysListed ?? "–"}</td>
          <td>{r.compMedian !== null ? `$${r.compMedian}` : "–"}</td>
          <td>{r.compLow !== null ? (r.lowUrl ? <a href={r.lowUrl} target="_blank" rel="noreferrer">${r.compLow}</a> : `$${r.compLow}`) : "–"}</td>
          <td>{r.compCount}</td><td>{r.ratio ?? "–"}</td><td style={{ fontSize: 11, color: "#666" }}>{r.debug}</td>
        </tr>))}</tbody>
    </table>
  );

  return (
    <main style={{ maxWidth: 1000, margin: "0 auto", padding: 16 }}>
      <h1>Price check</h1>
      <p>Step 1: choose which live listings to look at. Step 2: tick the ones to compare with other sellers&apos; active Buy It Now listings (same product, any size, same condition type). Read-only; changes nothing on eBay.</p>
      <p>
        Price from $ <input value={min} onChange={(e) => setMin(e.target.value)} style={{ width: 70 }} />{" "}
        to $ <input value={max} placeholder="no limit" onChange={(e) => setMax(e.target.value)} style={{ width: 80 }} />{" "}
        Listed at least <input value={days} onChange={(e) => setDays(e.target.value)} style={{ width: 55 }} /> days{" "}
        SKU starts with <input value={skuStarts} placeholder="any" onChange={(e) => setSkuStarts(e.target.value)} style={{ width: 80 }} />{" "}
        Title contains <input value={words} placeholder="e.g. peter millar" onChange={(e) => setWords(e.target.value)} style={{ width: 150 }} />{" "}
        <button onClick={find} disabled={busy}>{busy ? "Working…" : "Find listings"}</button>
      </p>
      <p>{status}</p>
      {cands.length > 0 && (
        <>
          <p>
            <button onClick={() => setPicked(new Set(cands.map((c) => c.sku)))} disabled={busy}>Select all ({cands.length})</button>{" "}
            <button onClick={() => setPicked(new Set())} disabled={busy}>Clear</button>{" "}
            <button onClick={check} disabled={busy || !picked.size}>Check selected ({picked.size})</button>{" "}
            {rows.length > 0 && <button onClick={csv}>Download CSV</button>}
          </p>
          <div style={{ maxHeight: 320, overflow: "auto", border: "1px solid #ddd", fontSize: 13 }}>
            {cands.map((c) => (
              <label key={c.sku} style={{ display: "block", padding: "2px 6px" }}>
                <input type="checkbox" checked={picked.has(c.sku)} onChange={() => toggle(c.sku)} /> {c.sku} — ${c.myPrice} — {c.daysListed ?? "?"} days — {c.title}
              </label>
            ))}
          </div>
        </>
      )}
      {rows.length > 0 && (
        <>
          <h2>Priced well above others ({high.length})</h2>{table(high)}
          <h2>Priced well below others ({low.length})</h2>{table(low)}
          <h2>In line with others ({inline.length})</h2>{table(inline)}
          <h2>Not enough comparable listings ({nocomp.length})</h2>{table(nocomp)}
        </>
      )}
    </main>
  );
}
