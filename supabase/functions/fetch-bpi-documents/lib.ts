// Pure helpers for fetch-bpi-documents (unit-tested in tests/bpi-documents.test.mjs).

export const MAX_BYTES = 10 * 1024 * 1024;

/** A real PDF starts with "%PDF-". Anything else (an HTML error/block page) is rejected. */
export function looksLikePdf(bytes: Uint8Array): boolean {
  return bytes.length > 8 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
}

/** filename from a Content-Disposition header (RFC 5987 filename*=UTF-8''... or filename="..."). */
export function filenameFromDisposition(h: string | null): string | null {
  if (!h) return null;
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(h);
  if (star) { try { return decodeURIComponent(star[1].trim()); } catch { return star[1].trim(); } }
  const plain = /filename\s*=\s*"?([^";]+)"?/.exec(h);
  return plain ? plain[1].trim() : null;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** PostgREST accepts bytea as a "\x<hex>" string. */
export function byteaLiteral(bytes: Uint8Array): string {
  let s = "\\x";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

/** What to do with a freshly downloaded document, given the hash of the newest stored copy. */
export function decide(latestHash: string | null, newHash: string): "unchanged" | "new" {
  return latestHash === newHash ? "unchanged" : "new";
}
