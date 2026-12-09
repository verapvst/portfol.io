// Regression tests for the BPI importer's number handling (no PDFs needed).
// Run: node tests/bpi-importer.test.cjs
const fs = require("fs"), vm = require("vm"), assert = require("assert").strict, path = require("path");
const root = path.join(__dirname, "..", "js", "importer");
const win = { APP_BUILD: "t" }; win.window = win; win.document = {};
const ctx = vm.createContext(Object.assign(win, { console, Math, Date, JSON, Intl, RegExp, Number, String, Array, Object, Map, Set, Promise }));
for (const f of ["field", "numbers", "pdfReader", "holdingsReportParser"]) vm.runInContext(fs.readFileSync(path.join(root, f + ".js"), "utf8"), ctx, { filename: f });
const { parseFlexNumber } = win.BPINumbers, { classifyDataRow } = win.BPIHoldingsReportParser;
const row = (s) => classifyDataRow({ words: s.split(" ").map((text) => ({ text })) });
let n = 0; const t = (name, fn) => { fn(); n++; };

t("parseFlexNumber: European, US, plain, negative, percent", () => {
  assert.equal(parseFlexNumber("20.822.760,02"), 20822760.02);
  assert.equal(parseFlexNumber("20,822,760.02"), 20822760.02);
  assert.equal(parseFlexNumber("1.540.181,56"), 1540181.56);
  assert.equal(parseFlexNumber("85,54%"), 85.54);
  assert.equal(parseFlexNumber("12.74%"), 12.74);
  assert.equal(parseFlexNumber("-27.401,78"), -27401.78);
  assert.equal(parseFlexNumber("1,540"), 1540);       // single separator + 3 digits = thousands
  assert.equal(parseFlexNumber("144"), 144);
  assert.equal(parseFlexNumber(""), null);
  assert.equal(parseFlexNumber(null), null);
});

t("new (all-European) row: name containing a currency word, qty/price/value/weight", () => {
  const r = row("AXA IM EURO LIQUIDITY SRI-C EUR ACC EUR 53,401 49.681,57 2.653.055,62 12,74%");
  assert.equal(r.name_raw, "AXA IM EURO LIQUIDITY SRI-C EUR ACC");
  assert.equal(r.currency, "EUR");
  assert.equal(r.quantity_or_nominal, 53.401); assert.equal(r.price, 49681.57);
  assert.equal(r.market_value, 2653055.62); assert.equal(r.weight_pct, 12.74);
  assert.equal(r.confidence, "high"); assert.equal(r.warnings.length, 0);
});

t("new row: ETF in USD, cash (no qty/price), negative adjustment, off-balance without weight", () => {
  const e = row("ISHARES GOLD PRODUCERS UCITS ETF USD 35.406,000 35,96 1.139.634,59 5,47%");
  assert.equal(e.quantity_or_nominal, 35406); assert.equal(e.market_value, 1139634.59); assert.equal(e.weight_pct, 5.47);
  const c = row("CC (EUR) en BANCO BPI EUR 4.913,95 0,02%");
  assert.equal(c.market_value, 4913.95); assert.equal(c.weight_pct, 0.02); assert.equal(c.quantity_or_nominal, null);
  const p = row("Valores Passivos EUR -27.401,78 -0,13%");
  assert.equal(p.market_value, -27401.78); assert.equal(p.weight_pct, -0.13);
  const f = row("EURO FX CURR DEC26 USD 125.162,24");
  assert.equal(f.market_value, 125162.24); assert.equal(f.weight_pct, null); assert.equal(f.confidence, "high");
});

t("new row: bond quoted as % of par is not flagged for quantity x price", () => {
  const b = row("DEUTSCHLAND I/L BOND I/L 0.5% 15.04.30 EUR 4.000.000,000 105,65% 12.345,67 5.674.524,97 1,20%");
  assert.equal(b.price_type, "percent_of_par"); assert.equal(b.market_value, 5674524.97);
  assert.equal(b.accrued_interest, 12345.67); assert.equal(b.confidence, "high");
});

t("OLD (mixed-convention) row still parses exactly as before", () => {
  const r = row("BTP 3.5% 2030 EUR 400.000,000 99,02% 12.50 396,080.00 0.28%");
  assert.equal(r.quantity_or_nominal, 400000); assert.equal(r.price, 99.02); assert.equal(r.price_type, "percent_of_par");
  assert.equal(r.accrued_interest, 12.5); assert.equal(r.market_value, 396080); assert.equal(r.weight_pct, 0.28);
  assert.equal(r.confidence, "high");
});

console.log(`bpi-importer: ${n} tests passed`);
