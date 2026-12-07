const status = document.getElementById("inflow-status");
const refreshButton = document.getElementById("refresh");
const refreshLabel = refreshButton.querySelector("span");
const refreshStatus = document.getElementById("refresh-status");
const content = document.getElementById("inflow-content");
const warning = document.getElementById("inflow-warning");

let payload;
let chartKey;
let pollTimer;
let polling = false;

function formatAmount(value) {
  if (!Number.isFinite(value)) return "—";
  const digits = Math.abs(value) >= 100 ? 1 : 2;
  return value > 0 ? `+${value.toFixed(digits)}` : value.toFixed(digits);
}

function toneOf(value) {
  if (!Number.isFinite(value) || Math.abs(value) < 0.005) return "var(--muted)";
  return value > 0 ? "var(--inflow-up)" : "var(--inflow-down)";
}

function sumRows(rows, key) {
  const values = rows.map((row) => row.values[key]).filter(Number.isFinite);
  return values.length ? values.reduce((total, value) => total + value, 0) : NaN;
}

function renderSummary() {
  const rows = payload.rows;
  const latest = rows[0];
  document.getElementById("inflow-date").textContent = latest.date;
  document.getElementById("inflow-coverage").textContent = `${payload.coverage.etfs} 只 ETF · 上交所份额`;

  const latestTotal = latest.values.total;
  const totalCell = document.getElementById("inflow-latest");
  totalCell.textContent = formatAmount(latestTotal);
  totalCell.style.color = toneOf(latestTotal);

  for (const [id, noteId, days] of [["inflow-5d", "inflow-5d-note", 5], ["inflow-20d", "inflow-20d-note", 20]]) {
    const window = rows.slice(0, days);
    const value = sumRows(window, "total");
    const cell = document.getElementById(id);
    cell.textContent = formatAmount(value);
    cell.style.color = toneOf(value);
    document.getElementById(noteId).textContent = window.length
      ? `${window.at(-1).date} 至 ${window[0].date}`
      : "";
  }

  const missingDays = payload.coverage.missingDays;
  warning.hidden = missingDays === 0;
  warning.textContent = `${missingDays} 个交易日缺少合计净流入数据，累计值按可用数据计算。`;
}

function render(data) {
  if (!payload) {
    const funds = data.columns.slice(1);
    chartKey = funds[0].key;
    tabs.replaceChildren(...funds.map(({ key, name }) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = name;
      button.dataset.key = key;
      button.setAttribute("aria-pressed", String(key === chartKey));
      button.addEventListener("click", () => {
        chartKey = key;
        for (const item of tabs.children) item.setAttribute("aria-pressed", String(item.dataset.key === key));
        renderChart();
      });
      return button;
    }));
  }
  payload = data;
  content.hidden = false;
  status.hidden = true;
  renderSummary();
  renderChart();
}

// ---------------------------------------------------------------- 日线图
const SVG_NS = "http://www.w3.org/2000/svg";
const tabs = document.getElementById("inflow-tabs");
const fundSummary = document.getElementById("inflow-etf-summary");
const chartSvg = document.getElementById("inflow-chart");
const chartHint = document.getElementById("inflow-chart-hint");
const chartFrame = document.getElementById("inflow-chart-wrap");
const chartTip = document.getElementById("inflow-chart-tip");

function svgNode(tag, attrs = {}, text) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

const WEEK = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const shortDay = (day) => day.slice(5).replace("-", "/");
const weekdayOf = (day) => WEEK[new Date(day).getUTCDay()];

function renderChart() {
  const { rows, series } = payload;
  const { dates } = series;
  const prices = series.close[chartKey];
  const amounts = series.amount[chartKey];
  const flows = series.inflow[chartKey];
  const fund = payload.columns.find(({ key }) => key === chartKey);
  const latest = formatAmount(rows[0].values[chartKey]);
  const recent = formatAmount(sumRows(rows.slice(0, 5), chartKey));
  const month = formatAmount(sumRows(rows.slice(0, 20), chartKey));
  fundSummary.textContent = `净流入（亿元）· 最新 ${latest} · 近 5 日 ${recent} · 近 20 日 ${month}`;
  const count = dates.length;

  chartSvg.replaceChildren();
  chartTip.hidden = true;
  if (count < 2 || !prices.some(Number.isFinite)) {
    chartHint.hidden = false;
    chartHint.textContent = "该 ETF 暂无足够的日线数据。";
    chartSvg.setAttribute("viewBox", "0 0 1 1");
    return;
  }
  chartHint.hidden = true;

  const width = chartFrame.clientWidth || 760;
  const height = Math.round(Math.min(420, Math.max(300, width * 0.42)));
  const left = 60;
  const right = 18;
  const top = 20;
  const bottom = 24;
  const plotW = width - left - right;
  const priceH = Math.round((height - top - bottom - 18) * 0.64);
  const priceTop = top + 16;
  const priceBot = priceTop + priceH;
  const volTop = priceBot + 28;
  const volBottom = height - bottom;
  const volH = volBottom - volTop;

  const mapX = (index) => left + (plotW * index) / (count - 1);
  const finitePrices = prices.filter(Number.isFinite);
  const rawMin = Math.min(...finitePrices);
  const rawMax = Math.max(...finitePrices);
  const pad = (rawMax - rawMin) * 0.08 || rawMax * 0.01;
  const pMin = rawMin - pad;
  const pMax = rawMax + pad;
  const mapY = (value) => priceBot - ((value - pMin) / (pMax - pMin)) * priceH;
  const maxAmount = Math.max(...amounts.filter(Number.isFinite), 1);

  const nodes = [
    svgNode("title", { id: "inflow-chart-title" }, `${fund.name}收盘价与成交额`),
    svgNode("desc", { id: "inflow-chart-desc" }, "上方是 ETF 每日收盘价，下方是估算成交额，柱色表示当日净流入方向。"),
  ];

  for (let step = 0; step <= 3; step += 1) {
    const value = pMin + ((pMax - pMin) * step) / 3;
    const y = mapY(value);
    nodes.push(
      svgNode("line", { x1: left, y1: y, x2: left + plotW, y2: y, stroke: "var(--grid)" }),
      svgNode("text", {
        x: left - 8, y: y + 4, "text-anchor": "end", fill: "var(--muted)", "font-size": 11,
      }, value.toFixed(3)),
    );
  }

  nodes.push(
    svgNode("text", { x: left + plotW, y: top + 2, "text-anchor": "end", fill: "var(--muted)", "font-size": 11 },
      `${fund.key} 收盘价（元）`),
    svgNode("text", { x: left + plotW, y: volTop - 9, "text-anchor": "end", fill: "var(--muted)", "font-size": 11 },
      `估算成交额（亿元，0–${Math.round(maxAmount)}）`),
  );

  let path = "";
  let open = false;
  prices.forEach((value, index) => {
    if (!Number.isFinite(value)) {
      open = false;
      return;
    }
    path += `${open ? "L" : "M"}${mapX(index).toFixed(2)},${mapY(value).toFixed(2)} `;
    open = true;
  });
  nodes.push(svgNode("path", {
    d: path.trim(), fill: "none", stroke: "var(--ink)", "stroke-width": 1.3,
    "stroke-linejoin": "round", "stroke-linecap": "round",
  }));

  const barW = Math.max(1, Math.min(14, (plotW / count) * 0.62));
  amounts.forEach((value, index) => {
    if (!Number.isFinite(value) || value <= 0) return;
    const h = Math.max(1, (value / maxAmount) * (volH - 4));
    const flow = flows[index];
    const color = !Number.isFinite(flow) || Math.abs(flow) < 0.005
      ? "var(--axis)"
      : flow > 0 ? "var(--inflow-up)" : "var(--inflow-down)";
    nodes.push(svgNode("rect", {
      x: (mapX(index) - barW / 2).toFixed(2), y: (volBottom - h).toFixed(2),
      width: barW.toFixed(2), height: h.toFixed(2), fill: color, opacity: 0.85,
    }));
  });

  nodes.push(svgNode("line", { x1: left, y1: volBottom, x2: left + plotW, y2: volBottom, stroke: "var(--axis)" }));

  // 月份切换处打点，跨年也能读
  const labelIndexes = [];
  dates.forEach((day, index) => {
    const previous = dates[index - 1];
    if (index === 0 || !previous || previous.slice(0, 7) !== day.slice(0, 7)) {
      if (!labelIndexes.length || index - labelIndexes.at(-1) > 12) labelIndexes.push(index);
    }
  });
  if (labelIndexes.at(-1) !== count - 1) {
    // 末尾标签会和最近的月份标签挤在一起时，用末日替换它
    if (count - 1 - labelIndexes.at(-1) < 16) labelIndexes.pop();
    labelIndexes.push(count - 1);
  }
  for (const index of labelIndexes) {
    nodes.push(svgNode("text", {
      x: mapX(index), y: height - 6,
      "text-anchor": index === 0 ? "start" : index === count - 1 ? "end" : "middle",
      fill: "var(--muted)", "font-size": 11,
    }, shortDay(dates[index])));
  }

  const crosshair = svgNode("line", {
    x1: left, x2: left, y1: priceTop, y2: volBottom, stroke: "var(--axis)",
    "stroke-dasharray": "3 3", visibility: "hidden",
  });
  const marker = svgNode("circle", {
    r: 3, fill: "var(--bg)", stroke: "var(--ink)", "stroke-width": 1.5, visibility: "hidden",
  });
  const overlay = svgNode("rect", {
    x: left - 4, y: priceTop - 6, width: plotW + 8, height: volBottom - priceTop + 10, fill: "transparent",
  });
  nodes.push(crosshair, marker, overlay);

  chartSvg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  chartSvg.replaceChildren(...nodes);

  function showAt(index) {
    const x = mapX(index);
    crosshair.setAttribute("x1", x);
    crosshair.setAttribute("x2", x);
    crosshair.setAttribute("visibility", "visible");
    const price = prices[index];
    if (Number.isFinite(price)) {
      marker.setAttribute("cx", x);
      marker.setAttribute("cy", mapY(price));
      marker.setAttribute("visibility", "visible");
    } else {
      marker.setAttribute("visibility", "hidden");
    }

    const previous = prices.slice(0, index).reverse().find(Number.isFinite);
    const delta = Number.isFinite(price) && Number.isFinite(previous) ? (price - previous) / previous * 100 : null;
    const flow = flows[index];
    const amount = amounts[index];
    const lines = [
      `<strong>${dates[index]} ${weekdayOf(dates[index])}</strong>`,
      Number.isFinite(price)
        ? `收盘 ${price.toFixed(3)}${delta === null ? "" : `<span style="color:${delta >= 0 ? "var(--inflow-up)" : "var(--inflow-down)"}">  ${delta >= 0 ? "+" : ""}${delta.toFixed(2)}%</span>`}`
        : "收盘 —",
      Number.isFinite(amount) ? `估算成交额 ${amount.toFixed(1)} 亿` : "估算成交额 —",
      Number.isFinite(flow)
        ? `净流入 <span style="color:${flow >= 0 ? "var(--inflow-up)" : "var(--inflow-down)"}">${formatAmount(flow)} 亿</span>`
        : "净流入 —",
    ];
    chartTip.innerHTML = lines.join("<br>");
    chartTip.hidden = false;
    const cardWidth = chartTip.offsetWidth;
    const candidate = x > width / 2 ? x - cardWidth - 12 : x + 12;
    chartTip.style.left = `${Math.max(6, Math.min(width - cardWidth - 6, candidate))}px`;
    chartTip.style.top = `${priceTop + 2}px`;
  }

  function hide() {
    crosshair.setAttribute("visibility", "hidden");
    marker.setAttribute("visibility", "hidden");
    chartTip.hidden = true;
  }

  overlay.addEventListener("mousemove", (event) => {
    const rect = chartSvg.getBoundingClientRect();
    const ratio = (event.clientX - rect.left) / rect.width;
    const index = Math.round(((ratio * width - left) / plotW) * (count - 1));
    if (index < 0 || index >= count) {
      hide();
      return;
    }
    showAt(index);
  });
  overlay.addEventListener("mouseleave", hide);
}

// ---------------------------------------------------------------- 同步
async function loadSnapshot() {
  const response = await fetch("/api/inflow/snapshot", { cache: "no-store" });
  if (!response.ok) return false;
  const data = await response.json();
  if (!data.rows?.length) return false;
  render(data);
  return true;
}

async function pollStatus() {
  if (polling) return;
  polling = true;
  clearTimeout(pollTimer);
  try {
    const response = await fetch("/api/inflow/status", { cache: "no-store" });
    const state = await response.json();
    if (state.syncing) {
      refreshButton.disabled = true;
      refreshLabel.textContent = "同步中…";
      refreshStatus.removeAttribute("data-error");
      refreshStatus.textContent = state.stage || "正在同步";
      pollTimer = setTimeout(pollStatus, 2500);
      return;
    }
    refreshButton.disabled = false;
    refreshLabel.textContent = "同步最新数据";
    if (state.error) {
      refreshStatus.setAttribute("data-error", "");
      refreshStatus.textContent = `同步失败：${state.error}`;
      if (!payload) status.textContent = "尚无本地快照，且同步失败，请检查网络后重试。";
      return;
    }
    const loaded = await loadSnapshot();
    refreshStatus.removeAttribute("data-error");
    refreshStatus.textContent = loaded
      ? `已同步 ${state.tradeDate ?? ""} · 共 ${state.days ?? 0} 个交易日`
      : "尚无可用快照";
  } catch {
    refreshButton.disabled = false;
    refreshLabel.textContent = "同步最新数据";
    refreshStatus.setAttribute("data-error", "");
    refreshStatus.textContent = "离线状态 · 显示本地快照";
  } finally {
    polling = false;
  }
}

async function startSync(full = false) {
  refreshButton.disabled = true;
  refreshLabel.textContent = full ? "回补中…" : "同步中…";
  refreshStatus.textContent = "已提交同步任务";
  try {
    await fetch(`/api/inflow${full ? "?full=1" : ""}`, { method: "POST", cache: "no-store" });
  } catch {
    refreshStatus.setAttribute("data-error", "");
    refreshStatus.textContent = "离线状态 · 显示本地快照";
    refreshButton.disabled = false;
    refreshLabel.textContent = "同步最新数据";
    return;
  }
  pollStatus();
}

refreshButton.addEventListener("click", () => startSync(false));

(async () => {
  const loaded = await loadSnapshot();
  if (loaded) {
    refreshStatus.textContent = `本地快照 · 截至 ${payload.tradeDate}`;
    // 打开页面时顺带探一次是否有新交易日
    fetch("/api/inflow", { cache: "no-store" })
      .then(() => pollStatus())
      .catch(() => {
        refreshStatus.textContent = `离线快照 · 截至 ${payload.tradeDate}`;
      });
    return;
  }
  startSync(true);
})();

window.addEventListener("resize", () => {
  if (payload?.series) renderChart();
});
