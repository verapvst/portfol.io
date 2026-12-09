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

  window.db = window.supabase.createClient(url, anonKey);
})();
