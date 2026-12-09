// Portfolio.io — Supabase client init.
// Depends on supabaseConfig.js (window.SUPABASE_CONFIG) and the Supabase
// JS library loaded before this script — see index.html/data-hub.html.
//
// window.db is the single client every page's data-access code should use.
// Stays undefined (with a console warning, not a thrown error) until
// supabaseConfig.js is actually filled in, and pages show an explicit
// "data unavailable" state (never mock numbers presented as real).

(function () {
  const { url, anonKey } = window.SUPABASE_CONFIG || {};

  if (!url || !anonKey) {
    window.dbUnavailableReason = "Supabase isn't configured (js/supabaseConfig.js).";
    console.warn(window.dbUnavailableReason);
    window.db = null;
    return;
  }
  if (!window.supabase || typeof window.supabase.createClient !== "function") {
    window.dbUnavailableReason = "The database client library didn't load.";
    console.warn(window.dbUnavailableReason);
    window.db = null;
    return;
  }

  // Every request gets a deadline: a stalled connection or an overloaded
  // service now becomes an error the page can show, not an endless spinner.
  const REQUEST_TIMEOUT_MS = 20000;
  const FUNCTION_TIMEOUT_MS = 120000; // edge functions (e.g. the broker sync) legitimately take longer
  const timedFetch = (input, init = {}) => {
    const ctrl = new AbortController();
    const isFunction = String(input && input.url || input).includes("/functions/v1/");
    const timer = setTimeout(() => ctrl.abort(new Error("Request timed out")), isFunction ? FUNCTION_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
    if (init.signal) {
      if (init.signal.aborted) ctrl.abort(init.signal.reason);
      else init.signal.addEventListener("abort", () => ctrl.abort(init.signal.reason), { once: true });
    }
    return fetch(input, { ...init, signal: ctrl.signal }).finally(() => clearTimeout(timer));
  };

  window.db = window.supabase.createClient(url, anonKey, { global: { fetch: timedFetch } });
})();
