// Portfol.io - sync-trading212
//
// STRICTLY READ-ONLY toward Trading 212: every call below is a GET to a
// history/positions/summary endpoint. This function can never place, change or
// cancel an order (there is no code path that does; tests/t212-sync.test.mjs
// fails if one is ever added), and the API key you create should not have the
// order permission anyway.
//
// What it does, per run:
//   1. reads positions + account summary (snapshots), order history, dividend
//      history and cash movements (deposits/withdrawals/fees) from Trading 212;
//   2. records every event in broker_events keyed by Trading 212's own id;
//   3. for each new event: if you already have a matching transaction (typed
//      by hand or imported from CSV) it is LINKED, not duplicated; otherwise,
//      ONLY if the connection has write_enabled = true, a transaction is
//      inserted (unique external_id => impossible to insert twice); otherwise
//      it stays "pending" for you to review (preview mode, the default);
//   4. cross-checks the units Trading 212 reports against the units you have
//      recorded, and writes a run row with counts, status and the time of the
//      last success per data kind.
// Existing transactions/valuations are never updated or deleted.
//
// Secrets (Supabase dashboard -> Edge Functions -> Secrets; never in git or
// the frontend):  T212_API_KEY, T212_API_SECRET, SYNC_TOKEN
//   (optional) T212_BASE_URL - defaults to https://live.trading212.com/api/v0
// Deploy with --no-verify-jwt: the function authenticates callers itself -
//   cron: header  x-sync-token: <SYNC_TOKEN>
//   Data Hub "Sync now": the signed-in user's own session token (must own the portfolio)

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  BASE_URL, basicAuth, parseOrderItem, parseDividendItem, parseCashItem, decide, walkPages, comparePositions,
  type BrokerEvent, type ExistingTx,
} from "./lib.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const T212_KEY = Deno.env.get("T212_API_KEY");
const T212_SECRET = Deno.env.get("T212_API_SECRET");
const SYNC_TOKEN = Deno.env.get("SYNC_TOKEN");
const API = Deno.env.get("T212_BASE_URL") || BASE_URL;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-sync-token",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

/** The ONLY function in this file that talks to Trading 212. GET only. */
async function t212Get(path: string, attempt = 0): Promise<any> {
  const url = path.startsWith("http") ? path : API.replace(/\/api\/v0$/, "") + (path.startsWith("/api/") ? path : "/api/v0" + path);
  const res = await fetch(url, { method: "GET", headers: { Authorization: basicAuth(T212_KEY!, T212_SECRET!) } });
  if (res.status === 429 && attempt < 2) {
    const reset = Number(res.headers.get("x-ratelimit-reset"));
    const wait = Number.isFinite(reset) && reset > 0 ? Math.min(Math.max(reset * 1000 - Date.now(), 1000), 30000) : 8000;
    await new Promise((r) => setTimeout(r, wait));
    return t212Get(path, attempt + 1);
  }
  if (!res.ok) throw new Error(`Trading 212 HTTP ${res.status} for ${path.split("?")[0]}`);
  return res.json();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (!T212_KEY || !T212_SECRET) return json({ error: "Trading 212 credentials are not configured (secrets T212_API_KEY / T212_API_SECRET)." }, 500);

  const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

  // ---- who is calling? ----
  let trigger: "cron" | "manual";
  let callerUserId: string | null = null;
  if (SYNC_TOKEN && req.headers.get("x-sync-token") === SYNC_TOKEN) trigger = "cron";
  else {
    const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u } = jwt ? await db.auth.getUser(jwt) : { data: { user: null } };
    if (!u?.user) return json({ error: "Not authorised" }, 401);
    trigger = "manual"; callerUserId = u.user.id;
  }

  // ---- the connection ----
  const { data: conns, error: ce } = await db.from("broker_connections").select("*, portfolios!inner(user_id), accounts!inner(currency)").eq("broker", "trading212");
  if (ce) return json({ error: ce.message }, 500);
  const conn = (conns || []).find((c: any) => !callerUserId || c.portfolios.user_id === callerUserId);
  if (!conn) return json({ error: "No Trading 212 connection is set up for this portfolio (see supabase/migrations/_enable_trading212_sync.sql)." }, 404);

  // ---- don't hammer the API (limits are per account) ----
  const { data: recent } = await db.from("broker_sync_runs").select("id, status, started_at").eq("connection_id", conn.id).order("started_at", { ascending: false }).limit(1);
  const last = recent?.[0];
  if (last) {
    const ageMs = Date.now() - new Date(last.started_at).getTime();
    if (last.status === "running" && ageMs < 10 * 60000) return json({ error: "A sync is already running." }, 409);
    if (ageMs < 60000) return json({ error: "Synced less than a minute ago - wait a moment." }, 429);
  }

  const mode: "preview" | "apply" = conn.write_enabled ? "apply" : "preview";
  const { data: run, error: re } = await db.from("broker_sync_runs").insert({ connection_id: conn.id, trigger, mode, status: "running" }).select("id").single();
  if (re) return json({ error: re.message }, 500);

  const counts: Record<string, any> = { orders: 0, dividends: 0, cash: 0, matched: 0, inserted: 0, pending: 0, unmapped: 0, ignored: 0, warnings: [], failed_kinds: [] as string[] };
  const okAt: Record<string, string> = {};
  const now = () => new Date().toISOString();
  let fatal: string | null = null;

  try {
    // reference data
    const { data: secs } = await db.from("securities").select("id, isin");
    const securitiesByIsin = new Map<string, string>((secs || []).filter((s: any) => s.isin).map((s: any) => [s.isin, s.id]));
    const isinById = new Map<string, string>((secs || []).filter((s: any) => s.isin).map((s: any) => [s.id, s.isin]));

    const existing: ExistingTx[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await db.from("transactions").select("id, security_id, account_id, type, date, units, amount, voided")
        .eq("portfolio_id", conn.portfolio_id).eq("account_id", conn.account_id).eq("voided", false)
        .order("date").order("id").range(from, from + 999);
      if (error) throw error;
      existing.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    // transactions already linked to a broker event must not be matched again
    const used = new Set<string>();
    const { data: linked } = await db.from("broker_events").select("kind, external_id, status, transaction_id").eq("connection_id", conn.id);
    const known = new Map<string, string>();
    for (const e of linked || []) { known.set(`${e.kind}:${e.external_id}`, e.status); if (e.transaction_id) used.add(e.transaction_id); }

    const ctx = {
      portfolioId: conn.portfolio_id, accountId: conn.account_id, cashSecurityId: conn.cash_security_id,
      securitiesByIsin, accountCurrency: conn.accounts.currency,
    };

    // ---- 1. positions + summary (snapshots) ----
    let positions: any[] = [];
    try {
      positions = await t212Get("/equity/positions");
      await db.from("broker_snapshots").insert({ connection_id: conn.id, kind: "positions", payload: positions });
      okAt.positions = now();
    } catch (e) { counts.failed_kinds.push("positions"); counts.warnings.push(String((e as Error).message)); }
    await sleep(5200);
    try {
      const summary = await t212Get("/equity/account/summary");
      await db.from("broker_snapshots").insert({ connection_id: conn.id, kind: "summary", payload: summary });
      okAt.summary = now();
    } catch (e) { counts.failed_kinds.push("summary"); counts.warnings.push(String((e as Error).message)); }

    // ---- 2. event history ----
    const events: BrokerEvent[] = [];
    const sources: [string, string, (i: any) => BrokerEvent | null, "orders" | "dividends" | "cash"][] = [
      ["orders", "/equity/history/orders?limit=50", parseOrderItem, "orders"],
      ["dividends", "/equity/history/dividends?limit=50", parseDividendItem, "dividends"],
      ["transactions", "/equity/history/transactions?limit=50", parseCashItem, "cash"],
    ];
    for (const [name, path, parse, countKey] of sources) {
      try {
        const walked = await walkPages((p) => t212Get(p ?? path));
        if (walked.truncated) counts.warnings.push(`${name}: stopped after ${walked.pages} pages (rate-limit safety); the rest is read next run`);
        for (const item of walked.items) { const ev = parse(item); if (ev) events.push(ev); }
        counts[countKey] = walked.items.length;
        okAt[name] = now();
      } catch (e) { counts.failed_kinds.push(name); counts.warnings.push(String((e as Error).message)); }
      await sleep(3200);
    }

    // ---- 3. decide and (maybe) write ----
    for (const ev of events) {
      const key = `${ev.kind}:${ev.externalId}`;
      const prev = known.get(key);
      if (prev === "matched" || prev === "inserted" || prev === "ignored") continue; // settled
      if (ev.kind === "dividend" && !ev.currency) ev.currency = conn.accounts.currency;
      const d = decide(ev, ctx, existing, used);
      let status: string = d.status, reason: string | null = (d as any).reason ?? (d as any).note ?? null, txId: string | null = null;
      if (d.status === "matched") txId = d.transactionId;
      if (d.status === "pending" && mode === "apply") {
        const { data: ins, error: ie } = await db.from("transactions").insert(d.row).select("id").single();
        if (ie) { status = "pending"; reason = `insert failed: ${ie.message}`; }
        else { status = "inserted"; txId = ins.id; used.add(ins.id); existing.push({ id: ins.id, security_id: d.row.security_id, account_id: conn.account_id, type: d.row.type, date: d.row.date, units: d.row.units, amount: d.row.amount }); }
      }
      if (ev.warnings.length) reason = [reason, ...ev.warnings].filter(Boolean).join("; ");
      const row = { connection_id: conn.id, kind: ev.kind, external_id: ev.externalId, occurred_at: ev.occurredAt, payload: ev.raw, status, reason, transaction_id: txId, updated_at: now() };
      const { error: ue } = await db.from("broker_events").upsert(row, { onConflict: "connection_id,kind,external_id" });
      if (ue) counts.warnings.push(`could not record ${key}: ${ue.message}`);
      counts[status] = (counts[status] || 0) + 1;
    }

    // ---- 4. cross-check units ----
    if (okAt.positions) {
      const unitsByIsin = new Map<string, number>();
      for (const t of existing) {
        const isin = isinById.get(t.security_id); if (!isin || t.units === null) continue;
        const sign = t.type === "buy" ? 1 : t.type === "sell" ? -1 : 0;
        unitsByIsin.set(isin, (unitsByIsin.get(isin) || 0) + sign * Number(t.units));
      }
      counts.position_mismatches = comparePositions(positions, unitsByIsin);
    }
  } catch (e) {
    fatal = String((e as Error).message || e);
  }

  const failed = counts.failed_kinds.length;
  const status = fatal ? "failed" : failed ? "partial" : "ok";
  await db.from("broker_sync_runs").update({ finished_at: now(), status, counts, error: fatal }).eq("id", run.id);
  await db.from("broker_connections").update({
    last_run_at: now(), last_status: status, last_error: fatal,
    last_success: { ...(conn.last_success || {}), ...okAt },
  }).eq("id", conn.id);
  return json({ status, mode, trigger, counts, error: fatal }, fatal ? 500 : 200);
});
