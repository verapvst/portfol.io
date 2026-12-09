// Unit tests for fetch-bpi-documents helpers + a static guard over its source.
// Run: node tests/bpi-documents.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { looksLikePdf, filenameFromDisposition, sha256Hex, byteaLiteral, decide } from "../supabase/functions/fetch-bpi-documents/lib.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
let n = 0; const t = async (name, fn) => { await fn(); n++; };
const enc = (s) => new TextEncoder().encode(s);

await t("looksLikePdf accepts a PDF and rejects HTML / short / empty", () => {
  assert.equal(looksLikePdf(enc("%PDF-1.7\n....")), true);
  assert.equal(looksLikePdf(enc("<html>blocked</html>")), false);
  assert.equal(looksLikePdf(enc("%PDF")), false);
  assert.equal(looksLikePdf(new Uint8Array()), false);
});
await t("filenameFromDisposition reads RFC 5987 and plain forms", () => {
  assert.equal(filenameFromDisposition("inline; filename*=UTF-8''20261013-Carteira%20Detalhada-PTYPJJHM0002-PR_WCS01_UCM01014266.pdf"), "20261013-Carteira Detalhada-PTYPJJHM0002-PR_WCS01_UCM01014266.pdf");
  assert.equal(filenameFromDisposition('attachment; filename="a b.pdf"'), "a b.pdf");
  assert.equal(filenameFromDisposition(null), null);
});
await t("sha256Hex is stable and byteaLiteral is \\x-hex", async () => {
  assert.equal(await sha256Hex(enc("abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(byteaLiteral(new Uint8Array([0, 15, 255])), "\\x000fff");
});
await t("decide: same hash unchanged, different or none new", () => {
  assert.equal(decide("a", "a"), "unchanged");
  assert.equal(decide("a", "b"), "new");
  assert.equal(decide(null, "b"), "new");
});
await t("guard: exactly one outbound request, a plain GET; no POST/PUT/DELETE to the bank", () => {
  const src = fs.readFileSync(path.join(here, "../supabase/functions/fetch-bpi-documents/index.ts"), "utf8");
  assert.equal((src.match(/\bfetch\(/g) || []).length, 1);
  assert.ok(/method:\s*"GET"/.test(src));
  assert.ok(!/method:\s*"(POST|PUT|PATCH|DELETE)"/.test(src));
});
await t("per-fund check: body source_ids narrows the sources, and results carry source_id", () => {
  const src = fs.readFileSync(path.join(here, "../supabase/functions/fetch-bpi-documents/index.ts"), "utf8");
  assert.ok(/source_ids/.test(src) && /only\.includes\(s\.id\)/.test(src));
  assert.equal((src.match(/source_id: s\.id, kind/g) || []).length, 2);
});
console.log(`bpi-documents: ${n} tests passed`);
