"use client";

import { useState } from "react";

const KEY = "listing-writer:access-code";
type M = { sku: string; title: string; listingId?: string; categoryId: string; size: string | null; kind: "Boys" | "Girls"; type: string | null };

function hdrs(): Record<string, string> {
  let code = "";
  try { code = window.localStorage.getItem(KEY) || ""; } catch { /* none */ }
  if (!code) code = window.prompt("Access code for this app:") || "";
  return code ? { "x-app-secret": code, "Content-Type": "application/json" } : { "Content-Type": "application/json" };
}

export default function KidsCat() {
  const [rows, setRows] = useState<M[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [status, setStatus] = useState("");
  const [log, setLog] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  async function scan() {
    setBusy(true); setRows([]); setPicked(new Set()); setLog([]);
    const headers = hdrs();
    const all: M[] = [];
    let offset = 0, total = 1;
    try {
      while (offset < total) {
        setStatus(`Scanning… ${Math.min(offset, total)} of ${total || "?"}, ${all.length} found`);
        const res = await fetch(`/api/ebay/kids-category?offset=${offset}`, { headers });
        const j = await res.json();
        if (!j.success) { setStatus(JSON.stringify(j)); setBusy(false); return; }
        total = j.total;
        all.push(...j.entries);
        setRows([...all]);
        offset += 60;
      }
      setStatus(`Found ${all.length} boys'/girls' listings filed in adult categories.`);
    } catch (e) { setStatus(String((e as Error).message || e)); }
    finally { setBusy(false); }
  }

  async function move() {
    const todo = rows.filter((r) => picked.has(r.sku) && r.type);
    if (!todo.length) return;
    if (!window.confirm(`Move ${todo.length} listing(s) into kids categories? Each is republished.`)) return;
    setBusy(true);
    const headers = hdrs();
    const msgs: string[] = [];
    const done = new Set<string>();
    try {
      for (let i = 0; i < todo.length; i += 3) {
        setStatus(`Moving… ${i} of ${todo.length}`);
        const res = await fetch("/api/ebay/kids-category", { method: "POST", headers, body: JSON.stringify({ moves: todo.slice(i, i + 3).map((r) => ({ sku: r.sku, kind: r.kind, type: r.type })) }) });
        const j = await res.json();
        if (!j.success) { msgs.push(j.error || "request failed"); break; }
        for (const r of j.results) {
          if (r.success) done.add(r.sku); else msgs.push(`${r.sku}: ${r.error}`);
        }
        setLog([...msgs]);
      }
    } catch (e) { msgs.push(String((e as Error).message || e)); }
    setRows((p) => p.filter((r) => !done.has(r.sku)));
    setPicked(new Set());
    setLog(msgs);
    setStatus(`Moved ${done.size} of ${todo.length}.`);
    setBusy(false);
  }

  const toggle = (sku: string) => setPicked((p) => { const n = new Set(p); n.has(sku) ? n.delete(sku) : n.add(sku); return n; });
  return (
    <main style={{ maxWidth: 1000, margin: "0 auto", padding: 16 }}>
      <h1>Boys&apos; &amp; girls&apos; listings in the wrong category</h1>
      <p>Finds live listings whose title says boys / girls / youth / kids but that sit in a men&apos;s or women&apos;s category, and moves them into the matching kids category (size list included). Scan first; nothing changes until you pick and press Move. Try one first.</p>
      <p>
        <button onClick={scan} disabled={busy}>{busy ? "Working…" : "Scan listings"}</button>{" "}
        {rows.length > 0 && (
          <>
            <button onClick={() => setPicked(new Set(rows.filter((r) => r.type).map((r) => r.sku)))} disabled={busy}>Select all</button>{" "}
            <button onClick={() => setPicked(new Set())} disabled={busy}>Clear</button>{" "}
            <button onClick={move} disabled={busy || !picked.size}>Move selected ({picked.size})</button>
          </>
        )}
      </p>
      <p>{status}</p>
      {log.length > 0 && <pre style={{ whiteSpace: "pre-wrap", fontSize: 12 }}>{log.join("\n")}</pre>}
      <div style={{ fontSize: 13 }}>
        {rows.map((r) => (
          <label key={r.sku} style={{ display: "block", padding: "2px 0" }}>
            <input type="checkbox" disabled={!r.type} checked={picked.has(r.sku)} onChange={() => toggle(r.sku)} />{" "}
            <strong>{r.sku}</strong> — {r.kind} {r.type ?? "(type unclear: needs a manual look)"} — size {r.size ?? "none"} — {r.title || "(no title)"}
            {r.listingId && <> · <a href={`https://www.ebay.com/itm/${r.listingId}`} target="_blank" rel="noreferrer">view</a></>}
          </label>
        ))}
      </div>
    </main>
  );
}
