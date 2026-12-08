const SVG_NS = "http://www.w3.org/2000/svg";
const numberFormat = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const compactFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 });

const status = document.getElementById("valuation-status");
const refreshButton = document.getElementById("refresh");
const refreshLabel = refreshButton.querySelector("span");
const refreshStatus = document.getElementById("refresh-status");
const content = document.getElementById("valuation-content");
const tabs = Array.from(document.querySelectorAll(".valuation-tabs [role=tab]"));

const ZONE_TONE = {
  xl: "var(--shenzhen)", l: "var(--shenzhen)", lm: "var(--shenzhen)",
  mid: "var(--muted)", h: "var(--wind)", xh: "var(--wind)", na: "var(--muted)",
};
let payload;
let payloadEtag = null;
const pendingSeries = new Map();
// 支持 /valuation#2 这类深链接直接打开某个指数
const hashSlot = Number.parseInt(location.hash.slice(1), 10);
let slot = Number.isInteger(hashSlot) && hashSlot >= 0 && hashSlot < tabs.length ? hashSlot : 0;
let renderedSlot = -1;
let renderedWidth = 0;

function svgNode(tag, attributes, text) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

function tickStep(target) {
  if (!Number.isFinite(target) || target <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(target));
  return [1, 2, 2.5, 5, 10].find((step) => target / power <= step) * power;
}

function formatValue(value, digits) {
  return Number(value).toFixed(digits);
}

function formatChange(value) {
  if (!Number.isFinite(value)) return "—";
  return `${value > 0 ? "+" : ""}${value.toFixed(2)}%`;
}

function dateLabel(day, spanYears) {
  return spanYears > 2.5 ? day.slice(0, 4) : `${day.slice(2, 4)}-${day.slice(5, 7)}`;
}

/**
 * 横轴按主序列的样本等距排列，叠加序列使用同一天的横坐标。
 */
function drawChart(svg, tooltip, spec) {
  const width = svg.clientWidth || 600;
  const height = svg.clientHeight || 240;
  const left = 46;
  const right = width - 42;
  const top = 18;
  const bottom = height - 30;
  const { series, overlays = [], guides = [], color, digits = 2, unit = "", title, desc, readout } = spec;
  tooltip.hidden = true;

  if (!series.length) {
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.replaceChildren(
      svgNode("title", { id: `${svg.id}-title` }, title ?? ""),
      svgNode("text", { x: width / 2, y: height / 2, "text-anchor": "middle", fill: "var(--muted)", "font-size": 12 }, "暂无数据"),
    );
    return null;
  }

  const curves = [{ series, color }, ...overlays];
  const values = curves.flatMap((curve) => curve.series.map(([, value]) => value));
  const guideValues = guides.map((guide) => guide.value);
  const all = [...values, ...guideValues];
  let low = Math.min(...all);
  let high = Math.max(...all);
  if (high - low < 1e-6) {
    low -= 1;
    high += 1;
  }
  const padding = (high - low) * 0.1;
  const step = tickStep((high - low + padding * 2) / 6);
  let yMin = Math.floor((low - padding) / step) * step;
  let yMax = Math.ceil((high + padding) / step) * step;
  // 避免下限离数据过远（如 PE 25~80 被拉到 0 起，曲线全挤在上半区）
  if (low - yMin > step * 1.2) yMin += step;
  if (yMax - high > step * 1.2) yMax -= step;

  const count = series.length;
  const mapX = (index) => left + (count === 1 ? 0 : (index / (count - 1)) * (right - left));
  const mapY = (value) => bottom - ((value - yMin) / (yMax - yMin)) * (bottom - top);
  const indexByDay = new Map(series.map(([day], index) => [day, index]));
  const sampleIndexes = new Set(overlays.flatMap((curve) => curve.series.map(([day]) => indexByDay.get(day))));
  const firstSampleIndex = sampleIndexes.values().next().value;

  function readIndex(x) {
    const position = ((x - left) / (right - left)) * (count - 1);
    if (!sampleIndexes.size || position < firstSampleIndex) return Math.round(position);
    let closest = count - 1;
    for (const index of sampleIndexes) {
      if (Math.abs(index - position) < Math.abs(closest - position)) closest = index;
    }
    return closest;
  }

  const spanYears = (Date.parse(series.at(-1)[0]) - Date.parse(series[0][0])) / 31_557_600_000;
  const nodes = [
    svgNode("title", { id: `${svg.id}-title` }, title ?? ""),
    svgNode("desc", { id: `${svg.id}-desc` }, desc ?? ""),
  ];

  for (let value = yMin; value <= yMax + step / 2; value += step) {
    const y = mapY(value);
    if (y < top - 1 || y > bottom + 1) continue;
    // 步长小于 1 时保留小数（PB 常见 0.5 步长，整数刻度会重复）
    const tickDigits = step >= 1 ? 0 : step >= 0.1 ? 1 : 2;
    const tickText = tickDigits === 0
      ? compactFormat.format(Number(value.toFixed(0)))
      : Number(value.toFixed(tickDigits)).toFixed(tickDigits);
    nodes.push(
      svgNode("line", { x1: left, y1: y, x2: right, y2: y, stroke: "var(--grid)" }),
      svgNode("text", {
        x: left - 8, y: y + 4, "text-anchor": "end", fill: "var(--muted)", "font-size": 11,
        "font-variant-numeric": "tabular-nums",
      }, tickText),
    );
  }

  const labelCount = width < 520 ? 4 : width < 900 ? 5 : 6;
  const labelIndexes = new Set();
  for (let i = 0; i < labelCount; i += 1) labelIndexes.add(Math.round((i * (count - 1)) / (labelCount - 1)));
  for (const index of labelIndexes) {
    nodes.push(svgNode("text", {
      x: mapX(index), y: bottom + 19, "text-anchor": index === 0 ? "start" : index === count - 1 ? "end" : "middle",
      fill: "var(--muted)", "font-size": 11,
    }, dateLabel(series[index][0], spanYears)));
  }

  nodes.push(svgNode("line", { x1: left, y1: bottom, x2: right, y2: bottom, stroke: "var(--axis)" }));

  const clip = svgNode("clipPath", { id: `${svg.id}-clip` });
  clip.append(svgNode("rect", { x: left, y: top - 2, width: right - left, height: bottom - top + 4 }));
  const plot = svgNode("g", { "clip-path": `url(#${svg.id}-clip)` });
  nodes.push(clip);

  // 参考线标签：按 y 排序后强制最小间距，避免多条参考线挤在一起时文字重叠
  const referenceLabels = guides
    .map((guide) => ({ name: guide.name, y: mapY(guide.value) }))
    .filter((item) => item.y >= top - 1 && item.y <= bottom + 1)
    .sort((a, b) => a.y - b.y);
  const MIN_LABEL_GAP = 13;
  for (let i = 1; i < referenceLabels.length; i += 1) {
    if (referenceLabels[i].y - referenceLabels[i - 1].y < MIN_LABEL_GAP) {
      referenceLabels[i].y = referenceLabels[i - 1].y + MIN_LABEL_GAP;
    }
  }
  const overshoot = referenceLabels.length ? referenceLabels.at(-1).y - (bottom + 1) : 0;
  if (overshoot > 0) for (const item of referenceLabels) item.y -= overshoot;

  for (const guide of guides) {
    const y = mapY(guide.value);
    if (y < top || y > bottom) continue;
    plot.append(svgNode("line", {
      x1: left, y1: y, x2: right, y2: y, stroke: "var(--axis)", "stroke-width": 1, "stroke-dasharray": "3 4",
    }));
  }

  for (const curve of curves) {
    const path = curve.series.map(([day, value], index) =>
      `${index === 0 ? "M" : "L"}${mapX(indexByDay.get(day)).toFixed(2)},${mapY(value).toFixed(2)}`).join(" ");
    const [lastDay, lastValue] = curve.series.at(-1);
    plot.append(
      svgNode("path", {
        d: path, fill: "none", stroke: curve.color, "stroke-width": 1.6,
        "stroke-linejoin": "round", "stroke-linecap": "round",
      }),
      svgNode("circle", {
        cx: mapX(indexByDay.get(lastDay)), cy: mapY(lastValue), r: 3,
        fill: "var(--bg)", stroke: curve.color, "stroke-width": 1.6,
      }),
    );
  }
  nodes.push(plot);

  const crosshair = svgNode("line", {
    x1: left, x2: left, y1: top, y2: bottom, stroke: "var(--crosshair)", "stroke-dasharray": "2 3", visibility: "hidden",
  });
  nodes.push(crosshair);

  for (const item of referenceLabels) {
    nodes.push(svgNode("text", {
      x: right + 6, y: item.y + 3.5, "text-anchor": "start", fill: "var(--axis)", "font-size": 10,
    }, item.name));
  }

  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.replaceChildren(...nodes);

  function showAt(index) {
    const x = mapX(index);
    crosshair.setAttribute("x1", x);
    crosshair.setAttribute("x2", x);
    crosshair.setAttribute("visibility", "visible");
    const [day, value] = series[index];
    tooltip.textContent = readout ? readout(index) : `${day} · ${formatValue(value, digits)}${unit}`;
    tooltip.hidden = false;
    const cardWidth = tooltip.offsetWidth;
    const candidate = x > width / 2 ? x - cardWidth - 10 : x + 10;
    tooltip.style.left = `${Math.max(6, Math.min(width - cardWidth - 6, candidate))}px`;
    tooltip.style.top = `${top + 4}px`;
  }

  function hide() {
    crosshair.setAttribute("visibility", "hidden");
    tooltip.hidden = true;
  }

  return { mapX, readIndex, left, right, showAt, hide };
}

/** 给图表挂上悬停读数。用 on* 赋值而非 addEventListener，重绘时自动覆盖，避免监听器累积 */
function attachHover(svg, plot) {
  if (!plot) {
    svg.onpointermove = null;
    svg.onpointerdown = null;
    svg.onpointerleave = null;
    svg.onblur = null;
    return;
  }
  const showPointer = (event) => {
    const x = event.clientX - svg.getBoundingClientRect().left;
    if (x < plot.left || x > plot.right) {
      plot.hide();
      return;
    }
    plot.showAt(plot.readIndex(x));
  };
  svg.onpointermove = showPointer;
  svg.onpointerdown = showPointer;
  svg.onpointerleave = (event) => {
    if (event.pointerType !== "touch") plot.hide();
  };
  svg.onblur = () => plot.hide();
}

function renderSummary(index) {
  const { note, price, changePct, pe, pb, pePercentile5, pePercentile, pbPercentile, zone, historyYears, priceDate } = index;
  document.getElementById("stat-note").textContent = note ? `· ${note}` : "";
  document.getElementById("stat-price").textContent = Number.isFinite(price) ? numberFormat.format(price) : "—";
  const change = document.getElementById("stat-change");
  // 用该指数自己的交易日，避免 A 股与港股休市日不同导致日期错配
  change.textContent = `${formatChange(changePct)} · ${priceDate ?? payload.tradeDate ?? ""}`;
  change.style.color = Number.isFinite(changePct)
    ? (changePct > 0 ? "var(--wind)" : changePct < 0 ? "var(--shenzhen)" : "var(--muted)")
    : "var(--muted)";

  document.getElementById("stat-pe").textContent = Number.isFinite(pe) ? pe.toFixed(2) : "—";
  document.getElementById("stat-pb").textContent = Number.isFinite(pb) ? pb.toFixed(3) : "—";

  document.getElementById("stat-pe-pct-5").textContent = Number.isFinite(pePercentile5) ? `${pePercentile5.toFixed(1)}%` : "—";
  document.getElementById("stat-pe-pct-10").textContent = Number.isFinite(pePercentile) ? `${pePercentile.toFixed(1)}%` : "—";
  const coverage = document.getElementById("stat-pe-coverage");
  coverage.hidden = !Number.isFinite(pePercentile) || historyYears >= 10;
  coverage.textContent = coverage.hidden ? "" : `历史覆盖 ${historyYears} 年`;

  const zoneLabel = document.getElementById("stat-pe-zone");
  zoneLabel.textContent = zone.tag === "—" ? "分位不可得" : `处于${zone.tag}区间`;
  zoneLabel.style.color = ZONE_TONE[zone.level] ?? "var(--muted)";

  const pbPct = document.getElementById("stat-pb-pct");
  pbPct.textContent = Number.isFinite(pbPercentile) ? `分位 ${pbPercentile.toFixed(1)}%` : "分位不可得";
}

function renderCharts(index) {
  renderedSlot = slot;
  renderedWidth = content.clientWidth;
  const pePlot = drawChart(document.getElementById("pe-chart"), document.getElementById("pe-tooltip"), {
    series: index.peHist,
    guides: index.peLines,
    color: "var(--shenzhen)",
    digits: 2,
    title: `${index.name} 市盈率 PE 走势`,
    desc: `${index.name} 自 ${index.peHist[0]?.[0] ?? ""} 起的市盈率序列，附 30、50、70 分位参考线。`,
  });
  attachHover(document.getElementById("pe-chart"), pePlot);
  document.getElementById("pe-caption").textContent = index.peHist.length
    ? `${index.peHist[0][0]} 至 ${index.peHist.at(-1)[0]} · ${index.peHist.length} 个周度样本`
    : "暂无数据";

  const pbPlot = drawChart(document.getElementById("pb-chart"), document.getElementById("pb-tooltip"), {
    series: index.pbHist,
    guides: index.pbLines,
    color: "var(--wind)",
    digits: 3,
    title: `${index.name} 市净率 PB 走势`,
    desc: `${index.name} 自 ${index.pbHist[0]?.[0] ?? ""} 起的市净率序列，附分位参考线。`,
  });
  attachHover(document.getElementById("pb-chart"), pbPlot);
  document.getElementById("pb-caption").textContent = index.pbHist.length
    ? `${index.pbHist[0][0]} 至 ${index.pbHist.at(-1)[0]} · ${index.pbHist.length} 个周度样本`
    : "暂无数据";

  const metrics = [
    { name: "PE", color: "var(--shenzhen)", digits: 2, byDay: new Map(index.peHist) },
    { name: "PB", color: "var(--wind)", digits: 3, byDay: new Map(index.pbHist) },
  ];
  const available = metrics.filter((metric) => metric.byDay.size);
  const prices = index.kline;
  const start = prices.findIndex(([day]) => available.length && available.every((metric) => metric.byDay.has(day)));
  const comparing = start >= 0;
  const baseDay = prices[start]?.[0];
  const overlays = comparing ? available.map((metric) => ({
    color: metric.color,
    series: prices.slice(start).filter(([day]) => metric.byDay.has(day))
      .map(([day]) => [day, (metric.byDay.get(day) / metric.byDay.get(baseDay)) * 100]),
  })) : [];
  for (const metric of metrics) {
    document.getElementById(`comparison-${metric.name.toLowerCase()}`).style.display = comparing && metric.byDay.size ? "" : "none";
  }

  const priceChart = document.getElementById("price-chart");
  const pricePlot = drawChart(priceChart, document.getElementById("price-tooltip"), {
    series: comparing ? prices.map(([day, close]) => [day, (close / prices[start][1]) * 100]) : prices,
    overlays,
    color: "var(--ink)",
    title: `${index.name} ${comparing ? "指数与估值走势" : "指数点位"}`,
    desc: comparing ? `指数与估值以 ${baseDay} 的数值为 100。` : "日线收盘点位。",
    readout(position) {
      const [day, close] = prices[position];
      const values = position >= start && comparing ? available.map((metric) => {
        const value = metric.byDay.get(day);
        return `${metric.name} ${value === undefined ? "—" : formatValue(value, metric.digits)}`;
      }) : [];
      return [day, `${numberFormat.format(close)} 点`, ...values].join(" · ");
    },
  });
  attachHover(priceChart, pricePlot);
  const basis = comparing ? `估值自 ${baseDay} 起 · 当日 = 100` : "暂无可对齐的估值";
  document.getElementById("price-caption").textContent = prices.length
    ? `指数 ${prices[0][0]} 至 ${prices.at(-1)[0]} · ${basis}`
    : "暂无数据";
}

async function ensureSeries(slotIndex) {
  const targetPayload = payload;
  const index = targetPayload.indices[slotIndex];
  if (index.kline) {
    renderCharts(index);
    return;
  }
  const key = `${targetPayload.checkedAt}:${index.code}`;
  let request = pendingSeries.get(key);
  if (!request) {
    request = fetch(`/api/valuation/series?code=${encodeURIComponent(index.code)}`, { cache: "no-cache" })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      })
      .finally(() => pendingSeries.delete(key));
    pendingSeries.set(key, request);
  }
  try {
    const detail = await request;
    if (payload !== targetPayload) return;
    Object.assign(index, {
      peHist: detail.peHist,
      peLines: detail.peLines,
      pbHist: detail.pbHist,
      pbLines: detail.pbLines,
      kline: detail.kline,
    });
    if (slot === slotIndex) renderCharts(index);
  } catch {
    if (payload === targetPayload && slot === slotIndex) {
      refreshStatus.setAttribute("data-error", "");
      refreshStatus.textContent = "历史序列加载失败，请重试";
    }
  }
}

function select(slotIndex) {
  slot = slotIndex;
  for (const tab of tabs) {
    const selected = Number(tab.dataset.slot) === slotIndex;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
  }
  document.getElementById("valuation-panel").setAttribute("aria-labelledby", tabs[slotIndex].id);
  const index = payload.indices[slotIndex];
  renderSummary(index);
  ensureSeries(slotIndex);
}

function render(data) {
  payload = data;
  content.hidden = false;
  status.hidden = true;
  document.getElementById("valuation-method").textContent =
    `分位为窗口内「严格小于当前值的周度样本数 ÷ 有效样本数」。PE 窗口为最近 5 年、10 年，PB 窗口为最近 10 年，历史不足时按可得样本计算。`
    + ` 当前估值日期 ${payload.tradeDate ?? "未知"}，数据核对时间 ${payload.checkedAt.slice(0, 19).replace("T", " ")}。`;
  select(slot);
}

function handleKeydown(event, position) {
  const destinations = {
    ArrowLeft: (position + tabs.length - 1) % tabs.length,
    ArrowRight: (position + 1) % tabs.length,
    Home: 0,
    End: tabs.length - 1,
  };
  if (!Object.hasOwn(destinations, event.key)) return;
  event.preventDefault();
  const next = tabs[destinations[event.key]];
  select(Number(next.dataset.slot));
  next.focus();
}

async function load(force = false) {
  refreshButton.disabled = true;
  refreshLabel.textContent = force ? "刷新中…" : "加载中…";
  refreshStatus.removeAttribute("data-error");
  try {
    const requestedSlot = slot;
    if (!force) {
      const snapshot = await fetch(`/api/valuation/snapshot?slot=${requestedSlot}`, { cache: "no-store" });
      if (snapshot.ok) {
        payloadEtag = snapshot.headers.get("ETag");
        render(await snapshot.json());
        refreshStatus.textContent = `本地快照 · 截至 ${payload.tradeDate}`;
      }
    }
    const headers = !force && payloadEtag ? { "If-None-Match": payloadEtag } : undefined;
    const response = await fetch(`/api/valuation?slot=${requestedSlot}`, {
      method: force ? "POST" : "GET",
      cache: "no-store",
      headers,
      signal: AbortSignal.timeout(90_000),
    });
    const source = response.headers.get("X-Valuation-Source");
    if (response.status === 304) {
      refreshStatus.textContent = source === "snapshot"
        ? `刷新失败 · 本地快照截至 ${payload.tradeDate}`
        : `已更新 ${payload.checkedAt.slice(11, 19)}`;
      return;
    }
    const data = await response.json();
    if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
    payloadEtag = response.headers.get("ETag");
    if (source !== "snapshot" || payload?.checkedAt !== data.checkedAt) render(data);
    const sourceMessage = {
      snapshot: `刷新失败 · 本地快照截至 ${data.tradeDate}`,
      unsaved: "已获取数据 · 本次未保存到本地",
    };
    refreshStatus.textContent = sourceMessage[source] ?? `已更新 ${data.checkedAt.slice(11, 19)}`;
  } catch (error) {
    refreshStatus.setAttribute("data-error", "");
    refreshStatus.textContent = "获取失败，稍后重试";
    if (!payload) {
      status.hidden = false;
      status.textContent = "估值数据加载失败，请稍后刷新重试。";
    }
  } finally {
    refreshButton.disabled = false;
    refreshLabel.textContent = "刷新数据";
    if (!payload) status.hidden = false;
  }
}

tabs.forEach((tab, position) => {
  tab.addEventListener("click", () => select(Number(tab.dataset.slot)));
  tab.addEventListener("keydown", (event) => handleKeydown(event, position));
});

refreshButton.addEventListener("click", () => load(true));

new ResizeObserver(() => {
  if (!payload) return;
  const index = payload.indices[slot];
  if (!index.kline) return;
  const width = content.clientWidth;
  // 只在真正需要时重绘：切换了指数，或宽度变化超过 2px
  if (renderedSlot !== slot || Math.abs(renderedWidth - width) > 2) renderCharts(index);
}).observe(content);

load();
