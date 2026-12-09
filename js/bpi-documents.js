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
  let names = {};    // security_id -> name
  const msgs = {};   // group key -> last message (survives re-render)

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
    const secIds = [...new Set(sources.map((x) => x.security_id).filter(Boolean))];
    names = {};
    if (secIds.length) {
      const { data: secs } = await window.db.from("securities").select("id, name").in("id", secIds);
      (secs || []).forEach((x) => { names[x.id] = x.name; });
    }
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

  /** One block per fund (security); documents without a linked security share one block. */
  function groups() {
    const map = new Map();
    for (const r of rows) {
      const key = r.source.security_id || "none";
      if (!map.has(key)) map.set(key, { key, name: names[key] || (key === "none" ? "BPI fund" : "Fund"), rows: [] });
      map.get(key).rows.push(r);
    }
    return [...map.values()];
  }

  function render() {
    const root = $("bpi-documents");
    if (!root) return;
    if (!rows.length) { root.hidden = true; root.innerHTML = ""; return; }
    root.hidden = false;
    root.innerHTML = `<p class="dh-subhead">Documents from BPI</p>` + groups().map((g) => {
      const fresh = g.rows.filter((r) => r.doc && r.doc.status === "new");
      const lastCheck = g.rows.map((r) => r.source.last_checked_at).filter(Boolean).sort().pop();
      const lines = g.rows.map((r) => {
        const st = stateOf(r), pub = publishedFrom(r.doc && r.doc.filename);
        return `<div class="dh-kv">
          <span>${esc(KIND[r.source.kind] || r.source.kind)}${r.source.share_class ? ` <small>${esc(r.source.share_class)}</small>` : ""}</span>
          <b><span class="dh-state is-${st.tone}"><span class="dh-dot"></span>${esc(st.text)}</span>
            ${pub ? `<small> · published ${esc(day(pub))}</small>` : ""}
            ${st.sub ? `<br><small>${esc(st.sub)}</small>` : ""}
            ${r.doc ? ` <button type="button" class="dh-link" data-open-doc="${esc(r.doc.id)}">Open in import</button>` : ""}</b>
        </div>`;
      }).join("");
      return `<div class="dh-fund" data-group="${esc(g.key)}">
        <p class="dh-fund-name">${esc(g.name)}</p>
        ${lines}
        <div class="dh-actions" style="margin-top:var(--sp-3)">
          ${fresh.length ? `<button type="button" class="val-form-submit" data-review="${esc(g.key)}">Review ${fresh.length} new document${fresh.length > 1 ? "s" : ""}</button>` : ""}
          <button type="button" class="val-form-cancel" data-check="${esc(g.key)}">Check for new version</button>
          <span class="section-hint" data-msg="${esc(g.key)}">${esc(msgs[g.key] || `Last checked ${when(lastCheck)}. Nothing is saved until you confirm in the import screen.`)}</span>
        </div>
      </div>`;
    }).join("");
    root.querySelectorAll("[data-review]").forEach((b) => b.addEventListener("click", () => openDocs(groupDocs(b.dataset.review), b.dataset.review)));
    root.querySelectorAll("[data-check]").forEach((b) => b.addEventListener("click", () => checkGroup(b.dataset.check)));
    root.querySelectorAll("[data-open-doc]").forEach((b) => b.addEventListener("click", () => {
      const r = rows.find((x) => x.doc && x.doc.id === b.dataset.openDoc);
      if (r) openDocs([r.doc], null);
    }));
  }

  // A fund's factsheet and portfolio are reviewed together (the import screen pairs them
  // by fund and month), so open every current document of the fund, not only the new ones.
  const groupDocs = (key) => groups().find((g) => g.key === key).rows.filter((r) => r.doc).map((r) => r.doc);
  const say = (key, text) => { msgs[key] = text; const m = document.querySelector(`[data-msg="${key}"]`); if (m) m.textContent = text; };

  /** Give the stored PDFs to the existing import pipeline. */
  async function openDocs(docs, key) {
    if (busy || !docs.length || typeof window.handleFiles !== "function") return;
    busy = true;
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
      if (key) msgs[key] = "Opened in the import screen below - check it and press Load to Database.";
      const pl = $("processing-list"); if (pl) pl.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (err) {
      if (key) msgs[key] = `Couldn't open the document: ${err.message || err}`;
    } finally {
      busy = false;
      await refresh();
    }
  }

  /** Per-fund check: nothing newer -> says so and does nothing; newer -> opens it ready to load. */
  async function checkGroup(key) {
    if (busy) return;
    const g = groups().find((x) => x.key === key);
    if (!g) return;
    busy = true;
    const btn = document.querySelector(`[data-check="${key}"]`);
    if (btn) btn.disabled = true;
    say(key, "Checking BPI…");
    let found = false;
    try {
      const { data, error } = await window.db.functions.invoke("fetch-bpi-documents", { body: { source_ids: g.rows.map((r) => r.source.id) } });
      if (error) {
        let detail = error.message;
        try { const j = await error.context.json(); detail = j.error || detail; } catch (_) { /* keep message */ }
        throw new Error(detail);
      }
      if (data.failed) msgs[key] = `Check failed for ${data.failed} of ${data.checked} document(s) - see the details above.`;
      else if (data.new) { found = true; msgs[key] = `New version found (${data.new} document${data.new > 1 ? "s" : ""}).`; }
      else {
        const pubs = g.rows.map((r) => publishedFrom(r.doc && r.doc.filename)).filter(Boolean).sort();
        msgs[key] = `Already the latest version${pubs.length ? ` (published ${day(pubs[pubs.length - 1])})` : ""}. Nothing changed.`;
      }
    } catch (err) {
      msgs[key] = `Check failed: ${err.message || err}`;
    } finally {
      busy = false;
    }
    await refresh();
    if (found) await openDocs(groupDocs(key), key);
  }

  async function refresh() {
    const root = $("bpi-documents");
    if (!root) return;
    if (!window.db || !window.currentUser || !window.currentUser()) { rows = []; render(); return; }
    try {
      rows = await load();
      render();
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
