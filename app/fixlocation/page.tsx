"use client";

import { useState } from "react";

const KEY = "listing-writer:access-code";

export default function FixLocation() {
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [fails, setFails] = useState<string[]>([]);

  async function run(testOnly: boolean) {
    if (!testOnly && !window.confirm("Point ALL live listings at Argyle, TX 76226 and republish them? This takes a while (about a half hour). Keep this page open.")) return;
    let code = "";
    try { code = window.localStorage.getItem(KEY) || ""; } catch { /* none */ }
    if (!code) code = window.prompt("Access code for this app:") || "";
    const headers: Record<string, string> = { "Content-Type": "application/json", ...(code ? { "x-app-secret": code } : {}) };
    setBusy(true); setFails([]);
    let offset = 0, total = 1, moved = 0, already = 0;
    const bad: string[] = [];
    try {
      while (offset < total) {
        setStatus(`Working… ${Math.min(offset, total)} of ${total || "?"} inventory items — ${moved} moved, ${already} already correct`);
        const res = await fetch("/api/ebay/fix-location", { method: "POST", headers, body: JSON.stringify({ offset, limit: testOnly ? 3 : 20 }) });
        const j = await res.json();
        if (!j.success) { setStatus(JSON.stringify(j)); break; }
        total = j.total; moved += j.moved; already += j.already;
        for (const f of j.failed || []) bad.push(`${f.sku}: ${f.error}`);
        setFails([...bad]);
        offset += testOnly ? 3 : 20;
        if (testOnly && moved >= 1) { total = 0; }
      }
      setStatus(testOnly ? `Test done: ${moved} moved. Check one listing on eBay (item location should read Argyle, TX 76226), then run all.` : `Done. ${moved} moved, ${already} already correct, ${bad.length} problems.`);
    } catch (e) { setStatus(String((e as Error).message || e)); }
    finally { setBusy(false); }
  }

  return (
    <main style={{ maxWidth: 800, margin: "0 auto", padding: 16 }}>
      <h1>Fix ship-from ZIP</h1>
      <p>Points your live listings at an Argyle, TX 76226 ship-from location (creates it if needed) and republishes each one. New listings from the app already use it. Do the test first.</p>
      <p>
        <button onClick={() => run(true)} disabled={busy}>1. Test on the first few listings</button>{" "}
        <button onClick={() => run(false)} disabled={busy}>2. Fix all live listings</button>
      </p>
      <p>{status}</p>
      {fails.length > 0 && <pre style={{ whiteSpace: "pre-wrap", fontSize: 12 }}>{fails.slice(0, 20).join("\n")}</pre>}
    </main>
  );
}
