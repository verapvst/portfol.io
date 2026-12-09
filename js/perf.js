/* perf.js - the ?perf=1 diagnostic. Loaded by version.js only when the mode is
   on (open any page with ?perf=1; ?perf=0 switches it off; it stays on across
   pages in between). Measures; changes nothing about how the page works.

   What it records
   - the page load (first byte, first paint, DOMContentLoaded, load),
   - the data-load phases the app marks with pfMark() (sign-in check, portfolio
     lookup, queries, calculations),
   - every request to the database / edge functions: when it started, how long
     the server took to answer, how long the download took, how big it was,
   - main-thread "long tasks" (work that froze the page for 50 ms or more),
   - when the page last changed on screen.
   The report is plain text with NO money amounts, names or ids, so it can be
   copied and shared. (Each response body is read once extra to measure its
   size; that is the only side effect.) */
(function () {
  if (window.PF_PERF) return;
  const now = () => performance.now();

  /* ---------- requests to the backend ---------- */
  const reqs = [];
  const origFetch = window.fetch;
  const labelFor = (url) => {
    let u; try { u = new URL(url, location.href); } catch (_) { return url.slice(0, 60); }
    const rest = u.pathname.match(/\/rest\/v1\/(rpc\/)?([^/?]+)/);
    if (rest) {
      const off = u.searchParams.get("offset");
      return (rest[1] ? "rpc " : "") + rest[2] + (off && off !== "0" ? ` [offset ${off}]` : "");
    }
    const fn = u.pathname.match(/\/functions\/v1\/([^/?]+)/);
    if (fn) return "function " + fn[1];
    if (/\/auth\/v1\//.test(u.pathname)) return "auth " + u.pathname.split("/auth/v1/")[1];
    return u.pathname;
  };
  window.fetch = function (input) {
    const url = String((input && input.url) || input);
    if (!/\/(rest|auth|functions)\/v1\//.test(url)) return origFetch.apply(this, arguments);
    const rec = { label: labelFor(url), start: now() };
    reqs.push(rec);
    return origFetch.apply(this, arguments).then((res) => {
      rec.headers = now(); rec.status = res.status;
      try {
        res.clone().arrayBuffer().then((b) => { rec.bytes = b.byteLength; rec.done = now(); }, () => { rec.done = now(); });
      } catch (_) { rec.done = now(); }
      return res;
    }, (err) => { rec.headers = rec.done = now(); rec.status = "ERR"; throw err; });
  };

  /* ---------- long tasks, paint, last change on screen ---------- */
  const longTasks = [];
  let fcp = null, lcp = null, lastChange = null, changeCount = 0;
  const observe = (type, fn) => {
    try { new PerformanceObserver((l) => l.getEntries().forEach(fn)).observe({ type, buffered: true }); } catch (_) { /* unsupported here */ }
  };
  observe("longtask", (e) => longTasks.push({ start: e.startTime, dur: e.duration }));
  observe("paint", (e) => { if (e.name === "first-contentful-paint") fcp = e.startTime; });
  observe("largest-contentful-paint", (e) => { lcp = e.startTime; });
  try {
    new MutationObserver(() => { lastChange = now(); changeCount++; })
      .observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  } catch (_) {}

  /* ---------- report ---------- */
  const r0 = (n) => (n == null || isNaN(n) ? "-" : String(Math.round(n)));
  const pad = (s, n) => String(s).padEnd(n);
  const lpad = (s, n) => String(s).padStart(n);
  const kb = (b) => (b == null ? "-" : (b / 1024).toFixed(b < 10240 ? 1 : 0) + " KB");

  function marks() {
    const m = {};
    performance.getEntriesByType("mark").forEach((e) => { if (e.name.startsWith("pf:")) m[e.name.slice(3)] = e.startTime; });
    return m;
  }

  function buildReport() {
    const nav = performance.getEntriesByType("navigation")[0] || {};
    const m = marks();
    const res = performance.getEntriesByType("resource");
    const local = res.filter((r) => r.name.startsWith(location.origin));
    const files = (re) => local.filter((r) => re.test(r.name.split("?")[0]));
    const sum = (arr) => arr.reduce((a, r) => a + (r.encodedBodySize || r.transferSize || 0), 0);
    const lastEnd = (arr) => (arr.length ? Math.max(...arr.map((r) => r.responseEnd)) : null);
    const js = files(/\.js$/), css = files(/\.css$/), vendor = local.filter((r) => /\/vendor\//.test(r.name));
    const signedIn = !!(typeof currentUser === "function" && currentUser());
    const cacheHit = m["data:cache-hit"] != null;
    const conn = navigator.connection || {};
    const L = [];
    const line = (s = "") => L.push(s);

    line("PORTFOL.IO PERF REPORT");
    line(`page: ${location.pathname.split("/").pop() || "index.html"}   build: ${window.APP_BUILD || "?"}   signed in: ${signedIn ? "yes" : "no"}`);
    line(`taken: ${new Date().toISOString().slice(0, 19)}Z   navigation type: ${nav.type || "?"}`);
    line(`browser: ${(navigator.userAgent.match(/(Chrome|Firefox|Version)\/[\d.]+/) || ["?"])[0]}   cores: ${navigator.hardwareConcurrency || "?"}   network: ${conn.effectiveType || "?"} rtt ${conn.rtt ?? "?"} ms down ${conn.downlink ?? "?"} Mbps`);
    line(`data came from cache: ${cacheHit ? "YES (not a cold load)" : "no (fetched)"}`);
    line();

    line("TIMELINE (ms since navigation start)");
    const row = (label, v, note = "") => line(`  ${pad(label, 34)} ${lpad(r0(v), 7)}  ${note}`);
    row("first byte of the page", nav.responseStart);
    row("first contentful paint", fcp);
    row("DOMContentLoaded", nav.domContentLoadedEventEnd);
    row("load event", nav.loadEventEnd);
    row("last script/style file finished", lastEnd([...js, ...css, ...vendor]));
    if (m["auth:start"] != null) { row("sign-in check started", m["auth:start"]); row("sign-in check done", m["auth:ready"], `(${r0(m["auth:ready"] - m["auth:start"])} ms)`); }
    if (m["data:start"] != null) {
      row("data load started", m["data:start"]);
      if (m["live:portfolio-id"] != null) row("  portfolio lookup done", m["live:portfolio-id"], `(${r0(m["live:portfolio-id"] - m["data:start"])} ms)`);
      if (m["live:fetched"] != null) row("  all queries finished", m["live:fetched"], `(${r0(m["live:fetched"] - (m["live:portfolio-id"] ?? m["data:start"]))} ms downloading)`);
      const calcFrom = m["live:fetched"] ?? m["data:start"];
      const calcTo = m["live:computed"] ?? m["public:computed"];
      if (calcTo != null) row("  calculations done", calcTo, `(${r0(calcTo - calcFrom)} ms ${m["live:fetched"] != null ? "computing" : "fetching + computing"})`);
      row("data load finished", m["data:resolved"], m["data:resolved"] != null ? `(${r0(m["data:resolved"] - m["data:start"])} ms in total)` : "(not finished)");
    }
    row("page last changed on screen", lastChange, `(${changeCount} DOM changes)`);
    if (lcp != null) row("largest content painted", lcp);
    line();

    const total = longTasks.reduce((a, t) => a + t.dur, 0);
    const longest = longTasks.reduce((a, t) => (t.dur > a.dur ? t : a), { dur: 0, start: 0 });
    line("MAIN THREAD (page frozen 50 ms or more)");
    line(`  ${longTasks.length} long tasks, ${r0(total)} ms in total; longest ${r0(longest.dur)} ms at ${r0(longest.start)} ms`);
    longTasks.slice().sort((a, b) => b.dur - a.dur).slice(0, 5).forEach((t) => line(`    ${lpad(r0(t.dur), 6)} ms at ${lpad(r0(t.start), 6)} ms`));
    line();

    line("FILES (this site)");
    line(`  scripts: ${js.length} files, ${kb(sum(js))};  styles: ${css.length}, ${kb(sum(css))};  vendor libs: ${vendor.length}, ${kb(sum(vendor))}`);
    const slowFile = local.slice().sort((a, b) => b.duration - a.duration)[0];
    if (slowFile) line(`  slowest file: ${slowFile.name.split("/").pop().split("?")[0]} ${r0(slowFile.duration)} ms`);
    line();

    line(`REQUESTS TO THE DATABASE / FUNCTIONS (${reqs.length})`);
    line(`  ${pad("what", 34)} ${lpad("start", 6)} ${lpad("wait", 6)} ${lpad("load", 6)} ${lpad("size", 9)}  status`);
    reqs.slice().sort((a, b) => a.start - b.start).forEach((q) => {
      line(`  ${pad(q.label.slice(0, 34), 34)} ${lpad(r0(q.start), 6)} ${lpad(q.headers != null ? r0(q.headers - q.start) : "-", 6)} ${lpad(q.done != null && q.headers != null ? r0(q.done - q.headers) : "-", 6)} ${lpad(kb(q.bytes), 9)}  ${q.status ?? "pending"}`);
    });
    if (reqs.length) {
      const pages = {};
      reqs.forEach((q) => { const m2 = q.label.match(/^(.*) \[offset/); if (m2) pages[m2[1]] = (pages[m2[1]] || 1) + 1; });
      const multi = Object.entries(pages).map(([k, n]) => `${k} x${n} pages`);
      if (multi.length) line(`  read in several pages (more than 1000 rows): ${multi.join(", ")}`);
      line(`  total downloaded: ${kb(reqs.reduce((a, q) => a + (q.bytes || 0), 0))}   (start/wait/load in ms; wait = until the server answered, load = download)`);
    }
    line();

    // Plain statement of where the time went; no conclusions drawn.
    const parts = [];
    if (nav.domContentLoadedEventEnd) parts.push(["loading files (until DOMContentLoaded)", nav.domContentLoadedEventEnd]);
    if (m["auth:ready"] != null && m["auth:start"] != null) parts.push(["sign-in check", m["auth:ready"] - m["auth:start"]]);
    if (m["live:portfolio-id"] != null) parts.push(["portfolio lookup", m["live:portfolio-id"] - m["data:start"]]);
    if (m["live:fetched"] != null) parts.push(["queries (downloading)", m["live:fetched"] - m["live:portfolio-id"]]);
    if (m["live:computed"] != null && m["live:fetched"] != null) parts.push(["calculations", m["live:computed"] - m["live:fetched"]]);
    if (m["public:computed"] != null && m["data:start"] != null) parts.push(["data load (public queries + calculations)", m["public:computed"] - m["data:start"]]);
    if (m["data:resolved"] != null && lastChange != null && lastChange > m["data:resolved"]) parts.push(["drawing the page after the data arrived", lastChange - m["data:resolved"]]);
    if (parts.length) {
      parts.sort((a, b) => b[1] - a[1]);
      line("WHERE THE TIME WENT (largest first; phases can overlap)");
      parts.forEach(([k, v]) => line(`  ${lpad(r0(v), 7)} ms  ${k}`));
    }
    return L.join("\n");
  }

  /* ---------- panel ---------- */
  function mount() {
    const box = document.createElement("div");
    box.id = "pf-perf";
    box.style.cssText = "position:fixed;right:14px;bottom:14px;z-index:2147483000;font:12px -apple-system,BlinkMacSystemFont,'SF Pro Text',sans-serif;color:#1d1d1f;";
    const btn = (label, fn, primary) => {
      const b = document.createElement("button");
      b.type = "button"; b.textContent = label; b.onclick = fn;
      b.style.cssText = `border:1px solid ${primary ? "#1d1d1f" : "#d2d2d7"};background:${primary ? "#1d1d1f" : "#fff"};color:${primary ? "#fff" : "#1d1d1f"};border-radius:980px;padding:6px 12px;font:inherit;cursor:pointer;`;
      return b;
    };
    const pill = btn("Perf", () => toggle(true), true);
    const panel = document.createElement("div");
    panel.style.cssText = "display:none;width:min(640px,calc(100vw - 28px));background:rgba(255,255,255,.96);backdrop-filter:blur(12px);border:1px solid #d2d2d7;border-radius:16px;box-shadow:0 12px 40px rgba(0,0,0,.18);padding:12px;";
    const bar = document.createElement("div");
    bar.style.cssText = "display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px;";
    const status = document.createElement("span");
    status.style.cssText = "color:#6e6e73;margin-left:auto;";
    const text = document.createElement("textarea");
    text.readOnly = true; text.spellcheck = false;
    text.style.cssText = "width:100%;height:46vh;box-sizing:border-box;border:1px solid #e5e5ea;border-radius:10px;padding:10px;font:11px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;resize:vertical;white-space:pre;overflow:auto;background:#fafafa;color:#1d1d1f;";
    const refresh = () => { text.value = buildReport(); };
    const copy = async () => {
      refresh();
      try { await navigator.clipboard.writeText(text.value); status.textContent = "Copied - paste it in the chat"; }
      catch (_) { text.select(); status.textContent = "Select-all done: press Cmd/Ctrl+C"; }
    };
    const cold = () => {
      try { window.DataCache && DataCache.clearAll(); } catch (_) {}
      sessionStorage.setItem("pf:perf-cold", "1");
      location.reload();
    };
    const off = () => { localStorage.removeItem("pf:perf"); location.href = location.pathname + "?perf=0"; };
    bar.append(btn("Copy report", copy, true), btn("Refresh", () => { refresh(); status.textContent = "Updated"; }), btn("Cold reload", cold), btn("Turn off", off), btn("Hide", () => toggle(false)), status);
    panel.append(bar, text);
    box.append(panel, pill);
    document.body.appendChild(box);
    function toggle(open) { panel.style.display = open ? "block" : "none"; pill.style.display = open ? "none" : "inline-block"; if (open) refresh(); }
    // refresh once things have settled, so the report is complete without clicking
    [3000, 8000, 15000].forEach((ms) => setTimeout(() => { if (panel.style.display === "block") refresh(); }, ms));
    if (sessionStorage.getItem("pf:perf-cold")) { sessionStorage.removeItem("pf:perf-cold"); setTimeout(() => toggle(true), 4000); }
    window.PF_PERF.refresh = refresh;
  }
  window.PF_PERF = { report: buildReport };
  if (document.body) mount(); else document.addEventListener("DOMContentLoaded", mount);
})();
