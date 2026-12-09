// Unit tests for the Trading 212 sync logic (pure functions) + a static
// read-only guard over the function's source. Run: node tests/t212-sync.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  basicAuth, localDate, parseOrderItem, parseDividendItem, parseCashItem,
  findExistingMatch, decide, walkPages, comparePositions,
} from "../supabase/functions/sync-trading212/lib.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
let n = 0;
const t = (name, fn) => { fn(); n++; };
const ta = async (name, fn) => { await fn(); n++; };

// ---------- read-only guard ----------
const dir = path.join(here, "../supabase/functions/sync-trading212");
for (const f of ["index.ts", "lib.ts"]) {
  const src = fs.readFileSync(path.join(dir, f), "utf8").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
  t(`${f}: no non-GET method`, () => assert.ok(!/method:\s*["'`](POST|PUT|PATCH|DELETE)/i.test(src), "found a mutating HTTP method"));
  t(`${f}: no order placement paths`, () => assert.ok(!/equity\/orders(\/|\b)(market|limit|stop)/i.test(src) && !/\/equity\/orders["'`?]/.test(src.replace(/history\/orders/g, "")), "order placement path"));
}
{
  const idx = fs.readFileSync(path.join(dir, "index.ts"), "utf8");
  t("only one function calls fetch", () => assert.equal((idx.match(/\bfetch\(/g) || []).length, 1));
  t("never deletes or updates transactions", () => assert.ok(!/from\("transactions"\)\s*\.(update|delete|upsert)/.test(idx)));
}

// ---------- fixtures (shapes per docs.trading212.com v0) ----------
const buy = (id, isin, qty, net, at = "2026-08-04T09:31:05Z", extra = {}) => ({
  order: { id: 9000 + id, ticker: "X_EQ", instrument: { ticker: "X_EQ", isin, name: "X", currency: "EUR" }, side: "BUY", type: "MARKET", status: "FILLED", currency: "EUR" },
  fill: { id, filledAt: at, price: net / qty, quantity: qty, type: "TRADE", walletImpact: { currency: "EUR", fxRate: 1, netValue: net, taxes: [] }, ...extra },
});

t("basicAuth", () => assert.equal(basicAuth("k", "s"), "Basic " + Buffer.from("k:s").toString("base64")));
t("localDate uses Lisbon, not UTC", () => {
  assert.equal(localDate("2026-08-04T23:30:00Z"), "2026-08-05"); // 00:30 in Lisbon (WEST, UTC+1)
  assert.equal(localDate("2026-12-01T23:30:00Z"), "2026-12-01"); // winter = UTC
});

t("parseOrderItem: buy with fees split by kind", () => {
  const ev = parseOrderItem(buy(1, "IE00BD4TXV59", 2.02649644, 80, undefined, {
    walletImpact: { currency: "EUR", netValue: -80, taxes: [{ name: "COMMISSION_TURNOVER", quantity: 0.1 }, { name: "CURRENCY_CONVERSION_FEE", quantity: 0.2 }, { name: "STAMP_DUTY", quantity: 0.3 }] },
  }));
  assert.equal(ev.type, "buy"); assert.equal(ev.units, 2.02649644); assert.equal(ev.amount, 80);
  assert.equal(ev.fees, 0.1); assert.equal(ev.fxCost, 0.2); assert.equal(ev.tax, 0.3); assert.equal(ev.date, "2026-08-04");
});
t("parseOrderItem: sells give positive units/amount, type sell", () => {
  const it = buy(2, "IE00BD4TXV59", 1, 41); it.order.side = "SELL"; it.fill.quantity = -1; it.fill.walletImpact.netValue = 41;
  const ev = parseOrderItem(it); assert.equal(ev.type, "sell"); assert.equal(ev.units, 1); assert.equal(ev.amount, 41);
});
t("parseOrderItem: non-trade fill is skipped, not mapped", () => {
  const it = buy(3, "IE00BD4TXV59", 1, 0); it.fill.type = "STOCK_SPLIT";
  assert.match(parseOrderItem(it).skip, /not a trade/);
});
t("parseOrderItem: item without fill -> null", () => assert.equal(parseOrderItem({ order: {} }), null));
t("parseCashItem: types", () => {
  const mk = (type, amount = 250) => parseCashItem({ type, amount, currency: "EUR", dateTime: "2026-08-18T10:00:00Z", reference: "R" + type });
  assert.equal(mk("DEPOSIT").type, "deposit"); assert.equal(mk("WITHDRAW", -20).type, "withdrawal"); assert.equal(mk("WITHDRAW", -20).amount, 20);
  assert.equal(mk("FEE").type, "fee"); assert.match(mk("INTEREST_ON_FREE_CASH").skip, /interest/); assert.match(mk("TRANSFER").skip, /not mapped/);
});
t("parseDividendItem", () => {
  const ev = parseDividendItem({ reference: "D1", amount: 1.23, paidOn: "2026-09-10T00:00:00Z", ticker: "X", instrument: { isin: "IE00BD4TXV59" }, type: "ORDINARY" });
  assert.equal(ev.type, "dividend"); assert.equal(ev.amount, 1.23);
});

// ---------- matching / decisions ----------
const SEC = "sec-ubs", CASH = "sec-cash", ACC = "acc-t212";
const ctx = { portfolioId: "p", accountId: ACC, cashSecurityId: CASH, securitiesByIsin: new Map([["IE00BD4TXV59", SEC]]), accountCurrency: "EUR" };
const existingBuy = { id: "tx1", security_id: SEC, account_id: ACC, type: "buy", date: "2026-08-04", units: 2.02649644, amount: 80, voided: false };

t("decide: an existing manual buy is MATCHED, never duplicated", () => {
  const d = decide(parseOrderItem(buy(1, "IE00BD4TXV59", 2.02649644, 80)), ctx, [existingBuy], new Set());
  assert.equal(d.status, "matched"); assert.equal(d.transactionId, "tx1");
});
t("decide: match tolerates a one-day date difference and flags an amount difference", () => {
  const d = decide(parseOrderItem(buy(1, "IE00BD4TXV59", 2.02649644, 81, "2026-08-05T08:00:00Z")), ctx, [existingBuy], new Set());
  assert.equal(d.status, "matched"); assert.match(d.note, /amount differs/);
});
t("decide: a transaction can satisfy only one event", () => {
  const used = new Set();
  assert.equal(decide(parseOrderItem(buy(1, "IE00BD4TXV59", 2.02649644, 80)), ctx, [existingBuy], used).status, "matched");
  assert.equal(decide(parseOrderItem(buy(2, "IE00BD4TXV59", 2.02649644, 80)), ctx, [existingBuy], used).status, "pending");
});
t("decide: different units -> pending new transaction with external id + source", () => {
  const d = decide(parseOrderItem(buy(7, "IE00BD4TXV59", 0.5, 20, "2026-09-01T09:00:00Z")), ctx, [existingBuy], new Set());
  assert.equal(d.status, "pending");
  assert.equal(d.row.external_id, "order:7"); assert.equal(d.row.source, "Trading 212 API");
  assert.equal(d.row.type, "buy"); assert.equal(d.row.security_id, SEC); assert.equal(d.row.date, "2026-09-01"); assert.equal(d.row.units, 0.5);
});
t("decide: unknown ISIN -> unmapped (never auto-creates securities)", () => {
  const d = decide(parseOrderItem(buy(8, "IE0000000000", 1, 10)), ctx, [], new Set());
  assert.equal(d.status, "unmapped"); assert.match(d.reason, /not in your Securities/);
});
t("decide: voided or other-account transactions never match", () => {
  assert.equal(decide(parseOrderItem(buy(1, "IE00BD4TXV59", 2.02649644, 80)), ctx, [{ ...existingBuy, voided: true }], new Set()).status, "pending");
  assert.equal(decide(parseOrderItem(buy(1, "IE00BD4TXV59", 2.02649644, 80)), ctx, [{ ...existingBuy, account_id: "other" }], new Set()).status, "pending");
});
t("decide: deposit matches an existing deposit by amount and date", () => {
  const dep = { id: "d1", security_id: CASH, account_id: ACC, type: "deposit", date: "2026-08-18", units: null, amount: 250 };
  const ev = parseCashItem({ type: "DEPOSIT", amount: 250, currency: "EUR", dateTime: "2026-08-18T10:00:00Z", reference: "R1" });
  assert.equal(decide(ev, ctx, [dep], new Set()).status, "matched");
  assert.equal(decide({ ...ev, amount: 300 }, ctx, [dep], new Set()).status, "pending");
});
t("decide: cash without a configured Cash security -> unmapped", () => {
  const ev = parseCashItem({ type: "DEPOSIT", amount: 250, currency: "EUR", dateTime: "2026-08-18T10:00:00Z", reference: "R1" });
  assert.equal(decide(ev, { ...ctx, cashSecurityId: null }, [], new Set()).status, "unmapped");
});
t("decide: interest is ignored with a reason", () => {
  const ev = parseCashItem({ type: "INTEREST_ON_FREE_CASH", amount: 0.1, currency: "EUR", dateTime: "2026-09-01T00:00:00Z", reference: "R2" });
  assert.equal(decide(ev, ctx, [], new Set()).status, "ignored");
});
t("decide is idempotent: second pass with the inserted row present matches it", () => {
  const ev = parseOrderItem(buy(7, "IE00BD4TXV59", 0.5, 20, "2026-09-01T09:00:00Z"));
  const first = decide(ev, ctx, [existingBuy], new Set());
  const inserted = { id: "tx9", security_id: SEC, account_id: ACC, type: "buy", date: first.row.date, units: first.row.units, amount: first.row.amount };
  assert.equal(decide(ev, ctx, [existingBuy, inserted], new Set()).status, "matched");
});

// ---------- paging ----------
await ta("walkPages follows nextPagePath, respects gap, reports truncation", async () => {
  const pages = { null: { items: [1, 2], nextPagePath: "/p2" }, "/p2": { items: [3], nextPagePath: "/p3" }, "/p3": { items: [4], nextPagePath: null } };
  const sleeps = [];
  const r = await walkPages(async (p) => pages[p], { sleep: async (ms) => sleeps.push(ms), gapMs: 3200 });
  assert.deepEqual(r.items, [1, 2, 3, 4]); assert.equal(r.pages, 3); assert.equal(r.truncated, false); assert.deepEqual(sleeps, [3200, 3200]);
  const cut = await walkPages(async (p) => pages[p], { maxPages: 2, sleep: async () => {} });
  assert.equal(cut.truncated, true); assert.deepEqual(cut.items, [1, 2, 3]);
});
await ta("walkPages propagates a failure (caller records a partial run)", async () => {
  await assert.rejects(walkPages(async () => { throw new Error("HTTP 500"); }, { sleep: async () => {} }), /HTTP 500/);
});

// ---------- positions cross-check ----------
t("comparePositions flags only real differences", () => {
  const pos = [{ instrument: { isin: "A", ticker: "A" }, quantity: 2.02649644 }, { instrument: { isin: "B", ticker: "B" }, quantity: 1 }];
  const rec = new Map([["A", 2.02649644], ["B", 0.5], ["C", 3]]);
  const diffs = comparePositions(pos, rec);
  assert.deepEqual(diffs.map((d) => d.isin).sort(), ["B", "C"]);
});

console.log(`t212-sync: ${n} checks passed`);
