"use client";

import { useState } from "react";

// Diagnostics page: runs the read-only eBay checks using this device's saved
// access code (browser address-bar visits can't send it). Open /diag.
const KEY = "listing-writer:access-code";

export default function Diag() {
  const [out, setOut] = useState("");
  const [busy, setBusy] = useState(false);
  const [sku, setSku] = useState("");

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

  return (
    <main style={{ maxWidth: 800, margin: "0 auto", padding: 20, fontFamily: "system-ui" }}>
      <h1>Diagnostics</h1>
      <p>Read-only checks against your eBay account (must be connected on this device).</p>
      <button disabled={busy} onClick={() => run("/api/ebay/audit-buyable")} style={{ padding: "10px 16px", marginRight: 12 }}>
        Scan all live listings for “can’t be bought”
      </button>
      <div style={{ marginTop: 16 }}>
        <input
          value={sku}
          onChange={(e) => setSku(e.target.value)}
          placeholder="SKU"
          style={{ padding: 8, marginRight: 8 }}
        />
        <button disabled={busy || !sku.trim()} onClick={() => run(`/api/ebay/inspect-sku?sku=${encodeURIComponent(sku.trim())}`)} style={{ padding: "8px 14px" }}>
          Inspect SKU
        </button>
      </div>
      <pre style={{ marginTop: 20, whiteSpace: "pre-wrap", fontSize: 13 }}>{out}</pre>
    </main>
  );
}
