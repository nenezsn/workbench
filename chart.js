const SVG_NS = "http://www.w3.org/2000/svg";
const X_MIN = -285;
const X_RATIO = 1.125;
const Y_RATIO = 0.75;
const MIN_VISIBLE_DAYS = 12;
const DAYS_BEFORE_WIND = 250;
const numberFormat = new Intl.NumberFormat("zh-CN", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const chart = document.getElementById("chart");
const tooltip = document.getElementById("chart-tooltip");
const chartReadout = document.getElementById("chart-readout");
const zoomIn = document.getElementById("zoom-in");
const zoomOut = document.getElementById("zoom-out");
const zoomReset = document.getElementById("zoom-reset");
const refreshButton = document.getElementById("refresh");
const refreshLabel = refreshButton.querySelector("span");
const status = document.getElementById("refresh-status");
const latestPrice = document.getElementById("latest-price");
const latestQuote = document.getElementById("latest-quote");
const formatT = (day) => day === 0 ? "T" : `T${day > 0 ? "+" : ""}${day}`;
const formatReturn = (value) => `${value > 0 ? "+" : ""}${value.toFixed(2)}%`;

function svgNode(tag, attributes, text) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

function tickStep(target) {
  const power = 10 ** Math.floor(Math.log10(target));
  return [1, 2, 2.5, 5, 10].find((step) => target / power <= step) * power;
}

function renderChart(shenzhen, wind, range) {
  const width = chart.clientWidth;
  const height = chart.clientHeight;
  const left = 47;
  const right = width - 51;
  const top = 36;
  const bottom = height - 33;
  const last = wind.at(-1);
  const fullXMax = Math.max(1050, Math.ceil((last.t * X_RATIO + 30) / 80) * 80);
  const xMin = range?.start ?? X_MIN;
  const xMax = range ? xMin + range.span : fullXMax;
  const span = xMax - xMin;
  const series = [
    { name: "shenzhen", points: shenzhen, xScale: 1, yScale: 1 },
    { name: "wind", points: wind, xScale: X_RATIO, yScale: Y_RATIO },
  ].map((line) => ({
    ...line,
    points: line.points.filter(({ t }) => t >= Math.floor(xMin / line.xScale) && t <= Math.ceil(xMax / line.xScale)),
  }));
  const visibleReturns = range ? series.flatMap((line) => line.points.map(({ r }) => r / line.yScale)) : [];
  const useLocalScale = visibleReturns.length > 0;
  const returns = useLocalScale ? visibleReturns : wind.map(({ r }) => r / Y_RATIO);
  const low = Math.min(...returns);
  const high = Math.max(...returns);
  const padding = Math.max(0.15, (high - low) * 0.12);
  const yMin = useLocalScale ? low - padding : Math.min(-11.5, low - 4);
  const yMax = useLocalScale ? high + padding : Math.max(91.5, high + 4);
  const mapX = (day) => left + (day - xMin) / span * (right - left);
  const readX = (x) => xMin + (x - left) / (right - left) * span;
  const mapY = (value) => bottom - (value - yMin) / (yMax - yMin) * (bottom - top);
  const label = (x, y, text, side, fill) => svgNode("text", {
    x, y, "text-anchor": side, fill, "font-size": 11,
  }, text);

  chart.setAttribute("viewBox", `0 0 ${width} ${height}`);
  const nodes = [
    svgNode("title", { id: "chart-title" }, "5·19 与 9·24 行情对比"),
    svgNode("desc", { id: "chart-desc" }, "深证综指与万得全 A 的逐交易日累计对数收益率。使用左右方向键查看点位。"),
  ];

  const yStep = useLocalScale ? tickStep((yMax - yMin) / 6) : 20;
  for (let tick = Math.ceil(yMin / yStep); tick * yStep < yMax; tick += 1) {
    const value = tick * yStep;
    const y = mapY(value);
    nodes.push(
      svgNode("line", { x1: left, y1: y, x2: right, y2: y, stroke: value === 0 ? "var(--axis)" : "var(--grid)" }),
      label(left - 7, y + 4, `${Number(value.toFixed(2))}%`, "end", "var(--shenzhen)"),
      label(right + 7, y + 4, `${Number((value * Y_RATIO).toFixed(2))}%`, "start", "var(--wind)"),
    );
  }

  const fullStep = width < 550 ? 240 : width < 960 ? 160 : 80;
  const step = range ? Math.max(1, Math.ceil(tickStep(span * 56 / (right - left)))) : fullStep;
  const labelInset = range ? span * 19 / (right - left) : 0;
  const labelStart = xMin + labelInset;
  const labelEnd = xMax - (range ? labelInset : 28);
  for (let day = Math.ceil(labelStart / step) * step; day < labelEnd; day += step) {
    const x = mapX(day);
    nodes.push(
      svgNode("line", { x1: x, y1: top, x2: x, y2: bottom, stroke: day === 0 ? "var(--axis)" : "var(--grid)" }),
      label(x, bottom + 20, formatT(day), "middle", "var(--shenzhen)"),
    );
  }
  for (let day = Math.ceil(labelStart / X_RATIO / step) * step; day * X_RATIO < labelEnd; day += step) {
    nodes.push(label(mapX(day * X_RATIO), top - 12, formatT(day), "middle", "var(--wind)"));
  }

  const clip = svgNode("clipPath", { id: "plot-clip" });
  clip.append(svgNode("rect", { x: left, y: top, width: right - left, height: bottom - top }));
  const curves = svgNode("g", { "clip-path": "url(#plot-clip)" });
  for (const line of series) {
    const path = line.points.map((point, i) => {
      const x = mapX(point.t * line.xScale).toFixed(2);
      const y = mapY(point.r / line.yScale).toFixed(2);
      return `${i === 0 ? "M" : "L"}${x},${y}`;
    }).join(" ");
    curves.append(svgNode("path", {
      id: `${line.name}-line`, d: path, fill: "none", stroke: `var(--${line.name})`,
      "stroke-width": 1.75, "stroke-linejoin": "round", "stroke-linecap": "round",
    }));
  }

  const crosshair = svgNode("line", {
    x1: left, x2: left, y1: top, y2: bottom, stroke: "var(--crosshair)", "stroke-dasharray": "2 3", visibility: "hidden",
  });
  curves.append(svgNode("circle", {
    cx: mapX(last.t * X_RATIO), cy: mapY(last.r / Y_RATIO), r: 4,
    fill: "var(--bg)", stroke: "var(--wind)", "stroke-width": 1.75,
  }));
  nodes.push(clip, curves, crosshair);
  chart.replaceChildren(...nodes);
  return { width, left, right, top, bottom, xMin, xMax, fullXMax, mapX, readX, crosshair };
}

async function initialize() {
  const response = await fetch("/data/519-vs-924.json");
  if (!response.ok) throw new Error("历史快照读取失败");
  const snapshot = await response.json();
  const shenzhen = new Map(snapshot.szPoints.map((point) => [point.t, point]));
  const windHistory = new Map(snapshot.windRows);
  const windBase = windHistory.get(snapshot.waBaseDate);
  const firstDate = snapshot.windRows[0][0];
  let quote = snapshot.quote;
  let windPoints;
  let windByDay;
  let plot;
  let cursorDay;
  let range;
  let drag;
  let suppressClick = false;

  document.getElementById("chart-method").textContent = `累计对数收益率 = ln（指数点位 ÷ 起点收盘）× 100%。深证综指起点 ${snapshot.szBaseDate}，${numberFormat.format(snapshot.szBase)} 点。万得全 A 起点 ${snapshot.waBaseDate}，${numberFormat.format(windBase)} 点。`;

  function hideCursor() {
    cursorDay = undefined;
    plot.crosshair.setAttribute("visibility", "hidden");
    tooltip.hidden = true;
    chartReadout.textContent = "";
  }

  function showCursor(day) {
    const szPoint = shenzhen.get(Math.round(day));
    const waPoint = windByDay.get(Math.round(day / X_RATIO));
    if (!szPoint && !waPoint) {
      hideCursor();
      return;
    }

    const x = plot.mapX(day);
    cursorDay = day;
    plot.crosshair.setAttribute("x1", x);
    plot.crosshair.setAttribute("x2", x);
    plot.crosshair.setAttribute("visibility", "visible");
    const rows = [];
    for (const [name, heading, point] of [["shenzhen", "5·19", szPoint], ["wind", "9·24", waPoint]]) {
      if (!point) continue;
      const row = document.createElement("div");
      row.className = name;
      row.textContent = `${heading} · ${formatT(point.t)} · ${point.d} · ${numberFormat.format(point.p)} 点 · ${formatReturn(point.r)}`;
      rows.push(row);
    }
    tooltip.replaceChildren(...rows);
    tooltip.hidden = false;
    const cardWidth = tooltip.offsetWidth;
    const candidate = x > plot.width / 2 ? x - cardWidth - 10 : x + 10;
    tooltip.style.left = `${Math.max(6, Math.min(plot.width - cardWidth - 6, candidate))}px`;
    tooltip.style.top = `${plot.top + 8}px`;
  }

  function redraw() {
    plot = renderChart(snapshot.szPoints, windPoints, range);
    chart.toggleAttribute("data-zoomed", Boolean(range));
    zoomIn.disabled = Boolean(range && range.span <= MIN_VISIBLE_DAYS);
    zoomOut.disabled = !range;
    zoomReset.disabled = !range;
    if (cursorDay !== undefined) showCursor(cursorDay);
  }

  function setRange(start, span) {
    const fullSpan = plot.fullXMax - X_MIN;
    const boundedSpan = Math.max(MIN_VISIBLE_DAYS, Math.min(fullSpan, span));
    const boundedStart = Math.max(X_MIN, Math.min(plot.fullXMax - boundedSpan, start));
    range = boundedSpan < fullSpan ? { start: boundedStart, span: boundedSpan } : undefined;
    hideCursor();
    redraw();
  }

  function zoomBy(factor, position = 0.5) {
    const oldSpan = plot.xMax - plot.xMin;
    const span = Math.max(MIN_VISIBLE_DAYS, Math.min(plot.fullXMax - X_MIN, oldSpan * factor));
    setRange(plot.xMin + (oldSpan - span) * position, span);
  }

  function updateWindSeries() {
    const rows = [...windHistory];
    const [closeDate, close] = rows.at(-1);
    const useQuote = quote[0] > closeDate || (quote[0] === closeDate && quote[1] >= "15:00:00");
    const [date, time, price] = useQuote ? quote : [closeDate, "15:00:00", close];
    if (date === closeDate) rows[rows.length - 1] = [date, price];
    if (date > closeDate) rows.push([date, price]);

    const start = rows.findIndex(([day]) => day === snapshot.waBaseDate);
    windPoints = rows.slice(start - DAYS_BEFORE_WIND).map(([d, p], i) => ({
      t: i - DAYS_BEFORE_WIND, d, p, r: Math.log(p / windBase) * 100,
    }));
    windByDay = new Map(windPoints.map((point) => [point.t, point]));
    const session = time >= "15:00:00" ? "收盘" : time >= "11:30:00" && time < "13:00:00" ? "午盘" : "盘中";
    const last = windPoints.at(-1);
    latestPrice.textContent = numberFormat.format(price);
    latestQuote.textContent = `${date} ${session === "收盘" ? session : `${time.slice(0, 5)} ${session}`} · ${formatT(last.t)} · ${formatReturn(last.r)}`;
    redraw();
  }

  async function refresh(force = false) {
    refreshButton.disabled = true;
    refreshLabel.textContent = "刷新中…";
    status.removeAttribute("data-error");
    try {
      const response = await fetch(force ? "/api/data?force=1" : "/api/data", { cache: "no-store", signal: AbortSignal.timeout(12_000) });
      if (!response.ok) throw new Error("行情请求失败");
      const { windDaily, windQuote, checkedAt } = await response.json();

      const closeDate = [...windHistory.keys()].at(-1);
      const canMerge = windDaily?.some(([day]) => day === closeDate) ?? false;
      if (canMerge) {
        for (const [day, close] of windDaily) {
          if (day >= firstDate) windHistory.set(day, close);
        }
      }

      const latestClose = canMerge ? windDaily.at(-1)[0] : closeDate;
      const canQuote = windQuote && windQuote[0] >= latestClose &&
        (canMerge || windQuote[0] === latestClose || windQuote[0] === quote[0]) &&
        (windQuote[0] > quote[0] || (windQuote[0] === quote[0] && windQuote[1] >= quote[1]));
      if (canQuote) quote = windQuote;
      if (canMerge || canQuote) updateWindSeries();

      const checkedTime = checkedAt.slice(11, 19);
      status.toggleAttribute("data-error", !canMerge && !canQuote);
      status.textContent = canMerge && canQuote ? `已查询 ${checkedTime}`
        : canMerge ? `日线已查询 ${checkedTime}`
        : canQuote ? `报价已查询 ${checkedTime}`
        : "未取得可用行情，保留当前数据";
    } catch {
      status.setAttribute("data-error", "");
      status.textContent = "刷新失败，保留当前数据";
    } finally {
      refreshButton.disabled = false;
      refreshLabel.textContent = "刷新图表";
    }
  }

  updateWindSeries();
  new ResizeObserver(redraw).observe(chart);
  zoomIn.addEventListener("click", () => zoomBy(2 / 3));
  zoomOut.addEventListener("click", () => zoomBy(3 / 2));
  zoomReset.addEventListener("click", () => setRange(X_MIN, plot.fullXMax - X_MIN));

  chart.addEventListener("wheel", (event) => {
    if ((!event.ctrlKey && !event.metaKey) || !event.deltaY) return;
    const x = event.clientX - chart.getBoundingClientRect().left;
    if (x < plot.left || x > plot.right) return;
    event.preventDefault();
    const position = (x - plot.left) / (plot.right - plot.left);
    const delta = event.deltaMode === 0 ? event.deltaY / 300 : event.deltaY / 8;
    zoomBy(Math.exp(Math.max(-1, Math.min(1, delta))), position);
    readPointer(event);
  }, { passive: false });

  function readPointer(event) {
    const x = event.clientX - chart.getBoundingClientRect().left;
    if (x < plot.left || x > plot.right) {
      hideCursor();
      return;
    }
    showCursor(plot.readX(x));
  }

  chart.addEventListener("pointerdown", (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    suppressClick = false;
    if (!range) return;
    const { start, span } = range;
    drag = { id: event.pointerId, x: event.clientX, start, span, moved: false };
    chart.setPointerCapture(event.pointerId);
  });
  chart.addEventListener("pointermove", (event) => {
    if (drag?.id !== event.pointerId) {
      readPointer(event);
      return;
    }
    const delta = event.clientX - drag.x;
    if (!drag.moved && Math.abs(delta) < 5) return;
    drag.moved = true;
    chart.setAttribute("data-dragging", "");
    setRange(drag.start - delta / (plot.right - plot.left) * drag.span, drag.span);
  });
  chart.addEventListener("lostpointercapture", () => {
    if (!drag) return;
    suppressClick = drag.moved;
    drag = undefined;
    chart.removeAttribute("data-dragging");
  });
  chart.addEventListener("click", (event) => {
    if (!suppressClick) readPointer(event);
  });
  chart.addEventListener("pointerleave", hideCursor);
  chart.addEventListener("blur", hideCursor);
  chart.addEventListener("keydown", (event) => {
    if (event.key === "Escape") hideCursor();
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const dataStart = Math.min(snapshot.szPoints[0].t, Math.round(windPoints[0].t * X_RATIO));
    const dataEnd = Math.max(snapshot.szPoints.at(-1).t, Math.round(windPoints.at(-1).t * X_RATIO));
    const min = Math.max(dataStart, Math.ceil(plot.xMin));
    const max = Math.min(dataEnd, Math.floor(plot.xMax));
    const firstDay = range ? Math.round((plot.xMin + plot.xMax) / 2) : 0;
    const next = Math.round(cursorDay ?? firstDay) + (event.key === "ArrowLeft" ? -1 : 1);
    showCursor(Math.min(max, Math.max(min, next)));
    chartReadout.textContent = [...tooltip.children].map((row) => row.textContent).join("。 ");
  });
  refreshButton.addEventListener("click", () => refresh(true));
  refresh(false);
}

initialize().catch(() => {
  status.setAttribute("data-error", "");
  status.textContent = "图表数据加载失败，请重新打开页面";
});
