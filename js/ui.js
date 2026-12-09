/* ============================================================
   ui.js - merged: every dashboard section renderer. Each one reads a
   slice of the repository's data shape and renders one card on the
   Overview page. Kept generic (renderBars takes a labelKey/drillType,
   not a hardcoded "currency"), so future sections (Transactions,
   Rebalancing, Goals, ...) are new functions here, not a new file.
   ============================================================ */

/* ---------- Portfolio Snapshot ----------
   The 4 core metrics, grouped into one card instead of four independent
   ones. Per the design brief: every tile is the same component (same
   icon colour, same chrome) - the only colour allowed to vary is the
   positive/negative signal. No sparkline: Performance already shows the
   trend, repeating it here was noise, not information.

   Owner Access: absolute values go through formatMoney() (masked in
   public mode, real euros in owner mode) - except Total Return, whose
   own value slot becomes its percentage in public mode rather than a
   mask, since "+21.01%" already tells the whole story without revealing
   size. Re-rendered whenever ownerMode changes (see app.js), same
   component either way - never a separate public/owner view. */

function buildKpiViewModels(data) {
  const perf = data.analytics.performance;
  const sign = (v) => (v > 0 ? "up" : v < 0 ? "down" : "");
  const owner = isOwnerMode();
  const returnPct = fmtPct(perf.totalReturnPct);
  const ytd = currentYearReturn(perf.yearlyReturns);

  // Compact 2x2 - performance leads (2 of 4 tiles), Value is context,
  // not the star (PORTFOLIO_DESIGN_SYSTEM.md's own KPI-hierarchy note).
  // Investor Return (XIRR) still lives on the Investment Performance
  // card instead (see app.js) - a deliberate earlier choice, not
  // revisited here, so this grid stays a clean 2x2.
  return [
    {
      key: "value", docKey: "portfolio-value", label: "Portfolio Value", icon: "wallet",
      value: formatMoney(perf.totalValue),
      deltaValue: returnPct,
      note: "since inception",
      trend: sign(perf.totalReturnPct),
    },
    {
      // Headline is always the TWR % - safe to show in public mode too
      // (it reveals nothing about size), and it's the one number this
      // card exists to answer ("how did the investment perform").
      // Unrealised Gain is a genuinely different question ("what
      // fraction of my money is currently profit") that legitimately
      // does move when capital is added/withdrawn - shown underneath,
      // labelled as its own thing, never blended into the headline.
      key: "return", docKey: "investment-return", label: "Portfolio Return", icon: "trendingUp",
      value: returnPct,
      deltaValue: owner ? fmtEUR(perf.unrealisedGain, { signed: true }) : null,
      note: owner ? "unrealised gain" : "time-weighted, since inception",
      trend: sign(perf.totalReturnPct),
    },
    {
      // Same chain-linked TWR methodology as the headline above, just
      // sliced to the latest calendar year the data covers
      // (calculations.js:scopedAnnualReturns()/annualReturns()) - never
      // a naive Jan-1-to-now % on raw values. "—" when the latest year
      // has no real observation yet, not a fabricated 0%.
      key: "ytd", docKey: "ytd-return", label: "YTD Return", icon: "barChart3",
      value: fmtPct(ytd ? ytd.returnPct : null),
      deltaValue: null,
      note: ytd ? `since Jan 1, ${ytd.year}` : "not enough data yet",
      trend: ytd ? sign(ytd.returnPct) : "",
    },
    {
      key: "invested", docKey: "net-invested", label: "Invested Capital", icon: "landmark",
      value: formatMoney(perf.investedCapital),
      deltaValue: null,
      // Same honest-fallback pattern as YTD Return just above - inceptionDate
      // is genuinely null before the portfolio has any real observation
      // (e.g. the public snapshot not populated yet), and interpolating
      // that straight into the string used to literally render "since null".
      note: data.history.inceptionDate ? `since ${data.history.inceptionDate}` : "not enough data yet",
      trend: "",
    },
  ];
}

function kpiCardHTML(kpi) {
  const deltaHTML = kpi.deltaValue == null ? "" : `<span class="${kpi.trend || "text-muted"}">${kpi.deltaValue} </span>`;
  return `
    <div class="card glass interactive kpi-card rise" tabindex="0" role="button" aria-label="${kpi.label} details" data-drill-type="kpi" data-drill-id="${kpi.key}">
      <div class="kpi-top">
        <span class="kpi-icon">${icon(kpi.icon)}</span>
        <p class="kpi-label" data-info="${kpi.docKey}" tabindex="0" role="button" aria-label="About this metric">${kpi.label}</p>
      </div>
      <p class="kpi-value">${kpi.value}</p>
      <p class="kpi-sub">${deltaHTML}${kpi.note}</p>
    </div>`;
}

function renderSnapshot(container, kpis) {
  container.innerHTML = kpis.map(kpiCardHTML).join("");
}

/* ---------- Portfolio Allocation summary (Overview card) ----------
   Asset-class donut + a geography highlight - a headline, not the full
   breakdown. Product/Account tabs and the full geography/sector/currency/
   style dimensions all move to the dedicated Allocation page
   (docs/information-architecture.md); duplicating them here would be
   exactly what this redesign pass exists to stop doing. The old
   3-tab renderAllocationTabs is gone; EXPOSURE_GROUPINGS/renderExposure
   below are untouched and still real, working code - just not called
   from Overview anymore, ready for the Allocation page to call instead. */

function renderAllocationSummary(container, data) {
  const items = data.analytics.assetClassAllocation;
  const total = items.reduce((s, it) => s + it.weight, 0);

  const regions = data.analytics.regions.filter((r) => r.name !== "Unknown");
  const topRegion = [...regions].sort((a, b) => b.weight - a.weight)[0];
  const topCountry = [...data.analytics.countries].sort((a, b) => b.weight - a.weight)[0];

  container.innerHTML = `
    <div id="allocation-donut"></div>
    ${topCountry || topRegion ? `
      <div class="allocation-geo-highlight">
        ${topRegion ? `<span>${topRegion.name} <b>${topRegion.weight.toFixed(1)}%</b></span>` : ""}
        ${topCountry ? `<span>${topCountry.name} <b>${topCountry.weight.toFixed(1)}%</b></span>` : ""}
      </div>` : ""}
    <a class="link-more" href="portfolio.html">View Holdings ${icon("arrowRight")}</a>`;

  renderDonut(container.querySelector("#allocation-donut"), items, "Asset Class", `${total.toFixed(1)}%`, { drillType: "assetClass" });
}

/* ---------- Top Holdings table ---------- */

function holdingsRowHTML(h, accountName) {
  const trend = h.returnPct > 0 ? "up" : h.returnPct < 0 ? "down" : "text-muted";
  return `
    <tr data-drill-type="holding" data-drill-id="${h.id}" tabindex="0" role="button" aria-label="${h.name} details">
      <td>
        <p class="asset-name">${h.name}</p>
        <p class="asset-ticker">${h.ticker} · ${h.type}</p>
      </td>
      <td>${accountName || "—"}</td>
      <td>${h.weight.toFixed(1)}%</td>
      <td>${formatMoney(h.value)}</td>
      <td class="${trend}">${h.returnPct > 0 ? "+" : ""}${h.returnPct.toFixed(2)}%</td>
    </tr>`;
}

/** Columns: Security | Account | Weight | Value | Total Return.
    Deliberately NOT Asset Class or separate YTD/All-Time columns per
    holding, even though the brief listed them - neither is honestly
    available today without either fabricating or a real scope
    increase: a holding's own asset-class isn't a stored field anywhere
    (assetClassAllocation is a portfolio-level aggregate, not a per-
    security label - security.type is "Fund"/"ETF"/"Stock"/"Cash", a
    different, coarser axis that doesn't cleanly map to Equities/Bonds/
    Alternatives), and a per-holding YTD/all-time TWR would mean a new
    scopedPerformance(level:'security', ...) call per holding, not
    reading an existing field - a real new calculation, not a column
    swap, and this table is meant to stay a concise preview (the full
    Security Allocation breakdown lives on Portfolio). Account is the
    one addition here that's both real and free: already on every
    holding (accountId) and every account (data.portfolio.accounts). */
function renderHoldingsTable(container, holdings, accounts = []) {
  if (!holdings.length && !currentUser()) {
    container.innerHTML = lockedHTML({ hint: "Individual positions are private." });
    return;
  }
  const accountNameById = Object.fromEntries(accounts.map((a) => [a.id, a.name]));
  const top5 = [...holdings].sort((a, b) => b.weight - a.weight).slice(0, 5);
  container.innerHTML = `
    <div class="table-scroll">
      <table class="holdings-table">
        <thead>
          <tr><th>Security</th><th>Account</th><th>Weight</th><th>Value</th><th>Total Return</th></tr>
        </thead>
        <tbody>${top5.map((h) => holdingsRowHTML(h, accountNameById[h.accountId])).join("")}</tbody>
      </table>
    </div>
    <a class="link-more" href="portfolio.html">View Holdings ${icon("arrowRight")}</a>`;
}

/* ---------- Exposure ----------
   Replaces the old separate Geographic Exposure + Currency Exposure
   cards with one component: the SAME world map for every tab, just a
   different real grouping of the same underlying data - switching tabs
   must never restructure the UI, only what the map/legend are grouped
   by. Currency does NOT get a fabricated country-by-country split: the
   repository has currency at the account level only (EUR<->BPI,
   USD<->Trading212), with no country link, so inventing one just to
   paint the map differently would be exactly the kind of fabricated
   number this app refuses to show elsewhere. Currency instead shows the
   same real country map as the Country tab and swaps in the real
   EUR/USD account-level legend - consistent visualization, honest data.

   EXPOSURE_GROUPINGS is a registry, not a switch statement: adding a
   real, distinct future grouping (e.g. a finer "Continent" split once
   the repository has one) is one new entry with its own mapData/legend,
   never a change to renderExposure itself. */

// regionForCountry lives in utils.js (COUNTRY_TO_REGION) - shared with
// shell.js's regionDrill() so the two can't drift out of sync again.

/** Every country tinted by its own real weight - the base grouping every
    other tab starts from. */
function exposureCountryData(data) {
  return data.analytics.countries.map((c) => ({ code: String(c.iso).padStart(3, "0"), name: c.name, pct: c.weight }));
}

/** Every country tinted by its region's aggregate real weight - so every
    country in "Europe" reads the same intensity. Still real data, just
    a coarser grouping of it. Region-level facts that were never
    country-specific to begin with (World/Global/Unknown/unspecified
    Europe or Emerging Markets - see repository.js) have no country to
    tint, so they only ever appear in the legend, never on the map. */
function exposureRegionData(data) {
  const regionWeight = Object.fromEntries(data.analytics.regions.map((r) => [r.name, r.weight]));
  return data.analytics.countries.map((c) => {
    const region = regionForCountry(c.name);
    return { code: String(c.iso).padStart(3, "0"), name: c.name, pct: regionWeight[region] || 0, region };
  });
}

/** Real countries with their own map dot, plus one honest aggregate row
    for the real weight that genuinely isn't attributable to a single
    country (a "European Union" bond, an MSCI World tracker, ...) - not
    a placeholder, a real number with no country to paint it on.

    Every legend dot is the SAME flat brand gradient now, not a
    magnitude- or category-tinted one - this is a density map, the real
    signal already lives in the hex opacity/intensity on the map itself
    (and the % value right next to each dot), so a per-row varying dot
    color was implying a second, finer-grained scale that didn't
    actually correspond to anything legible (most countries are a small
    fraction of the largest one, so nearly every dot rendered as the
    same pale shade anyway - not useful, just noisy). The dot is a plain
    bullet marker here, same as it always should have been. */
function renderCountryLegend(container, mapEl, data) {
  const countryRows = data.analytics.countries.map((c) => `
    <div class="legend-row drill-row" data-drill-type="country" data-drill-id="${c.iso}" data-code="${String(c.iso).padStart(3, "0")}" tabindex="0" role="button">
      <span class="legend-dot" style="background:var(--gradient-brand)"></span>
      <span class="legend-name">${c.name}${c.proxy / c.weight > 0.5 ? `<span class="legend-est" title="${c.proxy.toFixed(2)}% of this ${c.weight.toFixed(2)}% is estimated by proxy">est.</span>` : ""}</span>
      <span class="legend-value">${c.weight.toFixed(2)}%</span>
    </div>`).join("");
  // Every euro is attributed to a country now; the row only exists for the
  // frozen fallback snapshot (which still has an un-attributed remainder).
  const rest = data.analytics.notCountrySpecificWeight;
  const restRow = rest > 0.005 ? `
    <div class="legend-row">
      <span class="legend-dot" style="background:${familyGradientCSS("grey")}"></span>
      <span class="legend-name">Not attributable to a single country</span>
      <span class="legend-value">${rest.toFixed(2)}%</span>
    </div>` : "";
  container.innerHTML = countryRows + restRow;

  container.querySelectorAll(".legend-row[data-code]").forEach((row) => {
    const shape = mapEl.querySelector(`.country-shape[data-code="${row.dataset.code}"]`);
    if (!shape) return;
    row.addEventListener("mouseenter", () => shape.classList.add("is-highlighted"));
    row.addEventListener("mouseleave", () => shape.classList.remove("is-highlighted"));
  });
}

/** Used to tint each region a distinct categorical hue (r.tone) - looked
    like it meant something, but the MAP itself never drew regions in
    those hues at all (renderWorldMap only ever paints by intensity
    along the one brand gradient, per-country, regardless of grouping -
    see that function's own comment). A "Europe" legend dot in blue and
    an "Asia" one in pink, sitting over a map that only ever shows
    shades of one orange/coral gradient, is exactly the "colors don't
    make sense" mismatch - same flat dot as the Country tab now, for the
    same reason. */
function renderRegionLegend(container, mapEl, data) {
  const countryRegions = exposureRegionData(data);
  container.innerHTML = data.analytics.regions.map((r) => {
    const codes = countryRegions.filter((c) => c.region === r.name).map((c) => c.code);
    return `
      <div class="legend-row drill-row" data-drill-type="region" data-drill-id="${r.name}" data-codes="${codes.join(",")}" tabindex="0" role="button">
        <span class="legend-dot" style="background:var(--gradient-brand)"></span>
        <span class="legend-name">${r.name}</span>
        <span class="legend-value">${r.weight.toFixed(2)}%</span>
      </div>`;
  }).join("");

  container.querySelectorAll(".legend-row").forEach((row) => {
    const codes = row.dataset.codes.split(",").filter(Boolean);
    const shapesFor = () => codes.map((code) => mapEl.querySelector(`.country-shape[data-code="${code}"]`)).filter(Boolean);
    row.addEventListener("mouseenter", () => shapesFor().forEach((el) => el.classList.add("is-highlighted")));
    row.addEventListener("mouseleave", () => shapesFor().forEach((el) => el.classList.remove("is-highlighted")));
  });
}

function renderCurrencyLegend(container, data) {
  container.innerHTML = data.analytics.currency.map((c) => `
    <div class="legend-row drill-row" data-drill-type="currency" data-drill-id="${c.code}" tabindex="0" role="button">
      <span class="legend-dot" style="background:${familyGradientCSS(c.tone)}"></span>
      <span class="legend-name">${c.code}</span>
      <span class="legend-value">${c.weight.toFixed(2)}%</span>
    </div>`).join("");
}

const EXPOSURE_GROUPINGS = {
  country: {
    label: "Country", info: "exposure-country",
    hint: "Where the portfolio is invested, by country",
    mapData: exposureCountryData,
    legend: (container, mapEl, data) => renderCountryLegend(container, mapEl, data),
  },
  region: {
    label: "Region", info: "exposure-region",
    hint: "The same exposure, grouped by region",
    mapData: exposureRegionData,
    legend: (container, mapEl, data) => renderRegionLegend(container, mapEl, data),
  },
  currency: {
    label: "Currency", info: "exposure-currency",
    hint: "The same exposure, by the currency it is really exposed to (hedged share classes count as EUR)",
    mapData: exposureCountryData,
    legend: (container, _mapEl, data) => renderCurrencyLegend(container, data),
  },
};

/** Signed-out visitors get real, aggregated region weights
    (public_portfolio_allocation(), 0015) but never per-country data -
    that would require exposing each security's own composition at a
    granularity fine enough to start re-identifying which securities are
    held (see analytics.js's getPortfolioDataPublic() for the full
    reasoning). No map, no tabs - just the same legend-row markup the
    Region tab already uses, one honest step coarser than signed-in. */
function renderExposureAggregateOnly(elements, data) {
  const { tabsEl, vizEl, hintEl, titleEl } = elements;
  tabsEl.innerHTML = "";
  hintEl.textContent = "Aggregated by region — log in to see which securities are behind each country.";
  titleEl.dataset.info = "exposure-region";
  vizEl.innerHTML = `<div class="legend-list" id="exposure-legend"></div>`;
  vizEl.querySelector("#exposure-legend").innerHTML = data.analytics.regions.map((r) => `
    <div class="legend-row">
      <span class="legend-dot" style="background:${familyGradientCSS(r.tone)}"></span>
      <span class="legend-name">${r.name}</span>
      <span class="legend-value">${r.weight.toFixed(2)}%</span>
    </div>`).join("");
}

function renderExposure(elements, data) {
  if (!data.analytics.countries.length) { renderExposureAggregateOnly(elements, data); return; }

  const { tabsEl, vizEl, hintEl, titleEl } = elements;
  // Currency is settlement currency per account (BPI = EUR, T212 = USD) -
  // that's the account split in disguise, so it's absent whenever the
  // data path deliberately doesn't expose accounts (signed out).
  const keys = Object.keys(EXPOSURE_GROUPINGS).filter((k) => k !== "currency" || data.analytics.currency.length);

  tabsEl.innerHTML = keys.map((key, i) =>
    `<button class="tab-btn${i === 0 ? " active" : ""}" data-tab="${key}" role="tab" aria-selected="${i === 0}">${EXPOSURE_GROUPINGS[key].label}</button>`
  ).join("");

  const draw = (key) => {
    const grouping = EXPOSURE_GROUPINGS[key];
    const proxy = data.analytics.proxyWeight || 0;
    hintEl.textContent = grouping.hint + (proxy > 0.05
      ? `. About ${proxy.toFixed(0)}% is estimated: weight with no single country (World, Europe, ...) is spread over the countries the rest of the portfolio is reported in.`
      : "");
    titleEl.dataset.info = grouping.info;

    vizEl.innerHTML = `
      <div class="geo-layout">
        <div id="exposure-legend" class="legend-list"></div>
        <div class="map-wrap" id="exposure-map"></div>
      </div>`;
    const mapEl = vizEl.querySelector("#exposure-map");
    const legendEl = vizEl.querySelector("#exposure-legend");

    renderWorldMap(mapEl, grouping.mapData(data)).then(() => grouping.legend(legendEl, mapEl, data));
  };

  draw(keys[0]);

  tabsEl.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      tabsEl.querySelectorAll(".tab-btn").forEach((b) => { b.classList.remove("active"); b.setAttribute("aria-selected", "false"); });
      btn.classList.add("active");
      btn.setAttribute("aria-selected", "true");
      draw(btn.dataset.tab);
    });
  });
}

/* ---------- Portfolio Health ----------
   Objective, computed-not-invented portfolio facts - no fabricated
   "health score". Every tile is a plain count or ratio derived from the
   portfolio/analytics domains, and every tile is clickable (per the
   navigation-hub philosophy: each metric explains itself on click). */

function renderPortfolioHealth(container, data) {
  const h = data.analytics.health;
  const tiles = [
    { label: "Holdings", value: h.holdingsCount, drillId: "holdings" },
    { label: "Accounts", value: h.accountsCount, drillId: "accounts" },
    { label: "Transactions", value: h.transactionsCount, drillId: "transactions" },
    { label: "Countries", value: h.countriesCount, drillId: "countries" },
    { label: "Asset Classes", value: h.assetClassesCount, drillId: "assetClasses" },
    { label: "Currencies", value: h.currenciesCount, drillId: "currencies" },
    { label: "Largest Position", value: `${h.largestPosition.weight.toFixed(1)}%`, drillId: "largest" },
    { label: "Cash Ratio", value: `${h.cashRatio.toFixed(1)}%`, drillId: "cash" },
  ];

  container.innerHTML = `
    <div class="health-grid">
      ${tiles.map((t) => `
        <div class="health-tile glass-quiet drill-row" data-drill-type="health" data-drill-id="${t.drillId}" tabindex="0" role="button" aria-label="${t.label} details">
          <div class="health-value">${t.value}</div>
          <div class="health-label">${t.label}</div>
        </div>`).join("")}
    </div>`;
}

/* ---------- Portfolio Insights ----------
   Rule-based insight sentences - computed from portfolio/analytics data,
   never a stored or AI-generated paragraph. Each rule is a plain
   function of the data; add a rule by adding a function, not a string.
   Each also carries a `drill` target, since every insight is itself an
   entry point into the topic it's about. */

function buildInsights(data) {
  const h = data.analytics.health;
  const largestHolding = data.portfolio.holdings.find((x) => x.weight === h.largestPosition.weight);
  const regions = data.analytics.regions.filter((r) => r.name !== "Unknown");
  const topRegion = [...regions].sort((a, b) => b.weight - a.weight)[0];
  const currency = data.analytics.currency;
  const topCurrency = [...currency].sort((a, b) => b.weight - a.weight)[0];

  const rules = [];

  rules.push({
    tone: "grey",
    html: `<b>${h.largestPosition.name}</b> represents <b>${h.largestPosition.weight.toFixed(1)}%</b> of the portfolio.`,
    drill: { type: "holding", id: largestHolding?.id },
  });

  if (h.largestPosition.weight > 50) {
    rules.push({ tone: "orange", html: `Top holding exceeds <b>50%</b> - concentration risk.`, drill: { type: "health", id: "largest" } });
  }

  if (topRegion) {
    rules.push({ tone: "grey", html: `<b>${topRegion.name}</b> represents <b>${topRegion.weight.toFixed(1)}%</b> of known geographic exposure.`, drill: { type: "region", id: topRegion.name } });
  }

  if (h.cashRatio < 5) {
    rules.push({ tone: "grey", html: `Cash allocation is <b>${h.cashRatio.toFixed(1)}%</b> - no cash buffer currently held.`, drill: { type: "kpi", id: "cash" } });
  }

  rules.push({ tone: "grey", html: `Portfolio spans <b>${h.countriesCount} countries</b> and <b>${h.assetClassesCount} asset classes</b>.`, drill: { type: "health", id: "countries" } });

  if (topCurrency && topCurrency.weight < 100) {
    rules.push({ tone: "blue", html: `<b>${topCurrency.weight.toFixed(1)}%</b> of the portfolio is <b>${topCurrency.code}</b>-denominated.`, drill: { type: "currency", id: topCurrency.code } });
  }

  return rules;
}

function renderInsights(container, data) {
  const rules = buildInsights(data);
  container.innerHTML = `
    <div class="insight-list">
      ${rules.map((r) => `
        <div class="insight-row drill-row" data-drill-type="${r.drill.type}" data-drill-id="${r.drill.id}" tabindex="0" role="button">
          <span class="insight-dot" style="background:${familyGradientCSS(r.tone)}"></span>
          <span class="insight-text">${r.html}</span>
        </div>`).join("")}
    </div>`;
}

window.buildKpiViewModels = buildKpiViewModels;
window.renderSnapshot = renderSnapshot;
window.renderAllocationSummary = renderAllocationSummary;
window.renderHoldingsTable = renderHoldingsTable;
window.renderExposure = renderExposure;
window.renderPortfolioHealth = renderPortfolioHealth;
window.buildInsights = buildInsights;
window.renderInsights = renderInsights;
