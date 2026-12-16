(() => {
  "use strict";

  // ---------------------------------------------------------------------------
  // Small DOM + formatting helpers
  // ---------------------------------------------------------------------------
  const byId = (id) => document.getElementById(id);
  const isNum = (value) => value !== null && value !== undefined && value !== "" && Number.isFinite(Number(value));
  const num = (value) => Number(value);
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  const number = (value) => (!isNum(value) ? "—" : num(value).toLocaleString("en-IN", { maximumFractionDigits: 2 }));
  const percent = (value) => (!isNum(value) ? "—" : `${(num(value) * 100).toFixed(2)}%`);
  const money = (value) => (typeof value === "string" ? value : `₹ ${number(value)}`);
  const escapeHtml = (value) => String(value ?? "").replace(/[&<>'"]/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;",
  }[c]));

  // ---------------------------------------------------------------------------
  // Session state
  // ---------------------------------------------------------------------------
  let result = null;
  let greek = "delta";
  let quoteSeries = null;
  let quoteRising = true;
  let suggestionTimer;
  let analysisTimer;
  let suggestionRequest;
  let analyticsRequest;
  let quoteRequest;
  let surfaceRequest;
  let quoteRefreshTimer;
  let analyticsRevision = 0;
  let quoteRevision = 0;
  let surfaceRevision = 0;
  let surfacePointRequest;
  let surfacePointRevision = 0;
  let webGLSupported;
  let softwareSurface;
  let plotlySurfaceElement;
  let plotlySurfaceClickHandler;

  // ---------------------------------------------------------------------------
  // Black–Scholes pricing + Greeks (client-side, so every chart recomputes from
  // the live inputs and can never get "stuck" on a stale server response).
  // ---------------------------------------------------------------------------
  function erf(x) {
    const sign = x < 0 ? -1 : 1;
    const ax = Math.abs(x);
    const t = 1 / (1 + 0.3275911 * ax);
    const poly = (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t);
    return sign * (1 - poly * Math.exp(-ax * ax));
  }
  const normCdf = (x) => 0.5 * (1 + erf(x / Math.SQRT2));
  const normPdf = (x) => Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);

  // Full analytic price + Greeks for a single European option. Returns null when
  // inputs are degenerate so callers can skip the point instead of drawing NaN.
  function bsGreeks(spot, strike, rate, maturity, vol, type, dividendYield = 0) {
    if (!(spot > 0 && strike > 0 && vol > 0 && maturity > 0)) return null;
    const sqrtT = Math.sqrt(maturity);
    const d1 = (Math.log(spot / strike) + (rate - dividendYield + 0.5 * vol * vol) * maturity) / (vol * sqrtT);
    const d2 = d1 - vol * sqrtT;
    const disc = Math.exp(-rate * maturity);
    const divDisc = Math.exp(-dividendYield * maturity);
    const nd1 = normCdf(d1);
    const nd2 = normCdf(d2);
    const pdf = normPdf(d1);
    const call = type !== "put";
    const price = call
      ? spot * divDisc * nd1 - strike * disc * nd2
      : strike * disc * (1 - nd2) - spot * divDisc * (1 - nd1);
    const delta = call ? divDisc * nd1 : divDisc * (nd1 - 1);
    const gamma = divDisc * pdf / (spot * vol * sqrtT);
    const vega = spot * divDisc * pdf * sqrtT;
    const theta = call
      ? -(spot * divDisc * pdf * vol) / (2 * sqrtT) - rate * strike * disc * nd2
        + dividendYield * spot * divDisc * nd1
      : -(spot * divDisc * pdf * vol) / (2 * sqrtT) + rate * strike * disc * (1 - nd2)
        - dividendYield * spot * divDisc * (1 - nd1);
    const rho = call ? strike * maturity * disc * nd2 : -strike * maturity * disc * (1 - nd2);
    return { price, delta, gamma, vega, theta, rho };
  }

  // Aggregate a metric ("price", "delta", …) across every leg of a position.
  function positionMetric(legs, metric, spot, refStrike, rate, maturity, vol, dividendYield = 0) {
    if (!Array.isArray(legs)) return NaN;
    let total = 0;
    for (const leg of legs) {
      const qty = num(leg.quantity);
      if (!Number.isFinite(qty)) continue;
      if (leg.kind === "stock") {
        total += qty * (metric === "price" ? spot : metric === "delta" ? 1 : 0);
        continue;
      }
      const strike = isNum(leg.strike) ? num(leg.strike) : refStrike;
      const g = bsGreeks(spot, strike, rate, maturity, vol, leg.type, dividendYield);
      if (!g || !Number.isFinite(g[metric])) return NaN;
      total += qty * g[metric];
    }
    return total;
  }

  // Intrinsic value at expiry (used for the payoff curve fallback).
  function expiryValue(legs, terminal, refStrike) {
    if (!Array.isArray(legs)) return NaN;
    let value = 0;
    for (const leg of legs) {
      const qty = num(leg.quantity);
      if (!Number.isFinite(qty)) continue;
      if (leg.kind === "stock") { value += qty * terminal; continue; }
      const strike = isNum(leg.strike) ? num(leg.strike) : refStrike;
      value += qty * (leg.type === "put" ? Math.max(strike - terminal, 0) : Math.max(terminal - strike, 0));
    }
    return value;
  }

  // ---------------------------------------------------------------------------
  // Robust canvas line-chart engine. One entry point, drawLineChart(id, config),
  // which is wrapped so a bad data point can never break the page: it validates
  // everything, filters non-finite values, and paints a placeholder when empty.
  // Charts redraw on container resize and support a hover crosshair + tooltip.
  // ---------------------------------------------------------------------------
  const chartState = new Map(); // canvasId -> { config, geometry }

  const PALETTE = { grid: "#22344c", text: "#8fa2bc", bg: "#0b1728", zero: "#6c7f9a", crosshair: "#41597d" };

  function chartPalette() {
    return document.body.classList.contains("light")
      ? { grid: "#dbe4ef", text: "#687b95", bg: "#f7faff", zero: "#8495aa", crosshair: "#526b8b" }
      : PALETTE;
  }

  function ensureTooltip(canvas) {
    let tip = canvas._tooltip;
    if (tip) return tip;
    const parent = canvas.parentElement;
    if (parent && getComputedStyle(parent).position === "static") parent.style.position = "relative";
    tip = document.createElement("div");
    tip.style.cssText = "position:absolute;pointer-events:none;z-index:6;padding:6px 9px;border-radius:8px;" +
      "background:rgba(10,20,34,.94);border:1px solid #2c445f;color:#e6eefb;font-size:11px;" +
      "line-height:1.45;white-space:nowrap;transform:translate(-50%,-115%);opacity:0;transition:opacity .08s;" +
      "box-shadow:0 10px 26px rgba(2,8,18,.55)";
    (parent || document.body).appendChild(tip);
    canvas._tooltip = tip;
    return tip;
  }

  function sizeCanvas(canvas) {
    canvas.style.width = "100%";
    const cssWidth = Math.max(canvas.clientWidth || canvas.parentElement?.clientWidth || 0, 280);
    const cssHeight = canvas.clientHeight || Number(canvas.getAttribute("height")) || 220;
    const dpr = window.devicePixelRatio || 1;
    const pixelWidth = Math.round(cssWidth * dpr);
    const pixelHeight = Math.round(cssHeight * dpr);
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, width: cssWidth, height: cssHeight };
  }

  const PADL = 54, PADR = 16, PADT = 16, PADB = 30;

  function finitePoints(series) {
    return (series || []).map((s) => ({
      ...s,
      points: (s.points || []).filter((p) => isNum(p.x) && isNum(p.y)).map((p) => ({ x: num(p.x), y: num(p.y) })),
    }));
  }

  function paint(canvas, config) {
    const { ctx, width, height } = sizeCanvas(canvas);
    const palette = chartPalette();
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = palette.bg;
    ctx.fillRect(0, 0, width, height);

    const series = finitePoints(config.series).filter((s) => s.points.length);
    const allPoints = series.flatMap((s) => s.points);
    if (!allPoints.length) {
      ctx.fillStyle = palette.text;
      ctx.font = "12px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(config.placeholder || "No data available", width / 2, height / 2);
      chartState.set(canvas.id, null);
      return;
    }

    let xMin = Math.min(...allPoints.map((p) => p.x));
    let xMax = Math.max(...allPoints.map((p) => p.x));
    const extraY = [...(config.hlines || []).map((h) => h.y), ...(config.includeZero ? [0] : [])].filter(isNum);
    let yMin = Math.min(...allPoints.map((p) => p.y), ...extraY);
    let yMax = Math.max(...allPoints.map((p) => p.y), ...extraY);
    if (xMax - xMin < 1e-9) { xMax += 1; xMin -= 1; }
    const yPad = (yMax - yMin) * 0.08 || Math.abs(yMax) * 0.1 || 1;
    yMin -= yPad; yMax += yPad;

    const plotW = width - PADL - PADR, plotH = height - PADT - PADB;
    const X = (x) => PADL + ((x - xMin) / (xMax - xMin)) * plotW;
    const Y = (y) => PADT + ((yMax - y) / (yMax - yMin)) * plotH;

    // Gridlines + y-axis tick labels
    ctx.font = "10px system-ui, sans-serif";
    ctx.textBaseline = "middle";
    for (let i = 0; i <= 4; i += 1) {
      const gy = PADT + (i / 4) * plotH;
      const value = yMax - (i / 4) * (yMax - yMin);
      ctx.strokeStyle = palette.grid; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(PADL, gy); ctx.lineTo(width - PADR, gy); ctx.stroke();
      ctx.fillStyle = palette.text; ctx.textAlign = "right";
      ctx.fillText((config.yFormat || number)(value), PADL - 6, gy);
    }
    // x-axis tick labels
    ctx.textBaseline = "top"; ctx.textAlign = "center";
    for (let i = 0; i <= 4; i += 1) {
      const value = xMin + (i / 4) * (xMax - xMin);
      const gx = clamp(X(value), PADL + 12, width - PADR - 12);
      ctx.fillStyle = palette.text;
      ctx.fillText((config.xFormat || number)(value), gx, height - PADB + 8);
    }

    drawSeriesAndMarkers(ctx, config, series, { X, Y, xMin, xMax, yMin, yMax, width, height, plotH }, palette);
    chartState.set(canvas.id, { config, series, palette, geom: { X, Y, xMin, xMax, yMin, yMax, width, height, plotH } });
  }

  function hexToRgba(hex, alpha) {
    const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex || "");
    if (!m) return `rgba(115,167,255,${alpha})`;
    return `rgba(${parseInt(m[1], 16)},${parseInt(m[2], 16)},${parseInt(m[3], 16)},${alpha})`;
  }

  function drawSeriesAndMarkers(ctx, config, series, g, palette) {
    const { X, Y, xMin, xMax, yMin, yMax } = g;
    const clampY = (y) => clamp(Y(y), PADT, PADT + g.plotH);
    // Horizontal reference lines (e.g. zero P&L, premium paid)
    for (const h of config.hlines || []) {
      if (!isNum(h.y) || h.y < yMin || h.y > yMax) continue;
      ctx.strokeStyle = h.color || palette.zero; ctx.lineWidth = 1;
      ctx.setLineDash(h.dash || [4, 4]);
      ctx.beginPath(); ctx.moveTo(X(xMin), Y(h.y)); ctx.lineTo(X(xMax), Y(h.y)); ctx.stroke();
      ctx.setLineDash([]);
    }
    // Series (optional area fill to the zero baseline, then the line)
    const baseY = clamp(Y(0), PADT, PADT + g.plotH);
    for (const s of series) {
      if (s.fill) {
        ctx.beginPath();
        s.points.forEach((p, i) => (i ? ctx.lineTo(X(p.x), clampY(p.y)) : ctx.moveTo(X(p.x), clampY(p.y))));
        ctx.lineTo(X(s.points[s.points.length - 1].x), baseY);
        ctx.lineTo(X(s.points[0].x), baseY);
        ctx.closePath();
        ctx.fillStyle = hexToRgba(s.color, 0.14);
        ctx.fill();
      }
      ctx.strokeStyle = s.color || "#73a7ff";
      ctx.lineWidth = s.width || 2.4;
      ctx.beginPath();
      s.points.forEach((p, i) => (i ? ctx.lineTo(X(p.x), clampY(p.y)) : ctx.moveTo(X(p.x), clampY(p.y))));
      ctx.stroke();
      if (s.points.length === 1) {
        ctx.fillStyle = s.color || "#73a7ff";
        ctx.beginPath();
        ctx.arc(X(s.points[0].x), clampY(s.points[0].y), 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    // Vertical markers (current spot, break-evens, current vol …)
    for (const v of config.vlines || []) {
      if (!isNum(v.x) || v.x < xMin || v.x > xMax) continue;
      ctx.strokeStyle = v.color || "#f0b46b"; ctx.lineWidth = 1;
      ctx.setLineDash(v.dash || [5, 4]);
      ctx.beginPath(); ctx.moveTo(X(v.x), PADT); ctx.lineTo(X(v.x), PADT + g.plotH); ctx.stroke();
      ctx.setLineDash([]);
      if (v.label) {
        ctx.fillStyle = v.color || "#f0b46b"; ctx.font = "9px system-ui, sans-serif";
        ctx.textAlign = "center"; ctx.textBaseline = "top";
        ctx.fillText(v.label, clamp(X(v.x), PADL + 16, g.width - PADR - 16), PADT + 2);
      }
    }
  }

  // Public entry point. Everything is wrapped so one bad point can never throw
  // and kill the page — on any failure we simply paint the placeholder.
  const resizeObserved = new WeakSet();
  function drawLineChart(id, config) {
    const canvas = byId(id);
    if (!canvas) return;
    canvas._chartConfig = config;
    try {
      paint(canvas, config);
    } catch (err) {
      console.error(`chart ${id} failed`, err);
      try {
        const { ctx, width, height } = sizeCanvas(canvas);
        const palette = chartPalette();
        ctx.clearRect(0, 0, width, height);
        ctx.fillStyle = palette.bg; ctx.fillRect(0, 0, width, height);
        ctx.fillStyle = palette.text; ctx.font = "12px system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText(config.placeholder || "Chart unavailable", width / 2, height / 2);
      } catch { /* nothing more we can do */ }
    }
    wireInteractions(canvas);
  }

  function repaint(canvas) {
    const config = canvas._chartConfig;
    if (config) { try { paint(canvas, config); } catch { /* ignore */ } }
  }

  function wireInteractions(canvas) {
    if (resizeObserved.has(canvas)) return;
    resizeObserved.add(canvas);
    if (typeof ResizeObserver !== "undefined") {
      let frame;
      const ro = new ResizeObserver(() => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => repaint(canvas));
      });
      ro.observe(canvas.parentElement || canvas);
    }
    let pointerFrame = 0;
    let latestPointerEvent;
    canvas.addEventListener("pointermove", (evt) => {
      latestPointerEvent = evt;
      if (pointerFrame) return;
      pointerFrame = requestAnimationFrame(() => {
        pointerFrame = 0;
        if (latestPointerEvent) showCrosshair(canvas, latestPointerEvent);
      });
    });
    canvas.addEventListener("pointerleave", () => {
      cancelAnimationFrame(pointerFrame);
      pointerFrame = 0;
      latestPointerEvent = null;
      repaint(canvas);
      const tip = canvas._tooltip;
      if (tip) tip.style.opacity = "0";
    });
  }

  // Hover crosshair + tooltip. Repaints the chart, then overlays a vertical line
  // and a dot on every series at the x nearest the cursor.
  function showCrosshair(canvas, evt) {
    const state = chartState.get(canvas.id);
    if (!state) return;
    repaint(canvas);
    const fresh = chartState.get(canvas.id);
    if (!fresh) return;
    const { config, series, palette, geom } = fresh;
    const { X, Y, xMin, xMax } = geom;
    const rect = canvas.getBoundingClientRect();
    const px = evt.clientX - rect.left;
    const dataX = clamp(xMin + ((px - PADL) / (geom.width - PADL - PADR)) * (xMax - xMin), xMin, xMax);
    const primary = series[0];
    if (!primary || !primary.points.length) return;
    let idx = 0, best = Infinity;
    primary.points.forEach((p, i) => {
      const d = Math.abs(p.x - dataX);
      if (d < best) { best = d; idx = i; }
    });
    const anchorX = primary.points[idx].x;
    const ctx = canvas.getContext("2d");
    ctx.strokeStyle = palette.crosshair; ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(X(anchorX), PADT); ctx.lineTo(X(anchorX), PADT + geom.plotH); ctx.stroke();
    ctx.setLineDash([]);
    const rows = [];
    for (const s of series) {
      const pt = s.points[idx] && Math.abs(s.points[idx].x - anchorX) < 1e-6
        ? s.points[idx]
        : s.points.find((p) => Math.abs(p.x - anchorX) < 1e-6);
      if (!pt) continue;
      const cy = clamp(Y(pt.y), PADT, PADT + geom.plotH);
      ctx.fillStyle = s.color || "#73a7ff";
      ctx.beginPath(); ctx.arc(X(anchorX), cy, 3.5, 0, Math.PI * 2); ctx.fill();
      rows.push(`<span style="color:${s.color || "#73a7ff"}">●</span> ${escapeHtml(s.label || "")} <b>${(config.tipFormat || config.yFormat || number)(pt.y)}</b>`);
    }
    const tip = ensureTooltip(canvas);
    const parent = canvas.parentElement || document.body;
    const canvasRect = canvas.getBoundingClientRect();
    const parentRect = parent.getBoundingClientRect();
    const tooltipX = canvasRect.left - parentRect.left + X(anchorX);
    const pointerY = clamp(evt.clientY - canvasRect.top, PADT, geom.height - PADB);
    const tooltipY = canvasRect.top - parentRect.top + pointerY - 8;
    tip.innerHTML = `<div style="color:${palette.text};margin-bottom:2px">${(config.xFormat || number)(anchorX)}</div>${rows.join("<br>")}`;
    tip.style.left = `${clamp(tooltipX, 60, Math.max(60, parent.clientWidth - 60))}px`;
    tip.style.top = `${Math.max(28, tooltipY)}px`;
    tip.style.opacity = "1";
  }

  // ---------------------------------------------------------------------------
  // Strategy model (mirrors the backend strategy_legs so every chart can be
  // computed locally and stays live even before the server responds).
  // ---------------------------------------------------------------------------
  const STRATEGY_TITLES = {
    long_call: "Buy call payoff", long_put: "Buy put payoff",
    short_call: "Sell call payoff", short_put: "Sell put payoff",
    straddle: "Buy call + put payoff", collar: "Stock collar payoff",
  };

  function buildLegs(strike, strategy) {
    switch (strategy) {
      case "long_put": return [{ kind: "option", type: "put", strike, quantity: 1 }];
      case "short_call": return [{ kind: "option", type: "call", strike, quantity: -1 }];
      case "short_put": return [{ kind: "option", type: "put", strike, quantity: -1 }];
      case "straddle": return [
        { kind: "option", type: "call", strike, quantity: 1 },
        { kind: "option", type: "put", strike, quantity: 1 },
      ];
      case "collar": return [
        { kind: "stock", quantity: 1 },
        { kind: "option", type: "put", strike: strike * 0.95, quantity: 1 },
        { kind: "option", type: "call", strike: strike * 1.05, quantity: -1 },
      ];
      default: return [{ kind: "option", type: "call", strike, quantity: 1 }];
    }
  }

  function readInputs() {
    const spot = clamp(num(byId("spot").value) || 100, 1, 1e7);
    const strike = clamp(num(byId("strike").value) || 100, 1, 1e7);
    const vol = clamp(num(byId("vol").value) || 0.25, 0.01, 10);
    const rate = clamp(num(byId("rate").value) || 0, 0, 1);
    const dividendYield = clamp(num(byId("dividend-yield").value) || 0, 0, 1);
    const maturity = clamp(num(byId("maturity").value) || 1, 0.01, 30);
    const type = byId("type").value === "put" ? "put" : "call";
    const strategy = byId("strategy").value || "long_call";
    return { spot, strike, vol, rate, dividendYield, maturity, type, strategy };
  }

  const setText = (id, value) => { const el = byId(id); if (el) el.textContent = value; };

  // ---- Strategy payoff (P&L at expiry) --------------------------------------
  function metricsFor(strategy, strike, cost) {
    const pk = strike * 0.95, ck = strike * 1.05;
    switch (strategy) {
      case "long_put": return { maxLoss: cost, be: [strike - cost], maxGain: strike - cost };
      case "short_call": return { maxLoss: "Unlimited", be: [strike - cost], maxGain: -cost };
      case "short_put": return { maxLoss: strike + cost, be: [strike + cost], maxGain: -cost };
      case "straddle": return { maxLoss: cost, be: [strike - cost, strike + cost], maxGain: "Unlimited" };
      case "collar": return { maxLoss: Math.max(cost - pk, 0), be: [cost], maxGain: Math.max(ck - cost, 0) };
      default: return { maxLoss: cost, be: [strike + cost], maxGain: "Unlimited" };
    }
  }

  function renderPayoffChart(inp) {
    const { spot, strike, rate, dividendYield, maturity, vol, strategy } = inp;
    const legs = buildLegs(strike, strategy);
    const cost = positionMetric(legs, "price", spot, strike, rate, maturity, vol, dividendYield);
    const m = metricsFor(strategy, strike, cost);
    const validBreakEvens = (m.be || []).filter((value) => isNum(value) && num(value) > 0).map(num);
    const lowAnchors = [spot * 0.5, strike * 0.5, ...validBreakEvens.map((value) => value * 0.95)];
    const highAnchors = [spot * 1.5, strike * 1.5, ...validBreakEvens.map((value) => value * 1.05)];
    const lo = Math.max(1, Math.min(...lowAnchors));
    const hi = Math.max(...highAnchors);
    const terminals = new Set(
      Array.from({ length: 81 }, (_, i) => lo + (i / 80) * (hi - lo))
        .concat([spot, strike, ...validBreakEvens])
        .filter((value) => value >= lo && value <= hi),
    );
    const points = [];
    for (const terminal of [...terminals].sort((a, b) => a - b)) {
      const pnl = expiryValue(legs, terminal, strike) - cost;
      if (isNum(pnl)) points.push({ x: terminal, y: pnl });
    }
    const breakEvens = validBreakEvens.filter((value) => value >= lo && value <= hi);
    drawLineChart("payoff-chart", {
      series: [{ points, color: "#48d4a0", fill: true, label: "P&L", width: 2.6 }],
      hlines: [{ y: 0, color: "#6c7f9a", dash: [5, 4] }],
      vlines: [
        { x: spot, color: "#f0b46b", label: "Spot", dash: [4, 4] },
        ...breakEvens.map((b) => ({ x: b, color: "#b28cff", label: "B/E", dash: [3, 4] })),
      ],
      includeZero: true, yFormat: (v) => `₹${number(v)}`, xFormat: (v) => number(v),
      tipFormat: (v) => `₹${number(v)}`, placeholder: "Adjust inputs to plot P&L",
    });
    setText("strategy-title", STRATEGY_TITLES[strategy] || "Strategy payoff");
    const box = byId("payoff-metrics");
    if (box) {
      const gain = m.maxGain === "Unlimited" ? "Unlimited" : `₹${number(Math.abs(num(m.maxGain)))}`;
      const loss = m.maxLoss === "Unlimited" ? "Unlimited" : `₹${number(Math.abs(num(m.maxLoss)))}`;
      const be = breakEvens.length ? breakEvens.map((b) => number(b)).join(" / ") : "—";
      box.innerHTML = `<span>Most you can lose <b>${loss}</b></span><span>Break-even price <b>${be}</b></span><span>Most you can gain <b>${gain}</b></span>`;
    }
  }

  // ---- Volatility vs price ---------------------------------------------------
  // Position value swept across volatility, with IV and RV reference markers.
  function renderVolPriceChart(inp, data) {
    const { spot, strike, rate, dividendYield, maturity, vol, strategy } = inp;
    const legs = buildLegs(strike, strategy);
    const realizedValue = data?.volatility?.realizedVol;
    const realized = isNum(realizedValue) ? num(realizedValue) : NaN;
    const minVol = Math.max(0.001, Math.min(0.02, vol * 0.5));
    const maxVol = Math.max(1.2, vol * 1.1, isNum(realized) ? realized * 1.1 : 0);
    const points = [];
    for (let i = 0; i <= 80; i += 1) {
      const v = minVol + (i / 80) * (maxVol - minVol);
      const price = positionMetric(legs, "price", spot, strike, rate, maturity, v, dividendYield);
      if (isNum(price)) points.push({ x: v, y: price });
    }
    const vlines = [{ x: vol, color: "#b28cff", label: "IV", dash: [4, 4] }];
    if (isNum(realized) && realized > 0) {
      vlines.push({ x: realized, color: "#48d4a0", label: "RV", dash: [4, 4] });
    }
    drawLineChart("vol-chart", {
      series: [{ points, color: "#76aaff", fill: true, label: "Position value" }],
      vlines, yFormat: (v) => `₹${number(v)}`, xFormat: (v) => percent(v),
      tipFormat: (v) => `₹${number(v)}`, placeholder: "Adjust inputs to plot value vs vol",
    });
    const vsum = data?.volatility || {};
    setText("vol-regime", vsum.regime || "unavailable");
    const info = byId("vol-info");
    if (info) {
      info.innerHTML =
        `<span>Calculated volatility <b>${percent(vsum.gkVol)}</b></span>` +
        `<span>30-day estimate <b>${percent(vsum.forward30d)}</b></span>` +
        `<span>Estimated / recent <b>${isNum(vsum.ivVsRealized) ? num(vsum.ivVsRealized).toFixed(2) : "—"}</b></span>`;
    }
  }

  // ---- Greeks / price vs spot ------------------------------------------------
  const GREEK_META = {
    price: { label: "Price", sym: "Price" }, delta: { label: "Delta", sym: "Δ" },
    gamma: { label: "Gamma", sym: "Γ" }, vega: { label: "Vega", sym: "Vega" },
    theta: { label: "Theta", sym: "Θ" }, rho: { label: "Rho", sym: "ρ" },
  };

  function renderGreekChart(inp) {
    const { spot, strike, rate, dividendYield, maturity, vol, type } = inp;
    const metric = GREEK_META[greek] ? greek : "delta";
    const lo = Math.max(1, spot * 0.5), hi = spot * 1.5;
    const points = [];
    for (let i = 0; i <= 80; i += 1) {
      const s = lo + (i / 80) * (hi - lo);
      const g = bsGreeks(s, strike, rate, maturity, vol, type, dividendYield);
      if (g && isNum(g[metric])) points.push({ x: s, y: g[metric] });
    }
    const meta = GREEK_META[metric];
    drawLineChart("greek-chart", {
      series: [{ points, color: "#76aaff", fill: false, label: meta.label, width: 2.6 }],
      hlines: metric === "price" ? [] : [{ y: 0, color: "#6c7f9a", dash: [4, 4] }],
      vlines: [
        { x: spot, color: "#f0b46b", label: "Spot", dash: [4, 4] },
        { x: strike, color: "#b28cff", label: "K", dash: [3, 4] },
      ],
      includeZero: metric !== "price",
      yFormat: metric === "price" ? (v) => `₹${number(v)}` : number,
      xFormat: (v) => number(v), tipFormat: metric === "price" ? (v) => `₹${number(v)}` : number,
      placeholder: "Adjust inputs to plot sensitivity",
    });
    setText("greek-chart-caption", `How ${meta.label} changes as the stock price changes`);
    setText("surface-title", `${meta.label} surface`);
    setText("surface-metric", meta.sym);
    const g = bsGreeks(spot, strike, rate, maturity, vol, type, dividendYield);
    const cards = byId("greek-cards");
    if (cards && g) {
      cards.innerHTML = ["delta", "gamma", "vega", "theta", "rho"].map((k) =>
        `<article><span>${GREEK_META[k].label}</span><strong>${number(g[k])}</strong></article>`).join("");
    }
  }

  // ---- Vectorized, interactive 3D Greeks surface ----------------------------
  function canRenderWebGL() {
    if (webGLSupported === undefined) {
      const canvas = document.createElement("canvas");
      webGLSupported = Boolean(
        window.WebGLRenderingContext &&
        (canvas.getContext("webgl") || canvas.getContext("experimental-webgl"))
      );
    }
    return webGLSupported;
  }

  const VIRIDIS = ["#440154", "#3b528b", "#21918c", "#5ec962", "#fde725"];

  function surfaceColor(value) {
    const position = clamp(value, 0, 1) * (VIRIDIS.length - 1);
    const index = Math.floor(position);
    const fraction = position - index;
    const from = VIRIDIS[index].match(/[0-9a-f]{2}/gi).map((part) => parseInt(part, 16));
    const to = VIRIDIS[Math.min(index + 1, VIRIDIS.length - 1)]
      .match(/[0-9a-f]{2}/gi).map((part) => parseInt(part, 16));
    return `rgb(${from.map((part, channel) =>
      Math.round(part + (to[channel] - part) * fraction)).join(",")})`;
  }

  function shadedSurfaceColor(value, shade) {
    const channels = surfaceColor(value).match(/\d+/g).map(Number);
    return `rgb(${channels.map((channel) => Math.round(channel * shade)).join(",")})`;
  }

  function buildSurfaceVolumeMesh(data, minValue, maxValue) {
    const x = [];
    const y = [];
    const z = [];
    const intensity = [];
    const i = [];
    const j = [];
    const k = [];
    const rows = data.z.length;
    const columns = data.z[0].length;

    function addQuad(vertices) {
      const offset = x.length;
      for (const [spot, dte, value] of vertices) {
        x.push(spot);
        y.push(dte);
        z.push(value);
        intensity.push(value);
      }
      i.push(offset, offset);
      j.push(offset + 1, offset + 2);
      k.push(offset + 2, offset + 3);
    }

    const lowDte = data.dte[0];
    const highDte = data.dte[rows - 1];
    const lowSpot = data.spot[0];
    const highSpot = data.spot[columns - 1];
    for (let column = 0; column < columns - 1; column += 1) {
      for (const row of [0, rows - 1]) {
        const first = data.z[row][column];
        const second = data.z[row][column + 1];
        if (Math.max(first, second) <= minValue) continue;
        const dte = data.dte[row];
        addQuad([
          [data.spot[column], dte, first],
          [data.spot[column + 1], dte, second],
          [data.spot[column + 1], dte, minValue],
          [data.spot[column], dte, minValue],
        ]);
      }
    }
    for (let row = 0; row < rows - 1; row += 1) {
      for (const column of [0, columns - 1]) {
        const first = data.z[row][column];
        const second = data.z[row + 1][column];
        if (Math.max(first, second) <= minValue) continue;
        const spot = data.spot[column];
        addQuad([
          [spot, data.dte[row], first],
          [spot, data.dte[row + 1], second],
          [spot, data.dte[row + 1], minValue],
          [spot, data.dte[row], minValue],
        ]);
      }
    }
    addQuad([
      [lowSpot, lowDte, minValue],
      [highSpot, lowDte, minValue],
      [highSpot, highDte, minValue],
      [lowSpot, highDte, minValue],
    ]);

    return {
      type: "mesh3d",
      x,
      y,
      z,
      i,
      j,
      k,
      intensity,
      intensitymode: "vertex",
      colorscale: "Viridis",
      cmin: minValue,
      cmax: maxValue > minValue ? maxValue : minValue + 1,
      showscale: false,
      hoverinfo: "skip",
      lighting: { ambient: 0.65, diffuse: 0.75, specular: 0.05, roughness: 0.8 },
    };
  }

  function interpolateSurfaceTriangle(cursor, vertices) {
    const [a, b, c] = vertices;
    const denominator =
      (b.y - c.y) * (a.x - c.x) + (c.x - b.x) * (a.y - c.y);
    if (Math.abs(denominator) < 1e-9) return null;
    const weightA = (
      (b.y - c.y) * (cursor.x - c.x) +
      (c.x - b.x) * (cursor.y - c.y)
    ) / denominator;
    const weightB = (
      (c.y - a.y) * (cursor.x - c.x) +
      (a.x - c.x) * (cursor.y - c.y)
    ) / denominator;
    const weightC = 1 - weightA - weightB;
    if (Math.min(weightA, weightB, weightC) < -1e-6) return null;
    return {
      spot: weightA * a.spot + weightB * b.spot + weightC * c.spot,
      dte: weightA * a.dte + weightB * b.dte + weightC * c.dte,
      depth: weightA * a.depth + weightB * b.depth + weightC * c.depth,
      x: cursor.x,
      y: cursor.y,
    };
  }

  function locateSurfacePoint(data, points, cursor, volumeTriangles = []) {
    let nearest = null;
    points.forEach((row, rowIndex) => row.forEach((point, columnIndex) => {
      const distance = Math.hypot(point.x - cursor.x, point.y - cursor.y);
      if (!nearest || distance < nearest.distance) {
        nearest = { distance, rowIndex, columnIndex };
      }
    }));

    let selected = null;
    if (nearest && nearest.distance <= 18) {
      for (let row = Math.max(0, nearest.rowIndex - 1); row <= Math.min(points.length - 2, nearest.rowIndex); row += 1) {
        for (let column = Math.max(0, nearest.columnIndex - 1); column <= Math.min(points[0].length - 2, nearest.columnIndex); column += 1) {
          const triangles = [
            [[row, column], [row, column + 1], [row + 1, column + 1]],
            [[row, column], [row + 1, column + 1], [row + 1, column]],
          ];
          for (const triangle of triangles) {
            const vertices = triangle.map(([rowIndex, columnIndex]) => ({
              ...points[rowIndex][columnIndex],
              spot: Number(data.spot[columnIndex]),
              dte: Number(data.dte[rowIndex]),
            }));
            const candidate = interpolateSurfaceTriangle(cursor, vertices);
            if (candidate && (!selected || candidate.depth > selected.depth)) {
              selected = candidate;
            }
          }
        }
      }
    }

    for (const triangle of volumeTriangles) {
      const candidate = interpolateSurfaceTriangle(cursor, triangle);
      if (candidate && (!selected || candidate.depth > selected.depth)) {
        selected = candidate;
      }
    }
    return selected;
  }

  function cancelExactSurfacePoint() {
    if (surfacePointRequest) surfacePointRequest.abort();
    surfacePointRequest = null;
    surfacePointRevision += 1;
  }

  async function fetchExactSurfaceMetrics(inputs, point) {
    cancelExactSurfacePoint();
    const request = new AbortController();
    surfacePointRequest = request;
    const revision = surfacePointRevision;
    const query = new URLSearchParams({
      spot: String(point.spot),
      strike: String(inputs.strike),
      rate: String(inputs.rate),
      dividend_yield: String(inputs.dividendYield),
      maturity: String(point.dte / 365),
      vol: String(inputs.vol),
      type: inputs.type,
    });
    try {
      const metrics = await fetchJSON(`/api/greeks?${query}`, { signal: request.signal });
      return revision === surfacePointRevision ? metrics : null;
    } finally {
      if (surfacePointRequest === request) surfacePointRequest = null;
    }
  }

  async function selectExactSurfacePoint(state, point) {
    state.selectedPoint = { ...point, pending: true };
    setText("surface-status", `Calculating exact ${state.meta.label} at this point…`);
    drawSoftwareSurface(state);
    try {
      const metrics = await fetchExactSurfaceMetrics(state.inputs, point);
      if (!metrics || softwareSurface !== state) return;
      const exactValue = metrics[state.data.metric];
      if (!Number.isFinite(exactValue)) throw new Error("The pricing API returned no value for this Greek");
      state.selectedPoint = { ...point, exactValue };
      setText(
        "surface-status",
        `Exact ${state.meta.label} · spot ₹${point.spot.toPrecision(10)} · ` +
          `${point.dte.toPrecision(10)} DTE · ${exactValue.toPrecision(10)}`,
      );
    } catch (error) {
      if (error.name === "AbortError" || softwareSurface !== state) return;
      state.selectedPoint = { ...point, error: true };
      setText("surface-status", "Exact point calculation failed; check the connection and click the surface again.");
    }
    drawSoftwareSurface(state);
  }

  async function updatePlotlySurfaceSelection(
    plot, inputs, metric, point, data, zMinimum, exactValue,
  ) {
    const metrics = Number.isFinite(exactValue) ? null : bsGreeks(
      point.spot,
      inputs.strike,
      inputs.rate,
      point.dte / 365,
      inputs.vol,
      inputs.type,
      inputs.dividendYield,
    );
    const value = Number.isFinite(exactValue) ? exactValue : metrics?.[metric];
    if (!Number.isFinite(value)) return;
    const minSpot = Number(data.spot[0]);
    const minDte = Number(data.dte[0]);
    const guideX = [
      point.spot, point.spot, null,
      point.spot, point.spot, null,
      point.spot, minSpot,
    ];
    const guideY = [
      point.dte, point.dte, null,
      point.dte, minDte, null,
      point.dte, point.dte,
    ];
    const guideZ = [
      value, zMinimum, null,
      zMinimum, zMinimum, null,
      zMinimum, zMinimum,
    ];
    await window.Plotly.restyle(plot, {
      x: [guideX, guideX],
      y: [guideY, guideY],
      z: [guideZ, guideZ],
      "line.color": ["#111827", "#ffffff"],
    }, [2, 3]);
    await window.Plotly.restyle(plot, {
      x: [[point.spot]],
      y: [[point.dte]],
      z: [[value]],
      "marker.color": "#ffffff",
    }, [4]);
  }

  async function selectExactPlotlyPoint(plot, inputs, metric, point, data, zMinimum) {
    const meta = GREEK_META[metric];
    setText("surface-status", `Calculating exact ${meta.label} at this point…`);
    try {
      await updatePlotlySurfaceSelection(plot, inputs, metric, point, data, zMinimum);
      const metrics = await fetchExactSurfaceMetrics(inputs, point);
      if (!metrics) return;
      const exactValue = metrics[metric];
      if (!Number.isFinite(exactValue)) throw new Error("The pricing API returned no value for this Greek");
      await updatePlotlySurfaceSelection(
        plot, inputs, metric, point, data, zMinimum, exactValue,
      );
      setText(
        "surface-status",
        `Exact ${meta.label} · spot ₹${point.spot.toPrecision(10)} · ` +
          `${point.dte.toPrecision(10)} DTE · ${exactValue.toPrecision(10)}`,
      );
    } catch (error) {
      if (error.name === "AbortError") return;
      setText("surface-status", "Exact point calculation failed; check the connection and click the surface again.");
    }
  }

  function drawSoftwareSurface(state) {
    const { canvas, context, data, meta } = state;
    const bounds = canvas.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const pixelRatio = window.devicePixelRatio || 1;
    canvas.width = Math.round(bounds.width * pixelRatio);
    canvas.height = Math.round(bounds.height * pixelRatio);
    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    context.clearRect(0, 0, bounds.width, bounds.height);

    const rows = data.z.length;
    const columns = data.z[0].length;
    const values = data.z.flat();
    const dteMin = Number(data.dte[0]);
    const dteRange = Number(data.dte[rows - 1]) - dteMin || 1;
    const minValue = Math.min(...values);
    const maxValue = Math.max(...values);
    const valueRange = maxValue - minValue;
    const range = valueRange || 1;
    const isLight = !document.body.classList.contains("dark");
    const textColor = isLight ? "#34445c" : "#c2d0e2";
    const gridColor = isLight ? "#c6d1df" : "#526176";
    const width = bounds.width;
    const height = bounds.height;
    const scale = Math.min((width - 110) / 2.3, (height - 75) / 2.5) * state.zoom * 0.88;
    const tickFontSize = width < 420 ? 11 : 12;
    const axisFontSize = width < 420 ? 13 : 14;
    const centerX = width * 0.43;
    const centerY = height * 0.46;
    const yawCos = Math.cos(state.yaw);
    const yawSin = Math.sin(state.yaw);
    const pitchCos = Math.cos(state.pitch);
    const pitchSin = Math.sin(state.pitch);

    function project(xIndex, yIndex, zValue) {
      const x = (xIndex - 0.5) * 1.95;
      const y = (yIndex - 0.5) * 1.4;
      const z = ((zValue - minValue) / range) * 1.15;
      const rotatedX = x * yawCos - y * yawSin;
      const rotatedY = x * yawSin + y * yawCos;
      const vertical = rotatedY * pitchSin + z * pitchCos;
      return {
        x: centerX + rotatedX * scale,
        y: centerY - vertical * scale,
        depth: rotatedY * pitchCos - z * pitchSin,
      };
    }

    context.lineWidth = 1;
    context.strokeStyle = gridColor;
    context.globalAlpha = 0.55;
    for (let tick = 0; tick <= 6; tick += 1) {
      const fraction = tick / 6;
      const xStart = project(fraction, 0, minValue);
      const xEnd = project(fraction, 1, minValue);
      const yStart = project(0, fraction, minValue);
      const yEnd = project(1, fraction, minValue);
      context.beginPath();
      context.moveTo(xStart.x, xStart.y);
      context.lineTo(xEnd.x, xEnd.y);
      context.moveTo(yStart.x, yStart.y);
      context.lineTo(yEnd.x, yEnd.y);
      context.stroke();
    }
    context.globalAlpha = 1;

    const points = data.z.map((row, rowIndex) =>
      row.map((value, columnIndex) =>
        project(
          columnIndex / (columns - 1),
          (Number(data.dte[rowIndex]) - dteMin) / dteRange,
          value,
        )));
    state.points = points;
    const base = [
      project(0, 0, minValue),
      project(1, 0, minValue),
      project(1, 1, minValue),
      project(0, 1, minValue),
    ];
    context.beginPath();
    context.moveTo(base[0].x, base[0].y);
    for (const point of base.slice(1)) context.lineTo(point.x, point.y);
    context.closePath();
    context.fillStyle = surfaceColor(0);
    context.fill();

    const cells = [];
    for (let row = 0; row < rows - 1; row += 1) {
      for (let column = 0; column < columns - 1; column += 1) {
        const corners = [
          points[row][column],
          points[row][column + 1],
          points[row + 1][column + 1],
          points[row + 1][column],
        ];
        const average = (
          data.z[row][column] + data.z[row][column + 1] +
          data.z[row + 1][column + 1] + data.z[row + 1][column]
        ) / 4;
        cells.push({
          corners,
          depth: corners.reduce((sum, point) => sum + point.depth, 0) / corners.length,
          color: surfaceColor((average - minValue) / range),
        });
      }
    }

    function floorPoint(row, column) {
      return project(
        column / (columns - 1),
        (Number(data.dte[row]) - dteMin) / dteRange,
        minValue,
      );
    }

    const volumeTriangles = [];
    function addWallSegment(
      topStart, topEnd, bottomStart, bottomEnd, valueStart, valueEnd,
      spotStart, dteStart, spotEnd, dteEnd,
    ) {
      const average = (valueStart + valueEnd) / 2;
      if (average <= minValue) return;
      const corners = [topStart, topEnd, bottomEnd, bottomStart];
      const pickVertices = [
        { ...topStart, spot: spotStart, dte: dteStart },
        { ...topEnd, spot: spotEnd, dte: dteEnd },
        { ...bottomEnd, spot: spotEnd, dte: dteEnd },
        { ...bottomStart, spot: spotStart, dte: dteStart },
      ];
      volumeTriangles.push(
        [pickVertices[0], pickVertices[1], pickVertices[2]],
        [pickVertices[0], pickVertices[2], pickVertices[3]],
      );
      cells.push({
        corners,
        depth: corners.reduce((sum, point) => sum + point.depth, 0) / corners.length,
        color: shadedSurfaceColor((average - minValue) / range, 0.68),
      });
    }

    const lastRow = rows - 1;
    const lastColumn = columns - 1;
    for (let column = 0; column < lastColumn; column += 1) {
      addWallSegment(
        points[0][column], points[0][column + 1],
        floorPoint(0, column), floorPoint(0, column + 1),
        data.z[0][column], data.z[0][column + 1],
        Number(data.spot[column]), Number(data.dte[0]),
        Number(data.spot[column + 1]), Number(data.dte[0]),
      );
      addWallSegment(
        points[lastRow][column], points[lastRow][column + 1],
        floorPoint(lastRow, column), floorPoint(lastRow, column + 1),
        data.z[lastRow][column], data.z[lastRow][column + 1],
        Number(data.spot[column]), Number(data.dte[lastRow]),
        Number(data.spot[column + 1]), Number(data.dte[lastRow]),
      );
    }
    for (let row = 0; row < lastRow; row += 1) {
      addWallSegment(
        points[row][0], points[row + 1][0],
        floorPoint(row, 0), floorPoint(row + 1, 0),
        data.z[row][0], data.z[row + 1][0],
        Number(data.spot[0]), Number(data.dte[row]),
        Number(data.spot[0]), Number(data.dte[row + 1]),
      );
      addWallSegment(
        points[row][lastColumn], points[row + 1][lastColumn],
        floorPoint(row, lastColumn), floorPoint(row + 1, lastColumn),
        data.z[row][lastColumn], data.z[row + 1][lastColumn],
        Number(data.spot[lastColumn]), Number(data.dte[row]),
        Number(data.spot[lastColumn]), Number(data.dte[row + 1]),
      );
    }
    state.volumeTriangles = volumeTriangles;

    cells.sort((left, right) => left.depth - right.depth);
    for (const cell of cells) {
      context.beginPath();
      context.moveTo(cell.corners[0].x, cell.corners[0].y);
      for (const point of cell.corners.slice(1)) context.lineTo(point.x, point.y);
      context.closePath();
      context.fillStyle = cell.color;
      context.fill();
    }

    context.save();
    context.strokeStyle = isLight ? "#34445c" : "#c2d0e2";
    context.globalAlpha = isLight ? 0.28 : 0.34;
    context.lineWidth = 0.75;
    const meshLines = 20;
    for (let line = 0; line <= meshLines; line += 1) {
      const column = Math.round(line * (columns - 1) / meshLines);
      const row = Math.round(line * (rows - 1) / meshLines);
      context.beginPath();
      points.forEach((pointRow, rowIndex) => {
        const point = pointRow[column];
        if (rowIndex === 0) context.moveTo(point.x, point.y);
        else context.lineTo(point.x, point.y);
      });
      context.stroke();
      context.beginPath();
      points[row].forEach((point, columnIndex) => {
        if (columnIndex === 0) context.moveTo(point.x, point.y);
        else context.lineTo(point.x, point.y);
      });
      context.stroke();
    }
    context.restore();

    const hoverPoint = state.cursor
      ? locateSurfacePoint(data, points, state.cursor, volumeTriangles)
      : null;
    const selectedPoint = state.selectedPoint || hoverPoint;
    let selectedScreenPoint = null;
    if (state.selectedPoint) {
      const selectedMetrics = bsGreeks(
        state.selectedPoint.spot,
        state.inputs.strike,
        state.inputs.rate,
        state.selectedPoint.dte / 365,
        state.inputs.vol,
        state.inputs.type,
        state.inputs.dividendYield,
      );
      const selectedValue = Number.isFinite(state.selectedPoint.exactValue)
        ? state.selectedPoint.exactValue
        : selectedMetrics?.[data.metric];
      if (Number.isFinite(selectedValue)) {
        const spotRange = Number(data.spot[columns - 1]) - Number(data.spot[0]) || 1;
        const spotFraction = clamp(
          (state.selectedPoint.spot - Number(data.spot[0])) / spotRange,
          0,
          1,
        );
        const dteFraction = clamp(
          (state.selectedPoint.dte - dteMin) / dteRange,
          0,
          1,
        );
        selectedScreenPoint = project(spotFraction, dteFraction, selectedValue);
        const floor = project(spotFraction, dteFraction, minValue);
        const spotAxis = project(spotFraction, 0, minValue);
        const dteAxis = project(0, dteFraction, minValue);
        context.save();
        context.strokeStyle = "#111827";
        context.fillStyle = "#ffffff";
        context.lineWidth = 3.5;
        context.setLineDash([4, 3]);
        context.beginPath();
        context.moveTo(selectedScreenPoint.x, selectedScreenPoint.y);
        context.lineTo(floor.x, floor.y);
        context.lineTo(spotAxis.x, spotAxis.y);
        context.moveTo(floor.x, floor.y);
        context.lineTo(dteAxis.x, dteAxis.y);
        context.stroke();
        context.strokeStyle = "#ffffff";
        context.lineWidth = 1.4;
        context.stroke();
        context.setLineDash([]);
        for (const point of [selectedScreenPoint, floor, spotAxis, dteAxis]) {
          context.beginPath();
          context.arc(point.x, point.y, point === selectedScreenPoint ? 4 : 2.5, 0, 2 * Math.PI);
          context.fill();
          context.strokeStyle = "#111827";
          context.lineWidth = 1;
          context.stroke();
        }
        context.restore();
      }
    }

    const zAxisCornerIndex = base.reduce(
      (rightmost, point, index) => point.x > base[rightmost].x ? index : rightmost,
      0,
    );
    const zAxisSpot = zAxisCornerIndex === 1 || zAxisCornerIndex === 2 ? 1 : 0;
    const zAxisDte = zAxisCornerIndex >= 2 ? 1 : 0;
    const zAxisStart = base[zAxisCornerIndex];
    const zAxisEnd = project(zAxisSpot, zAxisDte, maxValue);
    context.strokeStyle = textColor;
    context.lineWidth = 1.5;
    context.beginPath();
    context.moveTo(base[0].x, base[0].y);
    context.lineTo(base[1].x, base[1].y);
    context.lineTo(base[2].x, base[2].y);
    context.lineTo(base[3].x, base[3].y);
    context.lineTo(base[0].x, base[0].y);
    context.moveTo(zAxisStart.x, zAxisStart.y);
    context.lineTo(zAxisEnd.x, zAxisEnd.y);
    context.stroke();

    function axisFrame(start, end, insidePoint) {
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const length = Math.hypot(dx, dy);
      let normalX = length ? -dy / length : 1;
      let normalY = length ? dx / length : 0;
      if (
        normalX * ((start.x + end.x) / 2 - insidePoint.x) +
        normalY * ((start.y + end.y) / 2 - insidePoint.y) < 0
      ) {
        normalX *= -1;
        normalY *= -1;
      }

      let angle = Math.atan2(dy, dx);
      if (angle > Math.PI / 2) angle -= Math.PI;
      else if (angle < -Math.PI / 2) angle += Math.PI;
      return { normalX, normalY, angle };
    }

    function drawAxisTitle(label, start, end, insidePoint, offset, position = 0.5) {
      const { normalX, normalY, angle } = axisFrame(start, end, insidePoint);
      const midpointX = start.x + (end.x - start.x) * position;
      const midpointY = start.y + (end.y - start.y) * position;

      context.save();
      context.translate(midpointX + normalX * offset, midpointY + normalY * offset);
      context.rotate(angle);
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(label, 0, 0);
      context.restore();
    }

    function drawAxisTicks(start, end, insidePoint, values, formatter) {
      const { normalX, normalY, angle } = axisFrame(start, end, insidePoint);
      context.save();
      context.font = `${tickFontSize}px sans-serif`;
      context.fillStyle = textColor;
      context.strokeStyle = textColor;
      context.textAlign = "center";
      context.textBaseline = "middle";
      values.forEach((value, index) => {
        const fraction = index / (values.length - 1);
        const pointX = start.x + (end.x - start.x) * fraction;
        const pointY = start.y + (end.y - start.y) * fraction;
        context.beginPath();
        context.moveTo(pointX + normalX * 3, pointY + normalY * 3);
        context.lineTo(pointX + normalX * 8, pointY + normalY * 8);
        context.stroke();
        context.save();
        context.translate(pointX + normalX * 18, pointY + normalY * 18);
        context.rotate(angle);
        context.fillText(formatter(value), 0, 0);
        context.restore();
      });
      context.restore();
    }

    context.font = `${tickFontSize}px sans-serif`;
    context.fillStyle = textColor;
    const baseCenter = base.reduce(
      (center, point) => ({ x: center.x + point.x / 4, y: center.y + point.y / 4 }),
      { x: 0, y: 0 },
    );
    drawAxisTicks(
      base[0],
      base[1],
      baseCenter,
      Array.from({ length: 8 }, (_, index) =>
        Number(data.spot[Math.round(index * (columns - 1) / 7)])),
      (value) => value.toFixed(0),
    );
    drawAxisTicks(
      base[0],
      base[3],
      baseCenter,
      Array.from({ length: 8 }, (_, index) => dteMin + index * dteRange / 7),
      (value) => value.toFixed(0),
    );
    const projectedZAxisLength = Math.hypot(
      zAxisEnd.x - zAxisStart.x,
      zAxisEnd.y - zAxisStart.y,
    );
    const zTickCount = valueRange === 0
      ? 1
      : projectedZAxisLength < 70
        ? 4
        : projectedZAxisLength < 110
          ? 6
          : 8;
    const zTickFractions = Array.from(
      { length: zTickCount },
      (_, index) => zTickCount === 1 ? 0 : index / (zTickCount - 1),
    );
    for (const fraction of zTickFractions) {
      const zValue = minValue + fraction * valueRange;
      const zPoint = project(zAxisSpot, zAxisDte, zValue);
      const zDirectionX = zAxisEnd.x - zAxisStart.x;
      const zDirectionY = zAxisEnd.y - zAxisStart.y;
      const zLength = Math.hypot(zDirectionX, zDirectionY) || 1;
      const zNormalX = -zDirectionY / zLength;
      const zNormalY = zDirectionX / zLength;
      context.beginPath();
      context.moveTo(zPoint.x - zNormalX * 4, zPoint.y - zNormalY * 4);
      context.lineTo(zPoint.x + zNormalX * 4, zPoint.y + zNormalY * 4);
      context.strokeStyle = textColor;
      context.stroke();
      const tickOnRight = zNormalX > 0;
      context.textAlign = "center";
      context.fillText(
        zValue.toPrecision(4),
        zPoint.x + zNormalX * (tickOnRight ? 13 : -13),
        zPoint.y + zNormalY * (tickOnRight ? 13 : -13) + 4,
      );
    }

    context.font = `600 ${axisFontSize}px sans-serif`;
    drawAxisTitle("Spot price (₹)", base[0], base[1], baseCenter, 38);
    drawAxisTitle("Days to expiry", base[0], base[3], baseCenter, 34);
    drawAxisTitle(
      meta.label,
      zAxisStart,
      zAxisEnd,
      project(0.5, 0.5, minValue),
      48,
      1,
    );

    context.font = `${tickFontSize}px sans-serif`;
    const colorBarX = width - 74;
    const colorBarY = 38;
    const colorBarHeight = Math.max(100, height - 95);
    const gradient = context.createLinearGradient(0, colorBarY, 0, colorBarY + colorBarHeight);
    VIRIDIS.forEach((color, index) =>
      gradient.addColorStop(1 - index / (VIRIDIS.length - 1), color));
    context.fillStyle = gradient;
    context.fillRect(colorBarX, colorBarY, 12, colorBarHeight);
    context.fillStyle = textColor;
    context.textAlign = "center";
    context.fillText(meta.sym, colorBarX + 6, colorBarY - 10);
    context.textAlign = "left";
    context.fillText(maxValue.toPrecision(4), colorBarX + 16, colorBarY + 4);
    context.fillText(minValue.toPrecision(4), colorBarX + 16, colorBarY + colorBarHeight);

    if (selectedPoint) {
      if (state.selectedPoint) {
        context.beginPath();
        const markerPoint = selectedScreenPoint || selectedPoint;
        context.arc(markerPoint.x, markerPoint.y, 4, 0, 2 * Math.PI);
        context.fillStyle = "#fff";
        context.fill();
        context.strokeStyle = "#111827";
        context.stroke();
      }
      let valueText;
      if (selectedPoint.pending) {
        valueText = "Calculating exact value…";
      } else if (selectedPoint.error) {
        valueText = "Exact value unavailable";
      } else if (Number.isFinite(selectedPoint.exactValue)) {
        valueText = `${meta.label}: ${selectedPoint.exactValue.toPrecision(10)}`;
      } else {
        const metrics = bsGreeks(
          selectedPoint.spot,
          state.inputs.strike,
          state.inputs.rate,
          selectedPoint.dte / 365,
          state.inputs.vol,
          state.inputs.type,
          state.inputs.dividendYield,
        );
        valueText = metrics
          ? `~${meta.label}: ${metrics[data.metric].toPrecision(8)}`
          : "Value unavailable";
      }
      const tooltipPoint = selectedScreenPoint || selectedPoint;
      const tooltipX = state.selectedPoint ? 8 : clamp(tooltipPoint.x + 12, 8, width - 208);
      const tooltipY = state.selectedPoint
        ? (height < 340 ? 8 : height - 62)
        : clamp(tooltipPoint.y - 58, 8, height - 62);
      context.fillStyle = "rgba(12, 20, 32, 0.94)";
      context.fillRect(tooltipX, tooltipY, 200, 54);
      context.fillStyle = "#fff";
      context.textAlign = "left";
      context.fillText(`Spot: ₹${selectedPoint.spot.toPrecision(10)}`, tooltipX + 7, tooltipY + 15);
      context.fillText(`DTE: ${selectedPoint.dte.toPrecision(10)} days`, tooltipX + 7, tooltipY + 31);
      context.fillText(valueText, tooltipX + 7, tooltipY + 47);
    }
  }

  function scheduleSoftwareSurfaceDraw(state) {
    if (state.drawFrame) return;
    state.drawFrame = window.requestAnimationFrame(() => {
      state.drawFrame = 0;
      if (softwareSurface === state) drawSoftwareSurface(state);
    });
  }

  function renderSoftwareSurface(plot, data, meta, inputs) {
    if (!softwareSurface || softwareSurface.plot !== plot) {
      const canvas = document.createElement("canvas");
      canvas.setAttribute("role", "img");
      canvas.setAttribute("aria-label", `${meta.label} 3D surface over stock price and time to expiry`);
      const context = canvas.getContext("2d");
      if (!context) throw new Error("2D canvas rendering is unavailable");
      plot.replaceChildren(canvas);
      softwareSurface = {
        plot, canvas, context, yaw: -0.65, pitch: 0.85, zoom: 1, cursor: null,
        dragging: null, selectedPoint: null, inputs, drawFrame: 0,
      };
      canvas.addEventListener("pointerdown", (event) => {
        cancelExactSurfacePoint();
        if (softwareSurface.selectedPoint?.pending) softwareSurface.selectedPoint = null;
        softwareSurface.dragging = {
          x: event.clientX,
          y: event.clientY,
          startX: event.clientX,
          startY: event.clientY,
          moved: false,
        };
        softwareSurface.cursor = null;
        canvas.setPointerCapture(event.pointerId);
        canvas.style.cursor = "grabbing";
      });
      canvas.addEventListener("pointermove", (event) => {
        const bounds = canvas.getBoundingClientRect();
        if (softwareSurface.dragging) {
          const drag = softwareSurface.dragging;
          const dx = event.clientX - drag.x;
          const dy = event.clientY - drag.y;
          if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 4) {
            drag.moved = true;
            softwareSurface.selectedPoint = null;
          }
          softwareSurface.yaw += dx * 0.01;
          softwareSurface.pitch = clamp(
            softwareSurface.pitch + dy * 0.008,
            0.15,
            1.15,
          );
          drag.x = event.clientX;
          drag.y = event.clientY;
        } else {
          softwareSurface.cursor = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
        }
        scheduleSoftwareSurfaceDraw(softwareSurface);
      });
      const stopDragging = (event) => {
        const drag = softwareSurface.dragging;
        softwareSurface.dragging = null;
        canvas.style.cursor = "grab";
        if (event.type === "pointerup" && drag && !drag.moved) {
          const bounds = canvas.getBoundingClientRect();
          softwareSurface.cursor = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
          const point = locateSurfacePoint(
            softwareSurface.data,
            softwareSurface.points,
            softwareSurface.cursor,
            softwareSurface.volumeTriangles,
          );
          if (point) {
            void selectExactSurfacePoint(softwareSurface, point);
          }
        } else if (drag?.moved) {
          softwareSurface.cursor = null;
          setText(
            "surface-status",
            `${softwareSurface.meta.label} · ${softwareSurface.inputs.type} · updated from current inputs · ` +
              "3D · click for exact values, drag to orbit 360°, scroll to zoom (WebGL-free)",
          );
        }
        drawSoftwareSurface(softwareSurface);
      };
      canvas.addEventListener("pointerup", stopDragging);
      canvas.addEventListener("pointercancel", stopDragging);
      canvas.addEventListener("pointerleave", () => {
        if (!softwareSurface.dragging) {
          softwareSurface.cursor = null;
          drawSoftwareSurface(softwareSurface);
        }
      });
      canvas.addEventListener("wheel", (event) => {
        event.preventDefault();
        softwareSurface.zoom = clamp(softwareSurface.zoom * (event.deltaY < 0 ? 1.08 : 0.92), 0.65, 1.8);
        scheduleSoftwareSurfaceDraw(softwareSurface);
      }, { passive: false });
      if (window.ResizeObserver) {
        softwareSurface.resizeObserver = new window.ResizeObserver(() => drawSoftwareSurface(softwareSurface));
        softwareSurface.resizeObserver.observe(plot);
      }
    }
    softwareSurface.data = data;
    softwareSurface.meta = meta;
    softwareSurface.inputs = inputs;
    softwareSurface.selectedPoint = null;
    softwareSurface.canvas.setAttribute("aria-label", `${meta.label} 3D surface over stock price and time to expiry`);
    drawSoftwareSurface(softwareSurface);
  }

  async function renderSurface(inp) {
    const plot = byId("surface");
    if (!plot) return;
    cancelExactSurfacePoint();
    const revision = (surfaceRevision += 1);
    if (surfaceRequest) surfaceRequest.abort();
    surfaceRequest = new AbortController();
    setText("surface-status", "Calculating high-resolution surface from current inputs…");
    if (canRenderWebGL() && !window.Plotly) {
      setText("surface-status", "3D plot library unavailable. Check your connection and reload.");
      return;
    }
    try {
      const data = await fetchJSON("/api/greeks/surface", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          spot: inp.spot, strike: inp.strike, rate: inp.rate, dividend_yield: inp.dividendYield,
          maturity: inp.maturity, vol: inp.vol, option_type: inp.type, metric: greek,
        }),
        signal: surfaceRequest.signal,
      });
      if (revision !== surfaceRevision) return;
      const meta = GREEK_META[data.metric];
      const use3D = canRenderWebGL();
      if (use3D) {
        const surfaceValues = data.z.flat();
        const surfaceMinimum = Math.min(...surfaceValues);
        const surfaceMaximum = Math.max(...surfaceValues);
        const colorMaximum = surfaceMaximum > surfaceMinimum ? surfaceMaximum : surfaceMinimum + 1;
        const axisTicks = (minimum, maximum) => Array.from(
          { length: 8 },
          (_, index) => minimum + (maximum - minimum) * index / 7,
        );
        await window.Plotly.react(plot, [{
          type: "surface",
          x: data.spot,
          y: data.dte,
          z: data.z,
          colorscale: "Viridis",
          cmin: surfaceMinimum,
          cmax: colorMaximum,
          opacity: 1,
          lighting: { ambient: 0.75, diffuse: 0.85, specular: 0.05, roughness: 0.8 },
          colorbar: { title: { text: meta.sym } },
          hovertemplate: "Spot: ₹%{x:.6g}<br>DTE: %{y:.6g} days<br>" +
            `${meta.label}: %{z:.8g}<extra></extra>`,
          contours: { z: { show: true, usecolormap: true, project: { z: true } } },
        }, buildSurfaceVolumeMesh(data, surfaceMinimum, surfaceMaximum), {
          type: "scatter3d",
          mode: "lines",
          x: [],
          y: [],
          z: [],
          line: { color: "#111827", width: 5, dash: "dash" },
          hoverinfo: "skip",
          showlegend: false,
        }, {
          type: "scatter3d",
          mode: "lines",
          x: [],
          y: [],
          z: [],
          line: { color: "#ffffff", width: 2, dash: "dash" },
          hoverinfo: "skip",
          showlegend: false,
        }, {
          type: "scatter3d",
          mode: "markers",
          x: [],
          y: [],
          z: [],
          marker: { size: 5, color: "#ffffff", line: { color: "#172033", width: 1.5 } },
          hovertemplate: "Spot: ₹%{x:.8g}<br>DTE: %{y:.8g} days<br>" +
            `${meta.label}: %{z:.10g}<extra></extra>`,
          showlegend: false,
        }], {
          autosize: true,
          margin: { l: 0, r: 0, t: 12, b: 0 },
          paper_bgcolor: "rgba(0,0,0,0)",
          font: { color: !document.body.classList.contains("dark") ? "#34445c" : "#c2d0e2" },
          scene: {
            dragmode: "orbit",
            aspectmode: "manual",
            aspectratio: { x: 1.1, y: 1, z: 0.75 },
            xaxis: {
              title: { text: "X: Spot price (₹)", font: { size: 14 } },
              tickfont: { size: 12 },
              tickmode: "array",
              tickvals: axisTicks(Number(data.spot[0]), Number(data.spot[data.spot.length - 1])),
              tickformat: ".4~g",
              gridcolor: "#34455d",
            },
            yaxis: {
              title: { text: "Y: Days to expiry", font: { size: 14 } },
              tickfont: { size: 12 },
              tickmode: "array",
              tickvals: axisTicks(Number(data.dte[0]), Number(data.dte[data.dte.length - 1])),
              tickformat: ".4~g",
              gridcolor: "#34455d",
            },
            zaxis: {
              title: { text: `Z: ${meta.label}`, font: { size: 14 } },
              tickfont: { size: 12 },
              tickmode: "array",
              tickvals: axisTicks(surfaceMinimum, surfaceMaximum),
              tickformat: ".4~g",
              gridcolor: "#34455d",
            },
            bgcolor: "rgba(0,0,0,0)",
            camera: {
              eye: { x: 1.5, y: 1.5, z: 1.2 },
              projection: { type: "perspective" },
            },
          },
          uirevision: "greeks-surface",
        }, {
          responsive: true,
          displaylogo: false,
          scrollZoom: true,
          modeBarButtonsToRemove: ["lasso3d", "select3d"],
        });
        if (plotlySurfaceElement && plotlySurfaceClickHandler) {
          plotlySurfaceElement.removeListener("plotly_click", plotlySurfaceClickHandler);
        }
        plotlySurfaceElement = plot;
        plotlySurfaceClickHandler = (event) => {
          const point = event.points?.[0];
          if (!point || !Number.isFinite(Number(point.x)) || !Number.isFinite(Number(point.y))) return;
          void selectExactPlotlyPoint(plot, inp, data.metric, {
            spot: Number(point.x),
            dte: Number(point.y),
          }, data, surfaceMinimum);
        };
        plot.on("plotly_click", plotlySurfaceClickHandler);
      } else {
        renderSoftwareSurface(plot, data, meta, inp);
      }
      if (revision === surfaceRevision) {
        const mode = use3D
          ? "3D · click for exact values, drag to orbit 360°, scroll to zoom"
          : "3D · click for exact values, drag to orbit 360°, scroll to zoom (WebGL-free)";
        setText("surface-status", `${meta.label} · ${inp.type} · updated from current inputs · ${mode}`);
      }
    } catch (err) {
      if (err.name === "AbortError" || revision !== surfaceRevision) return;
      setText("surface-status", "Could not update the Greeks surface. The rest of the dashboard remains available.");
    }
  }

  // ---- Underlying quote chart ------------------------------------------------
  function renderQuoteChart() {
    const bars = Array.isArray(quoteSeries) ? quoteSeries : [];
    const points = bars
      .map((b, i) => ({ x: isNum(b.ts) ? num(b.ts) : i, y: num(b.close) }))
      .filter((p) => isNum(p.y));
    const color = quoteRising ? "#48d4a0" : "#fb8c9b";
    const fmtTime = (t) => {
      if (!isNum(t) || t < 1e6) return number(t);
      const d = new Date(num(t) * 1000);
      return new Intl.DateTimeFormat("en-IN", {
        timeZone: "Asia/Kolkata", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
      }).format(d);
    };
    drawLineChart("quote-chart", {
      series: [{ points, color, fill: true, label: "Close", width: 2.4 }],
      yFormat: (v) => `₹${number(v)}`, xFormat: fmtTime, tipFormat: (v) => `₹${number(v)}`,
      placeholder: "Historical quote bars are unavailable",
    });
  }

  function renderCharts(inp, data) {
    renderPayoffChart(inp);
    renderVolPriceChart(inp, data);
    renderGreekChart(inp);
  }

  // ---------------------------------------------------------------------------
  // Populate the numeric cards from the analytics response.
  // ---------------------------------------------------------------------------
  function render(data) {
    if (!data) return;
    result = data;
    setText("m-price", money(data.modelPrice));
    const iv = data.impliedVol || {};
    setText("m-iv", percent(iv.estimatedIv));
    setText("m-signal", iv.signal === "rich" ? "Estimated IV rich vs model"
      : iv.signal === "cheap" ? "Estimated IV cheap vs model" : "Awaiting analysis");
    const vsum = data.volatility || {};
    setText("m-rv", percent(vsum.realizedVol));
    const ms = data.requestMs ?? data.latency?.analyticsMs;
    setText("m-latency", isNum(ms) ? `${num(ms).toFixed(1)} ms` : "—");
    setText("request-time", isNum(data.requestMs) ? `${num(data.requestMs).toFixed(1)} ms` : "—");
    const models = data.models || {};
    const rows = document.querySelectorAll("#models .model-row strong");
    if (rows[0]) rows[0].textContent = money(models.blackScholes);
    if (rows[1]) rows[1].textContent = money(models.binomialAmerican);
    if (rows[2]) rows[2].textContent = money(models.monteCarloAntithetic);
    const spread = [models.blackScholes, models.binomialAmerican, models.monteCarloAntithetic].filter(isNum);
    const note = byId("model-note");
    if (note && spread.length) {
      const divergence = Math.max(...spread) - Math.min(...spread);
      note.textContent = `Max model divergence ${money(round4(divergence))} across the three methods.`;
    }
  }

  const round4 = (v) => Math.round(num(v) * 10000) / 10000;

  // ---------------------------------------------------------------------------
  // Risk / scenario panel: reprice the live position under spot & IV shocks.
  // ---------------------------------------------------------------------------
  function updateScenario() {
    const inp = readInputs();
    const spotShock = num(byId("spot-shock").value) / 100;
    const ivShock = num(byId("iv-shock").value) / 100;
    setText("spot-shock-value", `${(spotShock * 100).toFixed(0)}%`);
    setText("iv-shock-value", `${(ivShock * 100).toFixed(0)}%`);
    const legs = buildLegs(inp.strike, inp.strategy);
    const shockedSpot = inp.spot * (1 + spotShock);
    const shockedVol = clamp(inp.vol * (1 + ivShock), 0.001, 10);
    const base = positionMetric(legs, "price", inp.spot, inp.strike, inp.rate, inp.maturity, inp.vol, inp.dividendYield);
    const shocked = positionMetric(legs, "price", shockedSpot, inp.strike, inp.rate, inp.maturity, shockedVol, inp.dividendYield);
    const pnl = shocked - base;
    const el = byId("scenario-pnl");
    if (el) {
      el.textContent = isNum(pnl) ? `${pnl >= 0 ? "+" : "−"}₹ ${number(Math.abs(pnl))}` : "—";
      el.classList.toggle("gain", isNum(pnl) && pnl >= 0);
      el.classList.toggle("loss", isNum(pnl) && pnl < 0);
    }
    const vega = positionMetric(legs, "vega", inp.spot, inp.strike, inp.rate, inp.maturity, inp.vol, inp.dividendYield);
    setText("vega-limit", isNum(vega) ? number(vega) : "—");
  }

  // ---------------------------------------------------------------------------
  // Networking. Every fetch is abortable and revision-guarded so a slow response
  // can never clobber a newer one, and a failure never blanks the charts (they
  // are already drawn from the local inputs).
  // ---------------------------------------------------------------------------
  async function fetchJSON(url, options) {
    const response = await fetch(url, options);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }

  async function runAnalysis() {
    const inp = readInputs();
    // Draw immediately from local math — the UI is never blocked on the server.
    result = null;
    renderCharts(inp, null);
    renderSurface(inp);
    updateScenario();
    if (analyticsRequest) analyticsRequest.abort();
    analyticsRequest = new AbortController();
    const revision = (analyticsRevision += 1);
    setText("m-price", "—");
    setText("m-iv", "—");
    setText("m-rv", "—");
    setText("m-signal", "Awaiting current analysis");
    setText("m-latency", "—");
    setText("request-time", "…");
    document.querySelectorAll("#models .model-row strong").forEach((row) => { row.textContent = "—"; });
    setText("model-note", "Calculating current inputs…");
    try {
      const data = await fetchJSON("/api/analytics", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          spot: inp.spot, strike: inp.strike, rate: inp.rate, maturity: inp.maturity,
          vol: inp.vol, dividend_yield: inp.dividendYield, option_type: inp.type, strategy: inp.strategy,
          series: Array.isArray(quoteSeries) ? quoteSeries.slice(-260) : null,
        }),
        signal: analyticsRequest.signal,
      });
      if (revision !== analyticsRevision) return; // a newer request already ran
      render(data);
      renderCharts(inp, data);
      updateScenario();
    } catch (err) {
      if (err.name === "AbortError") return;
      setText("request-time", "Unavailable");
      const note = byId("model-note");
      if (note) note.textContent = "Server analytics unavailable. Charts show the in-browser model; server values are cleared.";
    }
  }

  async function loadQuote() {
    const symbol = (byId("symbol").value || "").trim().toUpperCase();
    if (!symbol) return;
    if (!quoteRefreshTimer) {
      quoteRefreshTimer = window.setInterval(() => {
        if (!document.hidden && byId("symbol").value.trim()) loadQuote();
      }, 60_000);
    }
    if (quoteRequest) quoteRequest.abort();
    quoteRequest = new AbortController();
    const revision = (quoteRevision += 1);
    const status = byId("quote-status");
    quoteSeries = [];
    setText("quote-last", "—");
    setText("quote-change", "Loading provider quote…");
    setText("quote-source", "Loading quote history…");
    setText("quote-symbol", symbol);
    const stats = byId("quote-stats");
    if (stats) stats.innerHTML = "<span>Open <b>—</b></span><span>High <b>—</b></span><span>Low <b>—</b></span>";
    renderQuoteChart();
    if (status) status.innerHTML = "<i></i> Fetching…";
    try {
      const data = await fetchJSON(`/api/stock?symbol=${encodeURIComponent(symbol)}&market=equity`,
        { signal: quoteRequest.signal });
      if (revision !== quoteRevision) return;
      const q = data.quote || {};
      quoteSeries = Array.isArray(q.series) ? q.series : [];
      const change = num(q.change);
      quoteRising = !isNum(change) || change >= 0;
      setText("quote-symbol", q.symbol || symbol);
      setText("quote-last", money(q.lastPrice));
      const changeEl = byId("quote-change");
      if (changeEl) {
        const pct = isNum(q.prevClose) && q.prevClose ? (change / q.prevClose) * 100 : NaN;
        changeEl.textContent = isNum(change)
          ? `${change >= 0 ? "▲" : "▼"} ${number(Math.abs(change))}${isNum(pct) ? ` (${pct.toFixed(2)}%)` : ""}`
          : "—";
        changeEl.style.color = quoteRising ? "var(--green)" : "#fb8c9b";
      }
      const stats = byId("quote-stats");
      if (stats) stats.innerHTML =
        `<span>Open <b>${number(q.openPrice)}</b></span><span>High <b>${number(q.highPrice)}</b></span>` +
        `<span>Low <b>${number(q.lowPrice)}</b></span>`;
      const historyAvailable = quoteSeries.length > 0;
      if (status) status.innerHTML = historyAvailable
        ? "<i></i> Quote + bars · refreshes every 60s"
        : "<i></i> Quote · refreshes every 60s";
      setText("quote-source", historyAvailable
        ? `${q.symbol || symbol} · ${quoteSeries.length} historical bars · ${q.historySource || q.source || "provider"}`
        : q.historyMessage || "Quote loaded, but no historical bars are available.");
      renderQuoteChart();
      if (isNum(q.lastPrice)) { byId("spot").value = round4(q.lastPrice); scheduleAnalysis(); }
    } catch (err) {
      if (err.name === "AbortError") return;
      if (status) status.innerHTML = "<i></i> Quote unavailable";
      setText("quote-last", "—");
      setText("quote-change", "Quote unavailable");
      if (stats) stats.innerHTML = "<span>Open <b>—</b></span><span>High <b>—</b></span><span>Low <b>—</b></span>";
      setText("quote-source", "Could not load provider quote.");
      renderQuoteChart();
    }
  }

  async function showSuggestions(query) {
    const box = byId("symbol-suggestions");
    if (!box) return;
    const q = (query || "").trim();
    if (q.length < 1) { box.innerHTML = ""; return; }
    if (suggestionRequest) suggestionRequest.abort();
    suggestionRequest = new AbortController();
    try {
      const data = await fetchJSON(`/api/nse-symbols?q=${encodeURIComponent(q)}`, { signal: suggestionRequest.signal });
      const stocks = (data.stocks || []).slice(0, 8);
      box.innerHTML = stocks.length
        ? stocks.map((s) => `<button data-symbol="${escapeHtml(s.symbol)}"><b>${escapeHtml(s.symbol)}</b><span>${escapeHtml(s.name || "")}</span></button>`).join("")
        : "<p>No matching NSE symbols</p>";
    } catch (err) {
      if (err.name !== "AbortError") box.innerHTML = "";
    }
  }

  const scheduleAnalysis = () => { clearTimeout(analysisTimer); analysisTimer = setTimeout(runAnalysis, 180); };
  const scheduleSuggest = (q) => { clearTimeout(suggestionTimer); suggestionTimer = setTimeout(() => showSuggestions(q), 150); };

  // ---------------------------------------------------------------------------
  // Event wiring
  // ---------------------------------------------------------------------------
  function bindEvents() {
    ["spot", "strike", "vol", "rate", "dividend-yield", "maturity"].forEach((id) => {
      const el = byId(id);
      if (el) el.addEventListener("input", scheduleAnalysis);
    });
    ["type", "strategy"].forEach((id) => {
      const el = byId(id);
      if (el) el.addEventListener("change", () => {
        if (id === "strategy") setText("strategy-title", STRATEGY_TITLES[byId("strategy").value] || "Strategy payoff");
        runAnalysis();
      });
    });

    document.querySelectorAll("[data-scenario]").forEach((btn) => btn.addEventListener("click", () => {
      const presets = {
        conservative: { vol: 0.15, rate: 0.04, maturity: 0.5 },
        base: { vol: 0.25, rate: 0.05, maturity: 1 },
        aggressive: { vol: 0.45, rate: 0.06, maturity: 2 },
      };
      const p = presets[btn.dataset.scenario];
      if (!p) return;
      byId("vol").value = p.vol; byId("rate").value = p.rate; byId("maturity").value = p.maturity;
      runAnalysis();
    }));

    ["run-btn", "run-top", "run-hero", "refresh-btn"].forEach((id) => {
      const el = byId(id);
      if (el) el.addEventListener("click", () => { runAnalysis(); if (id === "refresh-btn" && byId("symbol").value) loadQuote(); });
    });

    const reset = byId("reset-btn");
    if (reset) reset.addEventListener("click", () => {
      const d = { spot: 100, strike: 100, vol: 0.25, rate: 0.05, "dividend-yield": 0, maturity: 1 };
      Object.entries(d).forEach(([k, v]) => { byId(k).value = v; });
      byId("type").value = "call";
      runAnalysis();
    });

    // Symbol search + autocomplete
    const symbol = byId("symbol");
    if (symbol) {
      symbol.addEventListener("input", () => scheduleSuggest(symbol.value));
      symbol.addEventListener("keydown", (evt) => {
        if (evt.key === "Enter") { byId("symbol-suggestions").innerHTML = ""; loadQuote(); }
      });
    }
    const quoteBtn = byId("quote-btn");
    if (quoteBtn) quoteBtn.addEventListener("click", loadQuote);
    const suggestBox = byId("symbol-suggestions");
    if (suggestBox) suggestBox.addEventListener("click", (evt) => {
      const btn = evt.target.closest("button[data-symbol]");
      if (!btn) return;
      byId("symbol").value = btn.dataset.symbol;
      suggestBox.innerHTML = "";
      loadQuote();
    });
    document.addEventListener("click", (evt) => {
      if (suggestBox && !evt.target.closest(".symbol-search")) suggestBox.innerHTML = "";
    });

    // Greeks segmented control
    document.querySelectorAll(".segmented button").forEach((btn) => btn.addEventListener("click", () => {
      document.querySelectorAll(".segmented button").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      greek = btn.textContent.trim().toLowerCase();
      renderGreekChart(readInputs());
      renderSurface(readInputs());
    }));

    // Risk shock sliders
    ["spot-shock", "iv-shock"].forEach((id) => {
      const el = byId(id);
      if (el) el.addEventListener("input", updateScenario);
    });

    // Chrome: theme toggle, mobile sidebar, copy summary, tab styling
    const theme = byId("theme-btn");
    if (theme) theme.addEventListener("click", () => {
      const light = document.body.classList.toggle("light");
      theme.innerHTML = light ? "◑ <span>Dark mode</span>" : "◐ <span>Light mode</span>";
      document.querySelectorAll("canvas").forEach((c) => repaint(c));
      const surface = byId("surface");
      if (softwareSurface && softwareSurface.plot === surface) {
        drawSoftwareSurface(softwareSurface);
      } else if (surface && window.Plotly) {
        const color = light ? "#34445c" : "#c2d0e2";
        const gridColor = light ? "#c6d1df" : "#34455d";
        window.Plotly.relayout(surface, {
          "font.color": color,
          "scene.xaxis.gridcolor": gridColor,
          "scene.yaxis.gridcolor": gridColor,
          "scene.zaxis.gridcolor": gridColor,
        });
      }
    });
    const menu = byId("menu-btn");
    if (menu) menu.addEventListener("click", () => byId("sidebar").classList.toggle("open"));
    document.querySelectorAll(".tabs .tab").forEach((tab) => tab.addEventListener("click", () => {
      document.querySelectorAll(".tabs .tab").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
    }));
    const copy = byId("copy-btn");
    if (copy) copy.addEventListener("click", copySummary);
    document.addEventListener("keydown", (evt) => {
      if (evt.altKey && (evt.key === "p" || evt.key === "P")) { evt.preventDefault(); runAnalysis(); }
    });

  }

  function copySummary() {
    const inp = readInputs();
    const r = result || {};
    const lines = [
      "QuantSight analytics summary",
      `Spot ${inp.spot} · Strike ${inp.strike} · Vol ${percent(inp.vol)} · Rate ${percent(inp.rate)} · Dividend ${percent(inp.dividendYield)} · Expiry ${inp.maturity}y · ${inp.type}`,
      `Black–Scholes ${money(r.models?.blackScholes)} · Binomial ${money(r.models?.binomialAmerican)} · Monte Carlo ${money(r.models?.monteCarloAntithetic)}`,
      `Estimated IV ${percent(r.impliedVol?.estimatedIv)} · Realized vol ${percent(r.volatility?.realizedVol)}`,
      `Strategy ${inp.strategy}`,
    ];
    const text = lines.join("\n");
    const done = () => { const b = byId("copy-btn"); if (b) { const t = b.textContent; b.textContent = "✓ Copied"; setTimeout(() => (b.textContent = t), 1400); } };
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done).catch(done);
    else done();
  }

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------
  function init() {
    bindEvents();
    const providerStatus = document.querySelector(".market-open");
    if (providerStatus) providerStatus.textContent = "Provider quote · 60s after selection";
    setText("strategy-title", STRATEGY_TITLES[byId("strategy").value] || "Strategy payoff");
    renderQuoteChart();
    runAnalysis();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();















})();
