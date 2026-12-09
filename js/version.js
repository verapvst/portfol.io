/* version.js - guards against a page whose HTML and scripts come from
   DIFFERENT deployments (the failure mode of cache-busting by query string:
   the server ignores ?v=, so an old, still-cached HTML page can pull NEW
   script files after a deploy).
   scripts/stamp-version.cjs writes the same build id into this file and into
   every HTML page's <meta name="app-build">. If they disagree, we re-fetch
   the HTML bypassing the cache and reload once. If it still disagrees (CDN
   lag), show a notice instead of looping.
   Must be the first script on the page. */
window.APP_BUILD = "c0f13f58e8";
(function () {
  var meta = document.querySelector('meta[name="app-build"]');
  if (!meta || meta.content === window.APP_BUILD) return;
  var key = "pf:build-reload:" + window.APP_BUILD;
  try {
    if (!sessionStorage.getItem(key)) {
      sessionStorage.setItem(key, "1");
      fetch(location.href, { cache: "reload" }).catch(function () {}).then(function () { location.reload(); });
      return;
    }
  } catch (e) { /* storage blocked: fall through to the notice */ }
  document.addEventListener("DOMContentLoaded", function () {
    var d = document.createElement("div");
    d.className = "data-warning-banner";
    d.textContent = "A new version was just published and this page is mixing old and new files. Please refresh (Cmd/Ctrl+Shift+R).";
    document.body.prepend(d);
  });
})();
