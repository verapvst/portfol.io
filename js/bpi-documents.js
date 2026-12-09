/* ============================================================
   bpi-documents.js - the BPI section's "Documents" block.
   Shows the public BPI PDFs the server downloads for you (monthly factsheet
   and detailed portfolio of each fund you hold; see supabase/functions/
   fetch-bpi-documents) and hands a new one to the EXISTING import screen,
   where you review it before anything is saved. This file never parses a PDF
   and never writes to your holdings or valuations: it only reads the two
   document tables, marks a document "reviewed" once opened, and can ask the
   function to check for new versions ("Check now").
   ============================================================ */

const BpiDocuments = (() => {
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const $ = (id) => document.getElementById(id);
  const KIND = { ficha_mensal: "Monthly factsheet", carteira_detalhada: "Detailed portfolio" };
  let rows = [];     // [{ source, doc }] doc = newest non-superseded or null
  let busy = false;

  /** PostgREST returns bytea as "\x<hex>". */
  function hexToBytes(s) {
    const h = String(s || "").replace(/^\\x/, "");
    const out = new Uint8Array(Math.floor(h.length / 2));
    for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
    return out;
  }

  /** BPI's file names start with the publication day: 20261013-FM-....pdf */
  function publishedFrom(filename) {
    const m = /^(\d{4})(\d{2})(\d{2})-/.exec(filename || "");
    return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
  }

  const day = (d) => new Date(`${d}T00:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  const when = (ts) => (ts ? new Date(ts).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "never");

  async function load() {
    const { data: sources, error } = await window.db.from("document_sources").select("*").eq("active", true).order("created_at");
    if (error) throw error;
    if (!sources.length) return [];
    const { data: docs, error: e2 } = await window.db.from("fetched_documents")
      .select("id, source_id, sha256, byte_size, filename, status, fetched_at, reviewed_at")
      .in("source_id", sources.map((s) => s.id)).neq("status", "superseded").order("fetched_at", { ascending: false });
    if (e2) throw e2;
    return sources.map((s) => ({ source: s, doc: docs.find((d) => d.source_id === s.id) || null }));
  }

  function stateOf({ source, doc }) {
    if (source.last_status === "failed") return { tone: "warn", text: "Download failed", sub: source.last_error || "" };
    if (!doc) return { tone: "idle", text: "Not downloaded yet", sub: "" };
    if (doc.status === "new") return { tone: "ok", text: "New - to review", sub: "" };
    return { tone: "ok", text: "Reviewed", sub: "" };
  }

  function render() {
    const root = $("bpi-documents");
    if (!root) return;
    if (!rows.length) { root.hidden = true; root.innerHTML = ""; return; }
    root.hidden = false;
    const fresh = rows.filter((r) => r.doc && r.doc.status === "new");
    const lines = rows.map((r) => {
      const st = stateOf(r), pub = publishedFrom(r.doc && r.doc.filename);
      return `<div class="dh-kv">
        <span>${esc(KIND[r.source.kind] || r.source.kind)}${r.source.share_class ? ` <small>${esc(r.source.share_class)}</small>` : ""}</span>
        <b><span class="dh-state is-${st.tone === "warn" ? "warn" : st.tone === "ok" ? "ok" : "idle"}"><span class="dh-dot"></span>${esc(st.text)}</span>
          ${pub ? `<small> · published ${esc(day(pub))}</small>` : ""}
          ${st.sub ? `<br><small>${esc(st.sub)}</small>` : ""}
          ${r.doc ? ` <button type="button" class="dh-link" data-open-doc="${esc(r.doc.id)}">Open in import</button>` : ""}</b>
      </div>`;
    }).join("");
    const lastCheck = rows.map((r) => r.source.last_checked_at).filter(Boolean).sort().pop();
    root.innerHTML = `
      <p class="dh-subhead">Documents from BPI</p>
      ${lines}
      <div class="dh-actions" style="margin-top:var(--sp-3)">
        ${fresh.length ? `<button type="button" class="val-form-submit" id="bpi-docs-review">Review ${fresh.length} new document${fresh.length > 1 ? "s" : ""}</button>` : ""}
        <button type="button" class="val-form-cancel" id="bpi-docs-check">Check for new versions</button>
        <span class="section-hint" id="bpi-docs-msg">Last checked ${esc(when(lastCheck))}. Nothing is saved until you confirm in the import screen.</span>
      </div>`;
    const rev = $("bpi-docs-review");
    if (rev) // A fund's factsheet and portfolio are reviewed together (the import screen pairs them
    // by fund and month), so open every current document, not only the new ones.
    rev.addEventListener("click", () => openDocs(rows.filter((r) => r.doc).map((r) => r.doc)));
    $("bpi-docs-check").addEventListener("click", checkNow);
    root.querySelectorAll("[data-open-doc]").forEach((b) => b.addEventListener("click", () => {
      const r = rows.find((x) => x.doc && x.doc.id === b.dataset.openDoc);
      if (r) openDocs([r.doc]);
    }));
  }

  /** Download each stored PDF and give it to the existing import pipeline. */
  async function openDocs(docs) {
    if (busy || !docs.length || typeof window.handleFiles !== "function") return;
    busy = true;
    const msg = $("bpi-docs-msg");
    try {
      const files = [];
      for (const d of docs) {
        const { data, error } = await window.db.from("fetched_documents").select("content").eq("id", d.id).single();
        if (error) throw error;
        if (!data.content) throw new Error("this version's file is no longer stored");
        files.push(new File([hexToBytes(data.content)], d.filename || "bpi-document.pdf", { type: "application/pdf" }));
      }
      const rd = $("research-details"); if (rd) rd.open = true;
      await window.handleFiles(files);
      const ids = docs.filter((d) => d.status === "new").map((d) => d.id);
      if (ids.length) {
        await window.db.from("fetched_documents").update({ status: "reviewed", reviewed_at: new Date().toISOString() }).in("id", ids);
      }
      const dz = $("processing-list"); if (dz) dz.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (err) {
      if (msg) msg.textContent = `Couldn't open the document: ${err.message || err}`;
    } finally {
      busy = false;
      refresh(msg && msg.textContent.startsWith("Couldn't") ? msg.textContent : null);
    }
  }

  async function checkNow() {
    if (busy) return;
    busy = true;
    const btn = $("bpi-docs-check"), msg = $("bpi-docs-msg");
    btn.disabled = true; msg.textContent = "Checking BPI…";
    let text;
    try {
      const { data, error } = await window.db.functions.invoke("fetch-bpi-documents", { body: {} });
      if (error) {
        let detail = error.message;
        try { const j = await error.context.json(); detail = j.error || detail; } catch (_) { /* keep message */ }
        throw new Error(detail);
      }
      text = data.failed ? `${data.failed} of ${data.checked} downloads failed (details above).`
        : data.new ? `${data.new} new document${data.new > 1 ? "s" : ""} found.` : "Up to date - BPI has nothing newer.";
    } catch (err) {
      text = `Check failed: ${err.message || err}`;
    } finally {
      busy = false;
      refresh(text);
    }
  }

  async function refresh(keepMsg) {
    const root = $("bpi-documents");
    if (!root) return;
    if (!window.db || !window.currentUser || !window.currentUser()) { rows = []; render(); return; }
    try {
      rows = await load();
      render();
      if (keepMsg && $("bpi-docs-msg")) $("bpi-docs-msg").textContent = keepMsg;
    } catch (err) {
      // Tables not created yet (migration 0047 not run): stay out of the way.
      rows = []; render();
      if (!/document_sources|relation|schema cache/i.test(String(err.message || err))) {
        root.hidden = false;
        root.innerHTML = `<p class="costs-error">Couldn't load BPI documents: ${esc(err.message || err)}</p>`;
      }
    }
  }

  return { refresh, hexToBytes, publishedFrom };
})();

window.BpiDocuments = BpiDocuments;
