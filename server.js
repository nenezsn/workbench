import { readFile } from "node:fs/promises";
import { createServer } from "node:http";

const HOST = process.env.HOST ?? "127.0.0.1";
const PORT = Number(process.env.PORT ?? 8766);
const TZ_OFFSET_MS = 8 * 3600_000;
const WIND_HOME = "https://www.windindices.com/";
const WIND_API = new URL("indicesWebsite/api/", WIND_HOME);
const WIND_PARAMS = { indexId: "881001.WI", lan: "cn" };
const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/research", ["research.html", "text/html; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/chart.js", ["chart.js", "text/javascript; charset=utf-8"]],
  ["/research.js", ["research.js", "text/javascript; charset=utf-8"]],
  ["/data/519-vs-924.json", ["data/519-vs-924.json", "application/json; charset=utf-8"]],
  ["/data/hk-equity-research.json", ["data/hk_equity_research_2026-12-05.json", "application/json; charset=utf-8"]],
]);
let pendingRefresh;

async function readWind(path, params) {
  const url = new URL(path, WIND_API);
  url.search = new URLSearchParams({ ...WIND_PARAMS, ...params });
  const response = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0", Referer: WIND_HOME, Accept: "application/json" },
    signal: AbortSignal.timeout(7000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload = await response.json();
  return payload.Result;
}

function price(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error("行情点位无效");
  return number;
}

function isoDate(value) {
  const raw = String(value);
  const date = /^\d{8}$/.test(raw)
    ? `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`
    : raw;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error("交易日无效");
  }
  return date;
}

async function windDaily() {
  const { data } = await readWind("Kline", { period: "1Y" });
  const rows = data.map((row) => [isoDate(row.tradeDate), price(row.close)])
    .sort(([a], [b]) => a.localeCompare(b));
  if (!rows.length || new Set(rows.map(([day]) => day)).size !== rows.length) {
    throw new Error("日线为空或交易日重复");
  }
  return rows;
}

async function windIntraday() {
  const { tradeDate, tradeTime, newPrice } = await readWind("intraday");
  const timestamp = Number(tradeDate.at(-1));
  const rawTime = String(tradeTime.at(-1)).padStart(6, "0");
  if (!Number.isFinite(timestamp) || !/^(?:[01]\d|2[0-3])[0-5]\d[0-5]\d$/.test(rawTime)) {
    throw new Error("盘中行情时间无效");
  }
  const day = new Date(timestamp + TZ_OFFSET_MS).toISOString().slice(0, 10);
  const time = `${rawTime.slice(0, 2)}:${rawTime.slice(2, 4)}:${rawTime.slice(4, 6)}`;
  return [day, time, price(newPrice.at(-1))];
}

async function fetchWind() {
  const [daily, intraday] = await Promise.allSettled([windDaily(), windIntraday()]);
  if (daily.status === "rejected") console.warn("万得全 A 日线请求失败", daily.reason.message);
  if (intraday.status === "rejected") console.warn("万得全 A 盘中报价请求失败", intraday.reason.message);

  const checkedAt = `${new Date(Date.now() + TZ_OFFSET_MS).toISOString().slice(0, 19)}+08:00`;
  const [today, time] = checkedAt.split("T");
  const windDailyRows = daily.status === "fulfilled"
    ? daily.value.filter(([day]) => day < today || (day === today && time >= "15:00:00"))
    : null;
  const data = {
    windDaily: windDailyRows?.length ? windDailyRows : null,
    windQuote: intraday.status === "fulfilled" ? intraday.value : null,
    checkedAt,
  };
  return {
    status: data.windDaily || data.windQuote ? 200 : 502,
    body: JSON.stringify(data),
  };
}

function send(res, status, type, body) {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

const server = createServer(async (req, res) => {
  const path = req.url.split("?", 1)[0];
  if (req.method === "GET" && path === "/api/data") {
    pendingRefresh ??= fetchWind().finally(() => { pendingRefresh = undefined; });
    const { status, body } = await pendingRefresh;
    send(res, status, "application/json; charset=utf-8", body);
    return;
  }

  const asset = assets.get(path);
  if (req.method !== "GET" || !asset) {
    res.writeHead(404).end();
    return;
  }

  const [file, type] = asset;
  try {
    send(res, 200, type, await readFile(new URL(file, import.meta.url)));
  } catch {
    res.writeHead(500).end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`工作台已启动 http://${HOST}:${PORT}/`);
});
