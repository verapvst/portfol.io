// Portfol.io - fetch-bpi-documents
//
// Downloads the PUBLIC BPI fund documents you listed in document_sources (the
// monthly factsheet and the detailed portfolio of each fund you hold) and keeps
// the newest version of each, so the Data Hub can offer it to the existing
// import screen. It only DOWNLOADS: nothing is parsed here and nothing in your
// holdings, costs or valuations is written. One plain GET per document, no
// credentials involved (the URLs are public links from bancobpi.pt); a run is
// 2 requests per fund. Run daily: it stores a new row only when the PDF's
// SHA-256 changed (BPI replaces the file at the same address each month).
//
// Auth (deploy with --no-verify-jwt; the function checks callers itself):
//   cron:            header  x-sync-token: <SYNC_TOKEN>   (same secret as the Trading 212 sync)
//   Data Hub button: the signed-in user's own session (checks only their sources)

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { MAX_BYTES, looksLikePdf, filenameFromDisposition, sha256Hex, byteaLiteral, decide } from "./lib.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SYNC_TOKEN = Deno.env.get("SYNC_TOKEN");

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-sync-token",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

/** The ONLY outbound request in this file: a plain GET of a public document. */
async function download(url: string) {
  const res = await fetch(url, {
    method: "GET",
    redirect: "follow",
    headers: { "User-Agent": "Portfolio.io-personal-tracker/1.0", Accept: "application/pdf" },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > MAX_BYTES) throw new Error(`file too large (${bytes.length} bytes)`);
  if (!looksLikePdf(bytes)) throw new Error("the response is not a PDF (blocked or changed page?)");
  return { bytes, filename: filenameFromDisposition(res.headers.get("content-disposition")) };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

  let callerUserId: string | null = null;
  if (!(SYNC_TOKEN && req.headers.get("x-sync-token") === SYNC_TOKEN)) {
    const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u } = jwt ? await db.auth.getUser(jwt) : { data: { user: null } };
    if (!u?.user) return json({ error: "Not authorised" }, 401);
    callerUserId = u.user.id;
  }

  // Optional body { source_ids: [...] }: check only those documents (the Data Hub's per-fund button).
  let only: string[] | null = null;
  try { const b = await req.json(); if (Array.isArray(b?.source_ids)) only = b.source_ids.map(String); } catch { /* no body: check everything */ }

  const { data: sources, error } = await db.from("document_sources").select("*, portfolios!inner(user_id)").eq("active", true);
  if (error) return json({ error: error.message }, 500);
  const mine = (sources || []).filter((s: any) => (!callerUserId || s.portfolios.user_id === callerUserId) && (!only || only.includes(s.id)));

  const results: any[] = [];
  for (const s of mine) {
    const now = new Date().toISOString();
    try {
      const { bytes, filename } = await download(s.url);
      const hash = await sha256Hex(bytes);
      const { data: latest } = await db.from("fetched_documents").select("sha256").eq("source_id", s.id)
        .neq("status", "superseded").order("fetched_at", { ascending: false }).limit(1);
      const outcome = decide(latest?.[0]?.sha256 ?? null, hash);
      if (outcome === "new") {
        const { data: row, error: ie } = await db.from("fetched_documents")
          .insert({ source_id: s.id, sha256: hash, byte_size: bytes.length, filename, content: byteaLiteral(bytes), status: "new" })
          .select("id").single();
        if (ie) throw ie;
        // keep only the newest copy's bytes
        await db.from("fetched_documents").update({ status: "superseded", content: null }).eq("source_id", s.id).neq("id", row.id).neq("status", "superseded");
      }
      await db.from("document_sources").update({
        last_checked_at: now, last_status: outcome, last_error: null,
        ...(outcome === "new" ? { last_changed_at: now } : {}),
      }).eq("id", s.id);
      results.push({ source_id: s.id, kind: s.kind, url: s.url.split("documentName=")[1] ?? s.url, outcome, filename });
    } catch (err) {
      const msg = String((err as any)?.message || err);
      await db.from("document_sources").update({ last_checked_at: now, last_status: "failed", last_error: msg }).eq("id", s.id);
      results.push({ source_id: s.id, kind: s.kind, url: s.url, outcome: "failed", error: msg });
    }
  }
  return json({ checked: mine.length, new: results.filter((r) => r.outcome === "new").length, failed: results.filter((r) => r.outcome === "failed").length, results });
});
