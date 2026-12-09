/* ============================================================
   shell.js - merged: everything that is the app's persistent chrome
   and interaction plumbing, not dashboard content itself.
   Owner Access (the public/owner access mode), NavigationController
   (LogoButton/Backdrop/Drawer), Topbar, the generic drill-down overlay,
   the info popover, and the click router that ties data-drill-type
   targets to drawer content.
   ============================================================ */

/* ---------- Owner Access -> retired, collapsed into real auth ----------
   This used to be an independent client-side password toggle - its own
   comment used to say plainly it wasn't real access control. Reviewing
   the navigation shell against docs/information-architecture.md §1
   ("one application, not three products stapled together") surfaced a
   real inconsistency: Owner Access and Supabase sign-in were two
   INDEPENDENT flags - you could be signed in with money still masked, or
   signed out with the old password unlocking mock data. The IA doc
   describes exactly one Showcase<->Private continuum. Fixed by deleting
   the password/modal/button entirely and making isOwnerMode() derive
   straight from real auth state - every existing formatMoney()/
   isOwnerMode() call site (KPIs, holdings rows, drill-downs) is
   unchanged; only what backs the answer changed. */

const MONEY_MASK = "······";
const VALUES_VISIBLE_KEY = "portfolio_io_values_visible";

/** Layer 3 (docs/production-architecture.md's three-mode model, extended):
    a real UI privacy toggle *within* an authenticated session, independent
    of sign-in state itself. Signing in already grants real read/write
    access (Layer 2) - this only controls whether money renders on screen
    right now, for the "showing someone Portfol.io in person while signed
    in" case. Defaults to HIDDEN the first time you're ever signed in -
    deliberately, so signing in on a shared/borrowed screen (or signing in
    privately, updating the portfolio, then showing someone the app later)
    never flashes real numbers before you've made an explicit choice to
    reveal them. Explicit choices persist across reloads via localStorage
    (there is exactly one real user of this app, so a shared browser-level
    flag is the right scope - it isn't meant to survive a sign-out/sign-in
    as a different person, which this app doesn't support anyway). This is
    NOT a second authentication layer, by design - it's a display
    preference, and every table it protects is still fully RLS-gated on
    the real Supabase session regardless of this flag's value. */
function valuesVisible() {
  const stored = localStorage.getItem(VALUES_VISIBLE_KEY);
  return stored === "true";
}

/** Reloads on purpose rather than trying to re-render every open page's
    money-showing sections in place - this app has no shared reactivity
    system, and a privacy toggle is an occasional, deliberate action, not
    a hot path worth the per-page wiring a live re-render would need. */
function setValuesVisible(visible) {
  localStorage.setItem(VALUES_VISIBLE_KEY, visible ? "true" : "false");
  window.location.reload();
}

/** Showcase (signed out) always masks money. Signed in, money shows
    UNLESS valuesVisible() has been explicitly toggled off (Layer 3) - the
    real mechanism now, not a separate toggle for the signed-out case, but
    a genuine independent layer on top of it for the signed-in case. No
    separate onOwnerModeChange listener exists - every page already
    re-renders on onAuthChange (auth.js) for its data, and a values-
    visibility change reloads the page outright (see setValuesVisible). */
function isOwnerMode() {
  return !!currentUser() && valuesVisible();
}

/** The one place every absolute money value in the app should be
    formatted through. Showcase masks it; Private is a plain fmtEUR
    passthrough - same signature, so call sites don't change shape
    between the two. The mask is wrapped in its own span so it can be
    styled lighter/smaller than whatever context it's dropped into (a
    KPI's big headline number vs. a small table cell) - see .money-mask
    in components.css. Callers that assign via .textContent (not
    .innerHTML) need to switch to .innerHTML to render this correctly
    instead of the tag as literal text. */
function formatMoney(value, opts) {
  if (isOwnerMode()) return fmtEUR(value, opts);
  // Signed out: the shared lock (private, log in). Signed in with values
  // hidden via the topbar eye toggle: the plain dot mask.
  if (!currentUser()) return lockedHTML({ variant: "inline" });
  return `<span class="money-mask">${MONEY_MASK}</span>`;
}

/** The topbar toggle itself - only rendered when actually signed in
    (a signed-out Showcase visitor already sees masked money via
    isOwnerMode() above; showing them a toggle that does nothing useful
    would be confusing, not helpful). Called again on every auth change
    (initAuthButton wires that up) since sign-in/out changes whether this
    should exist at all - clears the slot first each time so that never
    stacks duplicate buttons. */
function initValuesToggle(container) {
  if (!container) return;
  container.innerHTML = "";
  if (!currentUser()) return;

  const btn = document.createElement("button");
  btn.id = "values-toggle-btn";
  btn.className = "icon-btn glass-quiet";
  const visible = valuesVisible();
  btn.innerHTML = icon(visible ? "eye" : "eyeOff");
  btn.setAttribute("aria-label", visible ? "Hide values" : "Show values");
  btn.title = visible ? "Hide values" : "Show values";
  btn.addEventListener("click", () => setValuesVisible(!valuesVisible()));
  container.appendChild(btn);
}

// indexValueSeries() moved to calculations.js - it's now the shared
// normalization primitive for both portfolio and benchmark series (the
// Performance & Benchmark Engine needs the exact same rebase-to-100
// logic for both), not just a Showcase-mode chart-scale helper. This
// file no longer defines or re-exports it - a stray `window.
// indexValueSeries = indexValueSeries` export left behind after the
// move threw a ReferenceError on every page that loads shell.js
// without also loading calculations.js (accounts.html/costs.html/
// transactions.html - none of them chart anything, so nothing was
// actually broken, but the console error was real and unnecessary).

/* ---------- Navigation: overlay drawer, every breakpoint ----------
   One DOM structure, one behaviour, at every width: #nav-drawer is
   always position:fixed (css/components.css), floating above a dimmed/
   blurred backdrop, never part of #app's layout - opening it never
   pushes or resizes page content, at 375px or 1440px alike. Only the
   drawer's own size/inset varies per breakpoint (see components.css's
   nav media queries) - never the interaction model itself. The trigger
   button lives inside the sticky topbar's own markup (renderTopbar()
   below), not as an independent floating element.

   Grouped per docs/information-architecture.md §2 (Portfolio.io repo) -
   five groups, not a flat list. Portfolio and Research are Showcase-safe
   (shown to everyone); Investments/Operations/Administration are gated
   on being signed in. That's a deliberate simplification: the doc's real
   target is gating Operations/Administration on Edit Mode specifically
   (a time-boxed elevation, not just "signed in") - edit_sessions doesn't
   exist as working code yet, so for now "signed in" is the closest
   honest approximation, not a forgotten distinction. Tighten this the
   same day edit_sessions ships. */

/**
 * href is the real page for pages that exist; everything else stays a
 * "#" placeholder until it's actually built - a dead link reads honestly
 * as "not built yet", a fake href would silently 404.
 */
/** Two-level navigation (approved design, replacing the old flat
    5-group/16-item scrolling list): a primary rail of just 4 categories,
    each opening a contextual panel of its own pages - never all 16
    pages visible at once. Adding a future page (Simulator's eventual
    Monte Carlo/scenario-analysis/optimisation sub-tools) is one more
    entry in the relevant category's items array, never a structural
    change - that future-proofing was the explicit point of this shape. */
/** Icons belong to the CATEGORY now, not the individual page - see
    navItemHTML()/navCategoryHTML() below. Each category icon is chosen
    to read as that area's own identity at a glance (pieChart = your
    portfolio's own composition, wallet = accounts/money movement,
    search = researching products you don't necessarily hold, barChart3
    = analysis/measurement) - subpages are plain text, deliberately not
    given their own icon, so the hierarchy reads as CATEGORY -> pages,
    not sixteen equally-weighted rows. */
const NAV_CATEGORIES = [
  {
    key: "portfolio",
    label: "Portfolio",
    icon: "pieChart",
    items: [
      { label: "Overview", href: "index.html" },
      // Portfolio Detail + Allocation merged into one page (Product &
      // Architecture Re-Think, this session's audit) - both read the
      // exact same getPortfolioDataAuto() data, so two nav entries for
      // "what do I own" was surface area without a real distinction.
      // Labelled "Holdings", not "Portfolio" - the CATEGORY above this
      // item is already "Portfolio" (it covers Overview/Holdings/
      // Performance/Capital, genuinely everything), so a second
      // "Portfolio" one level down for specifically "what do I own"
      // was confusing about which one it meant. File stays
      // portfolio.html - only the nav label and page heading changed,
      // not the URL (avoids breaking any existing link/bookmark to it).
      { label: "Holdings", href: "portfolio.html" },
      // Performance & Capital split (this session): two different
      // questions that used to share one page - Performance is "how has
      // it done" (returns, scope-aware: TWR/XIRR/Annual Returns/
      // Benchmark Comparison/Risk & Quant Metrics), Capital is "how much
      // is here" (Contributions/Invested Capital/Unrealised Gain/
      // Portfolio Value Over Time, always whole-portfolio). Two nav
      // entries, not a tab toggle inside one page, matching how every
      // other top-level question in this app already gets its own page.
      { label: "Performance", href: "performance.html" },
      { label: "Capital", href: "capital.html" },
      // Chronological layer connecting the pages above ("what happened,
      // and when" - the other pages each answer a different, non-
      // chronological question about the same underlying data). A
      // DERIVED view (calendar-events.js), never a new source of truth.
      { label: "Activity", href: "calendar.html" },
    ],
  },
  {
    key: "investments",
    label: "Investments",
    icon: "wallet",
    // Every item is visible signed out (so a visitor sees what exists);
    // each page itself shows the shared locked state for private data.
    items: [
      { label: "Accounts", href: "accounts.html" },
      { label: "Transactions", href: "transactions.html" },
      { label: "Costs", href: "costs.html" },
      { label: "Securities", href: "products.html" },
      { label: "Broker Comparison", href: "brokers.html" },
    ],
  },
  {
    key: "analysis",
    label: "Analysis",
    icon: "barChart3",
    items: [
      { label: "Simulator", href: "simulator.html" },
      { label: "Risk", href: "coming-soon.html?feature=risk", badge: "soon" },
      { label: "Benchmarks", href: "coming-soon.html?feature=benchmarks", badge: "soon" },
      { label: "Market Data", href: "coming-soon.html?feature=market-data", badge: "soon" },
    ],
  },
];

/** System-level utilities, not investment workflow - deliberately kept
    out of the four main categories, shown smaller/muted below a divider
    in the nav. Data Hub is genuinely public - its own page already only
    gates the final "load to database" step behind sign-in
    (js/data-hub.js:dbLoadBlockHTML()), parsing/preview works for anyone,
    so hiding the nav link itself when signed out was never necessary.
    Settings isn't a real page yet (still Coming Soon, same content
    either way), so there's nothing to gate - once it becomes real, it
    should adopt the same gated-preview pattern Transactions already
    uses (js/transactions.js:renderSignedOutState()), not a full nav
    hide. */
const NAV_UTILITIES = [
  { label: "Data Hub", icon: "upload", href: "data-hub.html" },
  { label: "Settings", icon: "settings", href: "coming-soon.html?feature=settings" },
];

/** Active state is which page is actually loaded, not a hardcoded flag -
    otherwise every page but Overview would light up the wrong item. */
function currentPageFile() {
  const path = window.location.pathname;
  return path.slice(path.lastIndexOf("/") + 1) || "index.html";
}

/** currentPageFile() alone can't tell Risk from Benchmarks from
    Settings - they're all coming-soon.html, distinguished only by
    ?feature=. Every nav href comparison needs to match against this,
    not the bare filename, or every coming-soon.html?feature=X page
    (Risk/Benchmarks/Market Data/Simulator/Settings) silently never
    highlights as active. For a plain page (no query string) this is
    identical to currentPageFile() - safe for every other href too. */
function currentPageHref() {
  return currentPageFile() + window.location.search;
}

/** Deliberately no icon here - see NAV_CATEGORIES' own header comment.
    A subpage is a plain indented text row; the icon budget belongs to
    the category button above it (navCategoryHTML). */
function navItemHTML(item) {
  const active = item.href !== "#" && item.href === currentPageHref();
  return `
    <a class="nav-item${active ? " active" : ""}" href="${item.href}">
      <span>${item.label}</span>
      ${item.badge ? `<span class="nav-badge">${item.badge}</span>` : ""}
    </a>`;
}

/** Items actually visible for this category right now - the exact same
    private/discoverable rule the old flat 5-group list used (see the
    git history on this function for that version's own comment), just
    applied per-category instead of per-group. A private category with
    no discoverable items signed out is filtered out of the rail
    entirely by navRailHTML below, exactly like the old empty-group
    case. */
function visibleCategoryItems(category) {
  if (category.private && !currentUser()) {
    return category.items.filter((i) => i.discoverable);
  }
  return category.items;
}

/** Which category the CURRENT PAGE lives in - drives the header's active
    highlight AND which section auto-opens on page load (see
    initNavigation below). Falls back to the first visible category for
    pages that aren't in any category's panel (a Coming Soon page
    reached from a category that's since become hidden, or similar edge
    cases) - never crashes on a page with no match. */
function categoryForCurrentPage() {
  const current = currentPageHref();
  const match = NAV_CATEGORIES.find((c) => visibleCategoryItems(c).some((i) => i.href === current));
  return (match || NAV_CATEGORIES[0]).key;
}

/** One collapsible category section - a header button (toggles open/
    closed, never navigates) plus its pages underneath when expanded.
    Single narrow column, no second panel - back to approximately the
    original sidebar width, per the revised design. hasActivePage marks
    the header even while collapsed, so you can always tell which
    section your current page lives in at a glance. expandedKey is a
    single category key (exclusive-open accordion, not a Set) - only
    one section's pages are ever visible at once, matching the "opening
    one closes the other" behaviour asked for; see the module-level
    expandedCategory below for why this replaced the old multi-open Set. */
function navCategoryHTML(category, expandedKey) {
  const items = visibleCategoryItems(category);
  if (!items.length) return "";
  const isExpanded = expandedKey === category.key;
  const hasActivePage = items.some((i) => i.href === currentPageHref());
  return `
    <div class="nav-accordion-group">
      <button class="nav-accordion-header${hasActivePage ? " has-active" : ""}" type="button" data-category-toggle="${category.key}" aria-expanded="${isExpanded}">
        <span class="nav-accordion-icon">${icon(category.icon)}</span>
        <span class="nav-accordion-label">${category.label}${category.note ? ` <small class="nav-accordion-note">${category.note}</small>` : ""}</span>
        <span class="nav-accordion-chevron${isExpanded ? " expanded" : ""}">${icon("chevronDown")}</span>
      </button>
      <div class="nav-accordion-body"${isExpanded ? "" : " hidden"}>
        ${items.map(navItemHTML).join("")}
      </div>
    </div>`;
}

function navUtilityHTML(u) {
  const active = u.href !== "#" && u.href === currentPageHref();
  return `
    <a class="nav-rail-utility${active ? " active" : ""}" href="${u.href}">
      <span class="nav-icon">${icon(u.icon)}</span>
      <span>${u.label}</span>
    </a>`;
}

// Which ONE category is currently expanded - an exclusive accordion
// (opening one closes whichever else was open), not the old multi-open
// Set. Seeded to the current page's own category on every page load
// (initNavigation below) and on auth change (visible items can change
// which category a page belongs to); a manual click always replaces
// this value outright, never adds to a collection.
let expandedCategory = null;

function renderNav(drawer) {
  const navEl = drawer.querySelector("#sb-nav");
  const categoryBlocks = NAV_CATEGORIES.map((c) => navCategoryHTML(c, expandedCategory)).join("");
  const utilityLinks = NAV_UTILITIES.map(navUtilityHTML).join("");

  navEl.innerHTML = `
    ${categoryBlocks}
    <div class="sb-nav-divider"></div>
    ${utilityLinks}`;

  navEl.querySelectorAll("[data-category-toggle]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.categoryToggle;
      expandedCategory = expandedCategory === key ? null : key;
      renderNav(drawer);
    });
  });

  navEl.querySelectorAll(".nav-item, .nav-rail-utility").forEach((el) => el.addEventListener("click", () => close()));
}

let closeNavDrawer = () => {};
function close() { closeNavDrawer(); }

/** Requires renderTopbar() to already have run - it renders #nav-logo-btn
    as part of its own markup now (see that function). Every page's
    init() calls renderTopbar() before initNavigation() for exactly this
    reason. */
function initNavigation(user) {
  const logoBtn = document.getElementById("nav-logo-btn");

  const backdrop = document.createElement("div");
  backdrop.id = "nav-backdrop";

  const drawer = document.createElement("aside");
  drawer.id = "nav-drawer";
  drawer.className = "glass";
  drawer.setAttribute("role", "dialog");
  drawer.setAttribute("aria-modal", "true");
  drawer.setAttribute("aria-label", "Navigation");
  drawer.innerHTML = `
    <button class="nav-drawer-logo" type="button" aria-label="Close menu">
      <img src="assets/images/logo-wordmark.png" alt="Portfol.io — Fund your future">
    </button>

    <div class="sb-profile glass-quiet">
      <span class="sb-avatar">${user.initial}</span>
      <div class="min-w-0">
        <p class="sb-name truncate">${user.name}</p>
        <p class="sb-role truncate">${user.role}</p>
      </div>
    </div>

    <nav class="sb-nav" id="sb-nav"></nav>`;

  // Always position:fixed (components.css) - appended to body, not
  // #app, since the drawer never participates in page layout at any
  // breakpoint anymore (see this section's header comment).
  document.body.append(backdrop, drawer);

  expandedCategory = categoryForCurrentPage();
  renderNav(drawer);
  onAuthChange(() => { expandedCategory = categoryForCurrentPage(); renderNav(drawer); }, { initial: true });

  const isOpen = () => document.body.classList.contains("nav-open");

  // Opening the drawer never touches expandedCategory - it was already
  // set correctly for the current page on load (above), and re-forcing
  // it here would clobber a category the user manually switched to
  // while browsing this same page view (e.g. opened Research to look
  // around while sitting on an Analysis page). Navigating to a DIFFERENT
  // page is a full page load in this app, which reruns initNavigation()
  // and re-seeds correctly - that's what satisfies "the category
  // containing the active page auto-expands", not this open() call.
  const open = () => {
    document.body.classList.add("nav-open");
    logoBtn.setAttribute("aria-expanded", "true");
    document.addEventListener("keydown", onKey);
  };

  closeNavDrawer = () => {
    document.body.classList.remove("nav-open");
    logoBtn.setAttribute("aria-expanded", "false");
    document.removeEventListener("keydown", onKey);
  };

  const toggle = () => (isOpen() ? closeNavDrawer() : open());
  const onKey = (e) => { if (e.key === "Escape") closeNavDrawer(); };

  logoBtn.addEventListener("click", toggle);
  backdrop.addEventListener("click", closeNavDrawer);
  drawer.querySelector(".nav-drawer-logo").addEventListener("click", closeNavDrawer);
}

/* ---------- Topbar ---------- */

function timeGreeting() {
  const h = new Date().getHours();
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}

/** The menu-trigger button lives here now, not as its own independent
    fixed element (see initNavigation() in this file) - it's part of the
    sticky topbar's permanent chrome, so it belongs in the topbar's own
    markup. initNavigation() finds it by id and wires its click handler;
    it doesn't create it - that's why renderTopbar() has to run before
    initNavigation() in every page's init(), not after (this was the
    other way around before this pass). */
/** Masks the small gap above the sticky topbar (position:sticky leaves
    var(--sp-4) of uncovered space between the true viewport top and
    where the topbar's own box starts) so scrolled-past content can
    never visibly poke above the header - see #topbar-curtain in
    layout.css for the full story. Idempotent (checked once per page,
    every page's init() calls renderTopbar() exactly once) and appended
    to body directly, same reasoning as the nav backdrop/drawer: it
    must never participate in page layout, only float above it. */
function ensureTopbarCurtain() {
  if (document.getElementById("topbar-curtain")) return;
  const curtain = document.createElement("div");
  curtain.id = "topbar-curtain";
  document.body.appendChild(curtain);
}

/** The owner is greeted by name; a visitor just gets the time of day. */
function greetingFor(user) {
  return currentUser() ? `${timeGreeting()}, ${user.greetingName}` : timeGreeting();
}

function renderTopbar(container, user, { heading = "Portfolio Overview", subtitle = "Track, analyze and grow your wealth." } = {}) {
  ensureTopbarCurtain();
  container.innerHTML = `
    <div class="topbar-heading-group">
      <button id="nav-logo-btn" class="nav-logo-btn" type="button" aria-label="Open menu" aria-expanded="false">
        <img src="assets/images/logo-icon.png" alt="Portfol.io">
      </button>
      <div class="topbar-heading">
        <p class="greeting">${greetingFor(user)}</p>
        <h1>${heading}</h1>
        <p>${subtitle}</p>
      </div>
    </div>
    <div class="topbar-actions">
      <div class="search-box glass-quiet">${icon("search")}<span>Search anything…</span><kbd>⌘K</kbd></div>
      <div id="values-toggle-slot"></div>
      <div id="auth-slot"></div>
      <a class="icon-btn glass-quiet" href="index.html" aria-label="Home - Overview" title="Home">${icon("home")}</a>
    </div>`;
  // Auth resolves after first paint - re-greet when it does.
  if (typeof onAuthChange === "function") {
    onAuthChange(() => {
      const el = container.querySelector(".greeting");
      if (el) el.textContent = greetingFor(user);
    }, { initial: true });
  }
}

/* ---------- Drill-down drawer ----------
   Generic slide-in drawer shell - the one piece of UI every future detail
   page (Product Profile, Region Breakdown, Performance Page, ...) will
   render into. This only knows how to open/close/populate a panel; it
   has no opinion about what goes inside. See drillDown() below for the
   target -> content mapping. */

function initDrawer() {
  if (document.getElementById("drawer-root")) return;

  const root = document.createElement("div");
  root.id = "drawer-root";
  root.innerHTML = `
    <div id="drawer-backdrop"></div>
    <aside id="drawer-panel" class="glass" role="dialog" aria-modal="true">
      <button id="drawer-close" class="icon-btn glass-quiet" aria-label="Close">${icon("close")}</button>
      <div id="drawer-body"></div>
    </aside>`;
  document.body.appendChild(root);

  const close = () => {
    root.classList.remove("open");
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (e) => { if (e.key === "Escape") close(); };

  root.querySelector("#drawer-backdrop").addEventListener("click", close);
  root.querySelector("#drawer-close").addEventListener("click", close);
  window.closeDrawer = close;

  window.openDrawer = ({ icon: iconName, title, subtitle, bodyHTML }) => {
    root.querySelector("#drawer-body").innerHTML = `
      <div class="drawer-header">
        <span class="drawer-icon glass-quiet">${icon(iconName || "activity")}</span>
        <div>
          <h2 class="drawer-title">${title}</h2>
          ${subtitle ? `<p class="drawer-subtitle">${subtitle}</p>` : ""}
        </div>
      </div>
      <div class="drawer-content">${bodyHTML}</div>`;
    root.classList.add("open");
    document.addEventListener("keydown", onKey);
  };
}

/* ---------- Info popover ----------
   The (i) icon is gone - the title itself is the trigger. Any element
   carrying data-info (.card-header-title for section cards, .kpi-label
   for the KPI row) opens the same Definition/Calculation/Source popover;
   only the affordance changed, not the content or the drill-down click
   handler it has to coexist with (see initDrillDown below, which
   ignores clicks inside [data-info] for exactly this reason). These
   strings describe this app's actual logic (repository.js) - not
   invented documentation. */

const METRIC_DOCS = {
  "portfolio-value": {
    definition: "Current market value of all holdings across every account.",
    calculation: "Sum of the latest market value of every position (BPI Dinâmico + the Trading212 sleeve).",
    source: "portfolio.holdings, via the repository. Real figures established from BPI NAV data and Trading212 positions.",
  },
  "investment-return": {
    definition: "Time-Weighted Return (TWR) since inception - how the investment performed, isolated from deposit timing/size. The Unrealised Gain shown underneath is a different question (\"what fraction of my money is currently profit\") and is deliberately not the same number.",
    calculation: "Chain-linked return on the money actually invested - not gain ÷ invested (that formula dilutes toward 0% every time fresh capital is added, which is why it's shown separately as Unrealised Gain, never as this headline).",
    source: "analytics.performance.totalReturnPct (TWR, the headline) and .unrealisedGain / .unrealisedGainPct (the sub-line).",
  },
  "investor-return": {
    definition: "XIRR (Money-Weighted Return, annualised) - what you personally earned, given exactly when and how much you deposited. A genuinely different question from Investment Return (TWR): that one measures the investment cash-flow-neutral, this one is sensitive to your own timing on purpose.",
    calculation: "The annual rate that makes every real cash flow (each contribution as a negative flow, current value as a hypothetical payout today) net to zero in present-value terms - the standard XIRR definition. It reads much smaller than Investment Return's +34.40% not because something's wrong, but because that figure is cumulative (total since 2017) while this one is annualised (per year) - they're on different time bases by definition, not disagreeing about the same thing.",
    source: "analytics.performance.investorReturnPct/investorReturnAvailable, computed by repository.js:xirr() over the real dated cash flows plus the current total value as a hypothetical terminal payout. investorReturnAvailable is false with fewer than 2 cash flows, shown as insufficient history rather than a fabricated 0%.",
  },
  "ytd-return": {
    definition: "Time-Weighted Return for the latest calendar year the data covers - the same TWR methodology as Portfolio Return, just sliced to Jan 1 of that year through the latest real observation, not since inception.",
    calculation: "Chain-linked return over the current year's own sub-periods (calculations.js:scopedAnnualReturns()/annualReturns()) - never a naive (latest value / Jan-1 value - 1) on raw €, which would ignore contribution timing within the year.",
    source: "analytics.performance.yearlyReturns, keyed by year - shows the most recent year the data actually has an observation for, not wall-clock \"this year\", so it stays honest if valuations haven't been updated recently.",
  },
  "net-invested": {
    definition: "Capital actually contributed, excluding any gain or loss - a capital-flow figure, not a performance one.",
    calculation: "Sum of all contributions since the first subscription, minus any withdrawals (none on record).",
    source: "analytics.performance.investedCapital, dated from the BPI Dinâmico subscription (2017-06-21).",
  },
  "cash-available": {
    definition: "Uninvested cash sitting in an account, ready to deploy.",
    calculation: "Portfolio value minus the market value of all holdings.",
    source: "portfolio.cash. Currently €0 - every euro is invested, nothing idle.",
  },
  "investment-performance": {
    definition: "Time-Weighted Return (TWR) since inception - how the investment strategy performed, isolated from when or how much was deposited. Deliberately not the same question as Portfolio Value (\"what do I have\"), Investor Return / XIRR (\"what did I personally gain, given when I put money in\") - or a security's own market price return: this is computed from every holding's recorded Valuations, which already net out fees and distributions the way a raw price series never would, so the two numbers can legitimately differ even for a single-holding portfolio. A security's own price history (once daily_prices is live) belongs on that security's own page, not here.",
    calculation: "Portfolio-level chain-linked TWR - NOT one holding's own trajectory standing in for the whole portfolio, and NOT each holding's own return separately calculated and blended. Sub-periods are bounded by external cash-flow dates (a deposit or withdrawal); at each boundary, every holding's value is looked up via its nearest real observation on or before that date (never a future one, never interpolated) and summed into a total - that total already reflects each holding's historical weight, so there's no separate weighting step. Sub-period returns are then chained: (1+r1)×(1+r2)×...−1. This is an honest approximation using available valuation snapshots, not daily-continuous institutional-grade TWR - precision in any given stretch is bounded by whichever holding has the sparsest valuation history relevant to it. A holding with no observation yet contributes exactly 0 (it wasn't part of the portfolio), never a guess.",
    source: "history.valueSeries + analytics.performance.totalReturnPct/totalReturnAvailable, computed by js/calculations.js:scopedPerformance() (chain-linked Modified Dietz over valueOfSecurityAsOf() lookups on live Valuations) - chainLinkedPortfolioReturn() is the older engine this superseded and is now only used by the Showcase mock's own yearlyReturns (0031: the signed-out public path reads the real signed-in-computed TWR/XIRR from public_performance_snapshot instead of recomputing a cruder one). Chart points are all real:true on the live path (every plotted date is a genuine observed total from Supabase's `valuations` table, never a fabricated smoothing point) - the real:false/dashed/interpolated treatment exists for js/calculations.js:deriveNormalizedDailySeries()'s disclosed geometric smoothing between real sub-period returns (charting only, never fed back into any calculation) and for the Showcase mock's own same-shape fallback series, not for live valuation data itself. totalReturnAvailable is false when there isn't yet at least one external cash flow with a valuation after it, in which case this shows as insufficient history rather than a fabricated 0%. At portfolio scope, only deposit/withdrawal transactions count as external cash flow (PORTFOLIO_EXTERNAL_CASH_FLOW_TYPES) - a buy/sell no longer inflates the headline return, resolving the earlier limitation this popover used to describe.",
  },
  "portfolio-allocation": {
    definition: "How the portfolio splits by asset class, product, or account.",
    calculation: "Each holding's market value divided by total portfolio value, grouped by the selected dimension. Asset Class blends BPI Dinâmico's own internal split (Liquidez/Obrigações/Ações/Outros Investimentos) with the Trading212 sleeve (100% equity), scaled by each product's share of the total portfolio.",
    source: "portfolio.holdings and portfolio.accounts, plus BPI Dinâmico's real internal split from the workbook's Allocations sheet (source: BPI Ficha Mensal, June 2026).",
  },
  "allocation-asset-class": {
    definition: "How the portfolio splits across broad asset classes (Equities, Bonds, Cash, Alternatives) - the highest-level view of what kind of risk the portfolio is actually taking, independent of which product or account holds it.",
    calculation: "Each holding's REAL, LIVE weight blended with its own known composition (a per-security lookup, not a stored portfolio-level percentage) and summed per class. A fund-of-funds (e.g. BPI Dinâmico, BPI Universal) contributes its own disclosed internal split scaled by its own weight - each fund is kept separate here (see this metric's drill-down for the per-holding breakdown), never blended into one combined \"BPI\" number. A holding with no known composition yet falls into \"Unclassified\", never a guessed split. Recomputed from current positions on every load.",
    source: "analytics.js:computeAssetClassAllocation(), from portfolio.holdings + each security's own split in security_details (alloc_*_pct - kept current by the BPI Ficha Mensal import in Data Hub; the same rows the signed-out view reads). A hard-coded fallback table is used only for a security with no complete split on file.",
  },
  "allocation-security": {
    definition: "Weight of every individual holding (fund, ETF, stock, cash) as a share of the current scope's value (All Portfolio, or just the selected account) - the most granular view, one step up from this same page's own Holdings table.",
    calculation: "Each holding's latest market value ÷ the current scope's total value, ranked descending - same figures as the Holdings table's own Weight column, recomputed relative to the account subtotal once scoped to one account (js/portfolio.js:scopedHoldings()) - shown here as a ranked view, not a second computation.",
    source: "portfolio.holdings (Transactions + Valuations via js/calculations.js) - never a stored allocation table.",
  },
  "allocation-account": {
    definition: "How the portfolio splits across the accounts/brokers it's actually held in - a custody view, not a risk one (two accounts can hold the exact same underlying asset class or security).",
    calculation: "Sum of each account's holdings' current market value ÷ current total portfolio value.",
    source: "analytics.accountAllocation, derived from portfolio.accounts + portfolio.holdings - recalculated every load, never stored.",
  },
  "allocation-concentration": {
    definition: "How much of the portfolio sits in its largest few positions - a diversification signal (is this portfolio really spread out, or effectively one bet), not a performance one.",
    calculation: "Holdings ranked by current weight, descending; cumulative weight of the top 1, top 3 and top 5 shown alongside the full ranked list. A portfolio with very few holdings (as here) will legitimately show high concentration - that's a real structural fact, not a warning about data quality.",
    source: "analytics.productAllocation, re-ranked and summed on this page - no separate stored \"concentration\" figure exists anywhere.",
  },
  "exposure-country": {
    definition: "Which countries the portfolio's holdings are exposed to - fully real, no illustrative or placeholder entries. Two layers: each security's own Exposure Country (Detailed Portfolio), plus a real look-through decomposition for securities whose mandate is a broad index (World / Emerging Markets) rather than one country. This is look-through exposure, not a security's own stated region/mandate (a separate field, docs/migration-plan.md §2.2's securities.region - not shown here) - the two answer different questions and are deliberately never merged into one number, per docs/migration-plan.md §2.2.",
    calculation: "Each invested security's own country composition, weighted by its current share of the invested (non-cash) portfolio. BPI funds use their latest Carteira Detalhada snapshot (share of market value per country); ETFs use the index's published country weights, where only the top countries are itemised. Weight that only has a region-level label (a World or Europe fund, an ETF's un-itemised remainder, an Unknown) is spread by an explicit proxy over the countries the rest of the portfolio is reported in, so every euro has a country; the share that is estimated is shown as \"est.\" and itemised per security in each country's detail.",
    source: "public_portfolio_geography() (migrations 0035/0036): detailed_portfolio_holdings (latest BPI report per fund) + security_country_exposure (MSCI/justETF country weights, as-of date stored per row). Same function feeds the signed-out and signed-in views."
  },
  "exposure-region": {
    definition: "The same portfolio, classified by region instead of country - not derived from the Country tab, from the same Detailed Portfolio source at its own (coarser) dimension. This is still look-through Exposure Region (Detailed Portfolio), not each security's own stated region/mandate (securities.region, a separate field per docs/migration-plan.md §2.2, not shown here) - despite the shared word \"region\", these are never merged.",
    calculation: "Aggregated directly from every security's Exposure Region classification. Categories like \"World\" or \"Unknown\" are real region-level facts about holdings that were never country-specific to begin with (a global tracker fund, or a security that couldn't be classified) - not a residual bucket for map-plotting leftovers. Deliberately unaffected by the Country tab's look-through decomposition: a fund classified \"World\" stays counted as World here even though its real US weight now shows up under United States on the Country tab - both are correct answers to different questions.",
    source: "analytics.regions, aggregated from 02_Portfolio Workbook.xlsx's Detailed Portfolio (Exposure Region column).",
  },
  "exposure-currency": {
    definition: "Which currencies the portfolio's money is economically exposed to. A world-equity ETF priced in EUR still shows its USD, JPY and GBP exposure here - but a EUR-hedged share class or a euro bond fund counts as EUR, and gold and commodities as USD.",
    calculation: "Each underlying position of a fund (invested, non-cash) either carries its own currency - EUR for EUR-hedged share classes and euro bond funds, USD for gold, commodities and USD paper - or, if it is unhedged, follows its countries: each country's weight in that country's currency (euro-area countries -> EUR). The classification of every position is stored with the fund's detailed portfolio.",
    source: "analytics.currency, derived from analytics.countries (public_portfolio_geography()).",
  },
  "cost-basis": {
    definition: "What was actually paid for a position, still attributable to the units currently held - not what the position is worth today (see Market Value), and not the total ever paid in (a sold portion's cost leaves with it).",
    calculation: "Average-cost method: total amount spent across every buy transaction for that security, reduced proportionally by the average cost-per-unit for any units later sold. A security with no sell on record needs no per-unit tracking at all - its cost basis is simply everything paid in so far.",
    source: "js/calculations.js:costBasisFromTransactions(), over that security's own Transactions (type='buy'/'sell', amount, units) - the one shared implementation both the mock and live Supabase path call, never recomputed per page.",
  },
  "unrealised-pnl": {
    definition: "The paper gain or loss on a position if it were sold today at its latest known value - \"unrealised\" because nothing has actually been sold yet.",
    calculation: "Market Value minus Cost Basis, and that difference as a percentage of Cost Basis.",
    source: "js/calculations.js:unrealisedPnL(value, costBasis) - value from the latest Valuation, cost basis from costBasisFromTransactions() above. Shown as unavailable (never €0) when cost basis itself can't be determined, e.g. a sell exists but no unit count was ever recorded for it.",
  },
  "annual-returns": {
    definition: "Time-Weighted Return for each calendar year, and the current year to date - a different view of the same headline TWR above, not a separate metric. Average of the yearly figures shown here is NOT the same number as the since-inception TWR itself (arithmetic mean vs. compounded/chain-linked) - the two answer different questions and shouldn't be expected to match.",
    calculation: "The same chain-linked TWR calculation as the headline number (js/calculations.js:chainLinkedPortfolioReturn()), sliced at each Dec-31/Jan-1 boundary (annualReturns()) rather than recomputed - splitting the since-inception chain into years never changes its total. A year shows as \"no growth signal yet\" rather than a flat 0% when there's a real gap in dated observations spanning that whole year (nearest-prior carries the same value across the gap) - that's an honest data-availability limitation, not a claim the portfolio didn't move that year.",
    source: "analytics.performance.yearlyReturns, computed from the same Valuations/cash-flow data as the headline TWR - see that metric's own info popover for the full methodology and its documented limitations.",
  },
  "benchmark-comparison": {
    definition: "How the portfolio's cash-flow-neutral performance compares to the real S&P 500 (SPX) and Nasdaq-100 (NDX) INDEX levels over the same real, overlapping period - both normalized to 100 at their shared start, so the lines answer \"if everything started equal, how did each grow\", never distorted by how much money you've deposited. These are the actual indices, not an ETF proxy (SPY/QQQ) - see benchmark-index-level for why that distinction matters.",
    calculation: "Portfolio: calculations.js:scopedPerformance()'s own normalized daily index (Modified Dietz chain-linking, external cash flows removed). Benchmarks: real index levels from benchmark_history, clipped to the overlapping window and rebased the same way (calculations.js:buildComparisonSeries()) - one normalization function for both, not two that could quietly disagree.",
    source: "benchmark_history (supabase/migrations/0018/0019) - a historical CSV import (Investing.com-style export), 2017-02 through 2026-08, MONTHLY observations (frequency='monthly' on every row - never treated as daily coverage). PRICE return (not dividend-adjusted), never presented as total return. No free automated daily index feed exists today (Alpha Vantage's free tier only covers tradeable tickers like SPY/QQQ, not raw SPX/NDX) - this updates by periodic re-import, not a nightly cron, until a provider is found. Shown honestly as \"insufficient history\" whenever real coverage is too thin, never a fabricated or estimated line.",
  },
  "benchmark-index-level": {
    definition: "S&P 500 and Nasdaq-100 are tracked here as real INDEX levels (SPX/NDX) - the actual index, not an ETF that merely tracks it (like SPY or QQQ). An index has no expense ratio, no tracking error, and no traded price of its own - it's a calculated number, which is exactly what makes it the textbook-correct benchmark to compare investment performance against.",
    calculation: "No calculation - index_level is stored exactly as received from the source, never recomputed or adjusted here. Performance is derived at read time, same as everywhere else in this app: Index Level(t) / Index Level(t-1) - 1, chain-linked across every real observation.",
    source: "benchmarks.instrument_type = 'index', benchmarks.symbol = 'SPX'/'NDX' (supabase/migrations/0018). An earlier version of this table used SPY/QQQ ETF prices as a proxy (Alpha Vantage's free tier has no raw index symbol) - that data was replaced, not extended, once real index-level history became available, since mixing ETF-price and index-level scales in one series would corrupt every return calculated across the seam.",
  },
  "account-performance": {
    definition: "How one account (BPI, Trading 212, ...), strategy (a securities.sub_portfolio tag like \"Global Tilts\"), or individual security has performed on its own - cash-flow-neutral, so its return isn't inflated just because you've put more money into it. Value (how much you have there) and Performance (how well it's done) are shown as two separate facts, never combined into one misleading figure.",
    calculation: "calculations.js:scopedPerformance() - the same Modified Dietz chain-linking engine the portfolio-level headline TWR uses, re-scoped to just this account/strategy/security's own holdings and transactions (deposit/withdrawal/buy/sell all count as external to this scope, even a buy funded from elsewhere in the same portfolio). Windowed by the period row above (1W/1M/3M/6M/YTD/1Y/Since Inception) using the SAME normalized daily index, never a second calculation - see js/performance.js:windowedReturnFromDailySeries().",
    source: "analytics.performance.accountPerformance / strategyPerformance / securityPerformance, computed in analytics.js from the same valuations/transactions as everything else - one engine, not a page-local recalculation. \"Insufficient history\" shows instead of a fabricated 0% when this scope has fewer than 2 dated observations yet, or (for accounts, calculations.js:MIN_DAYS_FOR_ACCOUNT_RETURN) fewer than 30 real days of history - a brand-new account's first return is real but overconfident to headline this early, added after Trading 212's own first 11 days produced exactly that case.",
  },
  "contributions": {
    definition: "How much money you've personally put in, separate from how well it's performed (Performance & Capital split - this card lives on the Capital page, returns live on Performance). Total Contributions/Withdrawals are real deposit/withdrawal transactions only - a Buy is NOT counted here, since it's an internal move from cash into a security, not new money entering the portfolio (see calculations.js:PORTFOLIO_EXTERNAL_CASH_FLOW_TYPES). Investment Gains = Current Value − Net Contributions, a genuinely different figure from Unrealised Gain further down this same card (which is measured against Invested Capital/cost basis, not net external cash flow) - both are correct, they answer different questions.",
    calculation: "netContributions = contributionsTotal − withdrawalsTotal; investmentGains = totalValue − netContributions; unrealisedGain = totalValue − investedCapital. No new calculation engine - every input is a field analytics.js already computes.",
    source: "analytics.performance.contributionsTotal/withdrawalsTotal/totalValue/investedCapital/unrealisedGain. If no deposit/withdrawal transactions are recorded yet, Net Contributions reads €0 and Investment Gains equals the portfolio's full value - flagged with an explicit note rather than presented as a real growth figure.",
  },
  "quant-risk-metrics": {
    definition: "How the portfolio behaved statistically, not just what it returned - Volatility and Max Drawdown describe how bumpy the ride was, Sharpe and Sortino ask whether the return was worth that bumpiness, Beta/Alpha/Correlation ask how the portfolio moved relative to the S&P 500. Each tile shows its own honest \"Insufficient history\" independently - a metric needing more real data than another isn't blocked by that other one.",
    calculation: "Volatility: sample standard deviation of the portfolio's own REAL period-over-period returns (the same cash-flow-neutral chain-linked sub-periods the headline TWR is built from, never the smoothed daily chart line - see calculations.js:scopedVolatility()'s own comment for why), annualised by √(periods/year) using those periods' actual average length. Max Drawdown: worst peak-to-trough decline over the real chain of period-end values (calculations.js:scopedMaxDrawdown()). Sharpe/Sortino: (annualised return − risk-free rate) ÷ annualised (Sortino: downside-only) volatility - annualised return uses the same geometric CAGR technique as a security's own CAGR figure, gated the same way (≥180 real days). Beta/Correlation: covariance/regression between the portfolio's smoothed daily index and the S&P 500's real monthly index level, aligned on the benchmark's own dates (calculations.js:alignedReturnPairs()/betaAlphaCorrelation()). Alpha: the portfolio's annualised excess return over what CAPM (risk-free + β×(benchmark − risk-free)) would predict.",
    source: "analytics.performance.quant, computed by js/calculations.js:scopedQuantMetrics() from scopedPerformance()'s own subPeriods/dailySeries, the S&P 500's real index_level history (benchmark_history), and js/db.js:getRiskFreeRates() (supabase/migrations/0021, US 3-month Treasury yield via Alpha Vantage TREASURY_YIELD). Each statistic is independently gated on its own minimum real-observation count (calculations.js:QUANT_ANALYTICS_THRESHOLDS) - never a number computed from too little real data to mean anything.",
  },
  "portfolio": {
    definition: "What you own, and how it's distributed - across every account, or scoped to just one (BPI / Trading 212). Never how it's performing (see Performance, kept strictly separate per the Product & Architecture Re-Think audit - this page used to carry a per-account return; removed on purpose, not an oversight). Showcase shows structure and weight only; Private adds market value, average cost basis and unrealised P&L.",
    calculation: "Holdings are never edited directly - each row is derived from Transactions (units bought/sold) and Valuations (latest known value) per security, per docs/migration-plan.md §3.1. Avg. Cost Basis and Unrealised P&L use the average-cost method over that security's own buy/sell transactions - a security with no sell on record needs no per-unit tracking at all, its cost basis is simply everything paid in so far. When scoped to one account, every weight (Holdings, Top Concentrations, Security Allocation) is recomputed relative to that account's own subtotal, never the whole portfolio's.",
    source: "portfolio.holdings, computed by js/calculations.js:costBasisFromTransactions()/unrealisedPnL() from transactions + valuations - the same shared functions Performance reads from, never a page-local recomputation. Asset Class/Account Allocation/Geographic Exposure stay All-Portfolio-only - their source data (assetClassAllocation/regions/countries/currency) isn't split by account yet (still repository.js's not-yet-migrated import, see analytics.js's own header comment).",
  },
  "top-holdings": {
    definition: "The portfolio's five largest positions by weight.",
    calculation: "All holdings sorted by weight, descending, top 5 kept.",
    source: "portfolio.holdings.",
  },
  "portfolio-health": {
    definition: "Objective structural facts about the portfolio - not a fabricated health score.",
    calculation: "Plain counts (holdings, accounts, transactions, countries, asset classes, currencies) and two ratios (largest position weight, cash ratio).",
    source: "analytics.health, computed from portfolio/analytics - nothing stored.",
  },
  "portfolio-insights": {
    definition: "Rule-based observations about the portfolio - never AI-generated commentary.",
    calculation: "Each sentence is the output of one fixed rule (e.g. \"largest position\", \"concentration if >50%\", \"cash below 5%\") evaluated against the current data.",
    source: "ui.js:buildInsights().",
  },
  "product-library": {
    definition: "Every product with research data on file - funds, ETFs, PPRs and unit-linked insurance products, whether or not you actually hold them. A research tool, distinct from Portfolio Detail (\"what do I have\").",
    calculation: "No calculation - a filtered/sorted view of security_details joined to securities. Products you actually hold (per Transactions) are marked \"Held\"; everything else is research-only.",
    source: "supabase/migrations/0005_product_database.sql / 0006_seed_products_and_brokers.sql - real figures transcribed from the old Portfol.io app's Excel-derived master database (18 products), not estimated. Authenticated-only for now, see that migration's own RLS comment for why.",
  },
  "broker-comparison": {
    definition: "Real costs, investor protection, and platform-quality scores for 10 brokers - a comparison tool, not a recommendation. Which broker fits you best depends on how you invest (small/frequent trades vs. large/infrequent, EUR-only vs. multi-currency, beginner vs. advanced), which this page deliberately doesn't decide for you.",
    calculation: "No calculation on the cost/protection facts - transcribed directly from each broker's own disclosed terms. The six scores (Cost/Safety/Beginner/Advanced/Tax simplicity/UX) are the old Portfol.io app's own curated 1-10 ratings, carried over as-is, not recomputed.",
    source: "supabase/migrations/0006_seed_products_and_brokers.sql - real figures transcribed from the old Portfol.io app's Excel-derived master database (10 brokers), not estimated. Authenticated-only for now, same as Securities.",
  },
  "product-score": {
    definition: "A 0-100 scorecard across nine dimensions - cost, tax efficiency, diversification, liquidity, transparency, scale, risk-adjusted efficiency, risk, and return. A scoring model, not a verdict: a low score on one dimension means \"know this about it\", not \"don't buy this\" - that's why every dimension is shown, not just the overall number.",
    calculation: "Each dimension is 0-100 from the product's own real data (e.g. Cost = 100 - (TER/2.8)×100; Return = 5Y return, or 3Y, or assumed gross return ÷14 ×100). Overall is their weighted average - weights unchanged from the original: cost and return matter most (1.3x each), scale matters least (0.6x).",
    source: "js/calculations.js:productScore(), ported verbatim (weights and thresholds unchanged) from the old Portfol.io engine's productScores() - see docs/legacy-feature-inventory.md's \"Product scoring\" row.",
  },
  "cost-drag": {
    definition: "The cumulative lifetime impact of this product's annual fee, as a percentage of what the investment would be worth with zero fees - a different question from the TER itself, and easy to conflate with it. A small annual fee compounds into a much larger lifetime number the longer money stays invested.",
    calculation: "((1+gross)^years - (1+gross-TER)^years) / (1+gross)^years × 100, using the product's own assumed gross return and TER over the horizon you choose here - never a flat \"~20%\" constant applied to every product.",
    source: "js/calculations.js:costDrag(), fed by this product's assumed_gross_return_pct/ter_pct (security_details).",
  },
  "your-return": {
    definition: "How YOUR position in this security has actually performed - your own buys/sells and valuation history, cash-flow-neutral (a second purchase of this security doesn't inflate the return, per the Performance & Benchmark Engine plan). A genuinely different question from Market-Price Performance below (how the security itself traded) and from Performance & Risk (this product's own researched/estimated figures) - the three can and do diverge, and that divergence is real information, not a bug.",
    calculation: "js/calculations.js:scopedPerformance(), level:'security' - the same Modified Dietz chain-linking engine the portfolio and account-level TWR use, scoped to just this security's own valuation history and buy/sell transactions.",
    source: "data.portfolio.holdings[].returnPct/.returnAvailable, computed once in analytics.js and read here - never recalculated on this page. \"Insufficient history\" shows instead of a fabricated 0% when fewer than 2 dated observations exist yet for this security.",
  },
  "security-market-performance": {
    definition: "How the SECURITY ITSELF performed as a real market-priced instrument - a different question from Performance & Risk above (this product's own researched/estimated figures) and from Portfolio Detail (how YOUR position performed, given your own purchase timing and cash flows). Only shown for exchange-traded securities with a verified market-data provider symbol - BPI Dinâmico and similar manually-valued holdings show an honest \"unavailable\" state instead, never a fabricated or borrowed figure.",
    calculation: "Price return only (close-to-close), never adjusted_close - kept distinct in the underlying data for when a distributing (non-Accumulating) security needs true total-return figures later. Since Data Available / YTD / 1Y / CAGR all anchor to the security's own first and latest REAL observations, never a synthesized Jan-1 or \"as of today\" price - a security with only ~1 year of history correctly shows a 1-year figure, never a fabricated multi-year one. Every metric's \"as of\"/period dates come from daily_prices.date (the market's own date, when the price was actually true) - kept distinct from \"Imported\" (daily_prices.fetched_at, when Portfol.io's collector actually stored the row). For this automated pipeline there's no separate manual-confirmation step, so \"Imported\" doubles as the closest thing to \"last updated\" here - not a second, invented timestamp.",
    source: "js/calculations.js:securityMarketAnalytics(), reading js/db.js:getHistoricalPrices() (daily_prices, EODHD) - provider-agnostic by design, the calculation layer never references EODHD directly; the \"EODHD\"/source label shown is read straight from daily_prices.source, not hardcoded in calculations.js.",
  },
  "security-since-data-available": {
    definition: "The security's own price return over its entire available history - not \"since inception\" (this app reserves that term for the PORTFOLIO's own start date, a different concept). The one return figure that's computable the moment any 2 real observations exist.",
    calculation: "(latest close ÷ first close - 1) × 100, both anchors being the security's own first and latest REAL observations (never synthesized). Price return (close), not adjusted/total return - see this card's own info popover for why the two are currently expected to coincide. Cumulative over the period, not annualised - see CAGR for the annualised version of this same span. Minimum: 2 observations.",
    source: "js/calculations.js:securitySinceDataAvailableReturn(), reading js/db.js:getHistoricalPrices() - currency and source shown are read from the security's own record and daily_prices.source.",
  },
  "security-ytd-return": {
    definition: "Calendar year-to-date price return, from the first real observation on/after 1 Jan of the current year through the latest real observation - never a fabricated 1-Jan price if the security's own data starts later in the year.",
    calculation: "(latest close ÷ first close-on-or-after-Jan-1 - 1) × 100. Price return (close), not adjusted/total return. \"As of\" is the latest real market observation, never today's calendar date if data is a day stale.",
    source: "js/calculations.js:securityYtdReturn(), reading js/db.js:getHistoricalPrices().",
  },
  "security-1y-return": {
    definition: "Trailing 1-year price return - only shown once real coverage spans close to a full year (350+ days), so a security with a few months of history is never mislabelled \"1Y Return\" over a shorter window.",
    calculation: "(latest close ÷ closest-available-close-365-days-earlier - 1) × 100. Price return (close), not adjusted/total return. Minimum: earliest observation at least 350 days before the latest. Threshold lives in js/calculations.js:SECURITY_ANALYTICS_THRESHOLDS.",
    source: "js/calculations.js:securityOneYearReturn(), reading js/db.js:getHistoricalPrices().",
  },
  "security-cagr": {
    definition: "The annualised (compounded) growth rate over the security's full available history - a genuinely different number from \"average annual return\" (the arithmetic mean of individual calendar-year returns, not yet shown anywhere - that needs at least 2 full calendar years of data, which no currently tracked security has). Never called \"Average Annual Return\" for this reason.",
    calculation: "(latest close ÷ first close) ^ (365 ÷ days elapsed) - 1, × 100. Price return (close) basis. Only computed once at least 180 days separate the two anchors - annualising a shorter window amplifies noise into a meaningless figure (a 5% move over 30 days would annualise past +900%). Threshold lives in js/calculations.js:SECURITY_ANALYTICS_THRESHOLDS.",
    source: "js/calculations.js:securityCAGR(), reading js/db.js:getHistoricalPrices().",
  },
  "security-volatility": {
    definition: "How much this security's daily price has bounced around, annualised - a measure of how bumpy the ride has been, not a prediction of future risk. Only shown once at least 60 real daily observations exist (~3 months); below that, a handful of outlier days would dominate the number.",
    calculation: "Sample standard deviation (n-1) of daily close-to-close returns, × √252 - the standard annualisation convention (252 = trading days/year). Price return (close) basis, not adjusted/total return. Thresholds live in js/calculations.js:SECURITY_ANALYTICS_THRESHOLDS, not hardcoded inline.",
    source: "js/calculations.js:securityVolatility(), reading js/db.js:getHistoricalPrices().",
  },
  "security-max-drawdown": {
    definition: "The worst peak-to-trough decline observed within the AVAILABLE price history - not necessarily this security's true all-time worst drawdown, since current coverage is roughly one year (the market-data provider's free-tier limit). The measurement period is always shown alongside the number for exactly this reason.",
    calculation: "drawdown_t = close_t / running-peak(close, through t) - 1; maximum drawdown is the minimum of that series over the available history. Close-based, not adjusted_close - the price you could actually have traded at. Minimum: 60 real daily observations, same threshold as Volatility.",
    source: "js/calculations.js:securityMaxDrawdown(), reading js/db.js:getHistoricalPrices().",
  },
  "security-legacy-performance": {
    definition: "Research figures transcribed from the old Portfol.io app's Excel-derived database (1Y/3Y/5Y return, volatility, Sharpe/Sortino, beta, max drawdown, calendar-year returns) - a DIFFERENT data source from Market-Price Performance below it, which is computed live from real EODHD daily prices. The two can legitimately disagree, or one can be populated while the other is empty - they're not two views of the same calculation, they're two different provenances that happen to describe similar-sounding metrics.",
    calculation: "No calculation here - these are the product's own researched/stated figures as transcribed, not recomputed by this app. See Market-Price Performance's own info popovers for the real, live-computed equivalents where available.",
    source: "supabase/migrations/0005/0006 (security_details columns) - see this row's own data_quality badge and \"Philosophy & Data Provenance\" card below for how substantiated these specific figures are.",
  },
  "current-portfolio-composition": {
    definition: "What this fund/ETF currently holds - Asset Mix, Geographic Exposure, and (where a real factsheet has been imported) a Top Holdings list. Current state only, never a history of past months' compositions - importing a new factsheet replaces this wholesale rather than accumulating one row per holding per month, since nothing in this app currently has an analytical use for that history.",
    calculation: "Asset Mix / Geographic Exposure: no calculation - real percentages from the product's own reference data. Top Holdings: no calculation either - the ranked list as printed on the source factsheet, parsed but not reweighted or filtered.",
    source: "Asset Mix/Geographic Exposure: security_details (allocation_as_of). Top Holdings: security_details.top_holdings, written by js/data-hub.js's Data Hub import (composition_as_of = the factsheet's own reporting date, never the import date) - see that card's own \"Data as of\"/\"Imported\" captions for this specific security's actual dates. Genuinely absent (not a placeholder) until a factsheet has actually been imported for this security.",
  },

  /* ---------- Costs page (redesigned 2026-08-28) ----------
     Costs Engine: calculations.js. THE distinction every entry below
     keeps making explicit: a fund/ETF's own TER (nav_embedded = true)
     is already netted out of the NAV/price this app reads elsewhere -
     it feeds the ONGOING cost rate, never "money paid". Only a real,
     separate cash cost (nav_embedded = false - a commission, an account
     fee) is ever summed as historically paid. */
  "cost-current": {
    definition: "What your portfolio costs to run TODAY - forward-looking, not a record of money already spent. Annual Cost/Monthly Equivalent are € estimates; Portfolio Cost Rate is the %-of-value version of the same figure. All three move only when your holdings or their known cost rates change, never day to day.",
    calculation: "Σ(each current holding's weight × its own known ongoing cost rate) = Portfolio Cost Rate. Annual Cost = current portfolio value × that rate, plus any real recurring cash platform cost (see \"Where your costs come from\"). Monthly Equivalent = Annual Cost ÷ 12. A holding with no known cost rate contributes nothing and is excluded from coveragePct, never assumed to cost 0%.",
    source: "calculations.js:computeCurrentPortfolioCost(), from portfolio.holdings' real live weights + costs rows (nav_embedded = true, unit = '%', security-scoped) - see supabase/migrations/0030_seed_real_costs.sql for where today's real cost figures came from.",
  },
  "cost-annual": {
    definition: "The € version of Portfolio Cost Rate - what your current holdings are estimated to cost per year (or per month), at today's portfolio value and today's known cost rates.",
    calculation: "Current portfolio value × Portfolio Cost Rate, plus any real recurring cash platform cost. Monthly Equivalent is simply this ÷ 12 - not a separately tracked monthly figure.",
    source: "calculations.js:computeCurrentPortfolioCost().productAnnualEUR/platformAnnualEUR/totalAnnualEUR/monthlyEquivalentEUR.",
  },
  "cost-rate": {
    definition: "The weighted-average annual ongoing cost rate of your CURRENT portfolio - a %, not a €. \"Weighted\" means a holding's own cost rate counts in proportion to how much of your portfolio it actually is, not equally with every other holding.",
    calculation: "Σ(holding weight × its own known cost rate). Only NAV-embedded, %-denominated, security-level cost rows contribute (a fund's TER, management or depositary fee) - a real cash platform fee is tracked separately, not blended into this rate.",
    source: "calculations.js:weightedCostRateAsOf(), from portfolio.holdings + costs (nav_embedded = true rows).",
  },
  "cost-breakdown": {
    definition: "Two different splits of the same current ongoing cost: Product vs. Platform (what KIND of cost it is), and by holding (WHICH investment it comes from). A holding can have a high cost rate but a small absolute contribution if it's a small position, or vice versa - both facts are real and neither alone tells the full story.",
    calculation: "Product costs = the full weighted cost rate's € estimate (every NAV-embedded fee, already reflected in each fund/ETF's own price). Platform & transaction costs = real, separate recurring cash fees (EUR-denominated, annualised by their own frequency) - kept apart on purpose, never blended into one number that would hide which kind of cost dominates. Per-holding bars show each holding's own € contribution, ranked largest first.",
    source: "calculations.js:computeCurrentPortfolioCost() - byHolding/platformItems.",
  },
  "cost-historical": {
    definition: "What you have ACTUALLY paid, in real €, so far - a completely different question from the current ongoing cost rate above. Only real, separate cash costs count (a brokerage commission, an account/custody fee that isn't already netted into a fund's own NAV) - never an embedded TER, which was never a separate payment to begin with.",
    calculation: "Each real cash cost row contributes across the real date range it was actually in effect (its own date until a later row for the same security/account+cost name supersedes it, or through today if it never has) - a 'One-off' row contributes once, on its own date; a recurring one is annualised and applied over its elapsed real period, using real portfolio value where a %-based rate needs one. Running total shown as a cumulative chart.",
    source: "calculations.js:computeHistoricalCashCosts(), from costs rows where nav_embedded = false only. Reads null (not €0) - \"None recorded yet\" - when no real cash cost has ever been recorded, which is this app's honest starting state until one is.",
  },
  "cost-annual-breakdown": {
    definition: "How much this portfolio has cost, per real calendar year, since you started - unlike \"Costs actually paid\" above, this INCLUDES an estimate of embedded fees (a fund's own TER) for the years you actually held it, not just real cash. embeddedEUR is always an estimate, never money verified to have separately left the account - kept in its own column, never blended silently into a single \"paid\" figure.",
    calculation: "Each cost row's real effective period (same rules as \"Costs actually paid\") is split PROPORTIONALLY across every calendar year it spans, weighted by real day-overlap - a fee recorded once but held for years contributes to every one of those years, not lump-summed into whichever year it happens to end in. The first row for a security is extended backward to that security's own earliest real valuation, so one known cost snapshot estimates its whole held history rather than showing years of blank €0 before the day it was recorded.",
    source: "calculations.js:computeAnnualCostBreakdown().",
  },
  "cost-evolution": {
    definition: "Has your portfolio's ongoing cost rate changed over time? The SAME weighted cost rate calculation as \"today\", re-computed at every real historical valuation date - not a projection, not smoothed between points.",
    calculation: "calculations.js:weightedCostRateAsOf(), re-run at each real observation date using that date's own real holding weights and whichever cost rate was actually known as of that date (a cost record dated after that day is never used before it was actually known). If only ONE cost record has ever existed for a holding, it's treated as the best available estimate for that holding's entire known history, not just from its own recorded date forward - flagged internally (assumedFromEarliest) rather than presented as a rate genuinely dated that far back.",
    source: "calculations.js:computeCostEvolution().",
  },
  "cost-at-size": {
    definition: "What today's weighted cost rate would mean in € at portfolio sizes other than your own real current one - purely illustrative, to make a %-based rate more tangible. Not a projection of what your own portfolio will actually be worth.",
    calculation: "Portfolio size × today's Portfolio Cost Rate, at a handful of round illustrative sizes.",
    source: "Uses calculations.js:computeCurrentPortfolioCost().weightedCostPct directly - no new calculation.",
  },
  "nav-embedded": {
    definition: "Whether this specific cost row is already reflected in the security's own NAV/price (a fund's TER, management or depositary fee - \"Embedded\") or a real, separate amount that actually left the account (a brokerage commission, an account fee - \"Cash\"). Set explicitly per row, never guessed.",
    calculation: "No calculation - a fact recorded when the cost row was added (costs.nav_embedded).",
    source: "costs.nav_embedded (supabase/migrations/0030_seed_real_costs.sql) - determines whether a cost feeds the ongoing cost rate (Embedded) or the historical cash-costs total (Cash), never both.",
  },
};

// th[data-info]: table column headers (Portfolio Detail's Avg. Cost /
// Unrealised P&L today) - same popover mechanism, just a third trigger
// shape, so a table column can explain itself exactly like a card title
// or a KPI label does, never a bespoke tooltip per table.
const INFO_TRIGGER_SELECTOR = ".card-header-title[data-info], .kpi-label[data-info], th[data-info]";

function initInfoPopovers() {
  let openPopover = null;
  const close = () => { if (openPopover) { openPopover.remove(); openPopover = null; } };

  document.addEventListener("click", (e) => {
    const trigger = e.target.closest(INFO_TRIGGER_SELECTOR);
    if (!trigger) { close(); return; }
    e.stopPropagation();
    const key = trigger.dataset.info;
    const doc = METRIC_DOCS[key];
    if (!doc) return;

    const already = openPopover && openPopover.dataset.for === key;
    close();
    if (already) return;

    const pop = document.createElement("div");
    pop.className = "info-popover glass";
    pop.dataset.for = key;
    pop.innerHTML = `
      <p class="info-popover-label">Definition</p>
      <p class="info-popover-text">${doc.definition}</p>
      <p class="info-popover-label">Calculation</p>
      <p class="info-popover-text">${doc.calculation}</p>
      <p class="info-popover-label">Source</p>
      <p class="info-popover-text">${doc.source}</p>`;
    document.body.appendChild(pop);

    const rect = trigger.getBoundingClientRect();
    const width = 280;
    let left = rect.left + window.scrollX;
    left = Math.max(12, Math.min(left, window.innerWidth - width - 12));
    pop.style.left = `${left}px`;
    pop.style.top = `${rect.bottom + window.scrollY + 8}px`;
    openPopover = pop;
  });

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const trigger = e.target.closest(INFO_TRIGGER_SELECTOR);
    if (!trigger) return;
    e.preventDefault();
    trigger.click();
  });

  window.addEventListener("scroll", close, true);
  window.addEventListener("resize", close);
}

/* ---------- Drill-down router ----------
   Target -> drawer-content mapping. This is the "navigation hub"
   architecture: every clickable element on the Overview calls
   drillDown(type, id) with a target descriptor, and this decides what
   to show. Content here is deliberately a *preview* built only from
   data the repository already has - never a fabricated deep page.
   Fund holdings and fees already landed (Data Hub's PDF importer ->
   security_details, linked from holdingDrill() below) - what's left
   below is genuinely unbuilt (historical/time-series views, documents,
   benchmark), not blocked on any single future component, so each item
   is re-checked against the real data contract rather than assumed
   still missing. */

function rowHTML(label, value) {
  return `<div class="drawer-row"><span>${label}</span><span>${value}</span></div>`;
}

function comingSoon(items) {
  return `<div class="drawer-coming-soon"><p class="drawer-hint">Not built yet:</p><ul>${items.map((i) => `<li>${i}</li>`).join("")}</ul></div>`;
}

/** The last data getPortfolioDataAuto() actually resolved to (mock or
    live Supabase), kept here so drillDown() reads exactly what's on
    screen. Without this, every drawer independently called
    getPortfolioData() - the MOCK-only entry point, never the live one -
    so a signed-in user looking at their real €501.27 on the KPI grid
    would click into a drawer built from the mock's €495.44 instead, and
    a real holding wouldn't be found there at all (mock ids like
    "bpi-dinamico" vs. real Supabase UUIDs), opening a silently empty
    drawer. Set once per render by app.js/portfolio.js's own
    loadAndRender(), same object reference the cards themselves drew
    from - never a second, independent fetch. */
let currentPortfolioData = null;
function setCurrentPortfolioData(data) { currentPortfolioData = data; }

async function drillDown(type, id) {
  const data = currentPortfolioData;
  if (!data) return; // nothing loaded yet - never fall back to the static mock
  let payload;

  switch (type) {
    case "kpi": payload = kpiDrill(id, data); break;
    case "performance": payload = performanceDrill(data); break;
    // holding/health("largest") fetch security_details (loadProductDetail,
    // db.js) for the TER/composition preview - the only two drill types
    // that need a network round trip, so this is the only place the
    // router actually awaits anything.
    case "holding": payload = await holdingDrill(id, data); break;
    case "assetClass": payload = assetClassDrill(id, data); break;
    case "account": payload = accountDrill(id, data); break;
    case "region": payload = regionDrill(id, data); break;
    case "country": payload = countryDrill(id, data); break;
    case "currency": payload = currencyDrill(id, data); break;
    case "health": payload = await healthDrill(id, data); break;
    default: payload = { icon: "activity", title: id, bodyHTML: comingSoon(["This view"]) };
  }

  openDrawer(payload);
}

function kpiDrill(key, data) {
  const perf = data.analytics.performance;
  const returnPct = fmtPct(perf.totalReturnPct);
  const ytd = currentYearReturn(perf.yearlyReturns);
  const map = {
    value: { icon: "wallet", title: "Portfolio Value", value: formatMoney(perf.totalValue) },
    // Investment Return's own value IS the TWR percentage in both modes -
    // it's safe to show in public mode (reveals nothing about size), and
    // it's the number this card exists to answer. Unrealised Gain is a
    // different question, shown separately on the Snapshot tile itself.
    return: { icon: "trendingUp", title: "Portfolio Return", value: returnPct },
    ytd: { icon: "barChart3", title: "YTD Return", value: fmtPct(ytd ? ytd.returnPct : null) },
    invested: { icon: "landmark", title: "Invested Capital", value: formatMoney(perf.investedCapital) },
    cash: { icon: "wallet", title: "Cash Available", value: formatMoney(perf.cash) },
    investorReturn: { icon: "barChart3", title: "Investor Return", value: fmtPct(perf.investorReturnPct) },
  };
  const m = map[key];
  // Contributions/withdrawals: real (analytics.js:getPortfolioDataLive()),
  // masked the same way every other € figure on this drawer already is
  // (formatMoney -> isOwnerMode()) - null in public mode (see
  // getPortfolioDataPublic()'s own comment on why amounts never cross
  // that boundary), which formatMoney also renders as the mask, not a
  // blank gap, so signed-out visitors see the same masked-row shape
  // signed-in-but-hidden visitors do.
  const cashFlowRows = `
    <div class="drawer-rows">
      ${rowHTML("Total Contributions", formatMoney(perf.contributionsTotal))}
      ${rowHTML("Total Withdrawals", formatMoney(perf.withdrawalsTotal))}
    </div>`;
  return {
    icon: m.icon, title: m.title, subtitle: m.value,
    // Full history is real and already the chart on this same page
    // (data.history.valueSeries) - no need to promise it again here.
    // Benchmark comparison is real now too (Performance page's own
    // Benchmark Comparison card) - no longer listed as not-built here.
    bodyHTML: `<p class="drawer-hint">Full history is the chart above${data.history.inceptionDate ? `, since ${data.history.inceptionDate}` : ""}.</p>${cashFlowRows}`,
  };
}

function performanceDrill(data) {
  const perf = data.analytics.performance;
  // Investor Return (XIRR) and Unrealised Gain are real (analytics.js),
  // the same two fields performance.js's own Stats tiles read - shown
  // here instead of listed as missing. Same *Available-flag and masking
  // rules as that page, not re-derived: XIRR falls back to "Insufficient
  // history" rather than a technically-computed-but-meaningless 0%;
  // Unrealised Gain shows € for the owner, % otherwise (a %-gain reveals
  // nothing about size, same reasoning as Total Return above it).
  const owner = isOwnerMode();
  const summaryRows = `
    <div class="drawer-rows">
      ${rowHTML("Investor Return (XIRR)", perf.investorReturnAvailable ? fmtPct(perf.investorReturnPct) : "Insufficient history")}
      ${rowHTML("Unrealised Gain", owner ? fmtEUR(perf.unrealisedGain, { signed: true }) : fmtPct(perf.unrealisedGainPct))}
    </div>`;
  // Calendar-year returns are real (calculations.js:annualReturns(),
  // the same perf.yearlyReturns performance.js's own Performance page
  // renders) - shown here directly instead of listed as missing. Years
  // with no observation are skipped rather than shown "insufficient" -
  // this drawer is a preview, not the full page.
  const currentYear = new Date().getFullYear();
  const yearRows = Object.entries(perf.yearlyReturns || {})
    .filter(([, y]) => y.hasObservationInYear)
    .sort(([a], [b]) => Number(b) - Number(a))
    .map(([year, y]) => rowHTML(Number(year) === currentYear ? `${year} YTD` : year, fmtPct(y.returnPct)));
  return {
    icon: "trendingUp", title: "Investment Performance",
    subtitle: data.history.inceptionDate ? `${fmtPct(perf.totalReturnPct)} (TWR) since ${data.history.inceptionDate}` : `${fmtPct(perf.totalReturnPct)} (TWR)`,
    bodyHTML: `
      ${summaryRows}
      ${yearRows.length ? `<div class="drawer-rows">${yearRows.join("")}</div>` : ""}
      ${comingSoon(["Drawdown", "Rolling returns"])}`,
  };
}

async function holdingDrill(id, data) {
  // allHoldings, not holdings - see analytics.js's own comment on that
  // field. Every row this drawer is actually opened FROM today
  // (Holdings table, Top Concentrations, Security Allocation) already
  // only lists current, non-zero holdings, so this rarely changes what
  // renders in practice - it's here so a closed position never silently
  // resolves to "" if something ever does link to one (e.g. a future
  // history view), instead of duplicating the filtered lookup this
  // drawer had before.
  const h = (data.portfolio.allHoldings || data.portfolio.holdings).find((x) => x.id === id);
  if (!h) return { icon: "pieChart", title: "Holding", bodyHTML: "" };
  const account = data.portfolio.accounts.find((a) => a.id === h.accountId);
  // Avg. Cost Basis / Unrealised P&L: Private-only, per
  // docs/information-architecture.md's Portfolio Detail row ("Showcase =
  // structure + %, no €/cost-basis") - and read straight off h.costBasis/
  // h.pnl, never recomputed here, since the holdings table on Portfolio
  // Detail already computed them via the same calculations.js functions.
  const costRows = (isOwnerMode() && h.costBasis != null) ? `
        ${rowHTML("Avg. Cost Basis", formatMoney(h.costBasis))}
        ${rowHTML("Unrealised P&L", `${formatMoney(h.pnl, { signed: true })}${h.pnlPct != null ? ` (${fmtPct(h.pnlPct)})` : ""}`)}` : "";

  // TER + a short Top Holdings preview: real (security_details, via the
  // Data Hub PDF importer) - the SAME loadProductDetail() query Security
  // Detail itself runs (db.js), never a second/different read of this
  // row, so this preview and that full page can't drift apart. Best-
  // effort: security_details is authenticated-only RLS (same scope as
  // Security Detail/Securities generally, unchanged here) - a signed-out
  // fetch resolves to nothing, and a genuine network failure is no
  // different, so both just fall through to "detail = null" and the
  // sections below quietly don't render, matching how costRows above
  // already handles gated-when-signed-out data in this same drawer.
  let detail = null;
  try { detail = await loadProductDetail(h.id); } catch (e) { detail = null; }

  const currency = detail?.securities?.currency;
  const costsRows = detail?.ter_pct != null ? `
      <p class="drawer-hint">Costs</p>
      <div class="drawer-rows">${rowHTML("TER", fmtPct(detail.ter_pct, { signed: false }))}</div>
      ${lastUpdatedHTML(detail.costs_as_of)}` : "";

  const topHoldings = detail?.top_holdings;
  const compositionRows = (topHoldings && topHoldings.length) ? `
      <p class="drawer-hint">Top Holdings</p>
      <div class="drawer-rows">${topHoldings.slice(0, 5).map((t) => rowHTML(t.asset, t.weight_pct != null ? fmtPct(t.weight_pct, { signed: false }) : "—")).join("")}</div>
      ${lastUpdatedHTML(detail.composition_as_of)}` : "";

  return {
    icon: "pieChart", title: h.name, subtitle: `${h.ticker !== "—" ? h.ticker + " · " : ""}${h.type}${currency ? " · " + currency : ""}`,
    bodyHTML: `
      <div class="drawer-rows">
        ${rowHTML("Weight", `${h.weight.toFixed(2)}%`)}
        ${rowHTML("Market Value", formatMoney(h.value))}
        ${costRows}
        ${rowHTML("Total Return", `${h.returnPct > 0 ? "+" : ""}${h.returnPct.toFixed(2)}%`)}
        ${rowHTML("Account", account ? account.name : "—")}
      </div>
      ${costsRows}
      ${compositionRows}
      <a class="drawer-security-link" href="product-detail.html?id=${h.id}">View Security Detail →</a>
      ${comingSoon(["Historical holdings (composition over time)", "Documents"])}`,
  };
}

function assetClassDrill(name, data) {
  const item = data.analytics.assetClassAllocation.find((a) => a.name === name);
  // byHolding: analytics.js:computeAssetClassAllocation()'s own real,
  // per-security breakdown - each holding's REAL contribution to this
  // class (its own known composition x its own live weight), never a
  // hand-derived "whatever's left over after subtracting Trading212"
  // approximation. This is what fixed BPI Dinâmico and BPI Universal
  // (Fundo) showing as one blended "BPI" row (real bug, caught
  // 2026-08-28): they're two genuinely different funds with two
  // genuinely different real compositions, and now render as two
  // separate rows with two separate real numbers, each labelled with
  // its own source (a live monthly factsheet vs. a declared benchmark
  // mandate - not the same kind of fact, so never blended silently).
  const rows = (item?.byHolding || []).map((h) => rowHTML(`${h.name}${h.source ? ` — ${h.source}` : ""}`, `${h.weight.toFixed(2)}%`));
  return {
    icon: "pieChart", title: name, subtitle: item ? `${item.weight.toFixed(2)}% of portfolio` : "",
    bodyHTML: `
      <div class="drawer-rows">${rows.join("")}</div>
      ${comingSoon(["Historical evolution of this class", "Composition sourced from Data Hub's BPI Monthly Factsheet/Detailed Portfolio uploads, once wired up"])}`,
  };
}

function accountDrill(name, data) {
  const acc = data.analytics.accountAllocation.find((a) => a.name === name);
  // Looked up by name -> real account id, not hardcoded to the mock's
  // two accounts (a leftover from before this was reachable from any
  // live page - Allocation's Account card is what first wires this up
  // for real, so the bug now actually matters: a real Supabase account
  // id is a UUID, never "bpi"/"t212").
  const accountRecord = data.portfolio.accounts.find((a) => a.name === name);
  const holdings = data.portfolio.holdings.filter((h) => h.accountId === accountRecord?.id);
  const subtitle = !acc ? "" : isOwnerMode()
    ? `${fmtEUR(acc.value)} · ${acc.weight.toFixed(2)}% of portfolio`
    : `${acc.weight.toFixed(2)}% of portfolio`;
  // Currency/Institution/Account Type/Jurisdiction: all real
  // (analytics.js's accounts mapping - the same accounts table
  // accounts.js itself reads). Currency is safe in both modes (already
  // part of the public accounts source too); the other three are
  // authenticated-only since public_accounts() (0013) never returns
  // them - absent, not masked, so they simply don't render rather than
  // showing a mask for something that was never fetched at all.
  const detailRows = [
    accountRecord?.currency ? rowHTML("Currency", accountRecord.currency) : "",
    accountRecord?.institution ? rowHTML("Institution", accountRecord.institution) : "",
    accountRecord?.accountType ? rowHTML("Account Type", accountRecord.accountType) : "",
    accountRecord?.jurisdiction ? rowHTML("Jurisdiction", accountRecord.jurisdiction) : "",
  ].filter(Boolean).join("");
  return {
    icon: "landmark", title: name, subtitle,
    bodyHTML: `
      ${detailRows ? `<div class="drawer-rows">${detailRows}</div>` : ""}
      <div class="drawer-rows">${holdings.map((h) => rowHTML(h.name, formatMoney(h.value))).join("")}</div>`,
  };
}

/** "Which securities are exposed here?" - the per-security country rows
    (analytics.geographyDetail, owner only) filtered by matchFn, summed per
    security, largest first. Percentages are shares of the invested
    (non-cash) portfolio, split into what the security's own data reports
    and what is estimated by proxy. Signed out: private. */
function geographyContributorsHTML(data, matchFn) {
  if (!currentUser()) {
    return `<div class="drawer-section"><p class="drawer-hint">Which securities drive this exposure</p>${lockedHTML()}</div>`;
  }
  const detail = data.analytics.geographyDetail || [];
  const nameById = Object.fromEntries((data.portfolio.allHoldings || data.portfolio.holdings).map((h) => [h.id, h.name]));
  const bySecurity = new Map();
  for (const r of detail) {
    if (!matchFn(r)) continue;
    const e = bySecurity.get(r.security_id) || { reported: 0, proxy: 0 };
    e[r.method === "proxy" ? "proxy" : "reported"] += Number(r.weight_pct) || 0;
    bySecurity.set(r.security_id, e);
  }
  const rows = [...bySecurity.entries()]
    .map(([id, e]) => ({ name: nameById[id] || "Security", ...e, total: e.reported + e.proxy }))
    .filter((r) => r.total > 0.005)
    .sort((a, b) => b.total - a.total);
  if (!rows.length) return `<p class="drawer-hint">No per-security breakdown available.</p>`;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  return `
    <div class="drawer-section">
      <p class="drawer-hint">Securities exposed here (% of invested portfolio)</p>
      <div class="drawer-rows">${rows.map((r) => `
        <div class="drawer-row drawer-row-stack">
          <span>${esc(r.name)}<small class="drawer-sub">${r.reported > 0.005 ? `${r.reported.toFixed(2)}% reported` : ""}${r.reported > 0.005 && r.proxy > 0.005 ? " · " : ""}${r.proxy > 0.005 ? `${r.proxy.toFixed(2)}% estimated` : ""}</small></span>
          <span>${r.total.toFixed(2)}%</span>
        </div>`).join("")}</div>
      <p class="drawer-hint">"Estimated" is weight the security reports only at region level (World, Europe, ...), spread over the countries the rest of the portfolio is reported in.</p>
    </div>`;
}

function regionDrill(name, data) {
  const region = data.analytics.regions.find((r) => r.name === name);
  // regionForCountry lives in utils.js - shared with ui.js so the two
  // can't drift out of sync again (they already did once).
  const countries = data.analytics.countries.filter((c) => regionForCountry(c.name) === name);
  // "Which products contribute here" stays genuinely unbuilt:
  // analytics.countries/regions is a single pre-blended aggregate table
  // (repository.js - real MSCI/Avantis index look-through, done once,
  // offline), not a roll-up of any per-holding country/region field -
  // no such field exists anywhere in the data model to filter by.
  // Reconstructing it would mean writing a new allocation calculation,
  // not exposing an existing one.
  //
  // The zero-countries case (a region like "World" whose holdings were
  // never country-specific) is NOT a missing feature, so it doesn't use
  // comingSoon()'s "Not built yet" framing - it's a plain explanatory
  // hint about what this region's weight actually represents.
  const bodyHTML = `${countries.length ? `<div class="drawer-rows">${countries.map((c) => rowHTML(c.name, `${c.weight.toFixed(1)}%`)).join("")}</div>` : ""}${geographyContributorsHTML(data, (r) => r.region === name)}`;
  return {
    icon: "globe", title: name, subtitle: region ? `${region.weight.toFixed(2)}% of the portfolio` : "",
    bodyHTML,
  };
}

function countryDrill(isoCode, data) {
  // Compare numerically, not by string - the map's codes are the real
  // topojson feature ids (zero-padded, e.g. "076" for Brazil), which
  // won't string-match a plain iso number for any country under 100.
  const country = data.analytics.countries.find((c) => c.iso === Number(isoCode));
  // Both items genuinely unbuilt, same reasoning as regionDrill above:
  // no per-holding country field exists to filter by (would be a new
  // calculation, not an existing one exposed), and no time-series
  // geographic data exists anywhere in the schema.
  return {
    icon: "globe", title: country ? country.name : "Country", subtitle: country ? `${country.weight.toFixed(1)}% exposure` : "Not yet mapped",
    bodyHTML: country
      ? `${country.proxy > 0.005 ? `<p class="drawer-hint">${country.proxy.toFixed(2)}% of this ${country.weight.toFixed(2)}% is estimated by proxy.</p>` : ""}${geographyContributorsHTML(data, (r) => r.country === country.name)}`
      : comingSoon(["Which products hold this country"]),
  };
}

function currencyDrill(code, data) {
  const cur = data.analytics.currency.find((c) => c.code === code);
  // Each position either carries its own currency (EUR-hedged share classes,
  // euro bond funds, gold/commodities in USD) or is a look-through of its
  // countries. currencyRows holds both, already resolved to one currency.
  const rows = (data.analytics.currencyRows || []).filter((r) => r.currency === code);
  const byCountry = new Map();
  let fixedWeight = 0;
  for (const r of rows) {
    byCountry.set(r.country, (byCountry.get(r.country) || 0) + r.weight);
    if (r.hedgedOrFixed) fixedWeight += r.weight;
  }
  const countries = [...byCountry.entries()].sort((a, b) => b[1] - a[1]);
  const detailRows = new Map((data.analytics.geographyDetail || []).map((r, i) => [i, r]));
  const matchFn = (r) => (r.currency || window.COUNTRY_CURRENCY[r.country] || "Other") === code;
  return {
    icon: "wallet", title: `${code} Exposure`, subtitle: cur ? `${cur.weight.toFixed(2)}% of invested portfolio` : "",
    bodyHTML: `
      ${countries.length ? `<div class="drawer-rows">${countries.map(([name, w]) => rowHTML(name, `${w.toFixed(1)}%`)).join("")}</div>` : ""}
      ${detailRows.size || !currentUser() ? geographyContributorsHTML(data, matchFn) : ""}
      <p class="drawer-hint">Currency is what the money is really exposed to: a hedged share class or a euro bond fund counts as EUR${code === "EUR" && fixedWeight > 0.005 ? ` (${fixedWeight.toFixed(1)}% of the portfolio is EUR this way)` : ""}, gold and commodities as USD; everything else follows the currency of the countries it is invested in, not the currency the fund is priced in.</p>`,
  };
}

function healthDrill(metric, data) {
  const h = data.analytics.health;
  if (metric === "largest") return holdingDrill(data.portfolio.holdings.find((x) => x.weight === h.largestPosition.weight)?.id, data);
  if (metric === "cash") return kpiDrill("cash", data);

  if (metric === "holdings") {
    return {
      icon: "pieChart", title: "Holdings", subtitle: `${h.holdingsCount} positions`,
      bodyHTML: `<div class="drawer-rows">${data.portfolio.holdings.map((x) => rowHTML(x.name, `${x.weight.toFixed(1)}%`)).join("")}</div>`,
    };
  }
  if (metric === "accounts") {
    return {
      icon: "landmark", title: "Accounts", subtitle: `${h.accountsCount} accounts`,
      bodyHTML: `<div class="drawer-rows">${data.analytics.accountAllocation.map((a) => rowHTML(a.name, formatMoney(a.value))).join("")}</div>`,
    };
  }
  if (metric === "transactions") {
    return {
      icon: "receipt", title: "Transactions", subtitle: `${h.transactionsCount} recorded`,
      bodyHTML: `<div class="drawer-rows">${data.portfolio.transactions.map((t) => rowHTML(t.label, t.date)).join("")}</div>`,
    };
  }
  if (metric === "countries") {
    return {
      icon: "globe", title: "Countries", subtitle: `${h.countriesCount} mapped`,
      bodyHTML: `<div class="drawer-rows">${data.analytics.countries.map((c) => rowHTML(c.name, `${c.weight.toFixed(1)}%`)).join("")}</div>`,
    };
  }
  if (metric === "assetClasses") {
    return {
      icon: "pieChart", title: "Asset Classes", subtitle: `${h.assetClassesCount} classes`,
      bodyHTML: `<div class="drawer-rows">${data.analytics.assetClassAllocation.map((a) => rowHTML(a.name, `${a.weight.toFixed(1)}%`)).join("")}</div>`,
    };
  }
  if (metric === "currencies") {
    return {
      icon: "wallet", title: "Currencies", subtitle: `${h.currenciesCount} currencies`,
      bodyHTML: `<div class="drawer-rows">${data.analytics.currency.map((c) => rowHTML(c.code, `${c.weight.toFixed(1)}%`)).join("")}</div>`,
    };
  }

  return { icon: "activity", title: metric, bodyHTML: comingSoon(["Detailed breakdown"]) };
}

/**
 * Single delegated click handler for the whole "navigation hub" -
 * anything with data-drill-type/data-drill-id opens the matching drawer.
 * Ignores clicks on interactive controls nested inside a drillable card
 * (filter pills, tab buttons, the info-triggering title) so they keep
 * their own behaviour instead of also opening a drawer.
 */
function initDrillDown() {
  document.addEventListener("click", (e) => {
    if (e.target.closest(".filter-pill, .tab-btn, .link-more, [data-info]")) return;
    const el = e.target.closest("[data-drill-type]");
    if (!el) return;
    drillDown(el.dataset.drillType, el.dataset.drillId);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    if (e.target.closest("[data-info]")) return;
    const el = e.target.closest("[data-drill-type]");
    if (!el) return;
    e.preventDefault();
    drillDown(el.dataset.drillType, el.dataset.drillId);
  });
}

/** ONE locked-content treatment for the whole app: a minimal lock icon +
    "Log in to access". Anything private that a signed-out visitor can see
    the SHAPE of (a feature that exists) but not the data of uses this -
    never a per-page variant. `variant`: "block" (dashed placeholder
    filling a card/section), "inline" (small lock + text inside a row).
    Clicking anywhere on it opens the sign-in modal (delegated below). */
function lockedHTML({ variant = "block", label = "Log in to access", hint = "" } = {}) {
  if (variant === "inline") {
    return `<button type="button" class="locked-inline" data-open-auth>${icon("lock")}<span>${label}</span></button>`;
  }
  return `
    <button type="button" class="locked-state" data-open-auth>
      ${icon("lock")}
      <span class="locked-state-text">${label}</span>
      ${hint ? `<span class="locked-state-hint">${hint}</span>` : ""}
    </button>`;
}

document.addEventListener("click", (e) => {
  if (e.target.closest("[data-open-auth]") && window.openAuthModal) window.openAuthModal();
});

/** Inline error banner just above `anchorEl` (replaces native alert()).
    One banner per anchor - a new message replaces the old one; pass an
    empty message to clear it. Dismissible, never blocks the page. */
function showInlineError(anchorEl, message) {
  const existing = anchorEl.previousElementSibling;
  if (existing && existing.classList.contains("inline-error")) existing.remove();
  if (!message) return;
  const el = document.createElement("div");
  el.className = "inline-error";
  el.setAttribute("role", "alert");
  el.innerHTML = `<span></span><button type="button" aria-label="Dismiss">&times;</button>`;
  el.firstElementChild.textContent = message;
  el.querySelector("button").addEventListener("click", () => el.remove());
  anchorEl.before(el);
}

window.showInlineError = showInlineError;
window.lockedHTML = lockedHTML;
window.isOwnerMode = isOwnerMode;
window.formatMoney = formatMoney;
window.initNavigation = initNavigation;
window.renderTopbar = renderTopbar;
window.initDrawer = initDrawer;
window.initInfoPopovers = initInfoPopovers;
window.drillDown = drillDown;
window.initDrillDown = initDrillDown;
window.setCurrentPortfolioData = setCurrentPortfolioData;
