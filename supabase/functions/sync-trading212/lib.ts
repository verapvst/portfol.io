// Pure logic for the Trading 212 sync - no network, no Deno APIs, no imports,
// so it can be unit-tested in Node (tests/t212-sync.test.mjs).
//
// READ-ONLY by construction: nothing in this folder may send a request that
// changes anything at Trading 212. The test suite scans these files and fails
// if a non-GET request or an order-placement path ever appears.
//
// Field names follow the official docs (docs.trading212.com, v0 beta). Fields
// the docs do not fully define (sign of netValue, units of tax quantities,
// order of history pages) are handled defensively and surfaced as warnings
// rather than guessed silently.

export const BASE_URL = "https://live.trading212.com/api/v0";

export function basicAuth(key: string, secret: string): string {
  return "Basic " + btoa(`${key}:${secret}`);
}

/** Calendar date (YYYY-MM-DD) in the user's timezone, not UTC, so a trade at
    23:30 Lisbon time is dated the day she made it. */
export function localDate(ts: string, tz = "Europe/Lisbon"): string {
  const d = new Date(ts);
  if (isNaN(d.getTime())) throw new Error(`Bad timestamp: ${ts}`);
  return new Intl.DateTimeFormat("sv-SE", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

const num = (v: any): number | null => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

export interface BrokerEvent {
  kind: "order" | "dividend" | "cash";
  externalId: string;
  occurredAt: string;            // ISO timestamp from the broker
  date: string;                  // local calendar date
  isin: string | null;
  ticker: string | null;
  type: "buy" | "sell" | "dividend" | "deposit" | "withdrawal" | "fee" | null; // null = cannot be mapped
  units: number | null;
  amount: number | null;         // positive, account currency
  fees: number;
  tax: number;
  fxCost: number;
  currency: string | null;
  skip?: string;                 // reason this event is deliberately not turned into a transaction
  warnings: string[];
  raw: any;
}

const FEE_TAXES = new Set(["COMMISSION_TURNOVER", "TRANSACTION_FEE", "FINRA_FEE", "PTM_LEVY"]);
const FX_TAXES = new Set(["CURRENCY_CONVERSION_FEE"]);

export function parseOrderItem(item: any): BrokerEvent | null {
  const order = item?.order, fill = item?.fill;
  if (!order || !fill || fill.id === undefined || fill.id === null) return null;
  const warnings: string[] = [];
  const wi = fill.walletImpact || {};
  let fees = 0, tax = 0, fxCost = 0;
  for (const t of wi.taxes || []) {
    const q = Math.abs(num(t.quantity) ?? 0);
    if (FEE_TAXES.has(t.name)) fees += q;
    else if (FX_TAXES.has(t.name)) fxCost += q;
    else tax += q;
  }
  const units = num(fill.quantity);
  const price = num(fill.price);
  let amount = num(wi.netValue);
  if (amount !== null) amount = Math.abs(amount);
  else if (units !== null && price !== null) { amount = Math.abs(units * price); warnings.push("amount computed from price x units (no netValue)"); }
  const base: BrokerEvent = {
    kind: "order",
    externalId: String(fill.id),
    occurredAt: fill.filledAt,
    date: localDate(fill.filledAt),
    isin: order.instrument?.isin ?? null,
    ticker: order.instrument?.ticker ?? order.ticker ?? null,
    type: order.side === "BUY" ? "buy" : order.side === "SELL" ? "sell" : null,
    units: units === null ? null : Math.abs(units),
    amount,
    fees, tax, fxCost,
    currency: wi.currency ?? order.currency ?? null,
    warnings,
    raw: item,
  };
  if (fill.type && fill.type !== "TRADE") base.skip = `fill type ${fill.type} (not a trade) - review manually`;
  if (!base.type) base.skip = `unknown side ${order.side}`;
  return base;
}

export function parseDividendItem(item: any): BrokerEvent | null {
  if (!item || !item.reference) return null;
  return {
    kind: "dividend",
    externalId: String(item.reference),
    occurredAt: item.paidOn,
    date: localDate(item.paidOn),
    isin: item.instrument?.isin ?? null,
    ticker: item.ticker ?? item.instrument?.ticker ?? null,
    type: "dividend",
    units: null,
    amount: num(item.amount) === null ? null : Math.abs(num(item.amount)!),
    fees: 0, tax: 0, fxCost: 0,
    currency: null, // `amount` is in the account currency (docs); filled from the connection by the caller
    warnings: item.type && item.type !== "ORDINARY" && item.type !== "DIVIDEND" ? [`dividend type ${item.type}`] : [],
    raw: item,
  };
}

export function parseCashItem(item: any): BrokerEvent | null {
  if (!item || !item.reference) return null;
  const map: Record<string, BrokerEvent["type"]> = { DEPOSIT: "deposit", WITHDRAW: "withdrawal", FEE: "fee" };
  const type = map[item.type] ?? null;
  const ev: BrokerEvent = {
    kind: "cash",
    externalId: String(item.reference),
    occurredAt: item.dateTime,
    date: localDate(item.dateTime),
    isin: null, ticker: null,
    type,
    units: null,
    amount: num(item.amount) === null ? null : Math.abs(num(item.amount)!),
    fees: 0, tax: 0, fxCost: 0,
    currency: item.currency ?? null,
    warnings: [],
    raw: item,
  };
  if (!type) ev.skip = ["INTEREST_ON_FREE_CASH", "LENDING_INTEREST"].includes(item.type)
    ? `${item.type}: interest is not modelled yet`
    : `cash movement type ${item.type} is not mapped - review manually`;
  return ev;
}

export interface ExistingTx {
  id: string; security_id: string; account_id: string; type: string; date: string;
  units: number | null; amount: number | null; voided?: boolean;
}

const dayDiff = (a: string, b: string) => Math.abs((Date.parse(a) - Date.parse(b)) / 86400000);

/** Is there already a transaction (entered by hand or by the CSV import) that
    IS this broker event? Prevents the first sync from duplicating history.
    Orders match on type + security + date (+-1 day) + units (0.01%);
    cash/dividends on type + date (+-1 day) + amount (+-0.02). A transaction
    can satisfy only one event (`used`). */
export function findExistingMatch(ev: BrokerEvent, securityId: string | null, accountId: string, existing: ExistingTx[], used: Set<string>): ExistingTx | null {
  for (const t of existing) {
    if (used.has(t.id) || t.voided || t.account_id !== accountId || t.type !== ev.type) continue;
    if (dayDiff(t.date, ev.date) > 1) continue;
    if (ev.kind === "order") {
      if (!securityId || t.security_id !== securityId) continue;
      if (t.units === null || ev.units === null) continue;
      if (Math.abs(Number(t.units) - ev.units) > 1e-4 * Math.max(Math.abs(ev.units), 1e-9)) continue;
    } else {
      if (t.amount === null || ev.amount === null) continue;
      if (Math.abs(Number(t.amount) - ev.amount) > 0.02) continue;
      if (ev.kind === "dividend" && (!securityId || t.security_id !== securityId)) continue;
    }
    return t;
  }
  return null;
}

/** Decide what to do with one event. Pure: returns the decision, the caller
    performs the writes. */
export type Decision =
  | { status: "ignored"; reason: string }
  | { status: "unmapped"; reason: string }
  | { status: "matched"; transactionId: string; note?: string }
  | { status: "pending"; row: Record<string, any> };

export function decide(
  ev: BrokerEvent,
  ctx: { portfolioId: string; accountId: string; cashSecurityId: string | null; securitiesByIsin: Map<string, string>; accountCurrency: string },
  existing: ExistingTx[],
  used: Set<string>,
): Decision {
  if (ev.skip) return { status: "ignored", reason: ev.skip };
  if (ev.amount === null && ev.units === null) return { status: "unmapped", reason: "no amount or units in the broker data" };
  let securityId: string | null = null;
  if (ev.kind === "cash") securityId = ctx.cashSecurityId;
  else {
    securityId = ev.isin ? ctx.securitiesByIsin.get(ev.isin) ?? null : null;
    if (!securityId) return { status: "unmapped", reason: `ISIN ${ev.isin ?? "(none)"} (${ev.ticker ?? "?"}) is not in your Securities - add it, then sync again` };
  }
  if (ev.kind === "cash" && !securityId) return { status: "unmapped", reason: "no Cash security configured on the connection" };

  const m = findExistingMatch(ev, securityId, ctx.accountId, existing, used);
  if (m) {
    used.add(m.id);
    let note: string | undefined;
    if (ev.kind === "order" && m.amount !== null && ev.amount !== null && Math.abs(Number(m.amount) - ev.amount) > 0.05)
      note = `matched on units/date, but amount differs: recorded ${m.amount} vs broker ${ev.amount}`;
    return { status: "matched", transactionId: m.id, note };
  }
  return {
    status: "pending",
    row: {
      portfolio_id: ctx.portfolioId, account_id: ctx.accountId, security_id: securityId,
      type: ev.type, date: ev.date, units: ev.units, amount: ev.amount,
      fees: ev.fees, tax: ev.tax, fx_cost: ev.fxCost,
      currency: ev.currency ?? ctx.accountCurrency,
      source: "Trading 212 API", import_method: "api", external_id: `${ev.kind}:${ev.externalId}`,
      notes: `Synced from Trading 212 (${ev.kind} ${ev.externalId})`,
    },
  };
}

/** Walks a cursor-paginated history endpoint to the end. Order-agnostic on
    purpose (the docs do not say whether pages run newest- or oldest-first):
    re-reading everything is cheap at personal scale and is made safe by
    de-duplication on the broker's own ids. Respects the rate limit by waiting
    `gapMs` between calls and stops at `maxPages` (reported, never silent). */
export async function walkPages(
  fetchPage: (pathOrNull: string | null) => Promise<{ items: any[]; nextPagePath?: string | null }>,
  { maxPages = 40, gapMs = 3200, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)) } = {},
): Promise<{ items: any[]; pages: number; truncated: boolean }> {
  const items: any[] = [];
  let path: string | null = null, pages = 0;
  for (;;) {
    if (pages >= maxPages) return { items, pages, truncated: true };
    if (pages > 0) await sleep(gapMs);
    const res = await fetchPage(path);
    pages++;
    items.push(...(res.items || []));
    if (!res.nextPagePath) return { items, pages, truncated: false };
    path = res.nextPagePath;
  }
}

/** Positions at the broker vs units you have recorded, by ISIN. */
export function comparePositions(
  positions: any[],
  recordedUnitsByIsin: Map<string, number>,
): { isin: string; ticker: string | null; broker: number; recorded: number; diff: number }[] {
  const out: { isin: string; ticker: string | null; broker: number; recorded: number; diff: number }[] = [];
  const seen = new Set<string>();
  for (const p of positions || []) {
    const isin = p?.instrument?.isin; if (!isin) continue;
    seen.add(isin);
    const broker = num(p.quantity) ?? 0, recorded = recordedUnitsByIsin.get(isin) ?? 0;
    if (Math.abs(broker - recorded) > 1e-6 * Math.max(1, Math.abs(broker))) out.push({ isin, ticker: p.instrument?.ticker ?? null, broker, recorded, diff: broker - recorded });
  }
  for (const [isin, recorded] of recordedUnitsByIsin) if (!seen.has(isin) && Math.abs(recorded) > 1e-9) out.push({ isin, ticker: null, broker: 0, recorded, diff: -recorded });
  return out;
}
