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

  const ago = (ts) => {
    if (!ts) return "never";
    const m = Math.round((Date.now() - new Date(ts).getTime()) / 60000);
    return m < 2 ? "just now" : m < 90 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
  };

  /** Shown in the account header and read by the status strip (data-hub-accounts.js). */
  function publish(state) {
    const badge = $("t212-mode");
    const runs = state.runs || [];
    const daily = runs.some((r) => r.trigger === "cron" && Date.now() - new Date(r.started_at).getTime() < 36 * 3600e3);
    if (badge) {
      badge.textContent = !currentUser() ? "Read-only API" : !state.conn ? "Not connected" : daily ? "Automatic · daily" : "Read-only API · daily schedule not active";
      badge.className = `dh-mode ${state.conn && daily ? "is-auto" : ""}`;
    }
    document.dispatchEvent(new CustomEvent("dh:broker-state", { detail: { signedIn: !!currentUser(), conn: state.conn || null, runs, daily } }));
  }

  function render(state) {
    const root = $("broker-sync-body");
    publish(state);
    if (!currentUser()) { root.innerHTML = `<p class="section-hint">Sign in to see the Trading 212 sync.</p>`; return; }
    if (!state.conn) {
      root.innerHTML = `<p class="section-hint">Not connected yet. Setup is a one-off: deploy the <code>sync-trading212</code> function, set its secrets, then run <code>supabase/migrations/_enable_trading212_sync.sql</code> in the SQL Editor. Details: <code>docs/trading212-sync.md</code>.</p>`;
      return;
    }
    const c = state.conn, last = state.runs[0];
    const ls = c.last_success || {};
    const counts = last?.counts || {};
    const mism = counts.position_mismatches || [];
    const warnings = counts.warnings || [];
    const problem = last && last.status !== "ok";
    const writing = !!c.write_enabled;
    const kinds = [["positions", "Positions"], ["orders", "Orders"], ["dividends", "Dividends"], ["transactions", "Cash movements"], ["summary", "Account summary"]];
    const kv = (k, v) => `<div class="dh-kv"><span>${k}</span><b>${v}</b></div>`;
    root.innerHTML = `
      <div class="dh-status">
        ${kv("Last sync", `${esc(last ? last.status : "none")}${last ? ` <small>(${esc(last.trigger)}) · ${esc(ago(last.started_at))}</small>` : ""}`)}
        ${kv("Mode", writing ? "Writing enabled <small>new trades are added to Transactions; existing ones are never changed</small>" : "Preview <small>reads Trading 212 and lists what it would add; nothing is written</small>")}
        ${kv("Data sources", kinds.map(([k, label]) => `<span class="sync-chip" title="${esc(when(ls[k]))}">${label}: ${esc(ago(ls[k]))}</span>`).join(" "))}
      </div>
      ${last?.error ? `<p class="costs-error">${esc(last.error)}</p>` : ""}
      ${problem && warnings.length ? `<p class="costs-error">${warnings.map(esc).join("; ")}</p>` : ""}
      <div class="dh-actions"><button type="button" class="val-form-submit" id="broker-sync-now">Sync now</button> <span id="broker-sync-msg" class="section-hint"></span></div>
      ${state.events.length ? `<p class="datahub-section-label">Waiting for review</p>
        <div class="t212-review-table-scroll"><table class="t212-review-table"><tr><th>Event</th><th>Status</th><th>Why</th></tr>
        ${state.events.map((e) => `<tr><td>${eventLabel(e)}</td><td>${esc(e.status)}</td><td>${esc(e.reason || (e.status === "pending" ? "would be added when writing is enabled" : ""))}</td></tr>`).join("")}</table></div>` : ""}
      ${mism.length ? `<p class="datahub-section-label">Units: Trading 212 vs your records</p>
        <div class="t212-review-table-scroll"><table class="t212-review-table"><tr><th>ISIN</th><th>Trading 212</th><th>Recorded</th><th>Difference</th></tr>
        ${mism.map((m) => `<tr><td>${esc(m.isin)} ${esc(m.ticker || "")}</td><td>${esc(m.broker)}</td><td>${esc(m.recorded)}</td><td>${esc(m.diff)}</td></tr>`).join("")}</table></div>` : ""}
      <details class="dh-details">
        <summary>Sync details</summary>
        <p class="section-hint">Last run counts: matched ${counts.matched ?? 0}, added ${counts.inserted ?? 0}, waiting ${counts.pending ?? 0}, unmapped ${counts.unmapped ?? 0}, ignored ${counts.ignored ?? 0}.</p>
        ${!mism.length && counts.position_mismatches ? `<p class="section-hint">Units at Trading 212 match your records.</p>` : ""}
        ${!problem && warnings.length ? `<p class="section-hint">Notes: ${warnings.map(esc).join("; ")}</p>` : ""}
        <p class="section-hint">Recent runs: ${state.runs.map((r) => `${esc(r.status)} (${esc(r.trigger)}, ${esc(r.mode)}) ${esc(when(r.started_at))}`).join(" · ") || "none"}</p>
      </details>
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
