/* ============================================================
   charts.js - merged: every SVG chart primitive (the Portfolio
   Performance line chart, donut, world map). All hand-rolled SVG, no
   charting library. worldMap.js's D3/topojson dependency lives in
   vendor/ and is loaded before this file.
   ============================================================ */

/* ---------- Portfolio Performance line chart ---------- */

/**
 * "Portfolio Performance" area chart - hand-rolled SVG equivalent of the
 * reference's Recharts <AreaChart>. Points are evenly spaced by index
 * (categorical X axis, one point per month), matching how Recharts lays
 * out a categorical dataKey.
 *
 * formatValue/formatAxisValue are optional overrides (default: real
 * euros, adaptive €/€K axis) - this chart has no opinion on Owner
 * Access, it just draws whatever series and number-formatting it's
 * given. Public mode (see app.js/initPerformanceCard) passes an
 * indexed series and a plain-integer formatter instead; the geometry
 * code below is identical either way, so the curve's shape can't drift
 * from what Owner Mode shows.
 */
function renderLineChart(container, points, { formatValue = fmtEUR, formatAxisValue, formatDateLabel = (d) => d } = {}) {
  const width = container.clientWidth || 640;
  const height = 240;
  const padL = 48, padR = 8, padT = 10, padB = 22;
  const innerW = width - padL - padR;
  const innerH = height - padT - padB;

  const values = points.map((p) => p.value);
  const rawMin = Math.min(...values);
  const rawMax = Math.max(...values);
  // Same headroom as the reference's domain={["dataMin * 0.94", "dataMax * 1.04"]}
  const min = rawMin * 0.94;
  const max = rawMax * 1.04;
  const range = (max - min) || 1;

  const n = points.length;
  const pts = points.map((p, i) => {
    const x = padL + (n === 1 ? 0 : (i / (n - 1)) * innerW);
    const y = padT + innerH - ((p.value - min) / range) * innerH;
    return [x, y];
  });

  const line = pts.map((p, i) => (i === 0 ? "M" : "L") + p[0].toFixed(1) + "," + p[1].toFixed(1)).join(" ");
  const area = `${line} L${pts[pts.length - 1][0].toFixed(1)},${padT + innerH} L${pts[0][0].toFixed(1)},${padT + innerH} Z`;

  // ONE continuous path for the whole line, not one <path> per segment.
  // The per-segment version used to dash any stretch between two
  // points where either was real:false (deriveNormalizedDailySeries()'s
  // day-by-day smoothing marks most interior days that way) - besides
  // the dashing, many short independent round-capped segments packed
  // tightly together visually "bead up" into a dotted look even before
  // dasharray enters into it (same root cause fixed in
  // renderMultiLineChart() for the comparison chart). `real` is still
  // honestly disclosed - the hover tooltip below says "(interpolated)"
  // per point - just not via a broken line, which fights legibility
  // more than it adds honesty once the tooltip already covers it.
  const hasInterpolated = points.some((p) => p.real === false);
  const segmentPaths = `<path d="${line}" fill="none" stroke="url(#perfStroke)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`;

  // Below €1K, "K" compact notation rounds everything to "€0K" - show
  // plain euros instead so a small, early-stage portfolio stays legible.
  const axisLabel = formatAxisValue || ((val) => (max >= 1000 ? `€${Math.round(val / 1000)}K` : `€${Math.round(val)}`));

  const gridLines = [0, 0.25, 0.5, 0.75, 1].map((t) => {
    const y = padT + innerH * t;
    const val = max - range * t;
    return `<line x1="${padL}" x2="${width - padR}" y1="${y}" y2="${y}"/>
            <text x="${padL - 8}" y="${y + 4}" text-anchor="end">${axisLabel(val)}</text>`;
  }).join("");

  // Adaptive skip targeting one label roughly every 70px of chart width,
  // not a fixed point count - a 2-point "1M" range and a 112-point "All"
  // range both need to read cleanly at whatever width they're drawn at.
  // Always keeps the last point so the most recent date is never dropped.
  const targetLabels = Math.max(1, Math.floor(innerW / 70));
  const tickStep = Math.max(1, Math.round(n / targetLabels));
  const xLabels = points.map((p, i) => {
    const isLast = i === points.length - 1;
    // Skip a "regular" tick that lands too close to the always-shown
    // last point - otherwise the two labels overlap at the right edge.
    if (!isLast && (i % tickStep !== 0 || n - 1 - i < tickStep / 2)) return "";
    return `<text x="${pts[i][0]}" y="${height - 6}" text-anchor="middle">${formatDateLabel(p.date)}</text>`;
  }).join("");

  const hitTargets = pts.map(([x, y], i) =>
    `<circle cx="${x}" cy="${y}" r="10" fill="transparent" class="chart-hit" data-i="${i}"/>`).join("");

  const brandStops = PRIMARY_GRADIENT_STOPS.map((s) => `<stop offset="${s.at}" stop-color="${s.color}"/>`).join("");
  const dotColor = PRIMARY_GRADIENT_STOPS[PRIMARY_GRADIENT_STOPS.length - 1].color;

  container.style.position = "relative";
  container.innerHTML = `
    <svg id="linechart" viewBox="0 0 ${width} ${height}">
      <defs>
        <linearGradient id="perfFill" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="${PALETTE.amber.from}" stop-opacity="0.14"/>
          <stop offset="60%" stop-color="${PALETTE.coral.to}" stop-opacity="0.07"/>
          <stop offset="100%" stop-color="${PALETTE.pink.to}" stop-opacity="0.015"/>
        </linearGradient>
        <linearGradient id="perfStroke" x1="0" y1="0" x2="1" y2="0">
          ${brandStops}
        </linearGradient>
      </defs>
      <g class="linechart-grid">${gridLines}</g>
      <path d="${area}" fill="url(#perfFill)" stroke="none"/>
      ${segmentPaths}
      <g class="linechart-axis">${xLabels}</g>
      <g class="chart-hits">${hitTargets}</g>
      <circle id="linechart-hover-dot" r="4" fill="${dotColor}" stroke="#fff" stroke-width="1.5" opacity="0"/>
    </svg>
    <div class="chart-tooltip"></div>
    ${hasInterpolated ? `<p class="chart-legend-note">Hover a point for its date - some days between real checkpoints are smoothed for the chart, never fabricated (see tooltip)</p>` : ""}`;

  const tooltip = container.querySelector(".chart-tooltip");
  const hoverDot = container.querySelector("#linechart-hover-dot");
  container.querySelectorAll(".chart-hit").forEach((el) => {
    const i = Number(el.dataset.i);
    el.addEventListener("mousemove", () => {
      tooltip.textContent = `${points[i].date}${points[i].real === false ? " (interpolated)" : ""} · ${formatValue(points[i].value)}`;
      tooltip.style.left = pts[i][0] + "px";
      tooltip.style.top = pts[i][1] + "px";
      tooltip.classList.add("visible");
      hoverDot.setAttribute("cx", pts[i][0]);
      hoverDot.setAttribute("cy", pts[i][1]);
      hoverDot.setAttribute("opacity", "1");
    });
    el.addEventListener("mouseleave", () => {
      tooltip.classList.remove("visible");
      hoverDot.setAttribute("opacity", "0");
    });
  });
}

function renderInsufficientData(container, message) {
  container.innerHTML = `
    <div class="chart-empty">
      <div class="chart-empty-icon">${icon("activity")}</div>
      <div class="chart-empty-text">${message}</div>
    </div>`;
}

/**
 * Multi-series overlay chart - Portfolio vs. S&P 500 vs. Nasdaq-100,
 * each normalized to a common start (calculations.js:indexValueSeries()/
 * clipToCommonWindow() - never done here, this function only draws
 * whatever series it's handed). Deliberately stateless: which series
 * are visible is decided by the CALLER (checkbox state in app.js/
 * performance.js), which just re-invokes this with a filtered `series`
 * array - this function has no internal toggle/selection state to keep
 * in sync with a checkbox elsewhere.
 *
 * series: [{ key, label, color, points: [{date, value, real?}] }] - each
 * series' own points, any date range/density (a benchmark's real daily
 * closes next to a portfolio's derived daily series is expected and
 * fine - x-position is by shared date INDEX across the union of every
 * date seen, same "evenly spaced by index" convention renderLineChart()
 * uses, not true calendar-proportional spacing).
 *
 * Reuses the real:false dashed-segment convention per series (a
 * derived/interpolated stretch never reads as an observed one, same
 * discipline as renderLineChart()). Falls back to renderInsufficientData()
 * if every series ends up empty (e.g. every checkbox unticked, or no
 * series had enough overlapping history).
 */
let multiChartGradientCounter = 0;

function renderMultiLineChart(container, series, { formatValue = (v) => v.toFixed(2), formatDateLabel = (d) => d, valueLookup = null } = {}) {
  const visibleSeries = (series || []).filter((s) => s.points && s.points.length >= 2);
  if (!visibleSeries.length) {
    renderInsufficientData(container, "Insufficient history to compare yet - select at least one series with enough dated observations.");
    return;
  }

  // Unique per call, not a fixed id - this chart can render more than
  // once on one page (Overview + Performance both call it), and two
  // <linearGradient>s sharing one id would have every url(#id) resolve
  // to whichever def happens to come first in the DOM.
  const gradId = `multiPerfStroke${multiChartGradientCounter}`;
  const fillId = `multiPerfFill${multiChartGradientCounter}`;
  multiChartGradientCounter++;

  const width = container.clientWidth || 640;
  const height = 260;
  const padL = 48, padR = 8, padT = 10, padB = 22;
  const innerW = width - padL - padR;
  const innerH = height - padT - padB;

  const sortedSeries = visibleSeries.map((s) => ({
    ...s, points: [...s.points].sort((a, b) => a.date.localeCompare(b.date)),
  }));

  const allDates = [...new Set(sortedSeries.flatMap((s) => s.points.map((p) => p.date)))].sort();
  const dateIndex = Object.fromEntries(allDates.map((d, i) => [d, i]));
  const totalSpan = Math.max(1, allDates.length - 1);
  const xFor = (date) => padL + (dateIndex[date] / totalSpan) * innerW;

  const allValues = sortedSeries.flatMap((s) => s.points.map((p) => p.value));
  const rawMin = Math.min(...allValues);
  const rawMax = Math.max(...allValues);
  const headroom = (rawMax - rawMin) * 0.06 || Math.abs(rawMax) * 0.06 || 1;
  const min = rawMin - headroom;
  const max = rawMax + headroom;
  const range = (max - min) || 1;
  const yFor = (value) => padT + innerH - ((value - min) / range) * innerH;

  // Nearest-prior lookup, same discipline as valueOfSecurityAsOf() -
  // never a future point, never fabricated, for whichever series
  // doesn't happen to have an observation exactly on the hovered date.
  const valueAsOf = (points, date) => {
    let best = null;
    for (const p of points) {
      if (p.date > date) break;
      best = p;
    }
    return best;
  };

  // The brand gradient is reserved for hero elements (logo, primary CTA,
  // the main performance line - see PORTFOLIO_DESIGN_SYSTEM.md's data-
  // viz rules) - Portfolio gets it here too, benchmarks stay flat,
  // distinct identity colors so Portfolio visually leads even with two
  // comparison lines drawn alongside it.
  const seriesSegments = sortedSeries.map((s) => {
    const pts = s.points.map((p) => [xFor(p.date), yFor(p.value)]);
    const isPortfolio = s.key === "portfolio";
    // Portfolio leads visually (bolder, full-opacity brand gradient);
    // benchmarks stay thinner and slightly translucent so they read as
    // secondary reference lines, not competing series - the "clean
    // lines, subtle benchmark lines, stronger portfolio line" spec.
    const stroke = isPortfolio ? `url(#${gradId})` : s.color;
    const strokeWidth = isPortfolio ? 3 : 1.5;
    const strokeOpacity = isPortfolio ? 1 : 0.7;

    // Portfolio: ONE continuous path for the whole series, not one
    // <path> per segment. With ~100+ short, nearly-flat month-to-month
    // segments (BPI's real growth is genuinely gentle), many independent
    // round-capped segments visually "bead up" into a dotted look even
    // with zero stroke-dasharray - each segment's own rounded end-caps
    // bulge slightly past its endpoints, and packed tightly together
    // that reads as dots, not a line. A single path with round LINE
    // JOINS (not per-segment caps) renders as one smooth solid stroke
    // regardless of how many points make it up - matches renderLineChart
    // (the single-series chart)'s own approach, and is deliberately
    // never dashed: the day-by-day smoothing between real checkpoints
    // is disclosed via the hover tooltip's "(derived)" text instead of
    // a dashed line, which would fight this fix by reintroducing gaps.
    if (isPortfolio) {
      const d = pts.map((p, i) => (i === 0 ? "M" : "L") + p[0].toFixed(1) + "," + p[1].toFixed(1)).join(" ");
      return `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-opacity="${strokeOpacity}" stroke-linecap="round" stroke-linejoin="round"/>`;
    }

    return pts.slice(1).map((p, i) => {
      const prev = pts[i];
      const interpolated = s.points[i].real === false || s.points[i + 1].real === false;
      const d = `M${prev[0].toFixed(1)},${prev[1].toFixed(1)} L${p[0].toFixed(1)},${p[1].toFixed(1)}`;
      return `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-opacity="${strokeOpacity}" stroke-linecap="round" stroke-linejoin="round"${interpolated ? ' stroke-dasharray="5 4"' : ""}/>`;
    }).join("");
  }).join("");

  // Soft glow under the Portfolio line only - same perfFill gradient
  // renderLineChart() uses for the single-series chart, so both charts
  // read as the same visual language rather than two different ones.
  const portfolioSeries = sortedSeries.find((s) => s.key === "portfolio");
  const areaFill = !portfolioSeries ? "" : (() => {
    const pts = portfolioSeries.points.map((p) => [xFor(p.date), yFor(p.value)]);
    const line = pts.map((p, i) => (i === 0 ? "M" : "L") + p[0].toFixed(1) + "," + p[1].toFixed(1)).join(" ");
    const area = `${line} L${pts[pts.length - 1][0].toFixed(1)},${padT + innerH} L${pts[0][0].toFixed(1)},${padT + innerH} Z`;
    return `<path d="${area}" fill="url(#${fillId})" stroke="none"/>`;
  })();

  const gridLines = [0, 0.25, 0.5, 0.75, 1].map((t) => {
    const y = padT + innerH * t;
    const val = max - range * t;
    return `<line x1="${padL}" x2="${width - padR}" y1="${y}" y2="${y}"/>
            <text x="${padL - 8}" y="${y + 4}" text-anchor="end">${formatValue(val)}</text>`;
  }).join("");

  const targetLabels = Math.max(1, Math.floor(innerW / 70));
  const tickStep = Math.max(1, Math.round(allDates.length / targetLabels));
  const xLabels = allDates.map((d, i) => {
    const isLast = i === allDates.length - 1;
    if (!isLast && (i % tickStep !== 0 || allDates.length - 1 - i < tickStep / 2)) return "";
    return `<text x="${xFor(d)}" y="${height - 6}" text-anchor="middle">${formatDateLabel(d)}</text>`;
  }).join("");

  const hitTargets = allDates.map((d) =>
    `<rect x="${(xFor(d) - 5).toFixed(1)}" y="${padT}" width="10" height="${innerH}" fill="transparent" class="chart-hit-multi" data-date="${d}"/>`
  ).join("");

  const hoverDots = sortedSeries.map((s) =>
    `<circle class="multichart-hover-dot" data-key="${s.key}" r="4" fill="${s.color}" stroke="#fff" stroke-width="1.5" opacity="0"/>`
  ).join("");

  container.style.position = "relative";
  container.innerHTML = `
    <svg viewBox="0 0 ${width} ${height}" style="width:100%;height:${height}px;display:block;overflow:visible;">
      <defs>
        <linearGradient id="${fillId}" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="${PALETTE.amber.from}" stop-opacity="0.14"/>
          <stop offset="60%" stop-color="${PALETTE.coral.to}" stop-opacity="0.07"/>
          <stop offset="100%" stop-color="${PALETTE.pink.to}" stop-opacity="0.015"/>
        </linearGradient>
        <linearGradient id="${gradId}" x1="0" y1="0" x2="1" y2="0">
          ${PRIMARY_GRADIENT_STOPS.map((s) => `<stop offset="${s.at}" stop-color="${s.color}"/>`).join("")}
        </linearGradient>
      </defs>
      <g class="linechart-grid">${gridLines}</g>
      ${areaFill}
      ${seriesSegments}
      <g class="linechart-axis">${xLabels}</g>
      <g class="chart-hits">${hitTargets}</g>
      ${hoverDots}
    </svg>
    <div class="chart-tooltip"></div>`;

  const tooltip = container.querySelector(".chart-tooltip");
  const dotByKey = Object.fromEntries(sortedSeries.map((s) => [s.key, container.querySelector(`.multichart-hover-dot[data-key="${s.key}"]`)]));

  container.querySelectorAll(".chart-hit-multi").forEach((el) => {
    const date = el.dataset.date;
    el.addEventListener("mousemove", () => {
      // Every series here is already rebased to 100 at the comparison
      // window's shared start (calculations.js:indexValueSeries()/
      // buildComparisonSeries()) - v.value - 100 IS the cumulative %
      // return since that start, so the tooltip shows the return the
      // user actually asked for ("+4.82%"), never the raw index level
      // itself. Period-over-period reads the point immediately before
      // whichever one valueAsOf() resolved to in THIS series' own real
      // observations - genuinely the prior real change, not a fabricated
      // one, and naturally absent for a series' very first point.
      const lines = sortedSeries.map((s) => {
        const v = valueAsOf(s.points, date);
        if (!v) { dotByKey[s.key].setAttribute("opacity", "0"); return ""; }
        dotByKey[s.key].setAttribute("cx", xFor(v.date));
        dotByKey[s.key].setAttribute("cy", yFor(v.value));
        dotByKey[s.key].setAttribute("opacity", "1");
        const idx = s.points.indexOf(v);
        const prev = idx > 0 ? s.points[idx - 1] : null;
        const periodPct = prev && prev.value ? (v.value / prev.value - 1) * 100 : null;
        const cumulativePct = v.value - 100;
        const sign = (n) => (n >= 0 ? "+" : "");
        const derivedNote = v.real === false ? " (derived)" : "";
        const valuePrefix = s.key === "portfolio" && valueLookup && valueLookup[v.date] != null
          ? `${valueLookup[v.date]} · ` : "";
        const periodNote = periodPct != null
          ? ` <span class="chart-tooltip-sub">(${sign(periodPct)}${periodPct.toFixed(2)}% since prior)</span>` : "";
        return `<span class="chart-tooltip-dot" style="background:${s.color}"></span>${s.label}: ${valuePrefix}${sign(cumulativePct)}${cumulativePct.toFixed(2)}%${derivedNote}${periodNote}`;
      }).filter(Boolean);
      tooltip.innerHTML = `<div class="chart-tooltip-date">${date}</div>${lines.join("<br>")}`;
      tooltip.style.left = xFor(date) + "px";
      tooltip.style.top = padT + "px";
      tooltip.classList.add("visible");
    });
    el.addEventListener("mouseleave", () => {
      tooltip.classList.remove("visible");
      Object.values(dotByKey).forEach((dot) => dot.setAttribute("opacity", "0"));
    });
  });
}

/* ---------- Donut (Allocation + Geographic Exposure) ---------- */

/**
 * SVG donut: each segment is its own stroked circle (not a CSS conic-
 * gradient), so each can carry its own two-stop linear gradient, a small
 * gap before the next segment, and rounded caps - the "drawn in Figma"
 * look instead of a flat chart-library donut.
 */
function renderDonut(container, data, centerLabel, centerValue, { drillType } = {}) {
  // innerRadius 72 / outerRadius 98 in the reference (Recharts Pie) ->
  // 196px diameter, 26px ring thickness. paddingAngle 3deg at r~85 -> ~4.5px.
  const size = 196;
  const stroke = 26;
  const r = (size - stroke) / 2;
  const cx = size / 2, cy = size / 2;
  const circumference = 2 * Math.PI * r;
  const gapPx = 4.5;
  const total = data.reduce((s, d) => s + d.weight, 0);

  let cumulative = 0;
  const defs = [];
  const rings = [];

  data.forEach((d, i) => {
    const seg = PALETTE[d.tone];
    const segLen = (d.weight / total) * circumference;
    const visibleLen = Math.max(0, segLen - gapPx);
    const gradId = `donutGrad${i}`;
    defs.push(`
      <linearGradient id="${gradId}" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="${seg.from}"/>
        <stop offset="100%" stop-color="${seg.to}"/>
      </linearGradient>`);
    const segAttrs = drillType ? ` data-drill-type="${drillType}" data-drill-id="${d.id || d.name}" tabindex="0" role="button"` : "";
    rings.push(`
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="none"
        stroke="url(#${gradId})" stroke-width="${stroke}" stroke-linecap="round"
        stroke-dasharray="${visibleLen.toFixed(2)} ${(circumference - visibleLen).toFixed(2)}"
        stroke-dashoffset="${(-cumulative).toFixed(2)}"
        transform="rotate(-90 ${cx} ${cy})"
        class="donut-segment${drillType ? " drill-row" : ""}"${segAttrs}/>`);
    cumulative += segLen;
  });

  // No drop-shadow on the ring itself - the reference's <Pie> has none
  // (stroke="none", no filter); the card's own shadow is enough.
  const svg = `
    <svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">
      <defs>${defs.join("")}</defs>
      ${rings.join("")}
    </svg>`;

  const legend = data.map((d) => `
    <div class="legend-row${drillType ? " drill-row" : ""}"${drillType ? ` data-drill-type="${drillType}" data-drill-id="${d.id || d.name}"` : ""}>
      <span class="legend-dot" style="background:${familyGradientCSS(d.tone)}"></span>
      <span class="legend-name">${d.name}</span>
      <span class="legend-value">${d.weight.toFixed(2)}%</span>
    </div>`).join("");

  container.innerHTML = `
    <div class="donut-wrap">
      <div class="donut-figure">
        ${svg}
        <div class="donut-hole">
          <div class="amt">${centerValue}</div>
          <div class="lbl">${centerLabel}</div>
        </div>
      </div>
      <div class="legend-list">${legend}</div>
    </div>`;
}

/* ---------- World map (Exposure) ---------- */

// Parsed once, reused across every renderWorldMap call - the Exposure
// card re-renders this on every tab switch (Country/Region), and the
// topojson->GeoJSON conversion has no reason to repeat once loaded.
let _worldCountriesCache = null;
async function loadWorldCountries() {
  if (_worldCountriesCache) return _worldCountriesCache;
  const topo = await fetch("vendor/countries-110m.json").then((r) => r.json());
  _worldCountriesCache = topojson.feature(topo, topo.objects.countries);
  return _worldCountriesCache;
}

/**
 * Renders exposure as a hex grid tiled over real landmass, not a
 * political map - no borders, but the actual shape of each country's
 * territory (approximated by small hexagons) reads clearly instead of
 * collapsing every country to one dot. Every hex is real geography: a
 * canvas raster of the real topojson country polygons is sampled once
 * per hex center to decide which country (if any) that hex belongs to
 * - ocean gets no hex at all, unexposed land gets a faint neutral hex,
 * exposed land gets our own brand-gradient colour by weight. Same
 * component for every Exposure tab - the caller just passes different
 * {code, name, pct} weights (see EXPOSURE_GROUPINGS in ui.js), the map
 * doesn't know or care which grouping it's showing.
 */
async function renderWorldMap(container, exposureData) {
  const width = container.clientWidth || 640;

  // Antarctica carries no exposure and would only waste a band of empty
  // map under the continents - left out, and the map is cropped to the
  // remaining land so it fills its card.
  const allCountries = await loadWorldCountries();
  const countries = { type: "FeatureCollection", features: allCountries.features.filter((f) => f.id !== "010") };

  const byCode = new Map(exposureData.map((d) => [d.code, d]));
  const maxPct = Math.max(...exposureData.map((d) => d.pct));

  const projection = d3.geoNaturalEarth1().fitWidth(width, countries);
  const height = Math.ceil(d3.geoPath(projection).bounds(countries)[1][1]) + 2;

  // sqrt curve so mid values still read, not just the single largest one.
  const intensityOf = (pct) => Math.sqrt(pct / maxPct);

  // ---- 1. Raster every country's real shape onto an offscreen canvas,
  // each filled with a unique colour that encodes its array index. One
  // canvas.getImageData() read of the whole buffer afterwards turns
  // "which country is under this hex" into an O(1) array lookup instead
  // of thousands of individual d3.geoContains point-in-polygon tests. ----
  const K = 2; // raster at 2x so coastlines are sampled finely
  const raster = document.createElement("canvas");
  raster.width = width * K;
  raster.height = height * K;
  const rctx = raster.getContext("2d", { willReadFrequently: true });
  rctx.scale(K, K);
  const canvasPath = d3.geoPath(projection, rctx);
  countries.features.forEach((f, i) => {
    const idx = i + 1; // 0 stays reserved for "no country" (ocean)
    rctx.fillStyle = `rgb(${(idx >> 16) & 255},${(idx >> 8) & 255},${idx & 255})`;
    rctx.beginPath();
    canvasPath(f);
    rctx.fill();
  });
  const rw = width * K, rh = height * K;
  const pixels = rctx.getImageData(0, 0, rw, rh).data;
  // Canvas antialiases every fill(), so pixels right at a coastline or
  // border blend two encoded colours into a bogus index. A single sample
  // can therefore be wrong - countryAt only reports a country when the
  // pixel is fully opaque, and the dot sampler below takes a majority
  // vote over several points so a stray blended pixel never decides.
  const countryAt = (x, y) => {
    const px = Math.round(x * K), py = Math.round(y * K);
    if (px < 0 || py < 0 || px >= rw || py >= rh) return -1;
    const o = (py * rw + px) * 4;
    if (pixels[o + 3] !== 255) return -1;
    const featureIdx = ((pixels[o] << 16) | (pixels[o + 1] << 8) | pixels[o + 2]) - 1;
    return featureIdx >= 0 && featureIdx < countries.features.length ? featureIdx : -1;
  };

  // ---- 2. Uniform dot grid: equal-size round dots on a hex-packed
  // lattice (every row offset by half a step) - the same dot, same size,
  // everywhere; only colour changes. Each dot samples 5 points around its
  // centre and takes the majority country, so coastlines come out clean
  // and even instead of ragged. ----
  const step = Math.max(3, width / 170);
  const dotR = step * 0.38;
  const rowStep = step * 0.866;
  const off = step * 0.28;
  const samples = [[0, 0], [-off, -off], [off, -off], [-off, off], [off, off]];
  const dotPath = (x, y) =>
    `M${(x - dotR).toFixed(1)},${y.toFixed(1)}a${dotR.toFixed(2)},${dotR.toFixed(2)} 0 1,0 ${(2 * dotR).toFixed(2)},0a${dotR.toFixed(2)},${dotR.toFixed(2)} 0 1,0 ${(-2 * dotR).toFixed(2)},0`;

  const hexesByCountry = new Map(); // country feature index -> [[x,y], ...]
  let row = 0;
  for (let cy = rowStep / 2; cy < height; cy += rowStep) {
    const xOffset = row % 2 === 1 ? step / 2 : 0;
    for (let cx = xOffset + step / 2; cx < width; cx += step) {
      const votes = new Map();
      for (const [dx, dy] of samples) {
        const ci = countryAt(cx + dx, cy + dy);
        if (ci !== -1) votes.set(ci, (votes.get(ci) || 0) + 1);
      }
      let best = -1, bestV = 0;
      votes.forEach((v, ci) => { if (v > bestV) { best = ci; bestV = v; } });
      if (bestV < 2) continue; // ocean, or too little land under this dot
      if (!hexesByCountry.has(best)) hexesByCountry.set(best, []);
      hexesByCountry.get(best).push([cx, cy]);
    }
    row++;
  }

  const tooltip = document.createElement("div");
  tooltip.className = "map-tooltip";
  container.style.position = "relative";

  const hexGroups = [];
  hexesByCountry.forEach((points, countryIdx) => {
    const f = countries.features[countryIdx];
    const d = byCode.get(f.id);
    const label = d ? `${f.properties.name} · ${d.pct.toFixed(1)}%` : f.properties.name;
    const safeLabel = label.replace(/"/g, "&quot;");
    const fill = d ? interpolatePrimaryGradient(intensityOf(d.pct)) : "var(--grey-2)";
    const opacity = d ? 0.6 + intensityOf(d.pct) * 0.4 : 0.55;
    const cls = d ? "country-shape drill-row" : "country-shape";
    const dataAttrs = d ? ` data-drill-type="country" data-drill-id="${f.id}" tabindex="0" role="button"` : "";
    const hexes = `<path d="${points.map(([x, y]) => dotPath(x, y)).join("")}"/>`;
    hexGroups.push(
      `<g class="${cls}" data-code="${f.id}" data-label="${safeLabel}" fill="${fill}" fill-opacity="${opacity.toFixed(2)}"${dataAttrs}>${hexes}</g>`
    );
  });

  container.innerHTML = `<svg id="worldmap" viewBox="0 0 ${width} ${height}">${hexGroups.join("")}</svg>`;
  container.appendChild(tooltip);

  // Event delegation on the container - hundreds of hex groups share
  // one pair of listeners instead of each carrying its own.
  container.addEventListener("mousemove", (e) => {
    const group = e.target.closest(".country-shape");
    if (!group) { tooltip.classList.remove("visible"); return; }
    const rect = container.getBoundingClientRect();
    tooltip.textContent = group.dataset.label;
    tooltip.style.left = e.clientX - rect.left + "px";
    tooltip.style.top = e.clientY - rect.top + "px";
    tooltip.classList.add("visible");
  });
  container.addEventListener("mouseleave", () => tooltip.classList.remove("visible"));
}

window.renderLineChart = renderLineChart;
window.renderMultiLineChart = renderMultiLineChart;
window.renderInsufficientData = renderInsufficientData;
window.renderDonut = renderDonut;
window.renderWorldMap = renderWorldMap;
