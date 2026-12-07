const status = document.getElementById("inflow-status");
const refreshButton = document.getElementById("refresh");
const refreshLabel = refreshButton.querySelector("span");
const refreshStatus = document.getElementById("refresh-status");
const content = document.getElementById("inflow-content");
const body = document.getElementById("inflow-body");
const foot = document.getElementById("inflow-foot");
const warning = document.getElementById("inflow-warning");

const UP_RGB = "201, 42, 42";
const DOWN_RGB = "12, 122, 84";
let payload;

function formatAmount(value) {
  if (!Number.isFinite(value)) return "—";
  const digits = Math.abs(value) >= 100 ? 1 : 2;
  return value > 0 ? `+${value.toFixed(digits)}` : value.toFixed(digits);
}

function toneOf(value) {
  if (!Number.isFinite(value) || Math.abs(value) < 0.005) return "var(--muted)";
  return value > 0 ? "var(--inflow-up)" : "var(--inflow-down)";
}

/** 单元格热力：按列内最大绝对值归一化，深浅只表示相对强弱 */
function paint(cell, value, max, strong) {
  if (!Number.isFinite(value)) {
    cell.textContent = "—";
    cell.style.color = "var(--muted)";
    cell.style.backgroundColor = "";
    return;
  }
  cell.textContent = formatAmount(value);
  cell.style.color = toneOf(value);
  const ratio = max > 0 ? Math.min(1, Math.abs(value) / max) : 0;
  if (ratio > 0.02) {
    const alpha = 0.05 + 0.55 * ratio ** 0.7;
    cell.style.backgroundColor = `rgba(${value > 0 ? UP_RGB : DOWN_RGB}, ${alpha.toFixed(3)})`;
    if (alpha > 0.42) cell.style.color = "#ffffff";
  } else {
    cell.style.backgroundColor = "";
  }
  if (strong) cell.style.fontWeight = "600";
}

function sumRows(rows, key) {
  const values = rows.map((row) => row.values[key]).filter(Number.isFinite);
  return values.length ? values.reduce((total, value) => total + value, 0) : NaN;
}

function valueOf(row, column) {
  return column.available === false ? NaN : row.values[column.key];
}

function renderSummary() {
  const rows = payload.rows;
  const latest = rows[0];
  document.getElementById("inflow-date").textContent = latest.date;
  document.getElementById("inflow-coverage").textContent =
    `${payload.coverage.etfs} 只宽基 ETF · ${payload.coverage.szAvailable ? "沪深两市" : "仅沪市"}`;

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

  const notes = [];
  if (!payload.coverage.szAvailable) notes.push("沪市口径");
  if (payload.coverage.missingDays) notes.push(`${payload.coverage.missingDays} 个交易日缺份额`);
  document.getElementById("inflow-latest-note").textContent = notes.length ? notes.join(" · ") : "全部宽基 ETF";

  warning.hidden = payload.coverage.szAvailable;
}

function renderTable() {
  const rows = payload.rows;
  const columns = payload.columns;
  // 每列独立归一化：合计与创业板指的绝对量级差一个数量级
  const maxes = Object.fromEntries(columns.map((column) => [
    column.key,
    column.available === false
      ? 0
      : Math.max(...rows.map((row) => Math.abs(row.values[column.key] ?? 0)), 0),
  ]));

  body.replaceChildren(...rows.map((row) => {
    const tr = document.createElement("tr");
    const dateCell = document.createElement("th");
    dateCell.scope = "row";
    dateCell.textContent = row.date;
    dateCell.className = "inflow-date";
    tr.append(dateCell);
    for (const column of columns) {
      const cell = document.createElement("td");
      paint(cell, valueOf(row, column), maxes[column.key], column.key === "total");
      if (column.key === "total") cell.className = "inflow-total";
      tr.append(cell);
    }
    return tr;
  }));

  const windows = [
    { label: "近 5 日", rows: rows.slice(0, 5) },
    { label: `近 ${rows.length} 日`, rows },
  ];
  foot.replaceChildren(...windows.map(({ label, rows: window }) => {
    const tr = document.createElement("tr");
    const labelCell = document.createElement("th");
    labelCell.scope = "row";
    labelCell.textContent = label;
    labelCell.className = "inflow-date";
    tr.append(labelCell);
    for (const column of columns) {
      const cell = document.createElement("td");
      const value = column.available === false ? NaN : sumRows(window, column.key);
      cell.textContent = formatAmount(value);
      cell.style.color = toneOf(value);
      if (column.key === "total") cell.className = "inflow-total";
      tr.append(cell);
    }
    return tr;
  }));

  // 两行表尾都吸附在底部，第一行要向上让出第二行的高度
  requestAnimationFrame(() => {
    const height = foot.rows[1]?.offsetHeight ?? 38;
    foot.style.setProperty("--inflow-foot-row", `${height}px`);
  });
}

function render(data) {
  payload = data;
  content.hidden = false;
  status.hidden = true;
  document.getElementById("inflow-method").textContent =
    `${payload.method} 数据核对时间 ${payload.checkedAt.slice(0, 19).replace("T", " ")}，最新交易日 ${payload.tradeDate}。`;
  renderSummary();
  renderTable();
}

async function load(force = false) {
  refreshButton.disabled = true;
  refreshLabel.textContent = force ? "刷新中…" : "加载中…";
  refreshStatus.removeAttribute("data-error");
  try {
    if (!force) {
      const snapshot = await fetch("/api/inflow/snapshot", { cache: "no-store" });
      if (snapshot.ok) {
        const data = await snapshot.json();
        if (data.rows?.length) {
          render(data);
          refreshStatus.textContent = `本地快照 · 截至 ${data.tradeDate}`;
          refreshButton.disabled = false;
          refreshLabel.textContent = "刷新数据";
        }
      }
    }
    const response = await fetch("/api/inflow", {
      method: force ? "POST" : "GET",
      cache: "no-store",
      signal: AbortSignal.timeout(240_000),
    });
    const data = await response.json();
    if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
    const source = response.headers.get("X-Inflow-Source");
    const isCache = source === "cache" || source === "cache-stale";
    if (data.rows?.length && (!isCache || payload?.checkedAt !== data.checkedAt)) render(data);
    const sourceMessage = {
      cache: `本地快照 · 截至 ${data.tradeDate}`,
      "cache-stale": `本地快照 · 后台更新中`,
      snapshot: `刷新失败 · 本地快照截至 ${data.tradeDate}`,
      unsaved: "已获取数据 · 本次未保存到本地",
    };
    refreshStatus.textContent = sourceMessage[source] ?? `已更新 ${data.checkedAt.slice(11, 19)}`;
  } catch (error) {
    refreshStatus.setAttribute("data-error", "");
    refreshStatus.textContent = "获取失败，稍后重试";
    if (!payload) {
      status.hidden = false;
      status.textContent = "流入数据加载失败，请稍后刷新重试。";
    }
  } finally {
    refreshButton.disabled = false;
    refreshLabel.textContent = "刷新数据";
    if (!payload) status.hidden = false;
  }
}

refreshButton.addEventListener("click", () => load(true));

load();
