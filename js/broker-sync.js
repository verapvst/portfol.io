/* ============================================================
   broker-sync.js - Data Hub card for the Trading 212 read-only sync.
   Shows: connection mode (preview / writing), last successful sync per data
   kind, the last runs, events waiting for review (pending / unmapped), and the
   positions cross-check (units at Trading 212 vs units you recorded).
   "Sync now" calls the sync-trading212 edge function with your own session;
   credentials never reach the browser (they live in the function's secrets).
   Private: nothing renders unless signed in.
   ============================================================ */

const BrokerSync = (() => {
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const when = (ts) => (ts ? new Date(ts).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "never");
  let busy = false;

  async function load() {
    const db = window.db;
    const conn = await db.from("broker_connections").select("*").eq("broker", "trading212").maybeSingle();
    if (conn.error) throw conn.error;
    if (!conn.data) return { conn: null };
    const [runs, events] = await Promise.all([
      db.from("broker_sync_runs").select("*").eq("connection_id", conn.data.id).order("started_at", { ascending: false }).limit(5),
      db.from("broker_events").select("kind, external_id, occurred_at, status, reason, payload").eq("connection_id", conn.data.id).in("status", ["pending", "unmapped"]).order("occurred_at", { ascending: false }).limit(25),
    ]);
    return { conn: conn.data, runs: runs.data || [], events: events.data || [] };
  }

  function eventLabel(e) {
    const p = e.payload || {};
    const name = p.order?.instrument?.name || p.instrument?.name || p.type || e.kind;
    const day = (e.occurred_at || "").slice(0, 10);
    return `${esc(day)} · ${esc(e.kind)} · ${esc(name)}`;
  }

  function render(state) {
    const root = $("broker-sync-body");
    if (!currentUser()) { root.innerHTML = `<p class="section-hint">Sign in to see the Trading 212 sync.</p>`; return; }
    if (!state.conn) {
      root.innerHTML = `<p class="section-hint">Not connected yet. Setup is a one-off: deploy the <code>sync-trading212</code> function, set its secrets, then run <code>supabase/migrations/_enable_trading212_sync.sql</code>. See <code>docs/trading212-sync.md</code>.</p>`;
      return;
    }
    const c = state.conn, last = state.runs[0];
    const mode = c.write_enabled
      ? `<b>Writing enabled</b> - new Trading 212 trades are added to Transactions automatically; existing ones are never changed.`
      : `<b>Preview mode</b> - the sync reads Trading 212 and lists what it would add; <b>nothing is written</b> to your Transactions.`;
    const ls = c.last_success || {};
    const succ = ["orders", "dividends", "transactions", "positions", "summary"].map((k) => `<span class="sync-chip">${k}: ${esc(when(ls[k]))}</span>`).join(" ");
    const counts = last?.counts || {};
    const mism = counts.position_mismatches || [];
    root.innerHTML = `
      <p class="section-hint">${mode}</p>
      <p class="section-hint">Last run: <b>${esc(last ? `${last.status} (${last.trigger}, ${last.mode})` : "none")}</b> · ${esc(when(last?.started_at))}${last?.error ? ` · <span class="costs-error">${esc(last.error)}</span>` : ""}</p>
      <p class="section-hint">Last successful read - ${succ}</p>
      ${counts.warnings && counts.warnings.length ? `<p class="section-hint">Notes: ${counts.warnings.map(esc).join("; ")}</p>` : ""}
      <p class="section-hint">Last run counts: matched ${counts.matched ?? 0}, added ${counts.inserted ?? 0}, waiting ${counts.pending ?? 0}, unmapped ${counts.unmapped ?? 0}, ignored ${counts.ignored ?? 0}.</p>
      <div style="margin:8px 0"><button type="button" class="val-form-submit" id="broker-sync-now">Sync now</button> <span id="broker-sync-msg" class="section-hint"></span></div>
      ${state.events.length ? `<p class="datahub-section-label">Waiting for review</p>
        <div class="t212-review-table-scroll"><table class="t212-review-table"><tr><th>Event</th><th>Status</th><th>Why</th></tr>
        ${state.events.map((e) => `<tr><td>${eventLabel(e)}</td><td>${esc(e.status)}</td><td>${esc(e.reason || (e.status === "pending" ? "would be added when writing is enabled" : ""))}</td></tr>`).join("")}</table></div>` : ""}
      ${mism.length ? `<p class="datahub-section-label">Units: Trading 212 vs your records</p>
        <div class="t212-review-table-scroll"><table class="t212-review-table"><tr><th>ISIN</th><th>Trading 212</th><th>Recorded</th><th>Difference</th></tr>
        ${mism.map((m) => `<tr><td>${esc(m.isin)} ${esc(m.ticker || "")}</td><td>${esc(m.broker)}</td><td>${esc(m.recorded)}</td><td>${esc(m.diff)}</td></tr>`).join("")}</table></div>`
        : (counts.position_mismatches ? `<p class="section-hint">Units at Trading 212 match your records.</p>` : "")}
    `;
    $("broker-sync-now").addEventListener("click", syncNow);
  }

  async function syncNow() {
    if (busy) return;
    busy = true;
    const btn = $("broker-sync-now"), msg = $("broker-sync-msg");
    btn.disabled = true; msg.textContent = "Syncing - this takes about 30 seconds (Trading 212 rate limits)…";
    try {
      const { data, error } = await window.db.functions.invoke("sync-trading212", { body: {} });
      if (error) {
        let detail = error.message;
        try { const j = await error.context.json(); detail = j.error || detail; } catch (_) { /* keep message */ }
        throw new Error(detail);
      }
      msg.textContent = `Done: ${data.status}.`;
    } catch (err) {
      msg.textContent = `Sync failed: ${err.message || err}`;
    } finally {
      busy = false;
      refresh(msg.textContent);
    }
  }

  async function refresh(keepMsg) {
    const root = $("broker-sync-body");
    if (!root) return;
    if (!currentUser()) { render({}); return; }
    try {
      render(await load());
      if (keepMsg && $("broker-sync-msg")) $("broker-sync-msg").textContent = keepMsg;
    } catch (err) {
      root.innerHTML = `<p class="costs-error">Couldn't load the sync status: ${esc(err.message || err)}</p>`;
    }
  }

  return { refresh };
})();

window.BrokerSync = BrokerSync;
