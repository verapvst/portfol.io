// Portfol.io - backfill-proxy-history
//
// Fills proxy_daily_prices (0044_market_proxy_history.sql) with LONG daily
// history of broad-index proxy ETFs (MSCI World, S&P 500, Nasdaq-100), the
// data the Simulator's "Top-up timing" backtest needs. Same EODHD /api/eod/
// endpoint, token and upsert-on-conflict idempotency as backfill-daily-prices
// - a separate function because it writes a different table (market data for
// reference indices, never tied to a security you hold).
//
// IMPORTANT - plan limit: EODHD's FREE plan only returns about the past year
// (that is why daily_prices has ~1 year). Decades of daily history need a paid
// EODHD plan that includes End-of-Day history, or a one-off CSV import into
// proxy_daily_prices. This function never invents rows: it stores whatever
// EODHD actually returns and reports, per proxy, how many rows and the first
// and last date it got, plus a note when that is much shorter than asked for.
// The app then says plainly how many months of history it has.
//
// Body (all optional): { "proxies": ["sp500"], "from": "YYYY-MM-DD", "to": "YYYY-MM-DD" }
//   - proxies: ids from market_proxies; default all.
//   - from: default = 1990-01-01 for a proxy with no rows yet (full backfill),
//     or 10 days before its newest stored date (a cheap top-up) otherwise.
// One EODHD call per proxy (the free tier allows ~20 calls/day).
//
// Secrets required: EODHD_API_TOKEN (the same one fetch-daily-prices uses).
// Deploy: supabase functions deploy backfill-proxy-history

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const EODHD_API_TOKEN = Deno.env.get("EODHD_API_TOKEN");
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

interface Proxy { id: string; provider_symbol: string }
interface EodhdEodRow { date: string; close: number | null; adjusted_close: number | null }

async function fetchHistory(symbol: string, from: string, to: string): Promise<EodhdEodRow[]> {
  const url = `https://eodhd.com/api/eod/${encodeURIComponent(symbol)}?api_token=${EODHD_API_TOKEN}&from=${from}&to=${to}&period=d&fmt=json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`EODHD HTTP ${res.status} for ${symbol}`);
  const body = await res.json();
  return Array.isArray(body) ? body : [];   // an error/empty shape is "no rows", not a crash
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

Deno.serve(async (req) => {
  if (!EODHD_API_TOKEN) {
    return new Response(JSON.stringify({ error: "EODHD_API_TOKEN not configured" }), { status: 500 });
  }

  let wanted: string[] | null = null, fromOverride: string | null = null, to = isoDay(new Date());
  try {
    const body = await req.json().catch(() => ({}));
    if (Array.isArray(body.proxies) && body.proxies.length) wanted = body.proxies.map(String);
    if (typeof body.from === "string") fromOverride = body.from;
    if (typeof body.to === "string") to = body.to;
  } catch {
    return new Response(JSON.stringify({ error: "Invalid request body" }), { status: 400 });
  }

  const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  let q = db.from("market_proxies").select("id, provider_symbol");
  if (wanted) q = q.in("id", wanted);
  const { data: proxies, error: pErr } = await q;
  if (pErr) return new Response(JSON.stringify({ error: pErr.message }), { status: 500 });

  const results: Record<string, unknown>[] = [];

  for (const p of (proxies || []) as Proxy[]) {
    let status: "ok" | "missing" | "error" = "error";
    let note: string | null = null;
    let from = fromOverride;
    let rowsStored = 0, firstDate: string | null = null, lastDate: string | null = null;

    try {
      if (!from) {
        const { data: newest } = await db.from("proxy_daily_prices").select("date")
          .eq("proxy_id", p.id).order("date", { ascending: false }).limit(1).maybeSingle();
        if (newest?.date) {
          const d = new Date(`${newest.date}T00:00:00Z`);
          d.setUTCDate(d.getUTCDate() - 10);
          from = isoDay(d);
        } else {
          from = "1990-01-01";
        }
      }

      const rows = (await fetchHistory(p.provider_symbol, from, to)).filter((r) => r.close != null && r.close > 0);
      if (!rows.length) {
        status = "missing";
        note = `No rows returned for ${p.provider_symbol} (${from} to ${to}) - the symbol may be wrong or not on your EODHD plan.`;
      } else {
        const upsertRows = rows.map((r) => ({
          proxy_id: p.id, date: r.date, close: r.close, adjusted_close: r.adjusted_close, source: "eodhd",
        }));
        // PostgREST handles large batches poorly; 30 years of SPY is ~7,500 rows.
        for (let i = 0; i < upsertRows.length; i += 1000) {
          const { error } = await db.from("proxy_daily_prices").upsert(upsertRows.slice(i, i + 1000), { onConflict: "proxy_id,date" });
          if (error) throw new Error(error.message);
        }
        rowsStored = upsertRows.length;
        firstDate = rows[0].date;
        lastDate = rows[rows.length - 1].date;
        status = "ok";
        const askedFrom = new Date(`${from}T00:00:00Z`);
        const gotFrom = new Date(`${firstDate}T00:00:00Z`);
        if (!fromOverride && from === "1990-01-01" && (gotFrom.getTime() - askedFrom.getTime()) / 86400000 > 800) {
          note = `Asked for history from ${from} but the earliest row EODHD returned is ${firstDate}. Either the fund launched then, or your EODHD plan limits history depth.`;
        }
      }
    } catch (err) {
      status = "error";
      note = err instanceof Error ? err.message : String(err);
    }

    await db.from("market_proxies").update({
      last_backfill_at: new Date().toISOString(), last_backfill_status: status, last_backfill_note: note,
    }).eq("id", p.id);
    results.push({ proxy: p.id, symbol: p.provider_symbol, status, rows: rowsStored, first_date: firstDate, last_date: lastDate, note });

    await new Promise((r) => setTimeout(r, 500));
  }

  return new Response(JSON.stringify({ to, processed: results.length, results }), {
    headers: { "Content-Type": "application/json" },
  });
});
